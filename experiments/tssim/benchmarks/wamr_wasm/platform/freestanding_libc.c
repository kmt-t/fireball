#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int errno = 0;

static FILE g_stdin_obj, g_stdout_obj, g_stderr_obj;
FILE *stdin = &g_stdin_obj;
FILE *stdout = &g_stdout_obj;
FILE *stderr = &g_stderr_obj;

int isspace(int c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r';
}
int isdigit(int c) { return c >= '0' && c <= '9'; }
int isxdigit(int c) {
    return isdigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}
int isalpha(int c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
int isalnum(int c) { return isalpha(c) || isdigit(c); }
int tolower(int c) { return (c >= 'A' && c <= 'Z') ? (c - 'A' + 'a') : c; }
int toupper(int c) { return (c >= 'a' && c <= 'z') ? (c - 'a' + 'A') : c; }

void *memcpy(void *dest, const void *src, size_t n) {
    unsigned char *d = (unsigned char *)dest;
    const unsigned char *s = (const unsigned char *)src;
    while (n--) *d++ = *s++;
    return dest;
}

void *memmove(void *dest, const void *src, size_t n) {
    unsigned char *d = (unsigned char *)dest;
    const unsigned char *s = (const unsigned char *)src;
    if (d == s || n == 0) return dest;
    if (d < s) {
        while (n--) *d++ = *s++;
    } else {
        d += n;
        s += n;
        while (n--) *--d = *--s;
    }
    return dest;
}

void *memset(void *s, int c, size_t n) {
    unsigned char *p = (unsigned char *)s;
    unsigned char v = (unsigned char)c;
    while (n--) *p++ = v;
    return s;
}

int memcmp(const void *s1, const void *s2, size_t n) {
    const unsigned char *a = (const unsigned char *)s1;
    const unsigned char *b = (const unsigned char *)s2;
    while (n--) {
        if (*a != *b) return (int)*a - (int)*b;
        a++;
        b++;
    }
    return 0;
}

void *memchr(const void *s, int c, size_t n) {
    const unsigned char *p = (const unsigned char *)s;
    unsigned char v = (unsigned char)c;
    while (n--) {
        if (*p == v) return (void *)p;
        p++;
    }
    return NULL;
}

size_t strlen(const char *s) {
    const char *p = s;
    while (*p) p++;
    return (size_t)(p - s);
}

size_t strnlen(const char *s, size_t maxlen) {
    size_t n = 0;
    while (n < maxlen && s[n]) n++;
    return n;
}

int strcmp(const char *s1, const char *s2) {
    while (*s1 && *s1 == *s2) { s1++; s2++; }
    return (int)(unsigned char)*s1 - (int)(unsigned char)*s2;
}

int strncmp(const char *s1, const char *s2, size_t n) {
    while (n--) {
        if (*s1 != *s2 || !*s1)
            return (int)(unsigned char)*s1 - (int)(unsigned char)*s2;
        s1++;
        s2++;
    }
    return 0;
}

int strcasecmp(const char *s1, const char *s2) {
    while (*s1 && tolower((unsigned char)*s1) == tolower((unsigned char)*s2)) {
        s1++; s2++;
    }
    return tolower((unsigned char)*s1) - tolower((unsigned char)*s2);
}

int strncasecmp(const char *s1, const char *s2, size_t n) {
    while (n--) {
        int a = tolower((unsigned char)*s1);
        int b = tolower((unsigned char)*s2);
        if (a != b || !*s1) return a - b;
        s1++; s2++;
    }
    return 0;
}

char *strchr(const char *s, int c) {
    char ch = (char)c;
    while (*s) {
        if (*s == ch) return (char *)s;
        s++;
    }
    return ch == '\0' ? (char *)s : NULL;
}

char *strrchr(const char *s, int c) {
    const char *last = NULL;
    char ch = (char)c;
    do {
        if (*s == ch) last = s;
    } while (*s++);
    return (char *)last;
}

char *strcpy(char *dest, const char *src) {
    char *d = dest;
    while ((*d++ = *src++)) {}
    return dest;
}

char *strncpy(char *dest, const char *src, size_t n) {
    size_t i = 0;
    for (; i < n && src[i]; i++) dest[i] = src[i];
    for (; i < n; i++) dest[i] = '\0';
    return dest;
}

char *strcat(char *dest, const char *src) {
    char *d = dest + strlen(dest);
    while ((*d++ = *src++)) {}
    return dest;
}

char *strncat(char *dest, const char *src, size_t n) {
    char *d = dest + strlen(dest);
    while (n-- && *src) *d++ = *src++;
    *d = '\0';
    return dest;
}

char *strstr(const char *haystack, const char *needle) {
    if (!*needle) return (char *)haystack;
    size_t nlen = strlen(needle);
    for (; *haystack; haystack++) {
        if (*haystack == *needle && strncmp(haystack, needle, nlen) == 0)
            return (char *)haystack;
    }
    return NULL;
}

size_t strspn(const char *s, const char *accept) {
    size_t n = 0;
    while (s[n] && strchr(accept, s[n])) n++;
    return n;
}

size_t strcspn(const char *s, const char *reject) {
    size_t n = 0;
    while (s[n] && !strchr(reject, s[n])) n++;
    return n;
}

char *strtok_r(char *str, const char *delim, char **saveptr) {
    char *s = str ? str : *saveptr;
    if (!s) return NULL;
    s += strspn(s, delim);
    if (!*s) {
        *saveptr = NULL;
        return NULL;
    }
    char *tok = s;
    s += strcspn(s, delim);
    if (*s) {
        *s = '\0';
        *saveptr = s + 1;
    } else {
        *saveptr = NULL;
    }
    return tok;
}

void *malloc(size_t size) { (void)size; return NULL; }
void *calloc(size_t nmemb, size_t size) { (void)nmemb; (void)size; return NULL; }
void *realloc(void *ptr, size_t size) { (void)ptr; (void)size; return NULL; }
void free(void *ptr) { (void)ptr; }

void abort(void) { __builtin_trap(); }
void exit(int status) { (void)status; __builtin_trap(); }

int abs(int j) { return j < 0 ? -j : j; }
long labs(long j) { return j < 0 ? -j : j; }
long long llabs(long long j) { return j < 0 ? -j : j; }

static unsigned long long parse_uint(const char *nptr, char **endptr, int base, bool *neg) {
    const char *p = nptr;
    while (isspace((unsigned char)*p)) p++;
    *neg = false;
    if (*p == '-') { *neg = true; p++; }
    else if (*p == '+') { p++; }
    if (base == 0) {
        if (p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) { base = 16; p += 2; }
        else if (p[0] == '0') { base = 8; p++; }
        else { base = 10; }
    } else if (base == 16 && p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) {
        p += 2;
    }
    unsigned long long val = 0;
    bool any = false;
    while (*p) {
        int d;
        if (*p >= '0' && *p <= '9') d = *p - '0';
        else if (*p >= 'a' && *p <= 'z') d = *p - 'a' + 10;
        else if (*p >= 'A' && *p <= 'Z') d = *p - 'A' + 10;
        else break;
        if (d >= base) break;
        val = val * (unsigned long long)base + (unsigned long long)d;
        any = true;
        p++;
    }
    if (endptr) *endptr = (char *)(any ? p : nptr);
    return val;
}

unsigned long long strtoull(const char *nptr, char **endptr, int base) {
    bool neg = false;
    unsigned long long v = parse_uint(nptr, endptr, base, &neg);
    return neg ? (0ULL - v) : v;
}
long long strtoll(const char *nptr, char **endptr, int base) {
    bool neg = false;
    unsigned long long v = parse_uint(nptr, endptr, base, &neg);
    return neg ? -(long long)v : (long long)v;
}
unsigned long strtoul(const char *nptr, char **endptr, int base) {
    return (unsigned long)strtoull(nptr, endptr, base);
}
long strtol(const char *nptr, char **endptr, int base) {
    return (long)strtoll(nptr, endptr, base);
}
int atoi(const char *s) { return (int)strtol(s, NULL, 10); }

void qsort(void *base, size_t nmemb, size_t size,
           int (*compar)(const void *, const void *)) {
    unsigned char *b = (unsigned char *)base;
    if (nmemb < 2 || size == 0) return;
    for (size_t i = 1; i < nmemb; i++) {
        size_t j = i;
        while (j > 0 && compar(b + (j - 1) * size, b + j * size) > 0) {
            unsigned char *p = b + (j - 1) * size;
            unsigned char *q = b + j * size;
            for (size_t k = 0; k < size; k++) {
                unsigned char tmp = p[k];
                p[k] = q[k];
                q[k] = tmp;
            }
            j--;
        }
    }
}

void *bsearch(const void *key, const void *base, size_t nmemb, size_t size,
              int (*compar)(const void *, const void *)) {
    const unsigned char *b = (const unsigned char *)base;
    size_t lo = 0, hi = nmemb;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        const void *elem = b + mid * size;
        int cmp = compar(key, elem);
        if (cmp == 0) return (void *)elem;
        if (cmp < 0) hi = mid;
        else lo = mid + 1;
    }
    return NULL;
}

static void emit_ch(char *buf, size_t size, size_t *pos, char ch) {
    if (buf && *pos + 1 < size) buf[*pos] = ch;
    *pos += 1;
}

static void emit_str(char *buf, size_t size, size_t *pos, const char *s) {
    if (!s) s = "(null)";
    while (*s) emit_ch(buf, size, pos, *s++);
}

static void emit_uint(char *buf, size_t size, size_t *pos,
                      unsigned long long v, unsigned base, bool upper) {
    static const char lo_digits[] = "0123456789abcdef";
    static const char hi_digits[] = "0123456789ABCDEF";
    const char *digits = upper ? hi_digits : lo_digits;
    char tmp[32];
    size_t n = 0;
    if (v == 0) {
        tmp[n++] = '0';
    } else {
        while (v != 0) {
            tmp[n++] = digits[v % base];
            v /= base;
        }
    }
    while (n--) emit_ch(buf, size, pos, tmp[n]);
}

int vsnprintf(char *buf, size_t size, const char *fmt, va_list ap) {
    size_t pos = 0;
    while (*fmt) {
        if (*fmt != '%') {
            emit_ch(buf, size, &pos, *fmt++);
            continue;
        }
        fmt++;
        /* Skip flags, width, precision */
        while (*fmt == '-' || *fmt == '+' || *fmt == ' ' || *fmt == '#' || *fmt == '0') fmt++;
        if (*fmt == '*') { (void)va_arg(ap, int); fmt++; }
        else while (*fmt >= '0' && *fmt <= '9') fmt++;
        if (*fmt == '.') {
            fmt++;
            if (*fmt == '*') { (void)va_arg(ap, int); fmt++; }
            else while (*fmt >= '0' && *fmt <= '9') fmt++;
        }
        int length = 0;
        if (*fmt == 'l') {
            fmt++;
            length = 1;
            if (*fmt == 'l') { fmt++; length = 2; }
        } else if (*fmt == 'z' || *fmt == 't') {
            fmt++;
            length = 1;
        } else if (*fmt == 'h') {
            fmt++;
            if (*fmt == 'h') fmt++;
        }
        char spec = *fmt ? *fmt++ : '\0';
        switch (spec) {
            case '%': emit_ch(buf, size, &pos, '%'); break;
            case 'c': emit_ch(buf, size, &pos, (char)va_arg(ap, int)); break;
            case 's': emit_str(buf, size, &pos, va_arg(ap, const char *)); break;
            case 'd':
            case 'i': {
                long long v = (length == 2) ? va_arg(ap, long long)
                            : (length == 1) ? (long long)va_arg(ap, long)
                                            : (long long)va_arg(ap, int);
                unsigned long long u;
                if (v < 0) {
                    emit_ch(buf, size, &pos, '-');
                    u = (unsigned long long)(-(v + 1)) + 1ULL;
                } else {
                    u = (unsigned long long)v;
                }
                emit_uint(buf, size, &pos, u, 10, false);
                break;
            }
            case 'u':
            case 'x':
            case 'X': {
                unsigned long long u = (length == 2) ? va_arg(ap, unsigned long long)
                                     : (length == 1) ? (unsigned long long)va_arg(ap, unsigned long)
                                                     : (unsigned long long)va_arg(ap, unsigned int);
                emit_uint(buf, size, &pos, u, spec == 'u' ? 10 : 16, spec == 'X');
                break;
            }
            case 'p': {
                uintptr_t p = (uintptr_t)va_arg(ap, void *);
                emit_str(buf, size, &pos, "0x");
                emit_uint(buf, size, &pos, (unsigned long long)p, 16, false);
                break;
            }
            default:
                emit_ch(buf, size, &pos, '%');
                if (spec) emit_ch(buf, size, &pos, spec);
                break;
        }
    }
    if (buf && size > 0) {
        buf[pos < size ? pos : size - 1] = '\0';
    }
    return (int)pos;
}

int snprintf(char *buf, size_t size, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int r = vsnprintf(buf, size, fmt, ap);
    va_end(ap);
    return r;
}

int vprintf(const char *fmt, va_list ap) { (void)fmt; (void)ap; return 0; }
int printf(const char *fmt, ...) { (void)fmt; return 0; }
int vfprintf(FILE *stream, const char *fmt, va_list ap) {
    (void)stream; (void)fmt; (void)ap; return 0;
}
int fprintf(FILE *stream, const char *fmt, ...) {
    (void)stream; (void)fmt; return 0;
}
int puts(const char *s) { (void)s; return 0; }
int putchar(int c) { return c; }
int fflush(FILE *stream) { (void)stream; return 0; }
size_t fwrite(const void *ptr, size_t size, size_t nmemb, FILE *stream) {
    (void)ptr; (void)stream; return size * nmemb;
}

double floor(double x) { return __builtin_floor(x); }
double ceil(double x) { return __builtin_ceil(x); }
double trunc(double x) { return __builtin_trunc(x); }
double rint(double x) { return __builtin_rint(x); }
double nearbyint(double x) { return __builtin_nearbyint(x); }
double fabs(double x) { return __builtin_fabs(x); }
double sqrt(double x) { return __builtin_sqrt(x); }
double copysign(double x, double y) { return __builtin_copysign(x, y); }
double fmin(double x, double y) {
    if (isnan(x)) return x;
    if (isnan(y)) return y;
    if (x == 0.0 && y == 0.0) return (signbit(x) || signbit(y)) ? -0.0 : 0.0;
    return x < y ? x : y;
}
double fmax(double x, double y) {
    if (isnan(x)) return x;
    if (isnan(y)) return y;
    if (x == 0.0 && y == 0.0) return (signbit(x) && signbit(y)) ? -0.0 : 0.0;
    return x > y ? x : y;
}

float floorf(float x) { return __builtin_floorf(x); }
float ceilf(float x) { return __builtin_ceilf(x); }
float truncf(float x) { return __builtin_truncf(x); }
float rintf(float x) { return __builtin_rintf(x); }
float nearbyintf(float x) { return __builtin_nearbyintf(x); }
float fabsf(float x) { return __builtin_fabsf(x); }
float sqrtf(float x) { return __builtin_sqrtf(x); }
float copysignf(float x, float y) { return __builtin_copysignf(x, y); }
float fminf(float x, float y) {
    if (isnan(x)) return x;
    if (isnan(y)) return y;
    if (x == 0.0f && y == 0.0f) return (signbit(x) || signbit(y)) ? -0.0f : 0.0f;
    return x < y ? x : y;
}
float fmaxf(float x, float y) {
    if (isnan(x)) return x;
    if (isnan(y)) return y;
    if (x == 0.0f && y == 0.0f) return (signbit(x) && signbit(y)) ? -0.0f : 0.0f;
    return x > y ? x : y;
}
