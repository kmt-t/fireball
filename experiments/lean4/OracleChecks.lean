import Fireball

/- Small inputs for the reusable projections in the requirement review.
   These checks run the Lean definitions only. No simulator trace is assumed. -/
namespace OracleChecks

open Fireball Fireball.Tier2 Fireball.Wasm
open Fireball.Tier2.AddressSpace.Stage3

-- HAL-01 and SYS-91. These values say nothing about calls skipped at runtime.
-- Service 0/1 = stdin/stdout, role 0/1 = debugger/runtime in the explicit test matrix.
private def cfg : StaticConfig.Config := ⟨2, 2, fun _ role => role == 1⟩
#guard StaticConfig.lookup cfg 1 0 == none
#guard StaticConfig.lookup cfg 1 1 == some 1
#guard StaticConfig.lookup cfg 0 0 == none
#guard StaticConfig.lookup cfg 0 1 == some 0
#guard GuestIpc.errno .busy == 10 && GuestIpc.errno .cancelled == 11
#guard GuestIpc.errno .recoveryFailed == 56

-- INT-50. A threshold crossing does not itself expose the suspended stack.
#guard !(Tier3.stepBackedge ⟨2,4,false⟩ true).yielded
#guard (Tier3.stepBackedge ⟨3,4,false⟩ true).yielded

-- VMMIO-32 and VSOC-64/68/71. Single-page SHM, separate permissions.
private def page := 0xe0000
private def backing : Backing := ⟨0, 16, false, page, bufferOps⟩
private def entry (flags : Nat) : Entry := ⟨page, pack 1 0 flags 7, backing⟩
#guard (access (entry 14) 7 12 4 true).isSome
#guard (access (entry 14) 7 13 4 true).isNone
#guard (access (entry 14) 8 0 4 true).isNone && (access (entry 14) 8 0 4 false).isNone
#guard (access (entry 12) 7 0 4 false).isSome && (access (entry 12) 7 0 4 true).isNone
#guard (access (entry 10) 7 0 4 false).isNone && (access (entry 10) 7 0 4 true).isSome
private def eligible (vpn : Nat) :=
  (translate (fun _ => some (pack 1 0 14 7)) (fun _ => some { backing with firstVpn := vpn })
    (fun _ => none) 31 7 (vpn * 4096) 1 false true).isSome
#guard eligible page && !(eligible 0xc0000) && !(eligible 0xb0000)

-- Stage 3 is only applied to the device end. The test holds the RAM end valid.
private def deviceAllowed (vpn flags owner task : Nat) (warm write : Bool) :=
  let t : Table := fun v => if v = vpn then some (pack 1 0 flags owner) else none
  let m : Memory := fun _ => some { backing with firstVpn := vpn }
  let c : Cache := fun i => if warm && i == index vpn 31 then walk t m vpn else none
  (translate t m c 31 task (vpn * 4096) 1 write true).isSome

#guard [1, 2, 4, 8].all fun width => [true, false].all fun wr =>
  (access (entry 14) 7 0 width wr).isSome && (access (entry 14) 8 0 width wr).isNone

#guard [true, false].all fun warm => [true, false].all fun wr =>
  ([0xd0000, page].all fun v =>
    deviceAllowed v 14 1 1 warm wr && !(deviceAllowed v 14 2 1 warm wr)) &&
  ([page, 0xf0000].all fun v =>
    let owner := if v == page then 1 else 0
    deviceAllowed v 14 owner 1 warm wr &&
    !(deviceAllowed v (if wr then 12 else 10) owner 1 warm wr)) &&
  ([8, 9, 10, 11, 12].all fun fc => !(deviceAllowed (fc * 65536) 14 1 1 warm wr))

#guard [0xd0000, page + 1, 0xf0000].all fun v => [true, false].all fun wr =>
  (translate (fun _ => none) (fun _ => none) (fun _ => none) 31 1 (v * 4096) 1 wr true).isNone

-- WASM-64. FloatClass.finite already carries the integer truncated toward zero.
#guard (List.range 8).all fun op => evalFcSat op .nan == some 0
#guard evalFcSat 1 (.finite (-3)) == some 0
#guard evalFcSat 6 .posInf == some 9223372036854775807
#guard (List.range 8).all fun op =>
  let signed := op % 2 == 0
  let bits := if op < 4 then 32 else 64
  let limit : Int := 2 ^ (bits - (if signed then 1 else 0) : Nat)
  let lo := if signed then -limit else 0
  evalFcSat op .negInf == some lo && evalFcSat op .posInf == some (limit - 1) &&
  ([lo - 1, lo, lo + 1, limit - 2, limit - 1, limit].all fun z =>
    evalFcSat op (.finite z) == some (min (limit - 1) (max lo z)))

-- WASM-70/73. Compare the whole image, not only the first destination word.
private def image (copy : Bool) (dst arg len : Word32) :=
  bulkStep copy 17 { locals := fun _ => 0, stack := [len, arg, dst], mem := [1,2,3,4] }
#guard (image true 1 0 3).mem == [1,1,2,3]
#guard (image true 0 1 3).mem == [2,3,4,4]
#guard (image true 0 0 4).mem == [1,2,3,4]
#guard (image false 1 0x1234ff 2).mem == [1,255,255,4]
#guard (image false 3 0xff 2).trap.isSome && (image false 3 0xff 2).mem == [1,2,3,4]

end OracleChecks
