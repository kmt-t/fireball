// Minimal ambient types for Node.js's built-in WebAssembly runtime API
// (avoids pulling unrelated browser DOM globals via lib: ["DOM"]).
declare namespace WebAssembly {
  type ExportValue = Function | Global | Memory | Table;
  type Imports = Record<string, Record<string, Memory | Global | Function | Table | number | bigint>>;

  class RuntimeError extends Error {}
  class CompileError extends Error {}

  class Memory {
    constructor(descriptor: { initial: number; maximum?: number });
    readonly buffer: ArrayBuffer;
    grow(delta: number): number;
  }

  class Global {
    constructor(descriptor: { value: string; mutable?: boolean }, v?: number | bigint);
    value: number | bigint;
  }

  class Table {
    constructor(descriptor: { element: "anyfunc" | "funcref"; initial: number; maximum?: number });
    readonly length: number;
    get(index: number): Function | null;
    set(index: number, value: Function | null): void;
  }

  class Module {
    constructor(bytes: BufferSource);
  }

  class Instance {
    constructor(module: Module, importObject?: Imports);
    readonly exports: Record<string, ExportValue>;
  }
}

type BufferSource = ArrayBufferView | ArrayBuffer;
