/** Optional synchronous driver boundary. No guest addresses or fd allocation API. */
export const WASI_RIGHT_FD_READ = 1n << 1n;
export const WASI_RIGHT_FD_WRITE = 1n << 6n;
export const WASI_ERRNO_NOTCAPABLE = 76;
export const WASI_ERRNO_INVAL = 28;

export interface FileTransfer {
  /** Called only after the complete iovec table passes validation. */
  readonly move: (chunk: Uint8Array) => number | null;
  /** Return an errno. An error is allowed only before any bytes move. */
  readonly finish: (requested: number, transferred: number) => number;
}

export interface WasiFile {
  readonly rights: bigint;
  tell(): bigint;
  seek(offset: bigint, whence: number): bigint | undefined;
  prepare(read: boolean, offset?: bigint): FileTransfer | number;
}

export interface WasiFileBackend {
  lookup(fd: number): WasiFile | undefined;
  close(fd: number): boolean;
}
