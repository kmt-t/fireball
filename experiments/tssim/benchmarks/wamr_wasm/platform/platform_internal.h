#ifndef _PLATFORM_INTERNAL_H
#define _PLATFORM_INTERNAL_H

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdarg.h>
#include <limits.h>
#include <inttypes.h>
#include <assert.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <ctype.h>
#include <errno.h>
#include <time.h>

#ifdef __cplusplus
extern "C" {
#endif

#ifndef BH_PLATFORM_WASM_BENCH
#define BH_PLATFORM_WASM_BENCH
#endif

#define BH_APPLET_PRESERVED_STACK_SIZE (16 * 1024)
#define BH_THREAD_DEFAULT_PRIORITY 0

typedef uintptr_t korp_tid;
typedef int korp_mutex;
typedef int korp_cond;
typedef uintptr_t korp_thread;
typedef int korp_rwlock;
typedef int korp_sem;
typedef int os_file_handle;
typedef void *os_dir_stream;
typedef int os_raw_file_handle;
typedef int os_poll_file_handle;
typedef unsigned long os_nfds_t;
typedef struct timespec os_timespec;

#define OS_THREAD_MUTEX_INITIALIZER 0
#define os_thread_local_attribute

#define bh_socket_t int

static inline int
os_getpagesize(void)
{
    return 65536;
}

static inline os_file_handle
os_get_invalid_handle(void)
{
    return -1;
}

#ifdef __cplusplus
}
#endif

#endif
