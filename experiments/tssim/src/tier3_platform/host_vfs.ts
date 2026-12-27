import assert from "node:assert/strict";
import {
  WASI_ERRNO_INVAL, WASI_ERRNO_NOTCAPABLE, WASI_RIGHT_FD_READ, WASI_RIGHT_FD_WRITE,
  type FileTransfer, type WasiFile, type WasiFileBackend,
} from "./wasi_file.ts";

const WASI_RIGHT_FD_SEEK = 1n << 2n;
const WASI_RIGHT_FD_TELL = 1n << 5n;
const WASI_ERRNO_NOSPC = 51;

/** Host evaluation only. Guest fd 3 + index names a fixed-size loan. */
export interface WasiFileGrant {
  readonly bytes: Uint8Array;
  readonly access: "read" | "write" | "read-write";
}

class HostFile implements WasiFile {
  readonly rights: bigint;
  private readonly bytes: Uint8Array;
  private position = 0;

  constructor({ bytes, access }: WasiFileGrant) {
    const read = access === "read" || access === "read-write";
    const write = access === "write" || access === "read-write";
    assert.ok(read || write);
    this.bytes = bytes;
    this.rights = WASI_RIGHT_FD_SEEK | WASI_RIGHT_FD_TELL |
      (read ? WASI_RIGHT_FD_READ : 0n) | (write ? WASI_RIGHT_FD_WRITE : 0n);
  }

  tell(): bigint { return BigInt(this.position); }

  seek(offset: bigint, whence: number): bigint | undefined {
    if (whence !== 0 && whence !== 1 && whence !== 2) return undefined;
    const base = whence === 0 ? 0 : whence === 1 ? this.position : this.bytes.length;
    const next = BigInt(base) + offset;
    if (next < 0n || next > BigInt(this.bytes.length)) return undefined;
    this.position = Number(next);
    return next;
  }

  prepare(read: boolean, offset?: bigint): FileTransfer | number {
    if (!(this.rights & (read ? WASI_RIGHT_FD_READ : WASI_RIGHT_FD_WRITE))) return WASI_ERRNO_NOTCAPABLE;
    const bytes = this.bytes;
    if (offset !== undefined && (offset < 0n || offset > BigInt(bytes.length))) return WASI_ERRNO_INVAL;
    let pos = offset === undefined ? this.position : Number(offset);
    return {
      move: chunk => {
        if (chunk.buffer === bytes.buffer) return null;
        const n = Math.min(chunk.length, bytes.length - pos);
        if (read) chunk.set(bytes.subarray(pos, pos + n));
        else bytes.set(chunk.subarray(0, n), pos);
        pos += n;
        return n;
      },
      finish: (requested, transferred) => {
        if (!read && requested > 0 && transferred === 0) return WASI_ERRNO_NOSPC;
        if (offset === undefined) this.position = pos;
        return 0;
      },
    };
  }
}

export function openWasiFiles(grants: readonly WasiFileGrant[]): WasiFileBackend {
  const files: (HostFile | undefined)[] = grants.map(grant => new HostFile(grant));
  return {
    lookup: fd => files[fd - 3],
    close(fd) {
      if (!files[fd - 3]) return false;
      files[fd - 3] = undefined;
      return true;
    },
  };
}
