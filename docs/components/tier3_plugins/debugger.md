# Debugger プラグイン設計書 {VERIFY_LLM}
<!-- evidence:
     implementation: experiments/tssim/src/tier3_plugins/debugger.ts
     test: docs/qa/tier3_plugins/debugger_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {MemoryIsolation} {Debug_Standard_Env} {RSP_Transport_Selectable} -->
デバッガと GDB Server は、COOS 上の**独立した協調タスク（`gdbserver_task`）**として常駐する。これにより VSCode 等の外部ツールからデバッグできる。実行制御は GDB Remote Serial Protocol（RSP）に基づき、非同期かつ協調的に行う。標準環境として VSCode、UART、J-Link をサポートする。

RSP パケットの送受信待ちでは、COOS スケジューラへ `yield` する。ゲストタスクや HAL タスクの実行を阻害しない。デバッグ実行のランタイム構成は、起動時にインタープリタとデバッガへ固定する（`{DebuggerInterpreterComposition}`）。 <!-- definition: {DebuggerInterpreterComposition} --> アタッチ中は常にインタープリタだけを実行し、デバッガは JIT キャッシュを管理しない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 3 (プラグイン・リーフコンポーネント: Plugin Leaf Component)** に属し、Tier 2（[`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md)）が定める `ExecutionPlugin` フック・`ExecutionControl` ポート・`DebuggerSink` コンセプトを通じて、デバッグ状態制御、ブレークポイント管理、および COOS 協調タスクとして稼働する GDB RSP 通信・コマンドディスパッチを担当する（`{RSPMinimalSet}`）。 <!-- definition: {RSPMinimalSet} --> 具象的なプロトコル仕様は [gdb_rsp_protocol.md](docs/specs/gdb_rsp_protocol.md) を正本とする。

## 3. 静的モデル

### 3.1 データ構造
- **`GDBServerTask` / `Debugger`**: COOS 協調タスクとして動作し、GDB RSP プロトコル制御ロジック、デバッグ状態、およびブレークポイント管理をカプセル化した主要クラス。
- **`RspParser` / `RspSerializer`**: GDB RSP コマンドの構文解析（例: `g`, `m addr,len`, `Z0,addr,kind`）およびレスポンスペイロードの生成を行うクラス。
- **`debug_config`**: 最大ブレークポイント数やポート番号などの不変の設定。

### 3.2 内部ブロック図
```mermaid
graph TD
    subgraph COOS_Layer
        Sched[COOS Scheduler]
        GdbTask[GDBServer Task]
        HalTask[HAL Task]
        GuestTask[Guest Runtime Task]
    end

    subgraph Debugger_Core
        Engine[Debugger]
        RspParser[GDB Command Parser / Response Serializer]
    end

    subgraph Ports_And_External
        EC["ExecutionControl Port (execution_context / vMMIO)"]
        Sink["DebuggerSink Concept (Platform Stream)"]
    end

    Sched -- dispatches --> GdbTask
    Sched -- dispatches --> HalTask
    Sched -- dispatches --> GuestTask
    GdbTask -- drives --> Engine
    Engine -- uses --> RspParser
    Engine -- reads/writes RSP bytes --> Sink
    Engine -- inspects/steps via --> EC
    Engine -- manages --> BP[breakpoint flat_set_view]
```

### 3.3 主要なクラス・構造体・配列・定数

#### デバッガ（Debugger）クラス
<!-- traceability: {FlatViewNarrowing} {META_NoStdVector} -->
依存ポート（`ExecutionControl`、`DebuggerSink` コンセプト）と内部状態（ブレークポイント、現在状態）をカプセル化する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 実行制御ポート | 操作対象の停止状態・`execution_context`・vMMIO 空間・単歩再開を提供するポート参照。 | コンセプト参照 | `ExecutionControl` (非所有) |
| デバッガSink | RSPバイト列の送受信を担う、注入された物理ストリームポート参照。 | コンセプト参照 | `DebuggerSink` (非所有) |
| デバッグ状態 | デバッガの現在の動作モード（実行中、中断中など）。 | 列挙型 | `debug_state` |
| ブレークポイントリスト | 設定されているブレークポイントのアドレス一覧。昇順ソート済みの固定長配列（`FB_CONF_DEBUG_MAX_BREAKPOINTS` 件）として保持し、実行時の判定は `fireball::flat_set_view<address>` の `contains()` で行う。 | 固定長配列 + 集合ビュー | `FlatViewNarrowing` |
| RSPパケットバッファ | フレーミングされた 1 パケットの ASCII ペイロード | 固定長配列 | `FB_CONF_DEBUG_PACKET_SIZE` |
| `last_stop_reason` | 直近の停止要因。 | ID値 | 信号番号等 |

#### 仮想レジスタセット（virtual_register_set）
<!-- traceability: {WasmCodeSectionPC} {MultiModule_Support} -->
GDB等の外部クライアントに提示する WASM 仮想レジスタ番号マッピング（`0: pc`, `1: sp`, `2: fp`, `3: tos`, `4..19: local0..15`）は [`gdb_rsp_protocol.md`](docs/specs/gdb_rsp_protocol.md) を正本とする。

PCレジスタと`Z0`/`z0`アドレスは、現在のWASMモジュールのCode section payload相対オフセットである。命令位置は命令先頭バイトで表す。Code section payload内の関数数、body size、locals宣言を含み、Code sectionより前のファイル位置は含めない。

モジュール間呼出しでは [interpreter.md](docs/components/tier2_runtime/interpreter.md) の再開手順と同じ呼出し列をたどり、レジスタ操作と `debug_stop` のモジュール、関数、PC を決める。トラップ時は確定済みの障害情報を優先する。入口側のブレークポイントは §4.2 の規則で扱う。

[DebugRegisters.lean](experiments/lean4/Fireball/Tier3/Integration/DebugRegisters.lean) の `DebugControl.registers_at_resume` はレジスタの参照先と中断した最深のフレームの一致を、`DebugControl.register_write_preserves_callers` は検査済みの書込みによる更新がそのフレームだけに限られることを示す。[debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-34 で RSP 応答と停止イベントを照合する。

## 4. 動的モデル

### 4.1 アルゴリズム

1. **コマンド取得とチェックサム照合 ({RSPChecksumVerify})**:
   - GDBServerが注入されたRaw Sinkから完全な`$`〜`#`フレームを組み立て、Debugger側RSP parserでチェックサムを検証する。一致時だけACK (`+`)を返してコマンドを実行し、不一致時はNAK (`-`)を返して破棄する。
   **設計理由と不変条件**: GDB RSP はシリアル通信等の低信頼通信路での利用を想定しているため、パケット末尾の 2 桁の 16 進チェックサムを厳格に照合する。破損した書込みコマンドを解釈すると、意図しないアドレスやレジスタ値で対象状態を変更するおそれがある。万一チェックサムが不一致であった場合は一切のコマンド解釈・実行を行わず、直ちに NAK（`-`）を返信してホスト側の GDB クライアントへ再送を要求する。
2. **コマンドディスパッチとゲストメモリ書き換え (`MemoryBoundaryCheck`)**:
   - 取得したコマンド（`?`, `g/G`, `m/M`, `c`, `s`, `Z0/z0` 等）の GDB コマンド構文を解析し、ディスパッチする。
   **設計理由と不変条件**: メモリ書き込みコマンド（`M` パケット）は、境界検査に成功した場合だけゲストリニアメモリを更新する。デバッガはJITキャッシュを保持せず、キャッシュの無効化や世代管理を担当しない。
3. **デバッグ構成でのインタープリタ専用実行 ({DebuggerInterpreterComposition})**:
   - デバッグ実行は `Interpreter + Debugger` の静的構成で生成し、JIT実行器を構成しない。アタッチ中の `step` と `continue` は同じインタープリタの命令意味論を通り、デバッグ専用ハンドラテーブルへの切替は行わない。
   **設計理由と不変条件**: JITをアタッチ時に停止・再開する動的モード切替を実行経路へ持ち込まず、デバッグ時の命令境界、ブレークポイント、および停止状態をインタープリタの境界で一貫して観測する。通常のJIT実行構成はデバッガを含まないため、通常実行のホットパスにもデバッグ分岐を追加しない。
4. **ステップ実行**:
   - インタープリタを「1命令実行」モードで呼び出し、実行後に `Stopped` 状態へ遷移して停止理由（SIGTRAP）を通知。
5. **応答の協調送信**:
   - GDBServer は ACK と RSP 応答を同じ送信キューへ順に追加する。
   - 通信層へ書き込む前に応答をキューに入れ、受理が確認できた分だけ取り除く。初回の書込みが例外で終わった場合も、終了処理はキューに残ったバイト列を再送し、進まなければ切断処理に渡す。
   - ノンブロッキング送信が一部だけ進んだ場合、未送信の末尾を保持して次の協調実行へ持ち越す。部分送信を完了扱いにすると応答の末尾を失うため、1回の協調実行で送信が完了するとは仮定しない。
   - ゲストが完走した後も、ACK と終了応答に未送信分がある間はデバッガタスクを維持する。新しいコマンドを読まず、送信が進まない場合も `yield` する。全バイトを通信層に渡した時点でタスクを終了する。途中でランタイムが終了する場合は §4.2 の切断処理に引き継ぐ。
   - 受信側は複数回の `recv` をまたいで完全な `$...#xx` フレームを組み立てる。TS の `poll` はコマンドを受け付けられるとき、受信済みの先頭フレームを追加の読取りに先立って処理する。1 回に取り出すのは最大 1 件であり、チェックサム不一致でも後続のバイト列を保持する。{RspFragmentAssembly} <!-- definition: {RspFragmentAssembly} -->

[Protocol.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Protocol.lean) の `DebugReply.preserve_reply` は、各回の送信可能量が 0 を含む任意の列でも、送信済みの列と未送信の末尾をつなぐと元の応答になることを示す。`done_iff_drained` は通常の協調実行でタスクが終了する条件を示す。実際の応答とタスクの状態は [debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-30 で確認する。

`DebugReply.retry_after_exception` は、例外後に何回再送しても、新たに追加した応答を含むバイト列が送信済み分と未送信分に保たれることを示す。TEST-DBG-32 では ACK を別に送る場合と終了応答にまとめる場合の両方で、再送内容と切断処理への引渡しを確認する。

[Protocol.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Protocol.lean) の `DebugRequest.checksum_spec` は逐次加算の結果がペイロードのバイト総和を 256 で割った余りに一致することを示す。`acceptance` と `rejected_then_valid` は分離済みのフレーム列を対象とし、不正な先頭フレームではコマンド対象の状態を変えず、次の受付時に後続の正常なコマンドだけを実行することを示す。バイト列の分割、16 進数の検査と応答は TEST-DBG-26 で確認する。

#### GDB メモリ書き換え（責務シーケンス図）
<!-- traceability: {MemoryBoundaryCheck} {RSPChecksumVerify} -->
GDB ホストからのチェックサム検証付きパケット受信とゲストメモリ更新の責務連携を示す。

```mermaid
sequenceDiagram
    autonumber
    actor Host as GDB Host Client
    participant Sink as Raw Debugger Sink
    participant Dbg as Debugger
    participant RAM as Guest RAM / Flash

    Host->>Sink: '$M<addr>,<len>:<data>#<chksum>'
    Dbg->>Sink: 受信データを取得
    Sink-->>Dbg: バイト列
    Dbg->>Dbg: フレームを組み立てる
    Note over Dbg: {RSPChecksumVerify}: 2桁チェックサムを検証
    alt Checksum Mismatch
        Dbg-->>Sink: '-' (NAK: request retransmission)
        Sink-->>Host: '-'
    else Checksum Valid
        Dbg-->>Sink: '+' (ACK)
        Sink-->>Host: '+'
        Dbg->>RAM: Write new bytes into Guest RAM
        Dbg-->>Sink: PacketResponse('OK')
        Sink-->>Host: '$OK#9a'
    end
```

### 4.2 状態遷移図
<!-- traceability: {ResourceLifecycle} {OneRuntimeOneGuest} {Debug_Standard_Env} {DebuggerInterpreterComposition} {FaultTolerant} -->

入口呼出しの再開権限は一つの実行主体に限る。ゲストタスクが保持する呼出しでは、デバッガは `s` と `c` を受け付け、ゲストタスクがその要求に従って命令を実行する。タスクに属さない直接呼出しではデバッガが実行できる。ブレークポイント停止中と単一ステップ後は、再度スケジュールされても次の実行要求まで命令を進めない。`c` は協調 yield をまたいで有効であり、停止または終了したときに結果を一度返す。

[Control.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Control.lean) の `DebugControl.exclusive` は再開権限の一意性、`single_step` と `stopped_preserved` は任意の実行順での単一ステップと停止の維持を扱う。`task_continue` はゲストの実行前後にデバッガを動かした場合を扱う。実際の命令、タスクの識別と応答は [debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-27 で照合する。

ゲストの yield 中は、保存した PC、基本ブロック、注釈位置と未処理の復帰操作を一体として保持する。[gdb_rsp_protocol.md](docs/specs/gdb_rsp_protocol.md) §3 の PC 指定を、レジスタ更新や停止抑止、実行権限の付与に先立って検査する。[Control.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Control.lean) の `DebugControl.yielded_pc_atomic` は拒否時の状態保存と同じ PC での受理を、[JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean) の `Backedge.resume_after_pc_writes` は任意回の PC 書込み要求を挟んでも元のループ先頭を一度だけディスパッチすることを示す。各パケットの応答と再開結果は [debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-33 で照合する。

PC を変更するときは、現在の関数の範囲と命令境界を共通の注釈走査で検査し、解決に成功してから PC・基本ブロック・注釈位置をまとめて更新する。拒否時の状態保存は TEST-INTP-108 で照合する。

`P1` と `G` は停止中の最深モジュールのフレーム基点からの相対 SP を変更できる。上限の検査と拡張時のゼロ埋めだけでは、変更した PC に必要な入力語数を保証できない。再開時は子モジュールでも [interpreter.md](docs/components/tier2_runtime/interpreter.md) のデバッグ構成の `drop`・`select`・`global.set` 検査を通す（TEST-DBG-35、TEST-DBG-36）。

`s`、`c`、ローカルステップで再開するときは、対象の入口呼出しで次の 1 命令だけブレークポイントによる停止を抑止する。命令を実行せずに呼出しが終了しても、次の呼出しでは先頭から停止を判定する。保留中の `c` が対象の失効を検出して `E01` を返す前でも同じとする。

[Control.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Control.lean) の `DebugControl.stale_skip` と `skip_once` は、別の呼出しへの影響がないことと、同一呼出しでの抑止が一度に限られることを示す。ホスト呼出しからの復帰と停止位置は [debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-29 で確認する。

別モジュールの呼出し先で再開する場合、入口モジュールの PC は既に復帰先を指している。その位置のブレークポイントは抑止しない。[Control.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Control.lean) の `DebugControl.resume_at_root` は再開位置に応じた入口側の停止判定を扱う。実際の呼出しと復帰は [debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-31 で確認する。

セッションの寿命は [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) §5.1 のランタイムの寿命に従う。同一ゲストへのモジュール追加では接続を維持する。入口の切替が確定した時点で旧入口の PC に対するブレークポイント、1 命令だけの停止抑止、旧メモリへの検査設定を破棄する。準備失敗ではこれらを維持する。保留中の `c` は引き受けた入口呼出しだけを再開できる。

ランタイムの正常終了時はコマンドの受付と再開を止める。送信中の応答に続けて終了応答 `Wxx` を一度だけ送る。終了コードがなければ `W00` とし、完走を既に通知していれば重ねて送らない。送信が進まない場合は未送信分を通信層の切断処理に引き渡す。旧セッションを切り離してから次の実体を起動する。

終了応答の送信が失敗しても、通信層への切断要求は一度だけ行う。送信と切断の失敗は旧セッションに区別して記録する。切断が未完了でも実行資源の回収を進める。全体終了では [os_coos.md](docs/components/tier1_core/os_coos.md) §4.2 のサービス終了と割り込み停止の条件を守る。遅れて届く失敗通知は新セッションにも COOS にも作用しない。通信障害時の相手側への到達は保証しない。

[DebugShutdown.lean](experiments/lean4/Fireball/Tier3/Integration/DebugShutdown.lean) の `DebugShutdown.reclaim_after_transport` は通信結果にかかわらず停止条件成立後に COOS が割り込みを回収すること、`dispose_once` と `late_failure_local` は終了の再要求と遅延失敗の影響範囲を扱う。通信層への実際の引渡しと回収順は [debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) の TEST-DBG-28 で確認する。

```mermaid
stateDiagram-v2
    [*] --> Disabled
    Disabled --> Stopped: init+attach
    Stopped --> Running: resume
    Running --> Stopped: breakpoint or step
    Running --> Stopped: trap or interrupt
    Running --> Terminated: terminate
    Stopped --> Terminated: terminate
    Terminated --> [*]
```

### 4.3 内部シーケンス
#### デバッグコマンド処理シーケンス
```mermaid
sequenceDiagram
    participant Sink as DebuggerSink
    participant Ctrl as Debugger
    participant EC as ExecutionControl

    Ctrl->>Sink: 受信データを取得
    Sink-->>Ctrl: バイト列
    Ctrl->>Ctrl: フレームを組み立てて照合
    alt g の照合成功
        Ctrl->>EC: 停止中の仮想レジスタを読む
        EC-->>Ctrl: レジスタ値
        Ctrl->>Sink: ACK とレジスタ応答
    else チェックサム不一致
        Ctrl->>Sink: NAK
    end
```

## 5. インターフェース定義

### 5.1 公開API
デバッガプラグインの内部操作（`attach`, `poll_commands`, `step_instruction`）を定義する。vSoC 境界でのブレークポイント操作契約は [runtime_vsoc_contract.wit](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit) の `debug` interface（`set-breakpoint(pc: u32) -> bool`, `clear-breakpoint(pc: u32) -> bool`）を正本とし、現在の入口に属する PC に対して設定・解除を行い、入口切替確定時に失効する。

#### デバッガ接続 (`attach`)

<!-- traceability: {Debug_Standard_Env} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 実行中のWASMエンジンに対してデバッグ機能を有効化し、初期停止状態（Stopped）へ移行させる。 |
| シグネチャ | `attach(ctrl: ExecutionControl参照, transport: DebuggerSink参照) -> 結果型` |
| 引数 | `ctrl`: 実行制御ポート（`ExecutionControl` コンセプト）<br>`transport`: 注入されたストリームポート（`DebuggerSink` コンセプト） |
| 戻り値 | 結果型 |
| 期待する結果 | 正常：デバッガがコンテキストを掌握し、GDB等のツールによる操作が可能になる。 |

#### コマンド処理 (`poll_commands`)

<!-- traceability: {WasmCodeSectionPC} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | `DebuggerSink`から受信したデバッグコマンドを一つ処理し、実行コンテキストを制御する。 |
| シグネチャ | `poll_commands() -> 結果型` |
| 戻り値 | 結果型 |
| 期待する結果 | 正常：保留中のコマンドが処理され、必要に応じて停止/継続が切り替わる。 |

#### 命令ステップ実行 (`step_instruction`)

FAST の浮動小数点積和は [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.4 の実行単位で 1 ステップとする。先頭で停止でき、内部の PC では停止しない。元の各命令で停止するには STRICT を選ぶ。


| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 現在の停止位置からちょうど一命令だけをゲストに進ませる。デバッグ構成のCPSハンドラ表が一命令ごとにCPSを出すことで実現する（[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) の実行ステップ）。 |
| シグネチャ | `step_instruction() -> void` |
| 期待する結果 | 正常：一命令実行後に再び `Stopped` 状態になる。 |

公開済みゲストのトラップ中（`executionTrap` 保持中）は、RSP の `s` と `c` に `E01` を返す。また `P0` と `G` で停止位置（`fault.pc`）と異なる PC を指定した場合も `E01` で拒否し、停止状態と確定障害を保つ。再開コマンドのアドレス指定でも PC を変更しない。

### 5.2 URI/IPCインターフェース
- **コマンド入力**: 注入された`DebuggerSink`から取得した生バイト列をDebuggerプラグインがRSPとして解析する。
- **レスポンス出力**: 解析結果を同じ`DebuggerSink`へ生バイト列として返却する。Sink実体はTCP、UART、J-Link、テスト用メモリなどから構成時に選択する。

## 6. 制約達成の方策

### 6.1 性能制約と方策

- **目標**: デバッグ実行中の命令意味論をインタープリタへ固定し、通常実行のJITホットパスへデバッグ分岐を追加しない。
- **方策**: デバッグ構成は `Interpreter + Debugger` として静的に合成する。通常構成はデバッガを含まず、アタッチ時のJIT切替やハンドラテーブル切替を行わない。

### 6.2 メモリ制約と方策
<!-- traceability: {MemoryIsolation} {META_NoStdVector} -->
- **目標**: 最小限のRAMでデバッグ機能を提供する。
- **方策**: デバッガ専用の独立バッファと配列を使用し、システム本体のメモリを圧迫しない。

### 6.3 安全性制約と方策
<!-- traceability: {MemoryBoundaryCheck} -->
- **目標**: デバッガによる不正なメモリアクセスを防止する。
- **方策**: デバッグコマンドによるメモリアクセスに対し、WASMリニアメモリの境界チェックを強制する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件と形式・テスト対応
<!-- traceability: {DebuggerInterpreterComposition} {RSPChecksumVerify} {RspFragmentAssembly} -->

デバッグ構成は `Interpreter + Debugger` に限定する。`RuntimeComposer` が `Debugger + JIT` の同時構成を受け取った場合は、実行器を生成する前に `assert` で拒否する（{DebuggerInterpreterComposition}）。デバッガがJITキャッシュを操作する経路を作らず、静的構成の責務境界を保つ。

| 主張 / 検証対象 | Lean 4 の証明範囲 | テストで確認 |
| :--- | :--- | :--- |
| デバッガと JIT の同時構成拒否 | —（構成時制約） | `createSystem` / `TEST-DBG-12`, `TEST-DBG-13` |
| 最深フレームの仮想レジスタ参照と更新隔離 | [DebugRegisters.lean](experiments/lean4/Fireball/Tier3/Integration/DebugRegisters.lean): `DebugControl.registers_at_resume`, `register_write_preserves_callers`（論理フレーム更新） | `TEST-DBG-02`, `TEST-DBG-03`, `TEST-DBG-03b`, `TEST-DBG-34`（再 export ホスト関数 `syncRelFromIp` / `P0` 拒否含む） |
| チェックサム検証・部分送信保存・例外再送・終了完了条件 | [Protocol.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Protocol.lean): `DebugRequest.checksum_spec`, `acceptance`, `rejected_then_valid`, `DebugReply.preserve_reply`, `retry_after_exception`, `done_iff_drained`（フレーム単位の抽象モデル） | `TEST-DBG-26`（過剰長 `$` フレームの `-` 応答と無印ノイズ破棄含む）, `TEST-DBG-30`, `TEST-DBG-32` |
| 再開権限・ステップ保存・Yield/Trap PC 不変・Skip 抑止 | [Control.lean](experiments/lean4/Fireball/Tier3/Plugins/Debugger/Control.lean): `exclusive`, `stopped_preserved`, `single_step`, `task_continue`, `yielded_pc_atomic`, `stale_skip`, `skip_once`, `resume_at_root` / [JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean): `Backedge.resume_after_pc_writes` | `TEST-DBG-27`, `TEST-DBG-29`, `TEST-DBG-31`, `TEST-DBG-33`（Yield 中・Trap 中の `P0`/`G`/`s`/`c` 拒否含む）, `TEST-DBG-35`, `TEST-DBG-36`, `TEST-INTP-108` |
| 終了応答と COOS 割り込み回収 | [DebugShutdown.lean](experiments/lean4/Fireball/Tier3/Integration/DebugShutdown.lean): `reclaim_after_transport`, `dispose_once`, `late_failure_local` | `TEST-DBG-24`, `TEST-DBG-28`, `TEST-VSOC-78`..`TEST-VSOC-82` |

### 7.2 テスト仕様書との連携

GDB RSP、ブレークポイント、インタープリタ専用デバッグ構成、およびメモリ境界検査のテストケースは [`debugger_test_spec.md`](docs/qa/tier3_plugins/debugger_test_spec.md) を正本とする。

## 8. 設計判断と参考実装

デバッグ実行を `Interpreter + Debugger` に静的限定し、`Debugger + JIT` は構成時に拒否する。デバッガはJITキャッシュを所有せず、メモリ書き換え時のキャッシュ無効化も担当しない。TS の [debugger.ts](experiments/tssim/src/tier3_plugins/debugger.ts) は [debugger_stream.ts](experiments/tssim/src/tier3_platform/debugger_stream.ts) から受信したバイト列を解析し、同一の実行状態で停止と再開を扱う。現行RSPの検証観点は [`debugger_test_spec.md`](docs/qa/tier3_plugins/debugger_test_spec.md) に置く。
