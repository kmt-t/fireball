import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "./check_sheaf.ts";

const triangle = "vertices a b c\nedge a b 1\nedge b c 1\nedge c a 1\n";

test("三重交差の有無と相対差を区別する", () => {
  assert.equal(check(triangle + "faces none").status, "NONZERO_CLASS");
  assert.deepEqual(check(triangle + "face a b c"), {
    status: "NOT_COCYCLE", witness: ["a", "b", "c", "a"],
  });
  assert.deepEqual(check(triangle.replace("c a 1", "c a 0") + "face a b c"), {
    status: "EXACT", witness: { a: 0, b: 1, c: 0 },
  });
});

test("4 頂点の全 729 グラフを全割当と照合する", () => {
  const pairs = ["ab", "ac", "ad", "bc", "bd", "cd"];
  const assignments = Array.from({ length: 16 }, (_, n) => ({
    a: n & 1, b: (n >> 1) & 1, c: (n >> 2) & 1, d: (n >> 3) & 1,
  }));
  for (let n = 0; n < 3 ** pairs.length; n++) {
    const edges = new Map<string, number>();
    let data = "vertices a b c d\nfaces none\n";
    for (const [i, pair] of pairs.entries()) {
      const bit = Math.floor(n / 3 ** i) % 3 - 1;
      if (bit < 0) continue;
      edges.set(pair, bit);
      data += `edge ${pair.charAt(0)} ${pair.charAt(1)} ${bit}\n`;
    }
    const solutions = assignments.filter((v: Record<string, number>) => {
      for (const [pair, bit] of edges) {
        const a = v[pair.charAt(0)];
        const b = v[pair.charAt(1)];
        assert(a !== undefined && b !== undefined);
        if (Math.abs(a - b) !== bit) return false;
      }
      return true;
    });
    const result = check(data);
    if (solutions.length > 0) {
      assert.equal(result.status, "EXACT");
      assert(solutions.some(v => Object.keys(v).length === Object.keys(result.witness).length &&
        Object.entries(v).every(([key, bit]) => result.witness[key] === bit)));
    } else {
      assert.equal(result.status, "NONZERO_CLASS");
      const path = result.witness;
      assert.equal(path[0], path.at(-1));
      assert.equal(new Set(path).size, path.length - 1);
      let sum = 0;
      for (const [i, vertex] of path.slice(1).entries()) {
        const bit = edges.get([path[i], vertex].sort().join(""));
        assert(bit !== undefined);
        sum += bit;
      }
      assert.equal(sum % 2, 1);
    }
  }
});

test("不正な入力を拒否する", () => {
  for (const row of [
    "", "edge a b 2\nfaces none", "edge a b 1\nedge b a 0\nfaces none",
    "edge a x 1\nfaces none", "face a b c", "faces none\nface a b c",
    "edge a a 0\nfaces none", "budget 100\nfaces none", "faces none\nfaces none",
  ]) {
    assert.throws(() => check("vertices a b c\n" + row), SyntaxError);
  }
  assert.throws(() => check(triangle + "face a b c\nface c b a"), SyntaxError);
  assert.throws(() => check(triangle + "face a b c\nface a b x"), SyntaxError);
});
