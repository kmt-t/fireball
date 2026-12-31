import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import type { Result } from "../src/tier1_core/types.ts";
import { HAL_DYNAMIC_BASE } from "../src/tier2_runtime/vmmio.ts";

const sdk = process.env.WASI_SDK_PATH;
const sysroot = process.env.WASI_SYSROOT || (sdk && join(sdk, "share/wasi-sysroot"));
const clang = process.env.WASI_CC || (sdk ? join(sdk, "bin/clang") : "clang");

function build(fireball: boolean): Uint8Array {
  assert.ok(sysroot);
  const dir = mkdtempSync(join(tmpdir(), "fireball-libc-"));
  try {
    const output = join(dir, "io.wasm");
    execFileSync(clang, ["--target=wasm32-wasip1", "--sysroot=" + sysroot, "-std=c23", "-Oz", "-nostdlib",
      "-Wl,--no-entry,-z,stack-size=8192,--initial-memory=65536,--max-memory=65536",
      ...(fireball ? ["-DFIREBALL_LINK", "-Wl,--wrap=__wasi_fd_write,--wrap=__wasi_fd_read"] : []),
      join(import.meta.dirname, "sdk/wasi_io.c"), "-lc", "-o", output]);
    return Uint8Array.from(readFileSync(output));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function value<T, E>(r: Result<T, E>): T {
  if (!r.ok) assert.fail(JSON.stringify(r.error));
  return r.value;
}

const file = Uint8Array.of(0x41, 0, 0xff, 0x42);
function guest(fireball: boolean) {
  const bytes = build(fireball);
  const sys = createSystem({ config: { maxHalBuffers: 1, halBufferSize: 256 },
    wasiFiles: [{ bytes: file.slice(), access: "read-write" }] });
  const { coos, vsoc } = sys;
  const caller = value(coos.registerTask("client", "runtime", () => "yield"));
  const mod = value(vsoc.load(bytes, caller));
  const text = (start: number, len: number) => new TextDecoder().decode(bytes.subarray(start, start + len));
  const imports = mod.imports.map(i => text(i.moduleOffset, i.moduleLength) + "." + text(i.nameOffset, i.nameLength));
  assert.deepEqual(imports.sort(), fireball ? ["fireball.fireball_call"] :
    ["wasi_snapshot_preview1.fd_read", "wasi_snapshot_preview1.fd_write"]);
  function call(name: string, ...args: number[]) {
    const out = coos.runAsTask(caller, () => vsoc.callExport(name, args));
    assert.ok(out.kind === "returned");
    const n = out.values[0];
    assert.equal(typeof n, "number");
    return Number(n);
  }
  const mem = vsoc.currentMemory!;
  const start = call("buffer");
  const data = mem.rawBytes().subarray(start, start + 513);
  assert.equal(data.length, 513);
  return { sys, call, mem, data, caller };
}

test("TEST-INT-124: libc writev preserves another task's loan and retries after release", t => {
  if (!sysroot) return t.skip("Set WASI_SDK_PATH or WASI_SYSROOT for libc workloads");
  for (const bridge of [false, true]) {
    const { sys, call, mem, data, caller } = guest(bridge);
    t.after(() => sys.destroy());
    const { hal, coos } = sys;
    const owner = value(coos.registerTask("owner", "runtime", () => "yield"));
    const loan = coos.runAsTask(owner, () => value(hal.mapBuffer(0, "tx")));
    const held = Uint8Array.from({ length: loan.len }, (_, i) => i ^ 0xa5);
    coos.runAsTask(owner, () => held.forEach((b, i) => value(mem.storeU8(HAL_DYNAMIC_BASE + i, b, owner))));
    const payload = Uint8Array.from({ length: 513 }, (_, i) => 65 + i % 26);
    data.set(payload);
    const write = t.mock.method(hal, "streamWrite");
    assert.equal(call("send"), -1);
    assert.equal(call("last_errno"), 6);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(hal.getStdoutText(), "");
    assert.deepEqual(data, payload);
    assert.equal(coos.runAsTask(caller, () => hal.unmapBuffer(loan.handle)).ok, false);
    coos.runAsTask(owner, () => {
      held.forEach((b, i) => assert.equal(value(mem.loadU8(HAL_DYNAMIC_BASE + i, owner)), b));
      value(hal.unmapBuffer(loan.handle));
    });
    assert.equal(call("send"), 513);
    assert.equal(call("last_errno"), 0);
    assert.equal(hal.getStdoutText(), new TextDecoder().decode(payload));
    assert.deepEqual(mem.loadU8(HAL_DYNAMIC_BASE, caller), { ok: false, error: "unregistered_page" });
  }
});

test("TEST-INT-126: libc short read preserves the tail and invalid fd reports EBADF", t => {
  if (!sysroot) return t.skip("Set WASI_SDK_PATH or WASI_SYSROOT for libc workloads");
  for (const bridge of [false, true]) {
    const { sys, call, data } = guest(bridge);
    t.after(() => sys.destroy());
    const map = t.mock.method(sys.hal, "mapBuffer");
    const image = data.subarray(0, 64);
    const expected = new Uint8Array(64).fill(0xa5);
    image.set(expected);
    assert.equal(call("receive", 3), file.length);
    assert.equal(call("last_errno"), 0);
    expected.set(file);
    assert.deepEqual(image, expected);
    assert.equal(call("receive", 4), -1);
    assert.equal(call("last_errno"), 8);
    assert.equal(map.mock.callCount(), 0);
    assert.deepEqual(image, expected);
  }
});
