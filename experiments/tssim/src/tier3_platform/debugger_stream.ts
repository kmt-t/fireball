/**
 * Tier 3 Platform stream adapters for DebuggerSink (in-memory & stdio, no TCP sockets).
 */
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
