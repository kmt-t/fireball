# Fireball Hypervisor

Fireball is a lightweight WebAssembly (WASM) hypervisor designed for resource-constrained embedded systems. It targets Cortex-M33, RISC-V/32, and Linux platforms, aiming to provide safe virtualization with a minimal footprint using C23 and C++23. Standard dynamic allocation APIs (`malloc`/`new`), exceptions, RTTI, and dynamic STL containers are prohibited; bounded project-managed allocators are used only where the architecture explicitly requires them.

## Concept

Fireball is designed around one idea: make a small WebAssembly runtime predictable enough for constrained embedded systems without giving up useful virtualization and isolation. The project follows a specification-first workflow: requirements, architecture, component contracts, formal models, reference implementations, and tests are kept as a traceable design chain.

The runtime is layered so that policy stays separate from mechanism. A cooperative kernel provides bounded task switching and bufferless CSP rendezvous. Ownership moves explicitly across IPC boundaries, allowing shared data to be transferred without copying while preventing accidental data races. Runtime components execute WASM through a compact interpreter and selectively use Copy-and-Patch JIT code, with protected code and data regions.

The design favors static resolution and bounded resources. Configuration fixes capacities at build time, memory is divided by purpose, and access to guest memory and virtual devices is checked at the boundary. The implementation policy excludes exceptions, RTTI, and unbounded standard containers; the detailed memory and allocator contracts are defined in `docs/`.

The architecture is organized into three tiers:

- **Tier 1**: COOS, low-level diagnostic output (`printk`), IPC, configuration, static containers, memory contracts, and services.
- **Tier 2**: vSoC runtime, loader, interpreter, system calls, logging, vMMIO, HAL dispatch, and runtime execution, observation, and ABI contracts.
- **Tier 3**: JIT compilation/runtime, debugger and guest profiler plugins, guest-facing WIT interfaces, the `libfireball` guest adapter, and physical platform drivers.

## Development Environment and Build

Fireball uses standard CMake and Ninja build systems. C23 and C++23 code (using C++20 coroutine facilities, C++23 concepts, `constexpr`, and `[[clang::musttail]]`) is compiled with **Clang 17+**, with primary targets for Cortex-M33 (ARMv8-M Mainline with MPU; TrustZone optional depending on target MCU), RISC-V/32, and host development environments (x86_64 / Linux).

> [!IMPORTANT]
> **Clang is strictly required**. Fireball's interpreter dispatch and execution engine rely on `[[clang::musttail]]` for zero-stack overhead direct tail calls. GCC and MSVC are not supported.

## Setup

You need Clang, CMake, Ninja, and Python (with `uv` recommended) to build and verify the project.

### 1. Prerequisites

Run `git submodule update --init --recursive` from the repository root before installing dependencies. Full source checks also require `lake` on PATH and the toolchain pinned in [lean-toolchain](experiments/lean4/lean-toolchain).
- **Toolchain & Build**:
  - Clang (17+ mandatory: `clang` / `clang++`)
  - CMake (3.25+)
  - Ninja
- **Node.js `>=24`** (for `tools/spec-integrator` TypeScript CLI; verified on `v26.15.1`):
  Install dependencies with `npm ci --prefix tools/spec-integrator`.
- **Python Runtime & Package Management**:
  - Use CPython 3.13.x (`>=3.13,<3.14` in [pyproject.toml](pyproject.toml), pinned in [.python-version](.python-version) for benchmark profiler tool compatibility) for the repository `.venv`; [`uv`](https://github.com/astral-sh/uv) manages the environment. PyPy is not configured as a supported runtime.
- **Python Dependencies**:
  Install the repository development dependency group from [pyproject.toml](pyproject.toml):
  ```bash
  uv sync
  ```
  The Python root project has no runtime dependencies. `uv sync` selects the development tooling (`pymodelchecking`, `ruff`, `lizard`, etc.) defined in [pyproject.toml](pyproject.toml).

  Key modules include:
  - **Document Verification Engine (`tools/spec-integrator`)**: TypeScript CLI on Node.js (`marked`, `mermaid`, `jsdom`, `yaml`, built-in `node:sqlite` and `fetch`).
  - **TypeScript Reference Simulator (`experiments/tssim`)**: Clean-architecture Node.js/TS simulator with zero runtime dependencies and native `wasm32` JIT execution.
  - **Formal Model Checking**: `pyModelChecking` (run via `experiments/model_checking/runner.py` from `tools/scripts/check-src.sh`).
  - **Testing, Formatting & Complexity**: `ruff` and `lizard`.

### 2. Verification & Quality Gates
Run `tools/scripts/check-doc.sh` for the eight document gates, the evidence matrix, the document dependency sync check and the IPC link checks. Run `tools/scripts/check-src.sh` for lint, complexity, formal verification and the IPC trace comparison. See [tools/README.md](tools/README.md).

```bash
# Document Quality Gates (8 Gates, Cost: 0)
./tools/scripts/check-doc.sh

# Source Code Quality & Verification Check (Cost: 0)
./tools/scripts/check-src.sh -g all
```

For Cloud LLM Semantic Audit (milestone / release gate — explicit user instruction only):
```bash
./tools/scripts/risk.sh --exhaustive --backend cloud_decision
./tools/scripts/llm-judge.sh --exhaustive --backend cloud_decision
```

## How to Build

### 1. Host Environment (x86_64 / Linux / Windows)
```bash
mkdir cmake-build
cd cmake-build
cmake -G Ninja -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ ..
ninja
```

### 2. Embedded Target (ARM Cortex-M33)

The cross-compilation toolchain file and target build procedure are pending. The host build does not validate this target.

### 3. TypeScript Reference Simulator (`experiments/tssim/`)
```bash
# Typecheck and run all unit, architecture, wasm32 JIT, and scenario tests
npm --prefix experiments/tssim run typecheck
npm --prefix experiments/tssim test
```

## Documentation and Development Process

All Fireball development is strictly governed by the specifications in `docs/` and verified by `spec-integrator`. Document links use `{Keyword}` anchors declared at their source sections and referenced through traceability comments.

- **Top-Level Requirements**: `docs/requires/requirement_list.md`
- **Architecture and Document Structure**: `docs/architecture/architecture_overview.md`, `docs/architecture/document_structure.md`
- **Resource Budget**: `docs/architecture/resource_budget_estimation.md`
- **Component Specifications**: `docs/components/` (Tier 1 Core/Interface, Tier 2 Runtime, Tier 3 Plugins/Platform)
- **Physical Specifications**: `docs/specs/` (WASM, WASI, GDB RSP, and JIT stencil catalogs)
- **Integration Test Scenarios**: `docs/qa/integration_test_scenarios.md`
- **Roadmap & Backlog**: `docs/plans/roadmap_phase.md`, `docs/plans/backlog_list.md`
- **Tooling and Validation**: `tools/README.md`

## License

Simplified BSD License - See the [LICENSE](LICENSE) file for details.
