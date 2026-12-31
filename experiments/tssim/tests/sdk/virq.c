#include <fireball/virq.h>

static volatile uint32_t seen;

__attribute__((export_name("irq"))) uint32_t irq(uint32_t vector, uint32_t source, uint32_t cause,
                                                 uint32_t a, uint32_t b) {
  seen = vector == 256 && source == 0 && cause == 7 && b == 11 ? a : 0;
  return FIREBALL_IRQ_HANDLED;
}

__attribute__((export_name("install"))) uint32_t install(uint32_t node) {
  return fireball_virq_register(node, irq);
}

__attribute__((export_name("null_handler"))) uint32_t null_handler(uint32_t node) {
  return fireball_virq_register(node, 0);
}

__attribute__((export_name("direct"))) uint32_t direct(uint32_t node, uint32_t index) {
  return fireball_virq_register_index(node, index);
}

__attribute__((export_name("clear"))) uint32_t clear(uint32_t node) {
  return fireball_virq_unregister(node);
}

__attribute__((export_name("pointer"))) uint32_t pointer(void) { return (uintptr_t)irq; }

__attribute__((export_name("seen"))) uint32_t read_seen(void) { return seen; }

__attribute__((export_name("wrong_type"))) uint32_t wrong_type(void) { return (uintptr_t)clear; }

static uint32_t private_irq(uint32_t vector, uint32_t source, uint32_t cause, uint32_t a,
                            uint32_t b) {
  seen = a + b;
  return FIREBALL_IRQ_HANDLED;
}

__attribute__((export_name("select_handler"))) uint32_t select_handler(uint32_t node,
                                                                       uint32_t use_private) {
  fireball_virq_handler_t handler = use_private ? private_irq : irq;
  return fireball_virq_register(node, handler);
}
