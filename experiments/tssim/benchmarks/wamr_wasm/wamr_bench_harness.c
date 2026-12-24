#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include "wasm_export.h"

#define WAMR_POOL_SIZE (2 * 1024 * 1024)
#define WASM_BUF_SIZE  (64 * 1024)
#define NAME_BUF_SIZE  256
#define ERR_BUF_SIZE   256
#define ARGS_BUF_COUNT 16
#define DEFAULT_STACK  (16 * 1024)

static uint8_t g_pool[WAMR_POOL_SIZE] __attribute__((aligned(8)));
static uint8_t g_wasm_buf[WASM_BUF_SIZE] __attribute__((aligned(8)));
static char g_name_buf[NAME_BUF_SIZE];
static char g_err_buf[ERR_BUF_SIZE];
static uint32_t g_args[ARGS_BUF_COUNT] __attribute__((aligned(8)));

static bool g_inited = false;
static int32_t g_has_error = 0;
static wasm_module_t g_module = NULL;
static wasm_module_inst_t g_module_inst = NULL;
static wasm_exec_env_t g_exec_env = NULL;
static wasm_function_inst_t g_func = NULL;

static void
set_err(const char *msg)
{
    g_has_error = 1;
    if (!msg) msg = "unknown error";
    size_t n = strlen(msg);
    if (n >= ERR_BUF_SIZE) n = ERR_BUF_SIZE - 1;
    memcpy(g_err_buf, msg, n);
    g_err_buf[n] = '\0';
}

__attribute__((export_name("wamr_get_wasm_buf")))
uint8_t *
wamr_get_wasm_buf(void)
{
    return g_wasm_buf;
}

__attribute__((export_name("wamr_get_name_buf")))
char *
wamr_get_name_buf(void)
{
    return g_name_buf;
}

__attribute__((export_name("wamr_get_args_buf")))
uint32_t *
wamr_get_args_buf(void)
{
    return g_args;
}

__attribute__((export_name("wamr_get_error_buf")))
const char *
wamr_get_error_buf(void)
{
    return g_err_buf;
}

__attribute__((export_name("wamr_has_error")))
int32_t
wamr_has_error(void)
{
    return g_has_error;
}

__attribute__((export_name("wamr_unload")))
void
wamr_unload(void)
{
    if (g_exec_env) {
        wasm_runtime_destroy_exec_env(g_exec_env);
        g_exec_env = NULL;
    }
    if (g_module_inst) {
        wasm_runtime_deinstantiate(g_module_inst);
        g_module_inst = NULL;
    }
    if (g_module) {
        wasm_runtime_unload(g_module);
        g_module = NULL;
    }
    g_func = NULL;
}

static bool
ensure_init(void)
{
    if (g_inited) return true;
    RuntimeInitArgs init_args;
    memset(&init_args, 0, sizeof(init_args));
    init_args.mem_alloc_type = Alloc_With_Pool;
    init_args.mem_alloc_option.pool.heap_buf = g_pool;
    init_args.mem_alloc_option.pool.heap_size = sizeof(g_pool);
    if (!wasm_runtime_full_init(&init_args)) {
        set_err("wasm_runtime_full_init failed");
        return false;
    }
    g_inited = true;
    return true;
}

__attribute__((export_name("wamr_load")))
int32_t
wamr_load(uint32_t wasm_len, uint32_t name_len)
{
    g_has_error = 0;
    g_err_buf[0] = '\0';
    wamr_unload();
    if (!ensure_init()) return -1;
    if (wasm_len == 0 || wasm_len > WASM_BUF_SIZE) {
        set_err("invalid wasm_len");
        return -1;
    }
    if (name_len >= NAME_BUF_SIZE) {
        set_err("invalid name_len");
        return -1;
    }
    g_name_buf[name_len] = '\0';

    g_module = wasm_runtime_load(g_wasm_buf, wasm_len, g_err_buf, sizeof(g_err_buf));
    if (!g_module) {
        g_has_error = 1;
        return -2;
    }
    g_module_inst = wasm_runtime_instantiate(g_module, DEFAULT_STACK, 0,
                                             g_err_buf, sizeof(g_err_buf));
    if (!g_module_inst) {
        g_has_error = 1;
        return -3;
    }
    g_exec_env = wasm_runtime_create_exec_env(g_module_inst, DEFAULT_STACK);
    if (!g_exec_env) {
        set_err("wasm_runtime_create_exec_env failed");
        return -4;
    }
    g_func = wasm_runtime_lookup_function(g_module_inst, g_name_buf);
    if (!g_func) {
        set_err("function not found");
        return -5;
    }
    return 0;
}

__attribute__((export_name("wamr_call_i32")))
int32_t
wamr_call_i32(uint32_t argc)
{
    if (!g_exec_env || !g_func) {
        set_err("not loaded");
        return 0;
    }
    if (!wasm_runtime_call_wasm(g_exec_env, g_func, argc, g_args)) {
        const char *exc = wasm_runtime_get_exception(g_module_inst);
        set_err(exc ? exc : "call_wasm failed");
        return 0;
    }
    return (int32_t)g_args[0];
}

__attribute__((export_name("wamr_call_i64")))
int64_t
wamr_call_i64(uint32_t argc)
{
    if (!g_exec_env || !g_func) {
        set_err("not loaded");
        return 0;
    }
    if (!wasm_runtime_call_wasm(g_exec_env, g_func, argc, g_args)) {
        const char *exc = wasm_runtime_get_exception(g_module_inst);
        set_err(exc ? exc : "call_wasm failed");
        return 0;
    }
    int64_t out = 0;
    memcpy(&out, g_args, sizeof(out));
    return out;
}
