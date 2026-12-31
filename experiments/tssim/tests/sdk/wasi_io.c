// QA reactor. Both variants link read, writev and errno from wasi-libc.
#include <errno.h>
#include <stdint.h>
#include <sys/uio.h>
#include <unistd.h>
#include <wasi/api.h>

#ifdef FIREBALL_LINK
__attribute__((import_module("fireball"), import_name("fireball_call")))
extern int fireball_call(int, int, uintptr_t, size_t, uintptr_t, int, int);

__wasi_errno_t __wrap___wasi_fd_write(__wasi_fd_t fd, const __wasi_ciovec_t *v, size_t n, __wasi_size_t *out) {
    return fireball_call(0x80, fd, (uintptr_t)v, n, (uintptr_t)out, 0, 0);
}

__wasi_errno_t __wrap___wasi_fd_read(__wasi_fd_t fd, const __wasi_iovec_t *v, size_t n, __wasi_size_t *out) {
    return fireball_call(0x81, fd, (uintptr_t)v, n, (uintptr_t)out, 0, 0);
}
#endif

static unsigned char data[513];
static struct iovec parts[] = {{data, 257}, {data, 0}, {data + 257, 256}};

__attribute__((export_name("buffer"))) uintptr_t buffer(void) { return (uintptr_t)data; }
__attribute__((export_name("last_errno"))) int last_errno(void) { return errno; }

__attribute__((export_name("send"))) int send_parts(void) {
    errno = 0;
    return writev(1, parts, 3);
}

__attribute__((export_name("receive"))) int receive(int fd) {
    errno = 0;
    return read(fd, data, 32);
}
