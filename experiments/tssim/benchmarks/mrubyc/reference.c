// Single invocation per process/instance. The bytecode lives in the image.
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "mrubyc.h"

static const uint8_t program[] = {
#include "reference.inc"
};
static _Alignas(8) uint8_t pool[16384];
static char output[64];
static unsigned length;
static int output_error;

int mrbc_hal_write(int fd, const void *buf, int nbytes)
{
    if (fd != 1 || nbytes < 0 || (unsigned)nbytes >= sizeof(output) - length) {
        output_error = 1;
        return -1;
    }
    memcpy(output + length, buf, (unsigned)nbytes);
    length += (unsigned)nbytes;
    return nbytes;
}

int mrbc_hal_flush(int fd) { return 0; }
void mrbc_hal_abort(const char *message) { __builtin_trap(); }

const char *result(void) { return output; }
unsigned result_size(void) { return length; }

#ifdef MRBC_USE_ALLOC_PROF
unsigned pool_metadata(void)
{
    struct MRBC_ALLOC_STATISTICS stats;
    mrbc_alloc_statistics(&stats);
    return stats.total - stats.used - stats.free;
}

unsigned peak(void)
{
    struct MRBC_ALLOC_PROF stats;
    mrbc_alloc_get_profiling(&stats);
    return stats.max;
}
#endif

int run(void)
{
    mrbc_hal_init();
    mrbc_init_alloc(pool, sizeof(pool));
#ifdef MRBC_USE_ALLOC_PROF
    mrbc_alloc_start_profiling();
#endif
    mrbc_init_global();
    mrbc_init_class();
    mrbc_vm *vm = mrbc_vm_open(NULL);
    if (!vm) return 1;
    if (mrbc_load_mrb(vm, program) != 0) {
        mrbc_vm_close(vm);
        return 2;
    }
    mrbc_vm_begin(vm);
    int status = mrbc_vm_run(vm);
    mrbc_vm_end(vm);
    mrbc_vm_close(vm);
    if (status != 1) return 3;
    return output_error ? 4 : 0;
}

#ifdef HOST_MAIN
#include <stdio.h>
int main(void)
{
    int status = run();
    if (status) return status;
    if (fwrite(result(), 1, result_size(), stdout) != result_size()) return 5;
#ifdef MRBC_USE_ALLOC_PROF
    fprintf(stderr, "%u %u\n", peak(), pool_metadata());
#endif
    return 0;
}
#endif

#ifdef __wasm__
// wasi-libc's floating point formatting pulls in stderr. This instance
// owns no file descriptors. All Ruby output goes through mrbc_hal_write.
#include <wasi/api.h>
__wasi_errno_t __wrap___wasi_fd_close(__wasi_fd_t fd)
{
    return __WASI_ERRNO_BADF;
}

__wasi_errno_t __wrap___wasi_fd_seek(__wasi_fd_t fd, __wasi_filedelta_t offset,
                                    __wasi_whence_t whence, __wasi_filesize_t *out)
{
    return __WASI_ERRNO_BADF;
}

__wasi_errno_t __wrap___wasi_fd_write(__wasi_fd_t fd, const __wasi_ciovec_t *vec,
                                     size_t count, __wasi_size_t *out)
{
    return __WASI_ERRNO_BADF;
}
#endif
