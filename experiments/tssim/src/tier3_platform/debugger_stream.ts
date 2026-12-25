import net from "node:net";

/**
 * Tier 3 Platform stream adapters for DebuggerSink (in-memory, stdio, TCP RSP).
 * B-17: Physical UART / SEGGER RTT transport selection is an unimplemented stub on tssim
 *       (see docs/components/tier3_plugins/debugger.md §5.2); host evaluation uses
 *       InMemoryDebuggerStream, StdioDebuggerStream, or TcpDebuggerStream.
 */
export type DebuggerTransportKind = "memory" | "stdio" | "tcp" | "uart" | "rtt";

export function createDebuggerTransportStub(kind: "uart" | "rtt"): never {
  throw new Error(`B-17 stub: transport '${kind}' is not implemented in tssim (physical target only)`);
}
export interface ByteStreamSink {
  readChunk(): string | null;
  write(data: string): void;
}

export class InMemoryDebuggerStream implements ByteStreamSink {
  private readonly rxQueue: string[] = [];
  readonly txChunks: string[] = [];

  pushInput(chunk: string): void {
    this.rxQueue.push(chunk);
  }

  readChunk(): string | null {
    return this.rxQueue.shift() ?? null;
  }

  write(data: string): void {
    this.txChunks.push(data);
  }

  getOutput(): string {
    return this.txChunks.join("");
  }

  clearOutput(): void {
    this.txChunks.length = 0;
  }
}

export class StdioDebuggerStream implements ByteStreamSink {
  private readonly pending: string[] = [];

  constructor() {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string | Buffer) => {
      this.pending.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
  }

  readChunk(): string | null {
    return this.pending.shift() ?? null;
  }

  write(data: string): void {
    process.stdout.write(data);
  }
}

/**
 * B-21: TCP socket DebuggerSink adapter for remote GDB RSP clients (TEST-DBG-20..24).
 */
export class TcpDebuggerStream implements ByteStreamSink {
  private readonly pending: string[] = [];
  private server: net.Server | null = null;
  private socket: net.Socket | null = null;

  listen(port = 0, host = "127.0.0.1"): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        this.socket = sock;
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string | Buffer) => {
          this.pending.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        });
        sock.on("close", () => {
          if (this.socket === sock) this.socket = null;
        });
      });
      server.once("error", reject);
      server.listen(port, host, () => {
        this.server = server;
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      });
    });
  }

  readChunk(): string | null {
    return this.pending.shift() ?? null;
  }

  write(data: string): void {
    this.socket?.write(data);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.socket?.destroy();
      this.socket = null;
      if (!this.server) {
        resolve();
        return;
      }
      const srv = this.server;
      this.server = null;
      srv.close(() => resolve());
    });
  }
}
