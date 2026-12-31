#ifndef FIREBALL_VIRQ_H
#define FIREBALL_VIRQ_H

#include <stdint.h>

enum { FIREBALL_IRQ_HANDLED = 0, FIREBALL_IRQ_PASS_THROUGH = 1, FIREBALL_IRQ_REJECT = 2 };

typedef uint32_t (*fireball_virq_handler_t)(uint32_t vector_id, uint32_t source_id,
                                            uint32_t cause_code, uint32_t payload0,
                                            uint32_t payload1);

#ifdef __cplusplus
extern "C" {
#endif

// Clang wasm32 passes a function pointer as its i32 table slot.
__attribute__((import_module("fireball"), import_name("virq_register_slot"))) uint32_t
fireball_virq_register(uint32_t node_id, fireball_virq_handler_t handler);

__attribute__((import_module("fireball"), import_name("virq_register"))) uint32_t
fireball_virq_register_index(uint32_t node_id, uint32_t function_index);

__attribute__((import_module("fireball"), import_name("virq_unregister"))) uint32_t
fireball_virq_unregister(uint32_t node_id);

#ifdef __cplusplus
}
#endif

#endif
