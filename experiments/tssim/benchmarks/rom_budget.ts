/**
 * Cortex-M33 ROM probes for Fireball/Budget/Rom.lean. Run with Node 24+.
 * Compile isolated C23 fragments, never execute or link them into firmware.
 * Only .text is sampled. Tables, unwind data, alignment, dependencies and
 * unmodelled paths are accounted for separately in the budget.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FC_SUBOP, NUMERIC_STACK_EFFECT, OP, OPCODE_ATTR_TABLE } from "../src/tier2_runtime/wasm/opcodes.ts";
import { RPN_LAYOUT } from "../src/tier2_runtime/wasm/rpn_annotations.ts";

const primary = Object.values(OP).filter(op => op !== OP.PREFIX_FC);
const ranges = [
  [OP.UNREACHABLE, OP.CALL_INDIRECT], [OP.DROP, OP.GLOBAL_SET],
  [OP.I32_LOAD, OP.MEMORY_GROW], [OP.I32_CONST, OP.F64_CONST],
  [OP.I32_EQZ, OP.I64_EXTEND32_S],
] as const;
const families = ranges.map(([lo, hi]) => primary.filter(op => op >= lo && op <= hi).length);
assert.deepEqual(families, [13, 7, 25, 4, 128]);
assert.equal(primary.length, families.reduce((a, b) => a + b));
assert.equal(Object.values(FC_SUBOP).length, 10);
assert.equal(Math.max(...Object.values(FC_SUBOP)) + 1, 12);
assert.equal(OPCODE_ATTR_TABLE.length, 256);
assert.equal(NUMERIC_STACK_EFFECT.length, 256);
assert.equal(NUMERIC_STACK_EFFECT.filter(v => v !== 0xff).length, 128);

// Distinct symbols prevent accidentally charging a shared routine per opcode.
// Each i32 binary handler consumes rhs and dispatches the next byte. Trap codes
// stand in for exits. The caller has validated the stack and instruction fetch.
const operators = [
  "a+b", "a-b", "a*b", "(int)a/(int)b", "a/b", "(int)a%(int)b", "a%b",
  "a&b", "a|b", "a^b", "a<<(b&31)", "(int)a>>(b&31)", "a>>(b&31)",
  "__builtin_rotateleft32(a,b)", "__builtin_rotateright32(a,b)",
];
assert.equal(operators.length, OP.I32_ROTR - OP.I32_ADD + 1);
const binary = operators.map((expr, i) => `
int binary_${i}(Ctx *c, const byte *ip, word *sp, const byte *rel) {
  word a = sp[-2], b = sp[-1];
  ${i >= 3 && i <= 6 ? "if (!b) return -1;" : ""}
  ${i === 3 ? "if (a == 0x80000000u && b == ~0u) return -2;" : ""}
  sp[-2] = ${i === 5 ? "b == ~0u ? 0u : " : ""}${expr};
  ${i >= 3 && i <= 6 ? "++rel;" : ""} // skip trap PC delta on success
  [[clang::musttail]] return c->rpn[*rel](c, ip, sp-1, rel+1);
}`).join("\n");

const source = `
typedef unsigned word;
typedef unsigned char byte;
typedef struct Ctx Ctx;
typedef int (*Handler)(Ctx *, const byte *, word *, const byte *);
struct Ctx { const Handler *next; const Handler *rpn; word *locals; };
static_assert(sizeof(Handler) == 4 && sizeof(word) == 4);
${binary}

// Shared branch restoration and memory validation/access live outside these
// fragments. The access service receives base and offset separately.
extern int branch(Ctx *, const byte *, word *, const byte *);
int br_if(Ctx *c, const byte *ip, word *sp, const byte *p) {
  if (*--sp) { [[clang::musttail]] return branch(c, ip, sp, p+1); }
  ip += *p;
  [[clang::musttail]] return c->next[*ip](c, ip, sp, p+5);
}
extern int access32(Ctx *, byte, word, word, word *);
static inline word offset(const byte *p) {
  return p[1] | (p[2]<<8) | (p[3]<<16) | ((word)p[4]<<24);
}
int load32(Ctx *c, const byte *ip, word *sp, const byte *p) {
  if (access32(c, *p, sp[-1], offset(p), sp-1)) return -1;
  [[clang::musttail]] return c->rpn[p[6]](c, ip, sp, p+7);
}
int store32(Ctx *c, const byte *ip, word *sp, const byte *p) {
  if (access32(c, *p, sp[-2], offset(p), sp-1)) return -1;
  [[clang::musttail]] return c->rpn[p[6]](c, ip, sp-2, p+7);
}

// Loader samples: bounded u32 LEB and a single shared numeric width path.
const byte *leb(const byte *p, const byte *end, word *out) {
  word v = 0;
  for (word shift = 0; shift <= 28 && p != end; shift += 7) {
    byte b = *p++;
    if (shift == 28 && b > 15) return nullptr;
    v |= (word)(b & 127) << shift;
    if (!(b & 128)) { *out = v; return p; }
  }
  return nullptr;
}
int widths(byte *width, word n, word capacity, byte effect) {
  if (effect == 255) return -1;
  word pop = effect >> 4;
  while (pop) {
    if (!n || width[n-1] > pop) return -1;
    pop -= width[--n];
  }
  if (n >= capacity) return -1;
  width[n++] = effect & 15;
  return n;
}

// Candidate specialized RPN handlers. The annotation supplies validated u8
// local indices. The first two continue at the next RPN element. tee exits
// to the outer table using the total guest byte count for the chain.
int sub_chain(Ctx *c, const byte *ip, word *sp, const byte *p) {
  word *l = c->locals;
  l[p[0]] = l[p[0]] + l[p[1]] - l[p[2]];
  [[clang::musttail]] return c->rpn[p[3]](c, ip, sp, p+4);
}
int sub_tee(Ctx *c, const byte *ip, word *sp, const byte *p) {
  *sp = --c->locals[p[0]];
  ip += p[1];
  [[clang::musttail]] return c->next[*ip](c, ip, sp+1, p+2);
}
int mul_chain(Ctx *c, const byte *ip, word *sp, const byte *p) {
  word *l = c->locals;
  l[p[0]] += l[p[1]] * l[p[2]];
  [[clang::musttail]] return c->rpn[p[3]](c, ip, sp, p+4);
}
`;

function compile(fragment = source): string {
  const dir = mkdtempSync(join(tmpdir(), "fireball-rom-"));
  const input = join(dir, "sample.c");
  const output = join(dir, "sample.o");
  try {
    writeFileSync(input, fragment);
    execFileSync("clang", ["--target=arm-none-eabi", "-mcpu=cortex-m33", "-mthumb", "-Oz",
      "-std=c23", "-ffreestanding", "-ffunction-sections", "-c", input, "-o", output], { timeout: 30000 });
    return execFileSync("llvm-size", ["-A", output], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const sections = compile();
function bytes(name: string): number {
  const rows = sections.split("\n").map(line => line.trim().split(/\s+/))
    .filter(row => row[0] === ".text." + name);
  assert.equal(rows.length, 1, name);
  const size = Number(rows[0]?.[1]);
  assert.ok(Number.isSafeInteger(size) && size > 0, name);
  return size;
}
const sizes = operators.map((_, i) => bytes("binary_" + i));
console.log(execFileSync("clang", ["--version"], { encoding: "utf8" }).split("\n")[0]);
console.log("i32.add .. i32.rotr", sizes, "total", sizes.reduce((a, b) => a + b));
for (const name of ["br_if", "load32", "store32", "leb", "widths", "sub_chain", "sub_tee", "mul_chain"]) {
  console.log(name, bytes(name));
}

// Isolate direct memory and tee handlers. The shared memory service, trap
// machinery and terminal dispatch are external, so these are partial costs.
function directHandlers(): string {
  let c = `
typedef unsigned W;
typedef unsigned char B;
typedef struct Ctx C;
typedef int (*H)(C*,const B*,W*,const B*);
struct Ctx { const H *next,*rpn; W *locals; };
static_assert(sizeof(H)==4);
extern int accessMem(C*,B,W,W,W*);
extern int terminate(C*,const B*,W*,const B*);
extern int chain(C*,const B*,W*,const B*);
`;
  for (const width of [0, 1]) {
    for (const [code, d] of RPN_LAYOUT.entries()) {
      const m = d.memory;
      if (!m || m.op === undefined || m.width !== width) continue;
      const load = m.kind === "load";
      const words = Number([OP.I64_LOAD, OP.F64_LOAD, OP.I64_STORE].some(op => op === m.op)) + 1;
      const kind = ["next", "exit", "chain"].indexOf(d.flow);
      const target = [`c->rpn[p[${width + 1}]]`, "terminate", "chain"][kind];
      const group = load ? "load" : "store" + kind;
      const addr = load ? 1 : words + 1;
      const out = load ? "sp+" + (words - 1) : "sp-" + addr;
      c += `int ${group}_${code}(C*c,const B*ip,W*sp,const B*p){
 if(accessMem(c,${m.op},sp[-${addr}],${width ? "p[0]" : "0"},sp-${load ? 1 : words}))return -1;
 [[clang::musttail]] return ${target}(c,ip,${out},p+${width + 1 + Number(kind === 0)});
}
`;
    }
  }
  for (const words of [1, 2]) {
    for (const target of ["terminate", "chain"]) {
      const copy = words === 1 ? "l[0]=sp[-1];" : "l[0]=sp[-2];l[1]=sp[-1];";
      c += `int tee_${words}_${target}(C*c,const B*ip,W*sp,const B*p){
 W*l=c->locals+(p[0]|p[1]<<8); ${copy}
 [[clang::musttail]] return ${target}(c,ip,sp,p+2);}
`;
    }
  }
  return c;
}

const groups = new Map<string, number>();
let total = 0;
for (const line of compile(directHandlers()).split("\n")) {
  const [section, size] = line.trim().split(/\s+/);
  if (!section?.startsWith(".text.")) continue;
  const group = section.slice(6).split("_")[0]!;
  groups.set(group, (groups.get(group) ?? 0) + Number(size));
  total += Number(size);
}
console.log("RPN dedicated handlers", Object.fromEntries(groups), "total", total, "remaining", 4096 - total);
