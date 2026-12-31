# Runtime 観測イベント テスト仕様書

## 1. 目的と対象範囲

正本: [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)

イベント記録、転送ABI、安全点配送を対象とする。JIT昇格は対象外とする。

## 2. テストケース一覧
<!-- traceability: {RuntimeEventSink} {TaskSliceDurationLog} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-OBS-01 | 固定レイアウト | 対象C++ ABI | サイズ、整列、全フィールド位置を調べる | 32バイト、8バイト境界で、全位置が一致する | 正本のレコード定義 |
| TEST-OBS-02 | 境界イベント | Sink有効 | 登録、入れ子の host call（正常・例外・trap・終了）、JIT 内の yield と trap を実行する | 種別、識別子、相関ID、終了理由が一致し、命令ごとの通知をしない。JIT 内異常時は jit_exit、trap、内側からの function_exit の順と PC を照合する | 正本のイベント種別 |
| TEST-OBS-03 | 容量超過 | 容量N | N+K件を記録し、読出し・再充填する。K≤NとK>Nを試す | 最新N件を発行順に保持し、累積欠落数へ上限まで K を加える | 正本のイベントバッファ規約 |
| TEST-OBS-04 | batch復号 | 既知イベント列 | little-endian batchを復号する | ヘッダ、件数、時刻情報、全イベント値が一致し、C++配置をホスト APIへ露出しない | 正本の転送ABI |
| TEST-OBS-05 | export拒否 | 未読イベントあり | 容量不足、未対応major、不正ハンドルを指定する | 状態と必要サイズを返し、読出位置を保存する | 正本のexport契約 |
| TEST-OBS-06 | 安全点と所有権 | 実行中／停止中 | ホスト呼出し中と復帰後に同じリングの export を要求する | 実行中は未配送分を消費せず拒否し、安全点で一括配送する。バッファを保持せず、ホットパスでホスト側を呼ばない | 正本の配送契約 |
| TEST-OBS-07 | 無効機能の除去 | Sink有効／無効 | 同時生成・実行し、生成物とROM/RAMを比べる | 無効構成にSink、リング、時計、発行経路を含めない | 正本の構成契約 |
| TEST-OBS-08 | JIT昇格との独立性と単一シンク選択 | Sink（`void` / `EventRingSink` / `GuestProfiler` / 併用）と JIT 拡張の全有効組合せ | 閾値到達、常駐、退役を実行する | 昇格によって `{RuntimeEventSink}` の選択が変わらず、プロファイル単体構成では `EventRingSink` を生成しない | 正本の独立性 |
| TEST-OBS-09 | 時刻なし構成 | 周波数と時計 ID が 0 | 時刻 123、0、未設定、64 ビットを超える値で、定義済みの 3 ビットの全組合せと予約ビットの有無を試す | ヘッダの時刻情報と全時刻が 0。各レコードは入力の JIT ビットだけを保持する | `{RuntimeEventSink}` |
| TEST-OBS-10 | 時計構成と時刻欠落 | 時刻なし構成と 144 MHz 構成 | 構成の不整合と範囲外の値を試し、144 MHz のリングに TEST-OBS-09 と同じ入力を直接渡す | 不正な構成は生成時に拒否する。時刻 0 も有効で下位 64 ビットを出力し、未設定時は時刻を補わない。予約ビットは常に 0 | `{RuntimeEventSink}` |
| TEST-OBS-11 | 欠落件数の飽和 | 容量 2、累積欠落数を上限の 2 件手前に設定 | 1〜5 を順に書き、容量不足での出力拒否、成功、空出力を経て 6〜8 を書き再出力する | 4 の書込みで上限に達し、以後はヘッダと内部値が上限を保持する。成功時の列は順に [4, 5]、空、[7, 8] | `{RuntimeEventSink}` |
| TEST-OBS-12 | 協調中断の発行境界 | 観測リング有効、上書きなし | 明示的な譲渡、ホスト関数の再エクスポート、IPC 待ち、命令数上限、Interpreter と JIT の後方辺で中断・再開する | 制御を返すごとに最深のモジュール、再開 PC、理由を持つ yield が 1 件。内部での続行では 0 件 | `{RuntimeEventSink}` |
| TEST-OBS-13 | リング容量の検査 | 設定の上書きとリングの直接生成 | 容量 2.5 などの小数、非有限値、0 以下、2 の冪でない値、u32 範囲外を試す。容量 1、2、4 で 1〜4 を順に記録する | 不正値は領域確保前にアサーションで拒否する。容量 N では末尾 N 件が順に一度ずつ出力され、累積欠落数は 4 − N | [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |

TEST-OBS-12 は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) でモジュール 1 から 0 を呼び、`sched_yield` と `SYS_YIELD` でホスト呼出し終了直後の PC 5 と 19、理由、時刻をバッチから復号する。IPC 待ちでは初回と再開時の未完了を区別し、完了後にホストと関数の退出を確認する。後方辺で内部続行する場合は JIT 側の中断理由も照合する。別モジュールのループで後方辺を 9 回取り、しきい値 3 で最初の 2 回は外部に返し、3 回目は内部続行する。Interpreter と JIT のそれぞれで、返却ごとに最深のモジュール 0、再開 PC 3、理由 0 が 1 件ずつ記録され、内部続行時は増えないことを照合する。[interpreter_concept.py](docs/components/tier2_runtime/concepts/interpreter_concept.py) の `test_module_continuation` は明示的な譲渡と IPC 待ちで最深のモジュールと再開位置を命令列の添字で検査する。

### モジュール間の障害伝播

TEST-OBS-02 と TEST-VSOC-75 は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) で同じ呼出し列を通常実行と vIRQ の双方から起動する。モジュール 3 が別名を介してモジュール 1 の関数 0 を呼び、PC 10 で `unreachable` を実行する。復帰先 PC 5 と区別し、保存結果とリングの唯一の `trap` に発生元と原因が一致することを確認する。終了イベントとプロファイラの相関 ID が中断中の関数まで逆順に対応し、再開要求では記録が増えず、復旧後に通常実行できることを確認する。[interpreter_concept.py](docs/components/tier2_runtime/concepts/interpreter_concept.py) の `test_module_trap_origin` はモジュール実体と命令列の添字を使って同じ伝播順を確認する。

### 公開前の観測の帰属
<!-- traceability: {GOTCHA-OBS-01} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-OBS-01 | 候補実行の分離 | 旧実行の関数を中断しリングと Profiler を併用 | 同じ関数番号の start を成功・失敗させ、バッチを復号 | 未登録の列に start の入退出、失敗時のみ trap がある。旧実行は失敗後に再開し、成功時は旧退出が新登録より先に現れる | 発行契約（[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)） |

## 3. テスト検証実績と網羅状況

[runtime_observability.md](docs/components/tier2_runtime/runtime_observability.md) §7 の証明と [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) の出力検査を組み合わせる。従来の Python の 3 試験は次のように引き継ぐ。

| 対象 | Lean の命題 | TS で照合する結果 |
| :--- | :--- | :--- |
| 時刻なし（TEST-OBS-09） | `zero_frequency`、`encoded_flags` | ヘッダの時計情報と時刻が 0 で、JIT だけが残る。 |
| 時刻あり（TEST-OBS-10） | `missing_time`、`supplied_time`、`encoded_flags` | 時計の構成拒否、時刻 0 と欠落の区別、推定・JIT・予約ビットを照合する。 |
| 繰返し出力（TEST-OBS-03、TEST-OBS-05、TEST-OBS-11） | `retain_latest`、`drop_exact`、`drop_persists` | 容量 N を 1、2、4、初期欠落数を 0、上限 − 2、上限 − 1、上限の 4 通りとする。N、N+1、3N+1、0、N+2 件の各書込み後に 3 種の拒否と成功を順に試し、出力先の不変性、必要長、末尾の列、累積値と出力後の未読件数を確認する。 |

TEST-OBS-04 は出力先を 1 バイトずらし、ヘッダとレコードの全 64 バイトおよび前後の番兵を照合する。TEST-OBS-06 は実際のホスト関数から出力を要求し、拒否後の復帰時に登録から関数退出までの 5 件を回収する。TEST-OBS-08 は各実行方式とリング・プロファイラの有無を組み合わせ、容量 1 の上書き下でも戻り値、メモリ、グローバル変数と JIT のトレース実行回数を照合する。

TEST-OBS-02 の JIT 内トラップは [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) で命令計数の有無を切り替え、最後の 3 件の順序、PC と理由を照合する。公開前の分離とデバッガ停止は [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts)、時計の共有は [guest_profiler_test_spec.md](docs/qa/tier3_plugins/guest_profiler_test_spec.md) §3 で扱う。

```sh
cd experiments/tssim
npm run typecheck
node --test --test-isolation=none tests/config_observability_virq.test.ts tests/handoffs.test.ts tests/runtime_logging.test.ts tests/jit_wasm32.test.ts
cd ../lean4
lake build Fireball.Tier2 Fireball.Tier3
```

### 製品実装での確認項目

制御した実行器を使い、構成器・Sink・転送ABI・Adapterを通った結果を照合する。
期待イベントを実行結果から転記しない。
Sinkの有効・無効で戻り値、trap、yield、ゲスト状態を変えない。

| 条件 | 操作と期待結果 |
| :--- | :--- |
| 成功 | Interpreter／JITで2回呼ぶ。引数、結果、全イベント値が一致し、有効な観測先だけへ配送する。前回の列を再送しない |
| guest trap | 両実行方式でエラーを返す。元の結果を保持し、TRAPと中断終了を1回ずつ通知する。終了理由、相関ID、時刻も一致する |
| host failure | 両実行方式でエラーを返す。元の結果と中断理由が一致し、TRAPを通知しない |

## 4. 未検証・スコープ外

- TEST-OBS-01 の C++ の整列と配置、TEST-OBS-07 の生成コードと ROM/RAM は TS・Lean の検証範囲外とする。
- 製品の公開 call 境界の構成試験では、内部命令の実行イベントや実行中の export 拒否を判定しない。
- 構成選択は [`runtime_plugin_architecture_test_spec.md`](docs/qa/tier2_runtime/runtime_plugin_architecture_test_spec.md) を参照する。
- Profiler集計、JIT昇格、外部ログ形式は各コンポーネントのテスト仕様を参照する。
