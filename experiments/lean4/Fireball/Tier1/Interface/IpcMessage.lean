import Fireball.Tier1.Interface.IpcChannel

namespace Fireball.Tier1

/-! One accepted transaction. The allocation key denotes a live object, not
a reusable slot number. The payload remains in the store indexed by that key.
Only the response word is written by reply. -/
namespace IpcMessage

inductive Phase where
  | caller | requestFlight | handling | replyFlight | returned
  deriving DecidableEq

structure State where
  allocation : Nat
  sender : Nat
  receiver : Nat
  phase : Phase
  response : Option Nat

def owner (m : State) : Option Nat :=
  match m.phase with
  | .caller | .returned => some m.sender
  | .handling => some m.receiver
  | .requestFlight | .replyFlight => none

def readValue {α : Type} (store : Nat → α) (m : State) (task : Nat) : Option α :=
  if owner m = some task then some (store m.allocation) else none

theorem exclusive (m : State) (a b : Nat)
    (ha : owner m = some a) (hb : owner m = some b) : a = b :=
  Option.some.inj (ha.symm.trans hb)

theorem in_flight_inaccessible {α : Type} (store : Nat → α) (m : State) (task : Nat)
    (h : m.phase = .requestFlight ∨ m.phase = .replyFlight) :
    readValue store m task = none := by
  rcases h with h | h <;> simp [readValue, owner, h]

inductive Event where
  | send (task : Nat)
  | receive (task : Nat)
  | reply (task allocation code : Nat)
  | grant (task : Nat)

def step (m : State) (e : Event) : Option State :=
  match e with
  | .send t =>
    if m.phase = .caller ∧ t = m.sender then some {m with phase := .requestFlight} else none
  | .receive t =>
    if m.phase = .requestFlight ∧ t = m.receiver then some {m with phase := .handling} else none
  | .reply t key code =>
    if m.phase = .handling ∧ t = m.receiver ∧ key = m.allocation ∧ code < 0xffffffff then
      some {m with phase := .replyFlight, response := some code}
    else none
  | .grant t =>
    if m.phase = .replyFlight ∧ t = m.sender then some {m with phase := .returned} else none

theorem preserve_identity (m n : State) (e : Event) (h : step m e = some n) :
    n.allocation = m.allocation ∧ n.sender = m.sender ∧ n.receiver = m.receiver := by
  cases e <;> simp only [step] at h <;> split at h <;> cases h <;> simp

theorem reject_substitute (m : State) (t key code : Nat) (h : key ≠ m.allocation) :
    step m (.reply t key code) = none := by
  simp [step, h]

theorem round_trip (key sender receiver code : Nat) (valid : code < 0xffffffff) :
    let m : State := ⟨key, sender, receiver, .caller, none⟩
    let result := do
      let sent ← step m (.send sender)
      let received ← step sent (.receive receiver)
      let replied ← step received (.reply receiver key code)
      step replied (.grant sender)
    result = some {m with phase := .returned, response := some code} ∧
    IpcChannel.run [] [.send key, .receive, .reply key] = [] := by
  simp [step, valid, IpcChannel.run, IpcChannel.step]

/-- A value snapshot can outlive the grant. It conveys no access to the store. -/
theorem snapshot_after_reply {α : Type} (store : Nat → α) (m : State)
    (handling : m.phase = .handling) (different : m.receiver ≠ m.sender)
    (code : Nat) (valid : code < 0xffffffff) :
    let snapshot := readValue store m m.receiver
    let result := do
      let flight ← step m (.reply m.receiver m.allocation code)
      step flight (.grant m.sender)
    snapshot = some (store m.allocation) ∧
    ∃ returned, result = some returned ∧ readValue store returned m.receiver = none ∧
      readValue store returned m.sender = snapshot := by
  simp [step, valid, readValue, owner, handling, Ne.symm different]

end IpcMessage

end Fireball.Tier1
