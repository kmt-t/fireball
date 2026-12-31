# Fireball アーキテクチャ概要

本書は、Fireball のコンポーネント配置、Tier 分類、責務境界、および依存関係を示す概要図である。個別コンポーネントの状態、アルゴリズム、データ構造、ABI、形式検証、テスト条件は本書に再掲しない。詳細は各コンポーネント設計書を正本とする。

文書階層と配置規則は [`document_structure.md`](docs/architecture/document_structure.md) が定義する。コンポーネントの依存性解決方針は [`dependency_resolution.md`](docs/architecture/dependency_resolution.md) が定義する。キーワードの意味上の定義は正本文書の本文または表に置き、同じセクション内の `definition` コメント 宣言で定義元を識別する。参照側は `traceability` コメント コメントで紐付ける。

部品を分割し、再び接続できる条件は層ベースプログラミングの設計理論（[`sheaf_design.md`](docs/architecture/sheaf_design.md)）で扱う。

## 1. Tier 構成

| Tier | 役割 | 配置・正本 |
| :--- | :--- | :--- |
| **Tier 0** | システムが満たす受入要求を定義する。 | [`requirement_list.md`](docs/requires/requirement_list.md) |
| **Tier 1 Core** | 協調実行、静的設定、基盤コンテナ、およびOS起動・障害診断用のprintk契約を定義する。 | [`tier1_core`](docs/components/tier1_core/) |
| **Tier 1 Interface** | IPC、サービス、メモリ契約を定義する。 | [`tier1_interface`](docs/components/tier1_interface/) |
| **Tier 2 Runtime** | Runtime のライフサイクルとInterpreter実行基盤、ローダ、仮想メモリ、HAL抽象、システムコール、プラグイン接続契約を定義する。 | [`tier2_runtime`](docs/components/tier2_runtime/) |
| **Tier 3 Plugins** | Tier 2 Interpreterへ任意接続するJIT、Debugger、Guest Profilerなどのプラグイン実装を定義する。 | [`tier3_plugins`](docs/components/tier3_plugins/) |
| **Tier 3 Platform** | ゲスト公開WIT、ゲスト側アダプタ、HALとprintkの物理ドライバを定義する。 | [`tier3_platform`](docs/components/tier3_platform/) |

`docs/specs/` は複数Tierから参照する外部規格・ABI・命令カタログを置く。`docs/qa/` は各コンポーネントのテスト仕様と横断検証資料を置く。これらは実行コンポーネントのTierには含めない。

固定構成から配置・結線・容量を導出する責務と実行時の寿命管理の境界は [dependency_resolution.md](docs/architecture/dependency_resolution.md) §1.1 に従う。

## 2. コンポーネント依存図

矢印は「依存元 → 依存先」を表す。Tier 3 は Tier 2 が定義する契約を利用し、Tier 2 は Tier 1 が定義する契約を利用する。上位Tierの契約を下位Tierの具象構造へ逆流させない。

```mermaid
flowchart LR
  subgraph T1C["Tier 1 Core"]
    config["system_config"]
    coos["os_coos"]
    scheduler["os_scheduler"]
    containers["system_containers"]
    printk["printk"]
  end
  subgraph T1I["Tier 1 Interface"]
    ipc["ipc_router"]
    memory_contract["system_memory"]
    service["system_service"]
  end
  subgraph T2["Tier 2 Runtime"]
    vsoc["runtime_vsoc"]
    loader["runtime_loader"]
    vmmio["runtime_vmmio"]
    memory["runtime_memory"]
    syscall["runtime_syscall"]
    hal["hal_dispatch"]
    plugin_contract["runtime_plugin_architecture"]
    observability["runtime_observability"]
    logging["runtime_logging"]
    jit_abi["jit_abi"]
    interpreter["interpreter"]
    annotations["interpreter_annotations"]
    rpn["rpn_expression"]
  end
  subgraph T3P["Tier 3 Plugins"]
    jit_compiler["jit_compiler"]
    jit_runtime["jit_runtime"]
    debugger["debugger"]
    profiler["guest_profiler"]
  end
  subgraph T3H["Tier 3 Platform"]
    wit["interface_wit"]
    driver["platform_driver"]
    libfireball["libfireball"]
  end

  scheduler --> coos
  scheduler --> printk
  scheduler --> config
  coos --> printk
  coos --> config
  coos --> containers
  ipc --> printk
  ipc --> coos
  ipc --> memory_contract
  ipc --> config
  ipc --> containers
  service --> ipc
  service --> coos
  service --> config
  memory_contract --> config
  memory --> memory_contract
  memory --> config
  memory --> containers
  memory --> printk
  memory --> coos
  memory --> ipc
  loader --> containers
  loader --> memory
  loader --> annotations
  loader --> rpn
  loader --> plugin_contract
  rpn --> annotations
  vmmio --> memory
  vmmio --> config
  vmmio --> containers
  vmmio --> hal
  hal --> ipc
  syscall --> hal
  syscall --> vmmio
  syscall --> ipc
  syscall --> coos
  syscall --> containers
  logging --> coos
  logging --> containers
  logging --> printk
  vsoc --> coos
  vsoc --> config
  vsoc --> interpreter
  vsoc --> loader
  vsoc --> vmmio
  vsoc --> memory
  vsoc --> syscall
  vsoc --> hal
  vsoc --> plugin_contract
  vsoc --> observability
  interpreter --> plugin_contract
  interpreter --> observability
  interpreter --> jit_abi
  interpreter --> loader
  interpreter --> vmmio
  interpreter --> syscall
  interpreter --> annotations
  interpreter --> rpn
  jit_runtime --> plugin_contract
  jit_runtime --> observability
  jit_runtime --> jit_compiler
  jit_runtime --> jit_abi
  jit_runtime --> memory
  jit_runtime --> loader
  jit_runtime --> config
  jit_runtime --> vmmio
  jit_runtime --> annotations
  jit_compiler --> annotations
  jit_compiler --> rpn
  jit_compiler --> jit_abi
  jit_compiler --> loader
  jit_compiler --> plugin_contract
  debugger --> plugin_contract
  debugger --> observability
  debugger --> vmmio
  debugger --> coos
  debugger --> config
  debugger --> containers
  profiler --> observability
  profiler --> logging
  profiler --> config
  profiler --> containers
  driver --> hal
  driver --> printk
  driver --> plugin_contract
  driver --> coos
  driver --> ipc
  driver --> vmmio
  driver --> syscall
  driver --> logging
  driver --> config
  driver --> containers
  libfireball --> syscall
  libfireball --> hal
  libfireball --> wit
  libfireball --> vmmio
  libfireball --> printk
```

## 3. コンポーネント一覧

各行のリンク先が、責務と実装詳細の正本である。アーキテクチャ概要では、責務を分類できる最小限の一文だけを記載する。

### Tier 1 Core

| コンポーネント | 責務 | 詳細 |
| :--- | :--- | :--- |
| `os_coos` | 協調実行カーネルとタスク基盤 | [`os_coos.md`](docs/components/tier1_core/os_coos.md) |
| `os_scheduler` | 実行可能タスクのスケジューリング | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) |
| `printk` | COOSやIPCの起動前・障害時にも使える低層診断出力契約 | [`printk.md`](docs/components/tier1_core/printk.md) |
| `system_config` | コンパイル時に確定するシステム設定 | [`system_config.md`](docs/components/tier1_core/system_config.md) |
| `system_containers` | 固定容量コンテナと静的ビュー | [`system_containers.md`](docs/components/tier1_core/system_containers.md) |

### Tier 1 Interface

| コンポーネント | 責務 | 詳細 |
| :--- | :--- | :--- |
| `ipc_router` | URIルーティングとCSPメッセージ配送 | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md) |
| `system_memory` | メモリプールと所有権の抽象契約 | [`system_memory.md`](docs/components/tier1_interface/system_memory.md) |
| `system_service` | システムサービスの公開契約 | [`system_service.md`](docs/components/tier1_interface/system_service.md) |

### Tier 2 Runtime

| コンポーネント | 責務 | 詳細 |
| :--- | :--- | :--- |
| `runtime_vsoc` | ゲスト実行環境のライフサイクルと統合 | [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md) |
| `interpreter` | WASM命令を実行するTier 2 Interpreter基盤 | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| `interpreter_annotations` | Loader/Interpreter/JITが共有する注釈プールレイアウト | [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md) |
| `rpn_expression` | 基本ブロック内演算式のRPN要素符号・評価規則 | [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) |
| `runtime_loader` | WASMモジュールのロードと静的メタデータ構築 | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md) |
| `runtime_vmmio` | ゲストアドレス空間とvMMIOの変換 | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) |
| `runtime_memory` | Runtime用メモリ領域の実装 | [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md) |
| `runtime_syscall` | ゲストからホストへのシステムコール境界 | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) |
| `hal_dispatch` | HAL公開IFとホストデバイス仲介 | [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) |
| `runtime_plugin_architecture` | 実行系・観測系プラグインの接続契約 | [`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md) |
| `runtime_observability` | Runtimeイベントと観測フックの共通契約 | [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md) |
| `runtime_logging` | Runtimeイベントのログ配送 | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md) |
| `jit_abi` | Tier 3 Pluginsへ提供するJIT ABI契約 | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |

### Tier 3 Plugins

| コンポーネント | 責務 | 詳細 |
| :--- | :--- | :--- |
| `jit_compiler` | JITネイティブコードの生成 | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| `jit_runtime` | Interpreterへ任意接続するJITプラグインとして、履歴・JITコード検索・コードキャッシュを管理 | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) |
| `debugger` | ゲスト実行の停止・再開・デバッグ接続 | [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| `guest_profiler` | ゲストのコールグラフと実行時間の観測 | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md) |

### Tier 3 Platform

| コンポーネント | 責務 | 詳細 |
| :--- | :--- | :--- |
| `interface_wit` | ゲストへ公開するWITと型契約 | [`interface_wit.md`](docs/components/tier3_platform/interface_wit.md) |
| `platform_driver` | HALとprintkの物理出力・ホスト評価用WASIバックエンド | [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md) |
| `libfireball` | ゲストへ組み込むWASI／Fireball ABIアダプタ | [`libfireball.md`](docs/components/tier3_platform/libfireball.md) |
