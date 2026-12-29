import assert from "node:assert/strict";
import type { FixedTaskSlot } from "../tier1_core/config.ts";
import { fnv1a32, MutableFlatMapStorage, RingBuffer } from "../tier1_core/containers.ts";
import type { CoosKernel } from "../tier1_core/coos.ts";
import { err, ok, type ChannelId, type InterruptEvent, type RecoveryStrategy, type Result, type SecurityRole, type TaskId } from "../tier1_core/types.ts";
import type { IpcMessage, IpcRouter, RequestFields } from "../tier1_interface/ipc.ts";
import { IPC_KV_SLOTS } from "../tier1_interface/ipc_kv.ts";
import type { BufferDirection, HalBufferPhase, HalBufferSlice, HalResolver } from "../tier2_runtime/hal.ts";
import { HAL_DYNAMIC_BASE, VMMIO_PAGE_SIZE, type VmmioSpace } from "../tier2_runtime/vmmio.ts";

const HAL_CLOCK_MONOTONIC = 3;
const HAL_CLOCK_REALTIME = 4;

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

const DEFAULT_MAX_POLL_WAIT_NS = 5_000_000n;

interface BufferLoan {
  readonly slot: BufferSlot;
  readonly owner: TaskId;
  readonly direction: BufferDirection;
  readonly update?: (phase: HalBufferPhase) => void;
  phase: HalBufferPhase;
  request?: IpcMessage;
  received: boolean;
}

interface BufferSlot {
  readonly guestBase: number;
  readonly bytes: Uint8Array;
  readonly offset: number;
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
  private readonly slots: BufferSlot[];
  private readonly bufferSize: number;
  #loan?: BufferLoan;
  #handle = 1;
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
  private channelBase?: ChannelId;
  private readonly pendingPollWaits: {
    readonly ipc: IpcRouter;
    readonly msg: IpcMessage;
    readonly pollHandle: number;
    readonly deadline: bigint;
  }[] = [];
  constructor(maxBuffers = 4, bufferSize = 256, maxPollables = 8, maxInterfaces = 8) {
    this.bufferSize = bufferSize;
    this.maxInterfaces = maxInterfaces;
    assert.ok(Number.isInteger(maxBuffers) && maxBuffers >= 1 && maxBuffers <= 255);
    assert.ok(Number.isInteger(bufferSize) && bufferSize >= 1 && bufferSize <= VMMIO_PAGE_SIZE);
    this.slots = Array.from({ length: maxBuffers }, (_, i) => ({
      guestBase: HAL_DYNAMIC_BASE + i * VMMIO_PAGE_SIZE,
      bytes: new Uint8Array(bufferSize),
      offset: i * bufferSize,
    }));
    this.pollables = new Array<bigint | undefined>(maxPollables).fill(undefined);
    this.pollableGens = new Uint32Array(maxPollables).fill(1);
    for (let i = maxPollables - 1; i >= 0; i -= 1) this.freePollables.push(i);
    this.interfaces = new MutableFlatMapStorage<HalInterfaceEntry[]>(maxInterfaces);
    this.registerInterface("fireball://hal/stdout/0", 1);
    this.registerInterface("fireball://hal/stdin/0", 2);
    this.registerInterface("fireball://hal/clock/monotonic/0", HAL_CLOCK_MONOTONIC);
    this.registerInterface("fireball://hal/clock/realtime/0", HAL_CLOCK_REALTIME);
    this.deviceRegistry.push(
      { uri: "fireball://hal/stdout/0", handle: 1, role: "hal_stdout", implemented: true },
      { uri: "fireball://hal/stdin/0", handle: 2, role: "hal_stdout", implemented: true },
      { uri: "fireball://hal/clock/monotonic/0", handle: HAL_CLOCK_MONOTONIC, role: "hal_timer", implemented: true },
      { uri: "fireball://hal/clock/realtime/0", handle: HAL_CLOCK_REALTIME, role: "hal_timer", implemented: true },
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
      const st = ipc.registerService(dev.uri, dev.role, ch, (msg, entries) =>
        this.beginStreamIpc(dev.handle, msg, entries));
      if (st !== "success") throw new Error("Cannot register HAL route " + dev.uri);
      registered += 1;
    }
    this.channelBase = baseChannel;
    return registered;
  }

  private replyHalValue(ipc: IpcRouter, msg: IpcMessage, value: bigint): void {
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

  private ipcSlice(handle: number, offset: number, len: number): HalBufferSlice {
    const start = this.#loan?.slot.offset ?? 0;
    return { handle, offset: offset < this.bufferSize ? start + offset : offset, len };
  }

  private beginStreamIpc(device: number, msg: IpcMessage, entries: RequestFields): ((ok: boolean) => void) | undefined {
    const cmd = this.readIpcKv(entries, HAL_KV_CMD, -1);
    if (cmd !== HAL_CMD_WRITE && cmd !== HAL_CMD_READ) return;
    // A transfer must be able to return both result words before touching the slot.
    if (entries.length > IPC_KV_SLOTS - 2 ||
        entries.find(0x100_0000 + HAL_KV_RESULT_LO) !== undefined ||
        entries.find(0x100_0000 + HAL_KV_RESULT_HI) !== undefined) return;
    const handle = this.readIpcKv(entries, HAL_KV_ARG0, 0);
    const offset = this.readIpcKv(entries, HAL_KV_ARG1, 0);
    const len = this.readIpcKv(entries, HAL_KV_ARG2, 0);
    const buffer = this.ipcSlice(handle, offset, len);
    const loan = this.checkStream(cmd, device, buffer, buffer.len, msg.senderId);
    if (!loan) return;
    loan.received = false;
    loan.request = msg;
    this.setPhase(loan, "busy");
    return success => {
      if (this.#loan !== loan || loan.request !== msg) return;
      loan.request = undefined;
      this.finishStream(loan, success && loan.received);
    };
  }

  private executeStreamIpc(msg: IpcMessage, cmd: number, devHandle: number, handle: number, offset: number, len: number): Result<bigint, RecoveryStrategy> {
    const loan = this.#loan;
    if (!loan || loan.request !== msg) return err("ignore");
    const buffer = this.ipcSlice(handle, offset, len);
    if (!this.checkStream(cmd, devHandle, buffer, len, msg.senderId, msg)) return err("ignore");
    const count = this.transfer(loan, buffer, len);
    loan.received = count > 0;
    return ok(BigInt(count));
  }

  private readIpcKv(entries: RequestFields, key: number, fallback: number): number {
    return entries.find(key + 0x100_0000) ?? entries.find(key) ?? fallback;
  }

  private handlePollWaitIpc(ipc: IpcRouter, msg: IpcMessage, pollHandle: number): void {
    const slot = this.resolvePollableSlot(pollHandle);
    if (slot === null) { ipc.replyMessage(msg, 28); return; }
    const deadline = this.pollables[slot]!;
    if (process.hrtime.bigint() >= deadline) { this.replyHalValue(ipc, msg, 1n); return; }
    this.pendingPollWaits.push({ ipc, msg, pollHandle, deadline });
    this.coosKernel?.waitUntil(deadline);
  }

  private resolveNonPollIpc(msg: IpcMessage, cmd: number, devHandle: number, arg0: number, arg1: number, arg2: number): Result<bigint, RecoveryStrategy> {
    if (cmd === HAL_CMD_CLOCK_SUBSCRIBE) {
      return this.wrapNum(this.clockSubscribe(BigInt(arg0 >>> 0) | (BigInt(arg1 >>> 0) << 32n)));
    }
    if (cmd === HAL_CMD_WRITE || cmd === HAL_CMD_READ) {
      return this.executeStreamIpc(msg, cmd, devHandle, arg0, arg1, arg2);
    }
    const target = cmd === HAL_CMD_CLOCK_NOW || cmd === HAL_CMD_CLOCK_RES ? devHandle : arg0;
    return this.dispatchCommand(cmd, target);
  }

  private handleIpcCommand(ipc: IpcRouter, msg: IpcMessage): void {
    const device = msg.channel === undefined || this.channelBase === undefined
      ? undefined : this.deviceRegistry[msg.channel - this.channelBase];
    if (!device) {
      ipc.replyMessage(msg, 28);
      return;
    }
    const devHandle = device.handle;
    const entries = msg.entries;
    const cmd = this.readIpcKv(entries, HAL_KV_CMD, -1);
    const arg0 = this.readIpcKv(entries, HAL_KV_ARG0, devHandle);
    const arg1 = this.readIpcKv(entries, HAL_KV_ARG1, 0);
    const arg2 = this.readIpcKv(entries, HAL_KV_ARG2, 0);
    if (cmd === HAL_CMD_POLL_WAIT) {
      this.handlePollWaitIpc(ipc, msg, arg0);
      return;
    }
    const res = this.resolveNonPollIpc(msg, cmd, devHandle, arg0, arg1, arg2);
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
    const endpoints = this.deviceRegistry.filter(dev => dev.role === role).map(dev => dev.uri);
    const step = (): "yield" | "blocked" => {
      if (ipc) {
        this.flushPendingPollWaits();
        // A second endpoint may already have a sender. Never discard its request
        // when rearming the receiver after a synchronous reply.
        while (!this.pendingPollWaits.length) {
          const recv = ipc.receiveMessage();
          if (!recv.ok) break;
          this.handleIpcCommand(ipc, recv.value);
        }
        return "blocked";
      }
      const msg = coos.cspSelect<{ cmd: number; handle: number; buffer?: HalBufferSlice; payload?: Uint8Array }>([0]);
      if (msg.payload) {
        this.dispatchCommand(msg.payload.cmd, msg.payload.handle, msg.payload.buffer, msg.payload.payload);
      }
      return "yield";
    };
    const r = coos.registerTask(name, role, step, explicitId, endpoints);
    if (!r.ok) return err(r.error);
    this.coosKernel = coos;
    // Composition arms the receiver once all routes have been registered.
    return ok(r.value);
  }

  // The simulator models hardware masking by detaching the source. A signal
  // already inside the ISR retains its destination until the last return.
  private activeIsrs = 0;
  private afterIsrs?: () => void;

  raiseInterrupt(event: InterruptEvent): boolean {
    const receiver = this.coosKernel;
    if (!receiver) return false;
    this.activeIsrs++;
    try {
      return receiver.notifyInterrupt(event);
    } finally {
      if (--this.activeIsrs === 0 && this.afterIsrs) {
        const finish = this.afterIsrs;
        this.afterIsrs = undefined;
        finish();
      }
    }
  }

  quiesceInterrupts(finish: () => void): void {
    this.bindCoos(null);
    if (this.activeIsrs === 0) finish();
    else this.afterIsrs = finish;
  }

  bindCoos(coos: CoosKernel | null): void {
    this.coosKernel = coos;
  }

  bindDynamicSpace(space: VmmioSpace | null): void {
    if (this.dynamicSpace !== space && !this.dynamicSpace?.sharesMappings(space)) {
      this.endLoan();
    }
    this.dynamicSpace = space;
  }

  reclaimTaskBuffers(task: TaskId): void {
    if (this.#loan?.owner === task) this.endLoan();
  }

  private currentTask(): TaskId | undefined {
    return this.coosKernel?.getCurrentTask()?.id;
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

  mapBuffer(slotIndex: number, direction: BufferDirection): Result<HalBufferSlice, RecoveryStrategy> {
    const owner = this.currentTask();
    assert.ok(owner, "HAL buffer loan requires a running COOS task");
    const slot = this.slots[slotIndex];
    if (!Number.isInteger(slotIndex) || !slot || (direction !== "tx" && direction !== "rx")) return err("ignore");
    if (this.#loan) return err("retry");
    const update = this.dynamicSpace?.mapHalBuffer(slot.guestBase, slot.bytes, () => this.currentTask() ?? null, direction);
    assert.ok(update !== false, "Configured HAL mapping invariant failed");
    this.#loan = { owner, slot, direction, update, phase: direction === "tx" ? "preparing" : "empty", received: false };
    return ok({ handle: this.#handle, offset: slot.offset, len: this.bufferSize });
  }

  private setPhase(loan: BufferLoan, phase: HalBufferPhase): void {
    assert.equal(loan, this.#loan);
    loan.update?.(phase);
    loan.phase = phase;
  }

  private finishStream(loan: BufferLoan, received: boolean): void {
    assert.equal(loan.phase, "busy");
    this.setPhase(loan, loan.direction === "tx" ? "preparing" : received ? "readable" : "empty");
  }

  private endLoan(): void {
    const loan = this.#loan;
    if (!loan) return;
    if (this.dynamicSpace) assert.ok(this.dynamicSpace.unmapHalBuffer(loan.owner));
    this.#loan = undefined;
    this.#handle = ((this.#handle + 1) >>> 0) || 1;
    loan.slot.bytes.fill(0);
  }

  unmapBuffer(handle: number): Result<void, RecoveryStrategy> {
    const loan = this.#loan;
    if (!loan || this.#handle !== handle || loan.owner !== this.currentTask()) return err("ignore");
    if (loan.phase === "busy") return err("retry");
    this.endLoan();
    return ok(undefined);
  }

  private checkStream(cmd: number, device: number, buffer: HalBufferSlice, length: number,
                      sender: TaskId | undefined, request?: IpcMessage): BufferLoan | null {
    const loan = this.#loan;
    if (!loan || this.#handle !== buffer.handle || loan.owner !== sender) return null;
    if (loan.request !== request || (loan.phase === "busy") !== !!request) return null;
    const tx = loan.direction === "tx";
    if (cmd !== (tx ? HAL_CMD_WRITE : HAL_CMD_READ) || device !== (tx ? 1 : 2) || this.streamClosed[device]) return null;
    return this.validSlice(buffer, length, loan.slot) ? loan : null;
  }

  private validSlice(buffer: HalBufferSlice, length: number, slot: BufferSlot): boolean {
    const start = buffer.offset - slot.offset;
    return Number.isSafeInteger(start) && Number.isSafeInteger(buffer.len) && length >= 0 &&
      length <= buffer.len && start >= 0 && start + buffer.len <= this.bufferSize;
  }

  streamRead(handle: number, buffer: HalBufferSlice, target: Uint8Array): Result<number, RecoveryStrategy> {
    const loan = this.checkStream(HAL_CMD_READ, handle, buffer, target.byteLength, this.currentTask());
    return loan ? this.streamIo(loan, buffer, target) : err("ignore");
  }

  streamWrite(handle: number, buffer: HalBufferSlice, source: Uint8Array): Result<number, RecoveryStrategy> {
    const loan = this.checkStream(HAL_CMD_WRITE, handle, buffer, source.byteLength, this.currentTask());
    return loan ? this.streamIo(loan, buffer, source) : err("ignore");
  }

  // Preview 1 may use several chunks under one loan. Only the runtime prepares
  // TX, and only the driver writes RX. IPC already uses the mapped bytes.
  private streamIo(loan: BufferLoan, buffer: HalBufferSlice, payload: Uint8Array): Result<number, RecoveryStrategy> {
    const offset = buffer.offset - loan.slot.offset;
    if (loan.direction === "tx") loan.slot.bytes.set(payload, offset);
    this.setPhase(loan, "busy");
    let count = 0;
    try {
      count = this.transfer(loan, buffer, payload.byteLength);
    } finally {
      this.finishStream(loan, count > 0);
    }
    if (loan.direction === "rx" && count) {
      Uint8Array.prototype.set.call(payload, loan.slot.bytes.subarray(offset, offset + count));
    }
    return ok(count);
  }

  private transfer(loan: BufferLoan, buffer: HalBufferSlice, length: number): number {
    const { bytes, offset } = loan.slot;
    const start = buffer.offset - offset;
    if (loan.direction === "tx") {
      this.stdoutChunks.push(bytes.slice(start, start + length));
      return length;
    }
    const count = Math.min(this.stdinBuffer.byteLength - this.stdinOffset, length);
    bytes.set(this.stdinBuffer.subarray(this.stdinOffset, this.stdinOffset + count), start);
    this.stdinOffset += count;
    return count;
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
    if (handle === HAL_CLOCK_REALTIME) return ok(BigInt(Date.now()) * 1_000_000n);
    if (handle === HAL_CLOCK_MONOTONIC) return ok(process.hrtime.bigint());
    return err("ignore");
  }

  clockGetResolution(handle: number): Result<bigint, RecoveryStrategy> {
    if (handle === HAL_CLOCK_REALTIME) return ok(1_000_000n); // Date.now() ticks in ms.
    if (handle === HAL_CLOCK_MONOTONIC) return ok(1n);
    return err("ignore");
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
