/-!
Candidate Cortex-M33 layout for the non-JIT example, in bytes.
This models reservations, not a measured production ABI. SHM is a separate
part of FB_CONF_KERNEL_HEAP_SIZE (system_config.md §3.3.1).
-/
namespace Fireball.RamBudget.Kernel

def coosLimit : Nat := 2048
def sharedBytes : Nat := 2048
def poolBytes : Nat := coosLimit + sharedBytes

-- coos_system_contract.wit: interrupt-event has five u32 fields.
def eventBytes : Nat := 5 * 4
def eventCapacity : Nat := 16
def fifoBytes := eventCapacity * eventBytes

-- In this layout the pending word also holds the receiver flag and prefix
-- length. Two flags plus the five-bit length (0..16) fit in the same u32.
theorem prefix_fits (held : Nat) (h : held ≤ eventCapacity) :
    held < 2 ^ 5 ∧ 2 + 5 ≤ 32 := by
  unfold eventCapacity at h
  omega

-- os_scheduler.md §3: READY and wait lists share intrusive links.
-- The deadline and a delivered interrupt live in the TCB, not in the FIFO.
def tcbBytes : Nat :=
  8 +             -- deadline
  6 * 4 +         -- prev, next, stack bounds, coroutine handle, name
  eventBytes +
  6 * 4 +         -- seen generation, vector, channel, two event masks, arrival
  4               -- id, role, state, flags (one byte each)

-- os_coos.md §3: internal u8 task ID and direction. The sender's frame
-- holds the payload. Select membership can be recovered from waiter IDs.
def channelBytes : Nat := 1 + 1

-- One u32 round mask supports up to 32 tasks in this example.
def controlBytes : Nat :=
  8 +             -- next deadline
  6 * 4 +         -- ready, waiting, current, interrupt controller, memory, idle hook
  7 * 4 +         -- generation, pending, mask, drops, FIFO head/tail, arrival
  4               -- handoffs, system state, free-list head, flags

-- system_config.md §3.3.6–7: 16 tasks and 16 FIFO entries.
-- 32 channels is an example from tssim/config/default.json, not a product limit.
def taskCapacity : Nat := 16

def fixedFor (capacity : Nat) : Nat :=
  capacity * tcbBytes + fifoBytes + 32 * channelBytes + controlBytes

def fixedBytes := fixedFor taskCapacity

-- system_memory.md §5.1.2: count all reserved coroutine slots, including
-- padding, allocator metadata and any other kernel overhead, even when idle.
theorem coos_fits_iff (extra : Nat) :
    fixedBytes + extra ≤ coosLimit ↔ extra ≤ 320 := by
  have fixed : fixedBytes = 1728 := by decide
  rw [fixed, coosLimit]
  omega

theorem pool_fits (extra : Nat) (h : extra ≤ 320) :
    fixedBytes + extra + sharedBytes ≤ poolBytes :=
  Nat.add_le_add_right ((coos_fits_iff extra).mpr h) _

/-- Special case: one equally sized, 8-byte-aligned slot per TCB.
    Even with no other overhead the next stride (24 bytes) exceeds the cap. -/
theorem uniform_slots_fit_iff (words8 overhead : Nat) :
    fixedBytes + (16 * (8 * words8) + overhead) ≤ coosLimit ↔
      words8 ≤ 2 ∧ overhead ≤ 320 - 128 * words8 := by
  rw [coos_fits_iff]
  omega

/-- Stdio reserves four driver frames. Other includes all remaining frames,
    padding and metadata. TCB storage is already charged at full capacity. -/
theorem stdio_fits_iff (outFrame inFrame monoFrame realFrame other : Nat) :
    fixedBytes + (outFrame + inFrame + monoFrame + realFrame + other) ≤ coosLimit ↔
      outFrame + inFrame + monoFrame + realFrame + other ≤ 320 :=
  coos_fits_iff _

theorem stdio_capacity (debug services runtime : Nat) :
    4 + 1 + debug + services + runtime ≤ taskCapacity ↔
      debug + services + runtime ≤ 11 := by
  unfold taskCapacity
  omega

end Fireball.RamBudget.Kernel
