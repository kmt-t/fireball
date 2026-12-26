import type { FixedTaskSlot } from "../tier1_core/config.ts";
import { fnv1a32, MutableFlatMapStorage, RingBuffer } from "../tier1_core/containers.ts";
import type { CoosKernel } from "../tier1_core/coos.ts";
import { err, ok, type ChannelId, type RecoveryStrategy, type Result, type SecurityRole, type TaskId } from "../tier1_core/types.ts";
import type { IpcRouter } from "../tier1_interface/ipc.ts";
import type { HalBufferSlice, HalResolver } from "../tier2_runtime/hal.ts";
import { VMMIO_PAGE_SIZE, type MmioDeviceHandler, type VmmioSpace } from "../tier2_runtime/vmmio.ts";

export const HAL_CMD_QUERY_CAPS = 0x00;
export const HAL_CMD_WRITE = 0x01;
export const HAL_CMD_READ = 0x02;
export const HAL_CMD_FLUSH = 0x03;
export const HAL_CMD_CLOSE = 0x04;
export const HAL_CMD_CLOCK_NOW = 0x10;
export const HAL_CMD_CLOCK_SUBSCRIBE = 0x11;
export const HAL_CMD_CLOCK_RES = 0x12;
export const HAL_CMD_POLL_CHECK = 0x40;
export const HAL_CMD_POLL_WAIT = 0x41;
export const HAL_CMD_POLL_DROP = 0x42;

export const HAL_KV_CMD = 0;
export const HAL_KV_ARG0 = 1;
export const HAL_KV_ARG1 = 2;
export const HAL_KV_ARG2 = 3;
export const HAL_KV_RESULT_LO = 16;
export const HAL_KV_RESULT_HI = 17;

const SUPPORTED_HAL_CMDS: readonly number[] = [
  HAL_CMD_QUERY_CAPS,
  HAL_CMD_WRITE,
  HAL_CMD_READ,
  HAL_CMD_FLUSH,
  HAL_CMD_CLOSE,
  HAL_CMD_CLOCK_NOW,
  HAL_CMD_CLOCK_SUBSCRIBE,
  HAL_CMD_CLOCK_RES,
  HAL_CMD_POLL_CHECK,
  HAL_CMD_POLL_WAIT,
  HAL_CMD_POLL_DROP,
];

export interface HalDeviceInfo {
  readonly uri: string;
  readonly handle: number;
  readonly role: SecurityRole;
  readonly implemented: boolean;
}

/**
 * B-14: Unsigned 32-bit timer wraparound delta helper (`platform_driver.md`).
 */
export function timerDeltaU32(startTick: number, endTick: number): number {
  return ((endTick >>> 0) - (startTick >>> 0)) >>> 0;
}

/**
 * B-13: Separate UART TX/RX ring buffer pair (`platform_driver.md`).
 */
export class UartRingPair {
  readonly rx: RingBuffer<number>;
  readonly tx: RingBuffer<number>;

  constructor(capacity = 64) {
    this.rx = new RingBuffer<number>(capacity);
    this.tx = new RingBuffer<number>(capacity);
  }
}

/**
 * B-04..B-11: Unimplemented physical peripheral stubs retained intentionally in tssim.
 * Specifications remain in `hal_dispatch.md` §5.2 and TEST-HAL-23/24.
 */
const UNIMPLEMENTED_HAL_URIS: readonly { readonly uri: string; readonly role: SecurityRole; readonly reason: string }[] = [
  { uri: "fireball://hal/uart/0", role: "hal_uart", reason: "B-04: physical UART peripheral stub (tssim uses stdio)" },
  { uri: "fireball://hal/gpio/0", role: "hal_gpio", reason: "B-05: physical GPIO peripheral stub" },
  { uri: "fireball://hal/i2c/0", role: "hal_i2c", reason: "B-06: physical I2C bus stub" },
  { uri: "fireball://hal/spi/0", role: "hal_spi", reason: "B-07: physical SPI bus stub" },
  { uri: "fireball://hal/rtt/0", role: "hal_uart", reason: "B-08: SEGGER RTT debug channel stub" },
  { uri: "fireball://hal/adc/0", role: "hal_gpio", reason: "B-09: analog ADC peripheral stub" },
  { uri: "fireball://hal/pwm/0", role: "hal_gpio", reason: "B-10: PWM timer output stub" },
  { uri: "fireball://hal/timer/0", role: "hal_timer", reason: "B-11: controllable hardware timer stub" },
];

interface HalInterfaceEntry {
  readonly uri: string;
  readonly handle: number;
}

const HAL_DYNAMIC_BASE = 0xd000_0000;
const DEFAULT_MAX_POLL_WAIT_NS = 5_000_000n;

function bufferMmioHandler(buf: Uint8Array): MmioDeviceHandler {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    readU8: (off) => (off >= 0 && off < buf.byteLength ? ok(buf[off]!) : err("oob_access")),
    writeU8: (off, v) => {
      if (off < 0 || off >= buf.byteLength) return err("oob_access");
      buf[off] = v & 0xff;
      return ok(undefined);
    },
    readU32: (off) => (off >= 0 && off + 4 <= buf.byteLength ? ok(dv.getUint32(off, true)) : err("oob_access")),
    writeU32: (off, v) => {
      if (off < 0 || off + 4 > buf.byteLength) return err("oob_access");
      dv.setUint32(off, v >>> 0, true);
      return ok(undefined);
    },
  };
}

/**
 * Tier 3 Platform in-memory/stdio HalResolver implementing fireball_hal_contract.wit
 * with fixed-capacity slot tables, DYNAMIC (FC=13) mapping, fixed-buffer validation,
 * and generation-tagged pollable handles (zero Map/Set).
 */
export class StdioHalResolver implements HalResolver {
  private readonly stdoutChunks: Uint8Array[] = [];
  private stdinBuffer: Uint8Array = new Uint8Array(0);
  private stdinOffset = 0;
  private stdinEof = true;
  private readonly buffers: (Uint8Array | undefined)[];
  private readonly slotOwners: Int32Array = new Int32Array(16);
  private readonly bufferSize: number;
  private readonly freeBuffers: number[] = [];
  private readonly pollables: (bigint | undefined)[];
  private readonly pollableGens: Uint32Array;
  private readonly freePollables: number[] = [];
  private readonly streamClosed: boolean[] = [false, false, false, false, false];
  private readonly interfaces: MutableFlatMapStorage<HalInterfaceEntry[]>;
  private readonly deviceRegistry: HalDeviceInfo[] = [];
  readonly uartRings = new UartRingPair(64);
  private readonly maxInterfaces: number;
  private interfaceCount = 0;
  private dynamicSpace: VmmioSpace | null = null;
  private coosKernel: CoosKernel | null = null;
  private readonly channelHandles: (number | undefined)[] = new Array<number | undefined>(64).fill(undefined);
  private readonly pendingPollWaits: {
    readonly ipc: IpcRouter;
    readonly msg: import("../tier1_interface/ipc.ts").IpcMessage;
    readonly pollHandle: number;
    readonly deadline: bigint;
  }[] = [];
  private readonly dynamicMapped: (number | undefined)[] = new Array<number | undefined>(16).fill(undefined);

  constructor(maxBuffers = 4, bufferSize = 256, maxPollables = 8, maxInterfaces = 8) {
    this.bufferSize = bufferSize;
    this.maxInterfaces = maxInterfaces;
    this.buffers = new Array<Uint8Array | undefined>(maxBuffers).fill(undefined);
    for (let i = maxBuffers - 1; i >= 0; i -= 1) this.freeBuffers.push(i);
    this.pollables = new Array<bigint | undefined>(maxPollables).fill(undefined);
    this.pollableGens = new Uint32Array(maxPollables).fill(1);
    for (let i = maxPollables - 1; i >= 0; i -= 1) this.freePollables.push(i);
    this.interfaces = new MutableFlatMapStorage<HalInterfaceEntry[]>(maxInterfaces);
    this.registerInterface("fireball://hal/stdout/0", 1);
    this.registerInterface("fireball://hal/stdin/0", 2);
    this.registerInterface("fireball://hal/clock/monotonic/0", 3);
    this.registerInterface("fireball://hal/clock/realtime/0", 4);
    this.deviceRegistry.push(
      { uri: "fireball://hal/stdout/0", handle: 1, role: "hal_stdout", implemented: true },
      { uri: "fireball://hal/stdin/0", handle: 2, role: "hal_stdout", implemented: true },
      { uri: "fireball://hal/clock/monotonic/0", handle: 3, role: "hal_timer", implemented: true },
      { uri: "fireball://hal/clock/realtime/0", handle: 4, role: "hal_timer", implemented: true },
    );
  }

  /**
   * B-12: Return registered device metadata including documented B-04..B-11 stubs.
   */
  getDeviceRegistry(): readonly HalDeviceInfo[] {
    return [
      ...this.deviceRegistry,
      ...UNIMPLEMENTED_HAL_URIS.map((s) => ({ uri: s.uri, handle: 0, role: s.role, implemented: false })),
    ];
  }

  /**
   * Dispatch structured HAL CMD_* operations (`hal_dispatch.md` §5.2).
   */
  dispatchCommand(cmd: number, handle: number, buffer?: HalBufferSlice, payload?: Uint8Array): Result<bigint, RecoveryStrategy> {
    if (cmd === HAL_CMD_QUERY_CAPS) return ok(SUPPORTED_HAL_CMDS.includes(handle) ? 1n : 0n);
    if (cmd === HAL_CMD_WRITE || cmd === HAL_CMD_READ) {
      return this.dispatchStreamIo(cmd, handle, buffer, payload);
    }
    if (cmd === HAL_CMD_FLUSH) return this.wrapVoid(this.streamFlush(handle));
    if (cmd === HAL_CMD_CLOSE) return this.wrapVoid(this.streamClose(handle));
    return this.dispatchClockOrPoll(cmd, handle);
  }

  private dispatchStreamIo(cmd: number, handle: number, buffer?: HalBufferSlice, payload?: Uint8Array): Result<bigint, RecoveryStrategy> {
    if (!buffer || !payload) return err("ignore");
    return this.wrapNum(cmd === HAL_CMD_WRITE ? this.streamWrite(handle, buffer, payload) : this.streamRead(handle, buffer, payload));
  }

  private dispatchClockOrPoll(cmd: number, handle: number): Result<bigint, RecoveryStrategy> {
    if (cmd === HAL_CMD_CLOCK_NOW) return this.clockGetNow(handle);
    if (cmd === HAL_CMD_CLOCK_SUBSCRIBE) return this.wrapNum(this.clockSubscribe(BigInt(handle >>> 0)));
    if (cmd === HAL_CMD_CLOCK_RES) return this.clockGetResolution(handle);
    if (cmd === HAL_CMD_POLL_CHECK) return this.wrapBool(this.pollCheck(handle));
    if (cmd === HAL_CMD_POLL_WAIT) return this.wrapBool(this.pollWait(handle));
    if (cmd === HAL_CMD_POLL_DROP) return this.wrapVoid(this.pollDrop(handle));
    return err("ignore");
  }

  private wrapNum(r: Result<number, RecoveryStrategy>): Result<bigint, RecoveryStrategy> {
    return r.ok ? ok(BigInt(r.value >>> 0)) : r;
  }

  private wrapBool(r: Result<boolean, RecoveryStrategy>): Result<bigint, RecoveryStrategy> {
    return r.ok ? ok(r.value ? 1n : 0n) : r;
  }

  private wrapVoid(r: Result<void, RecoveryStrategy>): Result<bigint, RecoveryStrategy> {
    return r.ok ? ok(0n) : r;
  }

  /**
   * Register implemented HAL endpoints with IpcRouter.
   */
  registerIpcServices(ipc: IpcRouter, baseChannel = 0): number {
    let registered = 0;
    for (let i = 0; i < this.deviceRegistry.length; i += 1) {
      const dev = this.deviceRegistry[i]!;
      const ch = (baseChannel + i) as ChannelId;
      const st = ipc.registerService(dev.uri, dev.role, ch);
      if (st !== "success") throw new Error("Cannot register HAL route " + dev.uri);
      this.channelHandles[ch] = dev.handle;
      registered += 1;
    }
    return registered;
  }

  private replyHalValue(ipc: IpcRouter, msg: import("../tier1_interface/ipc.ts").IpcMessage, value: bigint): void {
    msg.entries.push({ typeScope: 1, keyId: HAL_KV_RESULT_LO, value: Number(value & 0xffff_ffffn) >>> 0 });
    msg.entries.push({ typeScope: 1, keyId: HAL_KV_RESULT_HI, value: Number((value >> 32n) & 0xffff_ffffn) >>> 0 });
    ipc.replyMessage(msg, 0);
  }

  private flushPendingPollWaits(): void {
    let earliest: bigint | null = null;
    for (let i = this.pendingPollWaits.length - 1; i >= 0; i -= 1) {
      const pw = this.pendingPollWaits[i]!;
      const chk = this.pollCheck(pw.pollHandle);
      if (!chk.ok) {
        this.pendingPollWaits.splice(i, 1);
        pw.ipc.replyMessage(pw.msg, 28);
      } else if (chk.value) {
        this.pendingPollWaits.splice(i, 1);
        this.replyHalValue(pw.ipc, pw.msg, 1n);
      } else if (earliest === null || pw.deadline < earliest) {
        earliest = pw.deadline;
      }
    }
    if (earliest !== null) this.coosKernel?.waitUntil(earliest);
  }

  private executeStreamIpc(cmd: number, devHandle: number, bufHandle: number, offset: number, len: number): Result<bigint, RecoveryStrategy> {
    const idx = bufHandle - 1;
    const buf = idx >= 0 && idx < this.buffers.length ? this.buffers[idx] : undefined;
    const slotIndex = this.slotOwners.indexOf(bufHandle);
    if (!buf || slotIndex < 0 || slotIndex > 15 || offset < 0 || len < 0) return err("ignore");
    const relOffset = offset >= this.bufferSize ? offset - slotIndex * this.bufferSize : offset;
    if (relOffset < 0 || relOffset + len > buf.byteLength) return err("ignore");
    const slice: HalBufferSlice = { handle: bufHandle, offset: slotIndex * this.bufferSize + relOffset, len };
    return this.dispatchStreamIo(cmd, devHandle, slice, buf.subarray(relOffset, relOffset + len));
  }

  private readIpcKv(msg: import("../tier1_interface/ipc.ts").IpcMessage, key: number, fallback: number): number {
    return msg.entries.find(key + 0x100_0000) ?? msg.entries.find(key) ?? fallback;
  }

  private handlePollWaitIpc(ipc: IpcRouter, msg: import("../tier1_interface/ipc.ts").IpcMessage, pollHandle: number): void {
    const slot = this.resolvePollableSlot(pollHandle);
    if (slot === null) { ipc.replyMessage(msg, 28); return; }
    const deadline = this.pollables[slot]!;
    if (process.hrtime.bigint() >= deadline) { this.replyHalValue(ipc, msg, 1n); return; }
    this.pendingPollWaits.push({ ipc, msg, pollHandle, deadline });
    this.coosKernel?.waitUntil(deadline);
  }

  private resolveNonPollIpc(cmd: number, devHandle: number, arg0: number, arg1: number, arg2: number): Result<bigint, RecoveryStrategy> {
    if (cmd === HAL_CMD_CLOCK_SUBSCRIBE) {
      return this.wrapNum(this.clockSubscribe(BigInt(arg0 >>> 0) | (BigInt(arg1 >>> 0) << 32n)));
    }
    if (cmd === HAL_CMD_WRITE || cmd === HAL_CMD_READ) {
      return this.executeStreamIpc(cmd, devHandle, arg0, arg1, arg2);
    }
    const target = cmd === HAL_CMD_CLOCK_NOW || cmd === HAL_CMD_CLOCK_RES ? devHandle : arg0;
    return this.dispatchCommand(cmd, target);
  }

  private handleIpcCommand(ipc: IpcRouter, msg: import("../tier1_interface/ipc.ts").IpcMessage, defaultHandle: number): void {
    const devHandle = (msg.channel !== undefined ? this.channelHandles[msg.channel] : undefined) ?? defaultHandle;
    const cmd = this.readIpcKv(msg, HAL_KV_CMD, -1);
    const arg0 = this.readIpcKv(msg, HAL_KV_ARG0, devHandle);
    const arg1 = this.readIpcKv(msg, HAL_KV_ARG1, 0);
    const arg2 = this.readIpcKv(msg, HAL_KV_ARG2, 0);
    if (cmd === HAL_CMD_POLL_WAIT) {
      this.handlePollWaitIpc(ipc, msg, arg0);
      return;
    }
    const res = this.resolveNonPollIpc(cmd, devHandle, arg0, arg1, arg2);
    if (res.ok) this.replyHalValue(ipc, msg, res.value);
    else ipc.replyMessage(msg, 28);
  }

  /**
   * Register cooperative HAL service tasks on CoosKernel (`hal_dispatch.md` §3).
   */
  registerHalTask(
    coos: CoosKernel,
    name = "hal_task",
    role: SecurityRole = "hal_stdout",
    ipc?: IpcRouter,
    explicitId?: TaskId | FixedTaskSlot,
  ): Result<TaskId, string> {
    this.coosKernel = coos;
    const defaultHandle = role === "hal_timer" ? 3 : 1;
    const step = (): "yield" | "blocked" => {
      if (ipc) {
        this.flushPendingPollWaits();
        const recv = ipc.receiveMessage();
        if (!recv.ok) return this.pendingPollWaits.length > 0 ? "blocked" : "blocked";
        this.handleIpcCommand(ipc, recv.value, defaultHandle);
        if (this.pendingPollWaits.length > 0) return "blocked";
        return ipc.receiveMessage().ok ? "yield" : "blocked";
      }
      const msg = coos.cspSelect<{ cmd: number; handle: number; buffer?: HalBufferSlice; payload?: Uint8Array }>([0]);
      if (msg.payload) {
        this.dispatchCommand(msg.payload.cmd, msg.payload.handle, msg.payload.buffer, msg.payload.payload);
      }
      return "yield";
    };
    const r = coos.registerTask(name, role, step, explicitId);
    if (!r.ok) return err(r.error);
    // Composition arms the receiver once all routes have been registered.
    return ok(r.value);
  }

  bindCoos(coos: CoosKernel | null): void {
    this.coosKernel = coos;
  }

  bindDynamicSpace(space: VmmioSpace | null): void {
    if (!space?.sharesMappings(this.dynamicSpace)) this.dynamicMapped.fill(undefined);
    this.dynamicSpace = space;
  }

  setStdin(data: Uint8Array, eof = true): void {
    this.stdinBuffer = data;
    this.stdinOffset = 0;
    this.stdinEof = eof;
  }

  isStdinEof(): boolean {
    return this.stdinEof && this.stdinOffset >= this.stdinBuffer.byteLength;
  }

  getStdoutText(): string {
    const total = this.stdoutChunks.reduce((acc, c) => acc + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of this.stdoutChunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  }

  registerInterface(uri: string, handle: number): void {
    const key = fnv1a32(uri);
    const bucket = this.interfaces.find(key);
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        if (bucket[i]!.uri === uri) {
          bucket[i] = { uri, handle };
          return;
        }
      }
      if (this.interfaceCount >= this.maxInterfaces) throw new Error("StdioHalResolver interface capacity exceeded");
      bucket.push({ uri, handle });
      this.interfaceCount += 1;
      return;
    }
    if (this.interfaceCount >= this.maxInterfaces || !this.interfaces.insert(key, [{ uri, handle }])) {
      throw new Error("StdioHalResolver interface capacity exceeded");
    }
    this.interfaceCount += 1;
  }

  getInterface(uri: string): Result<number, RecoveryStrategy> {
    const bucket = this.interfaces.find(fnv1a32(uri));
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        if (bucket[i]!.uri === uri) return ok(bucket[i]!.handle);
      }
    }
    return err("ignore");
  }

  mapBuffer(slotIndex: number): Result<HalBufferSlice, RecoveryStrategy> {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex > 15) return err("ignore");
    if (this.slotOwners[slotIndex] !== 0) return err("retry");
    const slot = this.freeBuffers.pop();
    if (slot === undefined) return err("retry");
    const len = this.bufferSize;
    const handle = slot + 1;
    const buf = new Uint8Array(len);
    this.buffers[slot] = buf;
    this.slotOwners[slotIndex] = handle;
    if (this.dynamicSpace) {
      const base = (HAL_DYNAMIC_BASE | (slotIndex << 12)) >>> 0;
      this.dynamicSpace.registerMmio(base, VMMIO_PAGE_SIZE, bufferMmioHandler(buf), { read: true, write: true });
      this.dynamicMapped[slotIndex] = base;
    }
    return ok({ handle, offset: slotIndex * len, len });
  }

  unmapBuffer(handle: number): Result<void, RecoveryStrategy> {
    const idx = handle - 1;
    if (idx < 0 || idx >= this.buffers.length || this.buffers[idx] === undefined) {
      return err("ignore");
    }
    this.buffers[idx] = undefined;
    for (let i = 0; i < this.slotOwners.length; i += 1) {
      if (this.slotOwners[i] !== handle) continue;
      this.slotOwners[i] = 0;
      const base = this.dynamicMapped[i];
      if (base !== undefined) {
        this.dynamicSpace?.unregisterMmio(base, VMMIO_PAGE_SIZE);
        this.dynamicMapped[i] = undefined;
      }
    }
    this.freeBuffers.push(idx);
    return ok(undefined);
  }

  private resolveActiveBuffer(buffer: HalBufferSlice, length: number): { buf: Uint8Array; relOffset: number } | null {
    const idx = buffer.handle - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.buffers.length) return null;
    const buf = this.buffers[idx];
    if (!buf || length < 0 || length > buffer.len) return null;
    const slotIndex = this.bufferSize > 0 ? Math.floor(buffer.offset / this.bufferSize) : -1;
    if (slotIndex < 0 || slotIndex > 15 || this.slotOwners[slotIndex] !== buffer.handle) return null;
    const relOffset = buffer.offset - slotIndex * this.bufferSize;
    if (relOffset < 0 || relOffset + length > buf.byteLength || relOffset + buffer.len > buf.byteLength) return null;
    return { buf, relOffset };
  }

  streamRead(handle: number, buffer: HalBufferSlice, target: Uint8Array): Result<number, RecoveryStrategy> {
    if (handle !== 2 || this.streamClosed[handle]) return err("ignore");
    const fixed = this.resolveActiveBuffer(buffer, target.byteLength);
    if (!fixed) return err("ignore");
    const avail = this.stdinBuffer.byteLength - this.stdinOffset;
    const count = Math.min(avail, target.byteLength);
    if (count > 0) {
      fixed.buf.set(this.stdinBuffer.subarray(this.stdinOffset, this.stdinOffset + count), fixed.relOffset);
      target.set(fixed.buf.subarray(fixed.relOffset, fixed.relOffset + count), 0);
      this.stdinOffset += count;
    }
    return ok(count);
  }

  streamWrite(handle: number, buffer: HalBufferSlice, source: Uint8Array): Result<number, RecoveryStrategy> {
    if (handle !== 1 || this.streamClosed[handle]) return err("ignore");
    const fixed = this.resolveActiveBuffer(buffer, source.byteLength);
    if (!fixed) return err("ignore");
    fixed.buf.set(source, fixed.relOffset);
    this.stdoutChunks.push(fixed.buf.slice(fixed.relOffset, fixed.relOffset + source.byteLength));
    return ok(source.byteLength);
  }

  streamFlush(handle: number): Result<void, RecoveryStrategy> {
    return handle >= 1 && handle <= 2 && !this.streamClosed[handle] ? ok(undefined) : err("ignore");
  }

  streamClose(handle: number): Result<void, RecoveryStrategy> {
    if (handle < 1 || handle >= this.streamClosed.length) return err("ignore");
    this.streamClosed[handle] = true;
    return ok(undefined);
  }

  clockGetNow(handle: number): Result<bigint, RecoveryStrategy> {
    if (handle === 4) return ok(BigInt(Date.now()) * 1_000_000n);
    if (handle === 3) return ok(process.hrtime.bigint());
    return err("ignore");
  }

  clockGetResolution(_handle: number): Result<bigint, RecoveryStrategy> {
    return ok(1n);
  }

  clockSubscribe(nanos: bigint): Result<number, RecoveryStrategy> {
    const slot = this.freePollables.pop();
    if (slot === undefined) return err("ignore");
    this.pollables[slot] = process.hrtime.bigint() + nanos;
    const gen = this.pollableGens[slot]! & 0xffff;
    return ok(((gen << 8) | (slot + 1)) >>> 0);
  }

  private resolvePollableSlot(handle: number): number | null {
    const slot = (handle & 0xff) - 1;
    const gen = (handle >>> 8) & 0xffff;
    if (slot < 0 || slot >= this.pollables.length || gen === 0) return null;
    if (this.pollables[slot] === undefined || (this.pollableGens[slot]! & 0xffff) !== gen) return null;
    return slot;
  }

  pollCheck(handle: number): Result<boolean, RecoveryStrategy> {
    const slot = this.resolvePollableSlot(handle);
    if (slot === null) return err("ignore");
    return ok(process.hrtime.bigint() >= this.pollables[slot]!);
  }

  pollWait(handle: number, maxWaitNs: bigint = DEFAULT_MAX_POLL_WAIT_NS): Result<boolean, RecoveryStrategy> {
    const slot = this.resolvePollableSlot(handle);
    if (slot === null) return err("ignore");
    const deadline = this.pollables[slot]!;
    if (process.hrtime.bigint() >= deadline) return ok(true);
    if (this.coosKernel?.getCurrentTask() && this.coosKernel.waitUntil(deadline)) {
      return ok(false);
    }
    const cap = process.hrtime.bigint() + maxWaitNs;
    const stopAt = deadline < cap ? deadline : cap;
    while (process.hrtime.bigint() < stopAt) {
      // Bounded synchronous wait only when called outside a COOS task.
    }
    return ok(process.hrtime.bigint() >= deadline);
  }

  pollDrop(handle: number): Result<void, RecoveryStrategy> {
    const slot = this.resolvePollableSlot(handle);
    if (slot === null) return err("ignore");
    this.pollables[slot] = undefined;
    const nextGen = (this.pollableGens[slot]! + 1) & 0xffff;
    this.pollableGens[slot] = nextGen === 0 ? 1 : nextGen;
    this.freePollables.push(slot);
    return ok(undefined);
  }
}
