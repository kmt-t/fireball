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
  close?(pending?: string): void | Promise<void>;
}

export class InMemoryDebuggerStream implements ByteStreamSink {
  private readonly rxQueue: string[] = [];
  private closed = false;
  readonly txChunks: string[] = [];

  pushInput(chunk: string): void {
    if (!this.closed) this.rxQueue.push(chunk);
  }

  readChunk(): string | null {
    return this.rxQueue.shift() ?? null;
  }

  write(data: string): void {
    if (!this.closed) this.txChunks.push(data);
  }

  close(pending = ""): void {
    try {
      if (pending) this.write(pending);
    } finally {
      this.closed = true;
      this.rxQueue.length = 0;
    }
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
  private readonly receive = (chunk: string | Buffer) => {
    this.pending.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  };

  constructor() {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", this.receive);
  }

  readChunk(): string | null {
    return this.pending.shift() ?? null;
  }

  write(data: string): void {
    process.stdout.write(data);
  }

  close(pending = ""): void {
    process.stdin.off("data", this.receive);
    if (!process.stdin.listenerCount("data")) process.stdin.pause();
    this.pending.length = 0;
    if (pending) this.write(pending);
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
        if (this.socket || this.server !== server) {
          sock.end();
          return;
        }
        this.socket = sock;
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string | Buffer) => {
          if (this.socket === sock) this.pending.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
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

  close(pending = ""): Promise<void> {
    const socket = this.socket;
    const server = this.server;
    this.socket = null;
    this.server = null;
    this.pending.length = 0;
    return new Promise((resolve, reject) => {
      // TEST-DBG-28: stop accepting connections even if the final write fails.
      if (server) server.close(error => error ? reject(error) : resolve());
      if (socket) {
        socket.once("error", reject);
        try {
          socket.end(pending);
        } catch (error) {
          socket.destroy();
          reject(error);
        }
      }
      if (!server) resolve();
    });
  }
}
