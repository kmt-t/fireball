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
| TEST-PROF-06 | 対応しない退出 | 空または異なるスタック先頭 | ホスト集計する | 未対応退出数を 1 増やし、スタックを空にする | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ログ変換と時間意味論） |
| TEST-PROF-07 | tick循環 | 入退出が32ビット境界をまたぐ | ホスト集計する | 差分を`(end-start) & 0xFFFF_FFFF`で求める | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（ログ変換と時間意味論） |
| TEST-PROF-08 | 実Runtime結合 | 固定時計、InterpreterおよびJIT | Runtimeイベントをログへ送り、復号して集計する | 関数別回数・時間が一致し、ゲスト状態と実行結果を保つ | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md)（Runtimeイベント変換、ホスト集計） |
| TEST-PROF-09 | 置換をまたぐ呼出し集計 | Profiler 単独とリング併用で旧関数を中断 | 同じ関数番号の start が失敗する場合と成功する場合で旧実行を再開または新関数を実行し、ログを集計する | 候補の呼出しは 0 件。旧関数は 1 件、新関数は成功時だけ 1 件。呼出し辺と未対応退出はともに 0 件 | 観測の帰属（[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)） |
| TEST-PROF-10 | 異なる定義元の同番号関数 | 登録枠 1 の関数 1 から枠 0 の関数 1 を呼ぶ | F を 2、7、256 に変更しログを集計する | 関数 ID は F+1 と 1、各 1 回。辺は F+1 から 1 への 1 本で、自己再帰はない | `{MultiModule_Support}` |
| TEST-PROF-11 | 構成と符号化の上限 | 登録枠 256、F は 256 | 最後の関数の再帰を集計し、登録枠を 257 に増やす | 関数 ID は 65535、辺は 0xFFFFFFFF。拡大構成はプロファイラ有効時だけ拒否 | `{Debug_Integrated}` |
| TEST-PROF-12 | 集計表の欠落防止 | 欠落のないログ | 65 関数を各 1 回呼ぶ列と、12 関数の間で 129 種類の呼出辺を各 1 回通る列を別々に集計する | 全キーの件数が各 1 回で、呼出辺の列の未対応退出は 0 件 | `{Debug_Integrated}` |
| TEST-PROF-13 | 集計容量の境界 | 空入力と全 16 ビット ID | 空入力を集計し、別の列で全 ID を 1 回ずつ呼んでから ID 0 を再度呼ぶ | 空入力の両表は容量 0。全 ID の列は関数表が 65536 件で ID 0 は 2 回、呼出辺表の容量は入力件数に一致 | `{Debug_Integrated}` |
| TEST-PROF-14 | 累計が一周に達する境界 | 同じ関数を 2 回呼ぶ | 入退出 tick が 0 → 0x80000000 と 0x80000001 → 1 の列を集計する | 2 回分の包括時間と自己時間はそれぞれ 4294967296 tick | `{Debug_Integrated}` |
| TEST-PROF-15 | 入れ子の複数周分の累計 | 開始 tick は 0xFFFFFFF0 | 0xC0000000 tick の親が 0x40000000 tick の子を 1 回呼ぶ区間を 5 回連続させる | 親の包括時間は 5 × 0xC0000000、自己時間は 5 × 0x80000000。子は両方とも 5 × 0x40000000 | `{Debug_Integrated}` |
| TEST-PROF-16 | 子の退出欠落 | A、B の順に進入 | ここまでの列と、続けて A を退出し C が D を呼んで両方が退出する列を集計する | 前者は両表とも空。後者は C と D および C から D への辺だけを集計し、未対応退出は 1 件 | `{Debug_Integrated}` |
| TEST-PROF-17 | 完了した子の保持 | A が B を呼び B が退出済み | 関数 ID または呼出 ID の一方だけが A と異なる退出に続けて A の退出を記録する | B の集計と A から B への辺を保持し、A は未集計。未対応退出は 2 件 | `{Debug_Integrated}` |
| TEST-PROF-18 | 親の時間矛盾 | 祖先の実行中に A から B を呼ぶ | A の入退出 tick を 0 と 5、B を 1 と 11 とし、A の退出後に C を呼ぶ | 未対応退出は 1 件。B の 10 tick と A から B への辺を保持し、A と祖先は未集計。C は新しい根になる | `{Debug_Integrated}` |
| TEST-PROF-19 | 子の合計の境界 | 子は毎回半周分を消費する | 子が 1 回で親が半周の場合と、子が 2 回で親の入退出 tick が同じ場合を集計する | 前者は親の自己時間が 0 で未対応退出なし。後者は親の退出を未対応 1 件とし、子の合計 4294967296 tick と呼出辺 2 回を保持する | `{Debug_Integrated}` |
| TEST-PROF-20 | 時計の共有 | 読むたびに 1 進む時計を 32 ビット境界の直前から使う | 併用構成と両方無効の構成で関数を呼ぶ | 併用時は時計読出し数がリング記録数と一致し、入退出のログ時刻が各リング時刻の下位 32 ビットに一致する。無効時は読出し 0 回 | `{Debug_Integrated}` |
| TEST-PROF-21 | 既存時刻と推定時計 | 推定時計を設定し JIT フラグを付ける | 時刻なしの進入をプロファイラへ直接渡した後、時刻 0 を指定した進入と時刻未指定の退出を配送する | 直接渡した進入はログを生成しない。配送した進入は時計を読まず時刻 0 を保持する。退出時だけ 1 回読み推定フラグを付ける。リングは両方で JIT と時刻有効を示す | `{Debug_Integrated}` |

## 3. テスト検証実績と網羅状況

[guest_profiler.md](docs/components/tier3_plugins/guest_profiler.md) §7 に [GuestProfiler.lean](experiments/lean4/Fireball/Tier3/Plugins/GuestProfiler.lean)・[ProfileTime.lean](experiments/lean4/Fireball/Tier3/Integration/ProfileTime.lean) の命題を示す。従来の Python の 8 試験に対応する [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) の検査は次のとおりである。

| 試験対象 | 対応するケース | 照合内容 |
| :--- | :--- | :--- |
| 時計の共有 | TEST-PROF-20、TEST-PROF-21 | 32 ビット境界、指定した 0 と推定時刻、時計の読出し数、リングとログの時刻を照合する。 |
| 関数 ID | TEST-PROF-10、TEST-PROF-11 | 既定構成、3 × 7、256 × 256 の全組を実際にログへ変換して復号し、上限と範囲外、呼出辺を確認する。 |
| 集計容量 | TEST-PROF-12、TEST-PROF-13 | 空入力、65 関数、129 辺、全 16 ビット ID と再呼出しを集計する。 |
| 複数周の累計 | TEST-PROF-14、TEST-PROF-15 | 半周 2 回と入れ子 5 回の包括時間・自己時間を照合する。 |
| 退出欠落と ID 不一致の 2 試験 | TEST-PROF-16、TEST-PROF-17 | 未完了の列の破棄、確定した子と辺の保持、次の根の分離を検査する。 |
| 親の時間矛盾と子の合計境界の 2 試験 | TEST-PROF-18、TEST-PROF-19 | 親と子の時間が等しい場合と子の合計が親を超える場合を区別する。 |

同じ TS 試験で TEST-PROF-01 〜 TEST-PROF-07 の直接配送、再帰、入れ子、未対応退出と周回を検査する。TEST-PROF-08 は固定時計で Interpreter と JIT を各 2 回実行し、組込みロガーが出力したバイト列を復号して集計する。TEST-PROF-09 は [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) で候補の起動と旧実行の再開・終了を照合する。共有する実行手順は [runtime_observability_test_spec.md](docs/qa/tier2_runtime/runtime_observability_test_spec.md) §3 に示す。

## 4. 未検証・スコープ外

- 本番 C23/C++23 実装での実行検証は未実施とする。
- デバッグ出力バスは記録の到達を保証しない。集計は欠落した区間を含む可能性を明記し、欠落を推定しない。
- tick差分は一周未満の呼出区間だけ正確である（例: 1 GHz 仮想時計の構成では一周は約4.295秒、STM32C562 の 144 MHz 相当カウンタでは約29.826秒）。
- 固定時計やホスト上のシミュレーションtickは実機の実行時間や性能を示さない。
- Debuggerの停止・再開・ステップ制御は [`debugger_test_spec.md`](docs/qa/tier3_plugins/debugger_test_spec.md) を参照する。
