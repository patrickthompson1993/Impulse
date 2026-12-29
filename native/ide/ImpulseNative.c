// SPDX-License-Identifier: Apache-2.0
// macOS profiling harness. The launcher's private header contains only the
// checked scalar export's C signature and a typed adapter. The release object
// and adapter are separate translation units, with no link-time optimization.
#include <errno.h>
#include <inttypes.h>
#include <mach-o/dyld.h>
#include <mach-o/getsect.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <time.h>
#if __has_feature(ptrauth_calls)
#include <ptrauth.h>
#endif

#include "profile-entry.h"

enum { MAX_BATCH = 8388608, MAX_BATCHES = 160, MAX_SAMPLES = 2048, MAX_FRAMES = 32 };
static double inputs[64];
static volatile double last;

static uint64_t now(void) {
    return clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW);
}

static void run(unsigned count) {
    double result = 0;
    for (unsigned i = 0; i < count; i++) result = invoke(inputs);
    last = result;
}

#ifndef IMPULSE_RECORD
static uint64_t cpu(void) {
    return clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID);
}

// Time the actual release object. No signals, debug information, counters,
// file reads or writes run inside the measured call loop.
static int measure(void) {
    unsigned width = 1;
    uint64_t warmStart = now();
    for (;;) {
        uint64_t start = now();
        run(width);
        uint64_t ns = now() - start;
        if (ns >= 2000000 || width == MAX_BATCH || now() - warmStart >= 300000000) {
            if (ns > 0) {
                double estimate = ((double)width * 6000000.0) / (double)ns;
                width = estimate >= MAX_BATCH ? MAX_BATCH : estimate < 1 ? 1 : (unsigned)(estimate + 0.5);
            }
            break;
        }
        unsigned next = width * (ns < 250000 ? 8 : 2);
        width = next > MAX_BATCH ? MAX_BATCH : next;
    }
    uint64_t times[MAX_BATCHES], costs[MAX_BATCHES];
    unsigned batches = 0;
    uint64_t begin = now();
    do {
        uint64_t t = cpu(), start = now();
        run(width);
        uint64_t elapsed = now() - start, cost = cpu() - t;
        if (elapsed > 0) {
            times[batches] = elapsed;
            costs[batches++] = cost;
        }
    } while (batches < MAX_BATCHES && now() - begin < 650000000);
    if (!batches) return 2;
    const double result = last;
    if (!isfinite(result)) return 3;
    struct rusage usage;
    if (getrusage(RUSAGE_SELF, &usage)) return 2;
    // Only the follow-up process uses these bytes to check its result.
    FILE *file = fopen("result.bin", "wb");
    if (!file || fwrite(&result, sizeof result, 1, file) != 1 ||
        fwrite(&width, sizeof width, 1, file) != 1 || fclose(file)) return 2;
    printf("{\"iterations\":%u,\"peakRSS\":%ld,\"batches\":[", width, usage.ru_maxrss);
    for (unsigned i = 0; i < batches; i++) {
        printf("%s[%" PRIu64 ",%" PRIu64 "]", i ? "," : "", times[i], costs[i]);
    }
    puts("]}");
    return 0;
}

#else
// The separate diagnostic executable preserves frame pointers. Walk only
// prevalidated records on the current stack while the interrupted frame is
// stable. The signal handler never allocates, performs I/O or calls a stack
// or symbol library. A missing frame pointer shortens a sample.
_Static_assert(ATOMIC_POINTER_LOCK_FREE == 2 && ATOMIC_LONG_LOCK_FREE == 2,
               "Profiling requires lock-free address storage");
static _Atomic uintptr_t pcs[MAX_SAMPLES][MAX_FRAMES];
static _Atomic uintptr_t ticks[MAX_SAMPLES];
static _Atomic uintptr_t code_low, code_high, stack_low, stack_high;
static volatile sig_atomic_t used;

// Use the signal-safe monotonic clock, resolved before enabling SIGPROF.
// These times describe the diagnostic pass, never the release batches.
static uintptr_t tick(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC_RAW, &ts)) return 0;
    return (uintptr_t)ts.tv_sec * 1000000000u + (uintptr_t)ts.tv_nsec;
}

static void collect(int number, siginfo_t *info, void *context) {
    (void)number;
    (void)info;
    const int saved = errno;
    int i = used;
    if (i < MAX_SAMPLES) {
        atomic_store_explicit(&ticks[i], tick(), memory_order_relaxed);
        ucontext_t *uc = context;
#if defined(__aarch64__)
        uintptr_t pc = __darwin_arm_thread_state64_get_pc(uc->uc_mcontext->__ss);
        uintptr_t fp = __darwin_arm_thread_state64_get_fp(uc->uc_mcontext->__ss);
        uintptr_t sp = __darwin_arm_thread_state64_get_sp(uc->uc_mcontext->__ss);
#elif defined(__x86_64__)
        uintptr_t pc = uc->uc_mcontext->__ss.__rip;
        uintptr_t fp = uc->uc_mcontext->__ss.__rbp;
        uintptr_t sp = uc->uc_mcontext->__ss.__rsp;
#else
#error Unsupported architecture
#endif
        const uintptr_t begin = atomic_load_explicit(&code_low, memory_order_relaxed);
        const uintptr_t end = atomic_load_explicit(&code_high, memory_order_relaxed);
        const uintptr_t bottom = atomic_load_explicit(&stack_low, memory_order_relaxed);
        const uintptr_t top = atomic_load_explicit(&stack_high, memory_order_relaxed);
        atomic_store_explicit(&pcs[i][0], pc, memory_order_relaxed);
        // Stop at the executable boundary. Never dereference a frame
        // pointer in a system library or a stack from another thread.
        if (pc >= begin && pc < end && sp >= bottom && sp < top) {
            for (unsigned depth = 1; depth < MAX_FRAMES; depth++) {
                if (fp < sp || fp > top - 2 * sizeof(uintptr_t) || fp % _Alignof(uintptr_t)) break;
                const uintptr_t *frame = (const uintptr_t *)fp;
                uintptr_t next = frame[0], resume = frame[1];
#if __has_feature(ptrauth_calls)
                resume = (uintptr_t)ptrauth_strip((void *)resume, ptrauth_key_return_address);
#endif
                // The saved return address points just past the call.
                if (resume <= begin || resume > end) break;
                atomic_store_explicit(&pcs[i][depth], resume - 1, memory_order_relaxed);
                sp = fp + 2 * sizeof(uintptr_t);
                fp = next;
            }
        }
        used = i + 1;
    }
    errno = saved;
}

static int sample(void) {
    unsigned width;
    double expected;
    FILE *file = fopen("result.bin", "rb");
    if (!file || fread(&expected, sizeof expected, 1, file) != 1 ||
        fread(&width, sizeof width, 1, file) != 1 || !width || width > MAX_BATCH ||
        fclose(file)) return 2;
    const struct mach_header_64 *image = (const struct mach_header_64 *)_dyld_get_image_header(0);
    if (!image) return 2;
    unsigned long size = 0;
    uintptr_t code = (uintptr_t)getsectiondata(image, SEG_TEXT, SECT_TEXT, &size);
    if (!code || !size) return 2;
    pthread_t thread = pthread_self();
    uintptr_t top = (uintptr_t)pthread_get_stackaddr_np(thread);
    size_t length = pthread_get_stacksize_np(thread);
    if (!length || top < length || code + size < code) return 2;
    atomic_store(&stack_low, top - length);
    atomic_store(&stack_high, top);
    atomic_store(&code_low, code);
    atomic_store(&code_high, code + size);

    struct sigaction action = {.sa_sigaction = collect, .sa_flags = SA_SIGINFO | SA_RESTART};
    sigemptyset(&action.sa_mask);
    struct itimerval timer = {.it_interval = {0, 1000}, .it_value = {0, 1000}};
    if (sigaction(SIGPROF, &action, NULL)) return 2;
    uintptr_t start = tick();
    if (!start || setitimer(ITIMER_PROF, &timer, NULL)) return 2;
    do { run(width); } while (now() - start < 1000000000 && used < MAX_SAMPLES);
    struct itimerval stop = {0};
    if (setitimer(ITIMER_PROF, &stop, NULL)) return 2;
    sigset_t signals;
    sigemptyset(&signals);
    sigaddset(&signals, SIGPROF);
    if (sigprocmask(SIG_BLOCK, &signals, NULL)) return 2;
    uintptr_t finish = tick();
    if (finish <= start) return 2;
    const double result = last;
    if (memcmp(&result, &expected, sizeof expected)) return 4;

    // Keep only relative offsets within this executable. A zero marks a
    // sample in a system library. The host resolves these offsets locally
    // and exports only checked Cradle symbols and expression locations.
    printf("{\"span\":%" PRIuPTR ",\"ticks\":[", finish - start);
    uintptr_t previous = start;
    for (int i = 0; i < used; i++) {
        uintptr_t at = atomic_load_explicit(&ticks[i], memory_order_relaxed);
        if (at < previous || at > finish) return 2;
        printf("%s%" PRIuPTR, i ? "," : "", at - start);
        previous = at;
    }
    printf("],\"stacks\":[");
    for (int i = 0; i < used; i++) {
        printf("%s[", i ? "," : "");
        for (unsigned depth = 0; depth < MAX_FRAMES; depth++) {
            uintptr_t pc = atomic_load_explicit(&pcs[i][depth], memory_order_relaxed);
            if (!pc && depth) break;
            uintptr_t relative = pc >= code && pc - code < size ? pc - (uintptr_t)image : 0;
            printf("%s%" PRIuPTR, depth ? "," : "", relative);
        }
        putchar(']');
    }
    puts("]}");
    return 0;
}
#endif

int main(int argc, char **argv) {
    if (arity > 64) return 2;
    FILE *file = fopen("inputs.bin", "rb");
    if (!file || fread(inputs, sizeof *inputs, arity, file) != arity || fclose(file)) return 2;
#ifdef IMPULSE_RECORD
    if (argc == 2 && !strcmp(argv[1], "sample")) return sample();
#else
    (void)argv;
    if (argc == 1) return measure();
#endif
    return 2;
}
