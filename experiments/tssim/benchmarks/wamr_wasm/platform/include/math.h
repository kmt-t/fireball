#ifndef _WAMR_BENCH_MATH_H
#define _WAMR_BENCH_MATH_H

#define NAN (__builtin_nanf(""))
#define INFINITY (__builtin_inff())

#define isnan(x) __builtin_isnan(x)
#define isinf(x) __builtin_isinf(x)
#define isfinite(x) __builtin_isfinite(x)
#define signbit(x) __builtin_signbit(x)

double floor(double x);
double ceil(double x);
double trunc(double x);
double rint(double x);
double nearbyint(double x);
double fabs(double x);
double sqrt(double x);
double copysign(double x, double y);
double fmin(double x, double y);
double fmax(double x, double y);

float floorf(float x);
float ceilf(float x);
float truncf(float x);
float rintf(float x);
float nearbyintf(float x);
float fabsf(float x);
float sqrtf(float x);
float copysignf(float x, float y);
float fminf(float x, float y);
float fmaxf(float x, float y);

#endif
