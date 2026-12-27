/** 層ベース設計 定理 3（§3.1）— 有限被覆上の F₂ 相対差を検査する。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

type Graph = Map<string, Map<string, number>>;
type Face = [string, string, string];
type Result =
  | { status: "EXACT"; witness: Record<string, number> }
  | { status: "NOT_COCYCLE" | "NONZERO_CLASS"; witness: string[] };

function boundary(graph: Graph, [a, b, c]: Face): number {
  const ab = graph.get(a)?.get(b);
  const bc = graph.get(b)?.get(c);
  const ca = graph.get(c)?.get(a);
  if (ab === undefined || bc === undefined || ca === undefined) {
    throw new SyntaxError(`missing boundary edge for ${a} ${b} ${c}`);
  }
  return ab ^ bc ^ ca;
}

function parse(data: string): { graph: Graph; faces: Face[] } {
  const [header, ...rows] = data.trim().split(/[\r\n]+/).map(line => line.trim().split(/\s+/));
  if (header?.[0] !== "vertices" || header.length < 2) {
    throw new SyntaxError("expected vertices and at least one name");
  }
  const graph: Graph = new Map();
  for (const name of header.slice(1)) {
    if (graph.has(name)) throw new SyntaxError("duplicate vertex");
    graph.set(name, new Map());
  }
  const faces = new Map<string, Face>();
  let noFaces = false;
  for (const row of rows) {
    const [kind, a, b, c] = row;
    if (kind === "") continue;
    if (kind === "faces" && a === "none" && row.length === 2 && !noFaces) {
      noFaces = true;
      continue;
    }
    if (row.length !== 4 || a === undefined || b === undefined || c === undefined) {
      throw new SyntaxError(`invalid record: ${row.join(" ")}`);
    }
    if (kind === "face") {
      const key = [a, b, c].sort().join(" ");
      if (faces.has(key)) throw new SyntaxError("duplicate face");
      faces.set(key, [a, b, c]);
    } else if (kind === "edge" && (c === "0" || c === "1")) {
      const left = graph.get(a);
      const right = graph.get(b);
      if (!left || !right || a === b || left.has(b)) {
        throw new SyntaxError(`invalid or duplicate edge ${a} ${b}`);
      }
      left.set(b, Number(c));
      right.set(a, Number(c));
    } else {
      throw new SyntaxError(`invalid record: ${row.join(" ")}`);
    }
  }
  if (noFaces === (faces.size > 0)) throw new SyntaxError("declare face records or faces none");
  return { graph, faces: [...faces.values()] };
}

// 木上の共通祖先までをつなぎ、不一致の辺で閉じる。
function cycle(parent: Map<string, string>, a: string, b: string): string[] {
  const left: string[] = [];
  for (let v: string | undefined = a; v !== undefined; v = parent.get(v)) left.push(v);
  const ancestors = new Set(left);
  const right: string[] = [];
  while (!ancestors.has(b)) {
    right.push(b);
    const next = parent.get(b);
    assert(next !== undefined);
    b = next;
  }
  return [...left.slice(0, left.indexOf(b) + 1), ...right.reverse(), a];
}

export function check(data: string): Result {
  const { graph, faces } = parse(data);
  // 後続の面に入力不備があれば、先行する面の矛盾より優先する。
  const sums = faces.map(face => boundary(graph, face));
  const bad = faces[sums.indexOf(1)];
  if (bad) return { status: "NOT_COCYCLE", witness: [...bad, bad[0]] };

  const values = new Map<string, number>();
  const parent = new Map<string, string>();
  for (const root of graph.keys()) {
    if (values.has(root)) continue;
    values.set(root, 0);
    const queue = [root];
    for (const a of queue) {
      const edges = graph.get(a);
      const value = values.get(a);
      assert(edges && value !== undefined);
      for (const [b, bit] of edges) {
        const expected = value ^ bit;
        if (!values.has(b)) {
          parent.set(b, a);
          values.set(b, expected);
          queue.push(b);
        } else if (values.get(b) !== expected) {
          return { status: "NONZERO_CLASS", witness: cycle(parent, a, b) };
        }
      }
    }
  }
  return { status: "EXACT", witness: Object.fromEntries(values) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = check(readFileSync(0, "utf8"));
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "EXACT" ? 0 : 1;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
}
