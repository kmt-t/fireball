# HAL ドライバ実装 テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md)
参考実装: [hal_stdio.ts](experiments/tssim/src/tier3_platform/hal_stdio.ts)

物理割り込みのイベント投函経路、GPIO vMMIOストアの唯一の高速パス、HALバッファプール(vMMIO/DYNAMIC)への操作期間マッピング、RSPのRawバイトトランスポートを検証する。RSP Parser、チェックサム、ACK/NAK、およびデバッグコマンド解釈はTier 3 debuggerの責務である。契約レベルの振る舞い（IPCルータ経由アクセス、hal-buffer-id契約等）は [`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) の責務とする。

起動引数と環境変数は [runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) と [integration_test_scenarios.md](docs/qa/integration_test_scenarios.md) の TEST-INT-106 で検証する。

乱数は [runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) と [runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) の TEST-SYS-85 で同期貸与を検証する。

時計は [runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts)、[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) と [integration_test_scenarios.md](docs/qa/integration_test_scenarios.md) の TEST-INT-105 で構成時の結線と呼出し元権限を検証する。

ホスト評価では [runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) と [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) で貸与ごとの権限、位置、close と記憶領域の寿命を検証する。ゲストからの結線は [integration_test_scenarios.md](docs/qa/integration_test_scenarios.md) の TEST-INT-103 で扱う。

## 2. テストケース一覧
<!-- traceability: {BufferedLogging} {Fast_Path_GPIO} {HAL_Interface} {HalFixedBufferBounds} {WASI_InMemVFS} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-HAL-03 | 割り込みイベント投函経路: ISRは状態を直接変更しない | 物理割り込み発生 | TS の `raiseInterrupt` で5ワードの`interrupt-event`を`notify_interrupt(event)`相当で固定長SPSCロックフリーFIFOへ投函し、[`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py)を通常モデルと`guards=False`で実行する | 原因レコードがFIFOへ順序を保って投函されるのみで、タスク状態はスケジューラの協調境界までREADYへ遷移しない。満杯時は既存イベントを上書きせず拒否する。通常モデルでは FORMAL-HAL-01 と FORMAL-HAL-02 が成立し、変異モデルでは両方が反証される | 「割り込み通知（event）」、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)、`interrupt_boundary_model.py` |
| TEST-HAL-05 | GPIO vMMIOストアの唯一の高速パス | GPIOへの書き込み要求 | `Fast_Path_GPIO`のvMMIOストアを実行し、`fireball_call`やIPC経由の代替経路がないことを確認 | GPIO高速書き込みはvMMIOストアだけで完結する。GPIO設定・制御を別の`fireball_call`高速経路として実装しない | `Fast_Path_GPIO`, runtime_syscall.md |
| TEST-HAL-06 | HAL固定バッファプール(vMMIO/DYNAMIC)物理マッピングと境界検査 | - | I/O開始時に選択したスロットを`map-buffer(slot-index, direction)`で借り、操作完了後に`unmap-buffer`する。同時に別スロットのマップを要求し、設定したスロット長と同じ長さと 1 B 超過のスライスも要求する | 選択したスロットだけがFC=13 DYNAMIC領域へマップされ、I/O終了後にアンマップされる。競合するマップ要求は再試行可能な拒否となり、上限超過スライスや不正ハンドルだけがassert対象となる（`{HalFixedBufferBounds}`） | 「固定スロット」, runtime_vmmio.md |
| TEST-HAL-07 | RSP Rawトランスポートの選択可能性 | - | UART/RTTを個別に選択し、正常フレームと検査和を崩した同一の入力列を物理受信端とパーサ入口で比較する。送信もパーサ出力と物理受信側で全バイトを照合する | 双方の物理層でRaw RSPバイト列の送受信が可能で、物理ドライバはパケット解析を行わない | platform_driver.md |
| TEST-HAL-08 | RSP Parserの責務分離 | Raw RSPバイト列を受信 | platform_driverの出力をDebugger Pluginへ渡し、物理ドライバにチェックサム・ACK/NAK・コマンド解析がないことを確認 | platform_driverはRawバイトの物理入出力と専用Sinkへの受け渡しだけを行い、RSP ParserはDebugger Plugin側にだけ存在する | platform_driver.md |
| TEST-HAL-26 | ファイルSinkへのロガー出力分離 | `FileLogSink`を`System`へ注入し、標準出力用ドライバを起動 | システムログを1行出力してフラッシュし、ゲストの標準出力へ別のバイト列を書く | ログ行は注入したファイルSinkだけに現れ、標準出力にはゲストのバイト列だけが残る。ログ出力にロガーHALタスクの起動を要求しない | `BufferedLogging`, `HAL_Interface` |
| TEST-HAL-27 | 正常終了時の発生源停止 | 同一コアでの投函後、または管理操作と重なる ISR の投函前 | 正常終了を要求し、マスク前後の投函を観測する | サービス終了後にマスクし、新着を拒否する。同一コアでは復帰待ちなしで停止できる。重なる場合は開始済み ISR の復帰まで待ち、最終投函を空きありと満杯で各 1 回だけ計上する | [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |

### 形式検証の確認項目
<!-- traceability: {ISR_Safety} {GLOBAL_InterruptWakeup} -->

以下は [`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py) に対する CTL 検証・`guards=False` 変異反証である。同一コアでマスク時に実行中の ISR が残らないことは、別途 [InterruptShutdown.lean](experiments/lean4/Fireball/Tier3/Integration/InterruptShutdown.lean) の `same_core_masked` で検証する。

| 形式検証ID | 検証項目 | 性質 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-HAL-01 | ISR によるタスク状態直接更新の禁止 | `AG(Not(bad_direct_update))`（`isr_does_not_update_task_state_directly`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-HAL-02 | 割り込みイベントの協調境界到達保証 | `AG(event_queued -> AF(scheduler_boundary))`（`interrupt_event_reaches_scheduler_boundary`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-HAL-03 | 配送不能の記録 | `delivery_loss_recorded` | FIFO 満杯と後段の引渡し拒否の各経路で記録を経る。記録を飛ばす変異を検出する。 |
| FORMAL-HAL-04 | 保留中の後続起床 | `held_guest_allows_waiter` | ゲスト保留分を保持したまま後続の受付済み通知で待機タスクを起床する。起床を省く変異を検出する。 |
| FORMAL-HAL-05 | TCB 保留中の終了 | `unread_exit_recorded` | 起床後、取得前に終了した場合は破棄を記録する。記録を省いてアイドルへ戻る変異を検出する。 |
| FORMAL-HAL-06 | 置換時の待機登録消費 | `replacement_consumes_waiter_once` | 待機登録 1 件に対する 2 件の通知を TCB 保留と破棄記録に分ける。後続通知を新ゲストへ流す変異を検出する。 |
| FORMAL-HAL-07 | 終了時の ISR 不在 | `shutdown_requires_quiescence` | 管理操作と ISR が重なる場合に、実行中の ISR を残して終了する変異を検出する。 |
| FORMAL-HAL-08 | 全体終了の不可逆性 | `shutdown_is_terminal` | 終了後に ISR を再開する変異を検出する。 |

### 実装上の注意点に対応する検証
<!-- traceability: {HalFixedBufferBounds} {UartDuplexRingIsolation} {GOTCHA-HAL-03} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {HalFixedBufferBounds} | `HalBufferPool` のマップ境界厳格検査（隣接汚染防止） | 固定サイズバッファプール（各バッファ 256 バイト） | `map-buffer`またはI/O範囲で256バイトを超えるスライス（例: 512バイト）を要求 | 即座にassert違反で拒絶される。 | [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md) |
| {UartDuplexRingIsolation} | UART パイプトランスポートの双方向独立性とノンブロッキング | UART トランスポート初期化 | 送信側が連続書き込み、受信側が非同期読み出し | 送信と受信が互いに干渉せず、EOF やバッファ満杯時にも安全にエラーまたはブロックなしで制御が返る。 | [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md) |
| GOTCHA-HAL-03 | 32bitタイマーの差分計算安全性（ラップアラウンド耐性） | 32bitカウンタ値の開始・終了サンプルがある | `timerDeltaU32` を実行し、通常区間と `0xFFFFFFF0 -> 0x00000010` の折り返し区間を確認する | 通常区間は40 tick、折り返し区間は32 tickを返す。測定区間が1周期以上の場合は単一カウンタ値から復元できない。 | [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md)、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |

## 3. テスト検証実績と網羅状況

### Python の 6 試験の移行先

- 結線は [system_config_test_spec.md](docs/qa/tier1_core/system_config_test_spec.md) の TEST-CFG-11、原因源の逆引きと配送は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) の TEST-VMMIO-40 と TEST-VSOC-53 で検査する。旧例の任意のベクタと URI の対応は、標準構成が定めるデバイス番号と URI の対応に置き換えた。
- [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) の TEST-HAL-03 は 5 語の保存と協調境界までの起床保留、容量 1 での上書き拒否を検査する。TEST-HAL-27 は同一コアの即時マスクと、二重に進入した ISR のうち最後の投函が満杯でも両方の復帰後に一度だけ停止することを検査する。GOTCHA-HAL-03 は通常区間と折り返しを照合する。

リポジトリ直下で次を実行する。

```bash
node --test --test-isolation=none experiments/tssim/tests/config_observability_virq.test.ts experiments/tssim/tests/scheduler_memory.test.ts
.venv/bin/python -m experiments.model_checking.runner
(cd experiments/lean4 && lake build Fireball.Tier3)
```

### 固定スロットとstdoutの観測
<!-- traceability: {HalFixedBufferBounds} -->

旧 Python の試験内容は Git 版 `4a6b42f4` の `test_hal_06_rejection_preserves_mapping_and_all_slot_bytes` で参照できる。以下の件数は旧環境の記録であり、現行 TS の実行件数には含めない。

因子は別slotの同時map、負値と上限外ID、負のoffset/長さ、末尾外offset、末尾超過、257 byte、未mapのhandleと誤ったunmap対象である。
各拒否後に、選択slotのマッピング、全slotの全byte、他slotの未登録状態を保存する。
拒否後の末尾slice書込みは同じHAL実体へ届き、元slotをunmapした後は別slotの正常I/Oを開始できる。

- 結果: 成功23件、失敗0件、skip 0件、xfail 0件。

- **TEST-HAL-06**　[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) の `StdioHalResolver validates fixed buffers` は同じスロット 2 の再取得で `retry` を確認する。[hal_stdio.ts](experiments/tssim/src/tier3_platform/hal_stdio.ts) の貸与中の再取得における再試行可能な拒否に対応する。[hal_direction.test.ts](experiments/tssim/tests/hal_direction.test.ts) の `TEST-HAL-28: a second slot` は別スロットへの要求でも `retry` を確認する。`BUSY` は旧試験の表現である。不正ハンドルと 999 B の送信に対して TS 試験が確認するのは失敗値までで、[platform_driver.md](docs/components/tier3_platform/platform_driver.md) §5.1 の即時停止は判定できない。[hal_direction.test.ts](experiments/tssim/tests/hal_direction.test.ts) の `Fixed slot bounds` は 128 B と 256 B の送受信で上限ちょうどの受理、1 B 超過の拒否、全バイトと貸与の保存、同じ貸与での再利用を確認する。製品の即時停止は未確認。

- **TEST-HAL-05**　[hal_observations.test.ts](experiments/tssim/tests/hal_observations.test.ts) の `GPIO store route` は PASSTHROUGH に GPIO 出力レジスタを模した書込み先を置く。ゲストの各ストアで更新 1 回、ホスト呼出し・IPC 名前解決・送信は 0 回となる。[runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) の旧 ID `0x16` と GPIO 用 IPC コマンド番号 `0x20`〜`0x23` を syscall として渡すと NOSYS となる。汎用 MMIO_WRITE32 ではホスト呼出しを経て同じ値を書けるため、最終値だけでは経路を判定できない。現行 TS で GPIO の URI は未登録であり、実ドライバでの設定・制御と実機の遅延比較は未確認。同一実機、同一ピン、同じ初期値と出力列で、通常の GPIO コマンドと vMMIO の操作開始から出力端の遷移までを同じ時計で測る。設定時間は区別し、両経路の計測値と差を残す。

## 4. 未検証・スコープ外

- `TEST-HAL-27` は TS 参照実装と Lean・割り込み境界モデルでの順序検証であり、実機の割り込みマスクや実行中 ISR の復帰確認は未検証。

- 契約レベルの振る舞い（TEST-HAL-01, TEST-HAL-02, TEST-HAL-04, TEST-HAL-10..TEST-HAL-13, TEST-HAL-28）は [`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) を参照。
- 実ハードウェア（UART/RTT/GPIO/I2C）そのものの電気的特性。
- stdoutの2入力による統合試験は、固定プールの全slot・全offset・全長を網羅しない。
