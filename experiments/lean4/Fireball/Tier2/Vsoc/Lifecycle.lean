namespace Fireball.Tier2

/-- GOTCHA-VSOC-01. Only the new candidate
    can become visible, after initialization including the optional start. -/
def prepareGuest {Guest : Type} (decoded : Option Guest)
    (startGuest : Guest → Option Guest) : Option Guest :=
  decoded.bind startGuest

theorem published_iff_ready {Guest : Type} (decoded : Option Guest)
    (startGuest : Guest → Option Guest) (ready : Guest) :
    prepareGuest decoded startGuest = some ready ↔
      ∃ candidate, decoded = some candidate ∧ startGuest candidate = some ready := by
  cases decoded <;> simp [prepareGuest]

/-- Publish an entry module within one runtime. Guest replacement uses GuestRestart. -/
def commitGuest {Guest : Type} (previous candidate : Option Guest) : Option Guest :=
  candidate.orElse (fun _ => previous)

theorem failed_start_keeps_guest {Guest : Type} (previous : Option Guest)
    (g : Guest) (startGuest : Guest → Option Guest) (failed : startGuest g = none) :
    commitGuest previous (prepareGuest (some g) startGuest) = previous := by
  simp [prepareGuest, failed, commitGuest]

end Fireball.Tier2
