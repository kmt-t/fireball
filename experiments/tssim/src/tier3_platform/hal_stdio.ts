import { fnv1a32, MutableFlatMapStorage } from "../tier1_core/containers.ts";
import { err, ok, type RecoveryStrategy, type Result } from "../tier1_core/types.ts";
import type { HalBufferSlice, HalResolver } from "../tier2_runtime/hal.ts";

interface HalInterfaceEntry {
  readonly uri: string;
  readonly handle: number;
}

/**
 * Tier 3 Platform in-memory/stdio HalResolver implementing fireball_hal_contract.wit
 * with fixed-capacity slot tables (zero Map/Set).
 */
export class StdioHalResolver implements HalResolver {
  private readonly stdoutChunks: Uint8Array[] = [];
  private stdinBuffer: Uint8Array = new Uint8Array(0);
  private stdinOffset = 0;
  private readonly buffers: (Uint8Array | undefined)[];
  private readonly bufferSize: number;
  private readonly freeBuffers: number[] = [];
  private readonly pollables: (bigint | undefined)[];
  private readonly freePollables: number[] = [];
  private readonly interfaces: MutableFlatMapStorage<HalInterfaceEntry[]>;
  private readonly maxInterfaces: number;
  private interfaceCount = 0;

  constructor(maxBuffers = 4, bufferSize = 256, maxPollables = 8, maxInterfaces = 8) {
    this.bufferSize = bufferSize;
    this.maxInterfaces = maxInterfaces;
    this.buffers = new Array<Uint8Array | undefined>(maxBuffers).fill(undefined);
    for (let i = maxBuffers - 1; i >= 0; i -= 1) this.freeBuffers.push(i);
    this.pollables = new Array<bigint | undefined>(maxPollables).fill(undefined);
    for (let i = maxPollables - 1; i >= 0; i -= 1) this.freePollables.push(i);
    this.interfaces = new MutableFlatMapStorage<HalInterfaceEntry[]>(maxInterfaces);
    this.registerInterface("hal://stdio/stdout", 1);
    this.registerInterface("hal://stdio/stdin", 2);
    this.registerInterface("hal://clock/monotonic", 3);
  }

  setStdin(data: Uint8Array): void {
    this.stdinBuffer = data;
    this.stdinOffset = 0;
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
    if (slotIndex > 15) return err("ignore");
    const slot = this.freeBuffers.pop();
    if (slot === undefined) return err("ignore");
    const len = this.bufferSize;
    this.buffers[slot] = new Uint8Array(len);
    return ok({ handle: slot + 1, offset: slotIndex * len, len });
  }

  unmapBuffer(handle: number): Result<void, RecoveryStrategy> {
    const idx = handle - 1;
    if (idx < 0 || idx >= this.buffers.length || this.buffers[idx] === undefined) {
      return err("ignore");
    }
    this.buffers[idx] = undefined;
    this.freeBuffers.push(idx);
    return ok(undefined);
  }

  streamRead(handle: number, _buffer: HalBufferSlice, target: Uint8Array): Result<number, RecoveryStrategy> {
    if (handle !== 2) return err("ignore");
    const avail = this.stdinBuffer.byteLength - this.stdinOffset;
    const count = Math.min(avail, target.byteLength);
    if (count > 0) {
      target.set(this.stdinBuffer.subarray(this.stdinOffset, this.stdinOffset + count), 0);
      this.stdinOffset += count;
    }
    return ok(count);
  }

  streamWrite(handle: number, _buffer: HalBufferSlice, source: Uint8Array): Result<number, RecoveryStrategy> {
    if (handle !== 1) return err("ignore");
    this.stdoutChunks.push(source.slice());
    return ok(source.byteLength);
  }

  streamFlush(_handle: number): Result<void, RecoveryStrategy> {
    return ok(undefined);
  }

  streamClose(_handle: number): Result<void, RecoveryStrategy> {
    return ok(undefined);
  }

  clockGetNow(_handle: number): Result<bigint, RecoveryStrategy> {
    return ok(process.hrtime.bigint());
  }

  clockGetResolution(_handle: number): Result<bigint, RecoveryStrategy> {
    return ok(1n);
  }

  clockSubscribe(nanos: bigint): Result<number, RecoveryStrategy> {
    const slot = this.freePollables.pop();
    if (slot === undefined) return err("ignore");
    this.pollables[slot] = process.hrtime.bigint() + nanos;
    return ok(slot + 1);
  }

  pollCheck(handle: number): Result<boolean, RecoveryStrategy> {
    const idx = handle - 1;
    const deadline = idx >= 0 && idx < this.pollables.length ? this.pollables[idx] : undefined;
    if (deadline === undefined) return err("ignore");
    return ok(process.hrtime.bigint() >= deadline);
  }

  pollWait(handle: number): Result<boolean, RecoveryStrategy> {
    return this.pollCheck(handle);
  }

  pollDrop(handle: number): Result<void, RecoveryStrategy> {
    const idx = handle - 1;
    if (idx < 0 || idx >= this.pollables.length || this.pollables[idx] === undefined) {
      return err("ignore");
    }
    this.pollables[idx] = undefined;
    this.freePollables.push(idx);
    return ok(undefined);
  }
}
