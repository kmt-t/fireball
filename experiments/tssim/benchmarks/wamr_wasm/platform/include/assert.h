#ifndef _WAMR_BENCH_ASSERT_H
#define _WAMR_BENCH_ASSERT_H
#define assert(expr) ((void)0)
#ifndef __cplusplus
#define static_assert _Static_assert
#endif
#endif
