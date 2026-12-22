import { err, ok, type RecoveryStrategy, type Result } from "../tier1_core/types.ts";
import type { HalBufferSlice, HalResolver } from "../tier2_runtime/hal.ts";

/**
 * Tier 3 Platform in-memory/stdio HalResolver implementing fireball_hal_contract.wit.
 */
export class StdioHalResolver implements HalResolver {
  private readonly stdoutChunks: Uint8Array[] = [];
  private stdinBuffer: Uint8Array = new Uint8Array(0);
  private stdinOffset = 0;
  private readonly buffers = new Map<number, Uint8Array>();
  private readonly pollables = new Map<number, bigint>();
  private nextBufferHandle = 1;
  private nextPollHandle = 1;
  private readonly interfaces = new Map<string, number>([
    ["hal://stdio/stdout", 1],
    ["hal://stdio/stdin", 2],
    ["hal://clock/monotonic", 3],
  ]);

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
    this.interfaces.set(uri, handle);
  }

  getInterface(uri: string): Result<number, RecoveryStrategy> {
    const h = this.interfaces.get(uri);
    return h === undefined ? err("ignore") : ok(h);
  }

  mapBuffer(slotIndex: number): Result<HalBufferSlice, RecoveryStrategy> {
    if (slotIndex > 15) return err("ignore");
    const handle = this.nextBufferHandle;
    this.nextBufferHandle += 1;
    const len = 1024;
    this.buffers.set(handle, new Uint8Array(len));
    return ok({ handle, offset: slotIndex * len, len });
  }

  unmapBuffer(handle: number): Result<void, RecoveryStrategy> {
    return this.buffers.delete(handle) ? ok(undefined) : err("ignore");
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
    const handle = this.nextPollHandle;
    this.nextPollHandle += 1;
    this.pollables.set(handle, process.hrtime.bigint() + nanos);
    return ok(handle);
  }

  pollCheck(handle: number): Result<boolean, RecoveryStrategy> {
    const deadline = this.pollables.get(handle);
    if (deadline === undefined) return err("ignore");
    return ok(process.hrtime.bigint() >= deadline);
  }

  pollWait(handle: number): Result<boolean, RecoveryStrategy> {
    return this.pollCheck(handle);
  }

  pollDrop(handle: number): Result<void, RecoveryStrategy> {
    return this.pollables.delete(handle) ? ok(undefined) : err("ignore");
  }
}
