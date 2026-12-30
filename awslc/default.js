// Reproducible, symbol-prefixed static AWS-LC (libcrypto + libssl) and Argon2
// libraries built from upstream source (two-pass BORINGSSL_PREFIX=anomaly_awslc,
// plus argon2 configured with prefix anomaly_argon2), audited for leaked
// unprefixed global symbols, and verified with a C11 smoke test.
//
// windows-amd64 is omitted: consumers require MSVC /MD (.lib) archives, which
// need Microsoft's proprietary MSVC CRT/Windows SDK (plus nasm and llvm-lib /
// llvm-nm or native MSVC), none of which are currently available in
// thorn-packages.
const version = thorn.version
const platform = thorn.platform
const mac = platform === "darwin-arm64"
const arm64Linux = platform === "linux-arm64"
const android = platform === "android-arm64"
const builder = mac ? "darwin-arm64" : "linux-amd64"
const host = platform === builder ? {} : { platform: builder }

const helpers = thorn.import("./helpers.js")
const argon2 = thorn.import("argon2", { config: { prefix: "anomaly_argon2" } })

const cmake = thorn.import("cmake", host)
const ninja = thorn.import("ninja", host)
const go = thorn.import("go", host)
const perl = thorn.import("perl", host)
const coreutils = thorn.import("coreutils", host)
const tools = [cmake, ninja, go, coreutils]

const env = {
  ARGON2: argon2.path(),
  GOROOT: go.path(),
  GOTOOLCHAIN: "local",
  GOPROXY: "off",
  GOWORK: "off",
  CGO_ENABLED: "0",
}

if (platform === "linux-amd64") {
  tools.push(perl, thorn.import("gcc"))
} else if (arm64Linux) {
  // Keep native gcc and perl's sysroot zlib out of tools so they do not
  // collide with gcc-aarch64-bootstrap's bundled /usr/lib/x86_64-linux-gnu/libz.so.1.
  tools.push(
    thorn.import("gcc-aarch64-bootstrap", { platform: "linux-amd64" }),
    thorn.import("libcrypt", { platform: "linux-amd64" }),
  )
  env.PERL_DIR = perl.path()
} else if (android) {
  const ndk = thorn.import("android-ndk-bin", { platform: "linux-amd64" })
  tools.push(perl, ndk)
  env.ANDROID_NDK_HOME = ndk.path()
} else {
  tools.push(perl)
}

export default thorn.build({
  name: "awslc",
  version,
  runsOn: builder,
  source: {
    url: `https://github.com/aws/aws-lc/archive/refs/tags/v${version}.tar.gz`,
  },
  tools,
  env,
  script: `
    set -eu
    src="$PWD"
    work="$PWD/.thorn-build"
    jobs="\${THORN_CORES:-4}"
    mkdir -p "$work/gocache" "$work/gopath"
    export GOCACHE="$work/gocache"
    export GOPATH="$work/gopath"
    if [ -n "\${PERL_DIR:-}" ]; then
      export PATH="$PERL_DIR/bin:$PATH"
    fi

    cat <<'AWSLC_SYMBOLS_PL_EOF' > "$work/symbols.pl"
${helpers.symbolsPl}AWSLC_SYMBOLS_PL_EOF
    cat <<'AWSLC_SMOKE_C_EOF' > "$work/smoke.c"
${helpers.smokeC}AWSLC_SMOKE_C_EOF

    obj_fmt="elf"
    run_smoke="0"
    set --
    case "${platform}" in
      linux-amd64)
        nm_bin="$(command -v nm)"
        smoke_cc="cc"
        run_smoke="1"
        ;;
      linux-arm64)
        nm_bin="$(command -v aarch64-linux-gnu-nm)"
        smoke_cc="$(command -v aarch64-linux-gnu-gcc)"
        set -- \\
          -DCMAKE_SYSTEM_NAME=Linux \\
          -DCMAKE_SYSTEM_PROCESSOR=aarch64 \\
          -DCMAKE_C_COMPILER="$(command -v aarch64-linux-gnu-gcc)" \\
          -DCMAKE_CXX_COMPILER="$(command -v aarch64-linux-gnu-g++)" \\
          -DCMAKE_ASM_COMPILER="$(command -v aarch64-linux-gnu-gcc)" \\
          -DCMAKE_AR="$(command -v aarch64-linux-gnu-ar)" \\
          -DCMAKE_RANLIB="$(command -v aarch64-linux-gnu-ranlib)"
        ;;
      android-arm64)
        nm_bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-nm"
        smoke_cc="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android28-clang"
        set -- \\
          -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \\
          -DANDROID_ABI=arm64-v8a \\
          -DANDROID_PLATFORM=android-28
        ;;
      darwin-arm64)
        export MACOSX_DEPLOYMENT_TARGET=14.4
        obj_fmt="macho"
        nm_bin="$(command -v nm)"
        smoke_cc="clang"
        run_smoke="1"
        # macOS has no mount-namespace chroot, so remap __FILE__ away from the
        # per-run sandbox work directory for reproducible archives.
        set -- \\
          -DCMAKE_OSX_ARCHITECTURES=arm64 \\
          -DCMAKE_OSX_DEPLOYMENT_TARGET=14.4 \\
          -DCMAKE_C_FLAGS="-ffile-prefix-map=$src=." \\
          -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$src=."
        ;;
    esac

    # Pass 1: unprefixed build to discover exact target-specific C/asm symbols.
    cmake -S "$src" -B "$work/awslc-noprefix" \\
      -G Ninja \\
      -DCMAKE_BUILD_TYPE=Release \\
      -DBUILD_SHARED_LIBS=OFF \\
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON \\
      -DBUILD_TESTING=OFF \\
      -DBUILD_TOOL=OFF \\
      -DBUILD_LIBSSL=ON \\
      -DDISABLE_CPU_JITTER_ENTROPY=ON \\
      -DGENERATE_RUST_BINDINGS=OFF \\
      "$@"
    cmake --build "$work/awslc-noprefix" --target crypto ssl -j "$jobs"

    (
      cd "$src"
      go run ./util/read_symbols.go \\
        -obj-file-format "$obj_fmt" \\
        -out "$work/symbols.txt" \\
        "$work/awslc-noprefix/crypto/libcrypto.a" \\
        "$work/awslc-noprefix/ssl/libssl.a"
    )
    perl "$work/symbols.pl" filter "$work/symbols.txt"

    # Pass 2: prefixed build installed into a scratch directory so no $out paths
    # or CMake export metadata leak into the final package.
    cmake -S "$src" -B "$work/awslc-prefixed" \\
      -G Ninja \\
      -DCMAKE_BUILD_TYPE=Release \\
      -DBUILD_SHARED_LIBS=OFF \\
      -DCMAKE_POSITION_INDEPENDENT_CODE=ON \\
      -DBUILD_TESTING=OFF \\
      -DBUILD_TOOL=OFF \\
      -DBUILD_LIBSSL=ON \\
      -DDISABLE_CPU_JITTER_ENTROPY=ON \\
      -DGENERATE_RUST_BINDINGS=OFF \\
      "$@" \\
      -DBORINGSSL_PREFIX=anomaly_awslc \\
      -DBORINGSSL_PREFIX_SYMBOLS="$work/symbols.txt" \\
      -DCMAKE_INSTALL_PREFIX="$work/install-awslc" \\
      -DCMAKE_INSTALL_LIBDIR=lib
    cmake --build "$work/awslc-prefixed" --target crypto ssl -j "$jobs"
    cmake --install "$work/awslc-prefixed"

    # Stage final output layout.
    mkdir -p "$out/lib" "$out/include" "$out/share/licenses/awslc"
    cp "$work/install-awslc/lib/libcrypto.a" "$out/lib/libanomaly_awslc_crypto.a"
    cp "$work/install-awslc/lib/libssl.a" "$out/lib/libanomaly_awslc_ssl.a"
    cp "$ARGON2/lib/libanomaly_argon2.a" "$out/lib/libanomaly_argon2.a"
    if [ "${platform}" = "android-arm64" ]; then
      # android.toolchain.cmake passes -g even in Release, embedding the NDK store path in DWARF.
      "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" --strip-debug \
        "$out/lib/libanomaly_awslc_crypto.a" \
        "$out/lib/libanomaly_awslc_ssl.a"
    fi

    cp -R "$work/install-awslc/include/openssl" "$out/include/openssl"
    test -f "$out/include/openssl/boringssl_prefix_symbols.h"
    cp "$ARGON2/include/argon2.h" "$out/include/argon2.h"
    cp "$ARGON2/include/anomaly_argon2_prefix.h" "$out/include/anomaly_argon2_prefix.h"

    cp "$src/LICENSE" "$out/share/licenses/awslc/LICENSE.aws-lc"
    if [ -f "$src/NOTICE" ]; then
      cp "$src/NOTICE" "$out/share/licenses/awslc/NOTICE.aws-lc"
    fi
    cp "$ARGON2/share/licenses/argon2/LICENSE" "$out/share/licenses/awslc/LICENSE.argon2"
    chmod -R u+w "$out"

    # Audit every defined global symbol across all three archives.
    perl "$work/symbols.pl" audit "${platform}" "$out/lib" "$nm_bin" anomaly_awslc anomaly_argon2

    # Compile, link, and (on native targets) execute the C11 smoke test.
    case "${platform}" in
      linux-amd64|linux-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -lpthread -ldl -o "$work/smoke"
        ;;
      android-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -ldl -o "$work/smoke"
        ;;
      darwin-arm64)
        "$smoke_cc" -std=c11 -O2 -Wall -Wextra -Werror \\
          -arch arm64 -mmacosx-version-min=14.4 \\
          -I"$out/include" "$work/smoke.c" \\
          -L"$out/lib" -lanomaly_awslc_ssl -lanomaly_awslc_crypto -lanomaly_argon2 \\
          -lpthread -o "$work/smoke"
        ;;
    esac
    if [ "$run_smoke" = "1" ]; then
      "$work/smoke"
    else
      echo "[smoke] link-only OK for ${platform} (not runnable on ${builder})"
    fi
  `,
})
