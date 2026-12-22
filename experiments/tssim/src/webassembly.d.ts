// Minimal ambient types for Node.js's built-in WebAssembly runtime API
// (avoids pulling unrelated browser DOM globals via lib: ["DOM"]).
declare namespace WebAssembly {
  type ExportValue = Function | Global | Memory | Table;
  type Imports = Record<string, Record<string, Memory | Global | Function | number | bigint>>;

  class Memory {
    constructor(descriptor: { initial: number; maximum?: number });
    readonly buffer: ArrayBuffer;
    grow(delta: number): number;
  }

  class Global {
    constructor(descriptor: { value: string; mutable?: boolean }, v?: number | bigint);
    value: number | bigint;
  }

  class Table {}

  class Module {
    constructor(bytes: BufferSource);
  }

  class Instance {
    constructor(module: Module, importObject?: Imports);
    readonly exports: Record<string, ExportValue>;
  }
}

type BufferSource = ArrayBufferView | ArrayBuffer;
