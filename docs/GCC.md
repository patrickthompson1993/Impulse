# Build Cradle with GNU GCC

Cradle checks your program and generates C. GNU GCC can optimize that C, build an executable or library, and link your code with existing C or C++ projects. The Cradle compiler remains a separate executable.

## Run a program

From the repository root, put `cradle` and GNU GCC on your executable search path. In the Impulse checkout on Apple silicon use `export PATH="$PWD/compiler/darwin-arm64:$PATH"`. If you built the language distribution use `export PATH="$PWD/dist:$PATH"`. GCC is installed separately.

```sh
cradle build examples/Hello.cradle --cc gcc -o hello
./hello
```

Expect `42`. The program needs an exported, zero-argument `main`. The build prints the actual compiler family and version. Add `--json` for a machine-readable report or `--quiet` to hide the success message.

On macOS, the command named `gcc` may start Apple Clang. Cradle checks compiler macros, then searches for GNU executables such as `gcc-16` if necessary. Supply `--cc gcc-16` or an absolute path to pin a specific driver. With a path, the compiler at that exact path runs. Check the `compiler.family` field of the JSON result.

Settings take precedence in this order.

1. `--cc` followed by a single executable name or path
2. The environment variable `CRADLE_CC`
3. The environment variable `CC`
4. Clang if installed, then the system C compiler or GNU GCC

A compiler setting is a single program. For custom flags, compile the generated C yourself or use a wrapper. Choose trusted toolchains.

## Call a Cradle function from C or C++

Build a header and a matching object from the same source revision.

```sh
cradle build examples/Stream.cradle --emit header -o stream.h
cradle build examples/Stream.cradle --cc gcc --emit object --lanes 4 -o stream.o
```

Save this as `client.c`.

```c
#include "stream.h"
#include <stdio.h>

int main(void) {
    double samples[] = {0.25, -0.5, 3.0};
    cr_batch_process(samples, 3);
    printf("%.1f %.1f %.1f\n", samples[0], samples[1], samples[2]);
    return 0;
}
```

```sh
gcc client.c stream.o -lm -o client
./client
```

Expect `0.4 -0.8 1.0`. Replace `gcc` with the GNU driver name for your system. A C++ host can include the same header and link the object with `g++`. Use `-pthread` when linking parallel code. The header exposes plain C values and arrays. Internal vector types stay inside the generated unit.

## Pass a Cradle file directly to GCC

The optional [GCC specs file](../tools/cradle.specs) teaches GNU GCC how to handle the `.cradle` suffix for one invocation. Use a real GNU driver, with `cradle` on PATH.

```sh
gcc -specs=tools/cradle.specs -O3 examples/Hello.cradle -lm -o hello
gcc -specs=tools/cradle.specs -O3 client.c examples/Stream.cradle -lm -o client
gcc -specs=tools/cradle.specs -O3 -c examples/Stream.cradle -o stream.o
```

The adapter invokes Cradle for checking and C generation. GCC handles preprocessing, optimization, assembly and linking. The adapter also supports `-E`, `-S` and `-fsyntax-only`. It leaves your system configuration alone. If your host provides its own entry point, pass `-DCRADLE_NO_MAIN`. List Cradle source dependencies explicitly in build rules. Automatic C dependency flags such as `-MMD` cannot describe a connected Cradle project.

For more control or a multi-file Cradle manifest, use the two-step route. By default the C output exports library functions. Define `CRADLE_STANDALONE` to add a process entry point for a suitable Cradle `main`.

```sh
cradle build examples/Hello.cradle --emit c -o hello.c
gcc -O3 -std=c11 -ffp-contract=off -DCRADLE_STANDALONE hello.c -lm -o hello
```

## Targets and limits

| Goal | Build options |
| --- | --- |
| Executable, object, dynamic library or assembly | `--cc gcc --emit native`, `object`, `library` or `asm` |
| Pixel field or simulation | `--cc gcc --emit bitmap` or `--cc gcc --emit series` |
| Vector batches or pixel fields | `--lanes 1`, `2`, `4` or `8`. One lane selects scalar code. |
| Generate C, a C header or WebAssembly | `--emit c`, `header` or `wasm`. No C toolchain required. |
| LLVM IR | `--cc clang --emit llvm` |

By default the native driver disables floating-point contraction. Use `--fma` on compiled targets to permit fused multiply-add where supported. Last-bit results can change. Retest your numerical tolerances.

GCC supports the existing native numerical targets and eligible ranking kernels. Some structured programs still need the Cradle runtime. Debuggers see generated C. GCC does not supply Cradle-aware source stepping.

## Verify the toolchain

With Node.js installed, run the test from the checkout root. Set the variable to the GNU executable you want to require.

```sh
CRADLE_TEST_GCC=gcc-16 node tests/toolchain.mjs
```

The suite exercises the driver, direct GCC inputs, mixed linking, vector tails, Latches and parallel library builds, a 509-pixel field and five million orbital steps. When Clang is present, it checks the same pixels and displayed energies with both compilers. The verified configuration is GNU GCC 16.2 on Apple silicon. Windows and Linux toolchains require their own verification.
