# ゲストプロファイラ テスト仕様書

## 1. 目的と対象範囲

正本: [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)
関連正本: [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)、[`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)

Runtimeの関数入退出イベントからプロファイルログへの変換と、ホスト側の集計を検証する。

## 2. テストケース一覧
<!-- traceability: {RuntimeEventSink} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-PROF-01 | enter辞書ID | 関数入イベント | プロファイラへ渡す | `0x0501`と関数ID・呼出ID・tickを記録する | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ログ変換と時間意味論） |
| TEST-PROF-02 | exit辞書ID | 関数退出イベント | プロファイラへ渡す | `0x0502`と関数ID・呼出ID・tickを記録する | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ログ変換と時間意味論） |
| TEST-PROF-03 | イベント順序と直接受信 | 入れ子の入退出列 | `{RuntimeEventSink}` の `record` 経由で直接渡す（32B リング非経由） | 対象イベントの順を保ち、他のイベントを無視する | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（単一シンク結線と併用時のファンアウト） |
| TEST-PROF-04 | 再帰集計 | 再帰呼出IDが異なる記録 | ホスト集計する | 呼出数と自己時間を呼出単位で対応付ける | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ホスト集計） |
| TEST-PROF-05 | 入れ子・辺集計 | 親子の入退出記録 | ホスト集計する | 呼出辺、呼出回数、包括時間、自己時間が一致する | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ホスト集計） |
| TEST-PROF-06 | 対応しない退出 | 空または異なるスタック先頭 | ホスト集計する | スタックを変更せず、件数を増やす | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ログ変換と時間意味論） |
| TEST-PROF-07 | tick循環 | 入退出が32ビット境界をまたぐ | ホスト集計する | 差分を`(end-start) & 0xFFFF_FFFF`で求める | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ログ変換と時間意味論） |
| TEST-PROF-08 | 実Runtime結合 | 固定時計、InterpreterおよびJIT | Runtimeイベントをログへ送り、復号して集計する | 関数別回数・時間が一致し、ゲスト状態と実行結果を保つ | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（Runtimeイベント変換、ホスト集計） |
| TEST-PROF-09 | 置換をまたぐ呼出し集計 | Profiler 単独とリング併用で旧関数を中断 | 同じ関数番号の start が失敗する場合と成功する場合で旧実行を再開または新関数を実行し、ログを集計する | 候補の呼出しは 0 件。旧関数は 1 件、新関数は成功時だけ 1 件。呼出し辺と未対応退出はともに 0 件 | 観測の帰属（[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)） |

## 3. テスト検証実績と網羅状況

TEST-PROF-09 は TS 結合試験（[`handoffs.test.ts`](experiments/tssim/tests/handoffs.test.ts)） で実際の構成ルート、ログ変換とホスト集計器を通して照合する。

仕様上定義した対象ケースは `TEST-PROF-01` 〜 `TEST-PROF-09` である。辞書ID・引数数・tick符号化および入退出順序の参照実装確認は実施対象であり、本番 C23/C++23 実装での実行検証は未実施とする。

## 4. 未検証・スコープ外

- デバッグ出力バスは記録の到達を保証しない。集計は欠落した区間を含む可能性を明記し、欠落を推定しない。
- tick差分は一周未満の呼出区間だけ正確である（例: 1 GHz 仮想時計の構成では一周は約4.295秒、STM32C562 の 144 MHz 相当カウンタでは約29.826秒）。
- 固定時計やホスト上のシミュレーションtickは実機の実行時間や性能を示さない。
- Debuggerの停止・再開・ステップ制御は [`debugger_test_spec.md`](docs/qa/tier3_plugins/debugger_test_spec.md) を参照する。
