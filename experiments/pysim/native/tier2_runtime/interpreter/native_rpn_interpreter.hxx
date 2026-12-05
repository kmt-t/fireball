#pragma once
/** @file @brief RPN式スレッドインタープリタの宣言。 */
#include "native_runtime_apis.hxx"
#include <cstdint>

namespace fireball::interpreter_detail {

/** @brief RPN式（REQ-097 D）を1式評価し、次のWASM命令へtail-callで継続する。 */
FIREBALL_NATIVE_CPS_CALL void eval_rpn_expr(fireball::wasm_runtime::execution_context *context,
                                            const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                            const std::uint8_t *rel);

} // namespace fireball::interpreter_detail
