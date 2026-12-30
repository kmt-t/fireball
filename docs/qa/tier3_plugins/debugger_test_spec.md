# Debugger プラグイン テスト仕様書 (Test Specification)

## 1. 目的と対象範囲
<!-- traceability: {WasmCodeSectionPC} -->

正本: [`debugger.md`](docs/components/tier3_plugins/debugger.md)
関連正本: [`gdb_rsp_protocol.md`](docs/specs/gdb_rsp_protocol.md)

GDB RSP コマンド処理（`?`, `g/G`, `m/M`, `Z0/z0`, `s`, `c`）、ブレークポイント管理（`fireball::flat_set_view`）、インタープリタ専用デバッグ構成（`DebuggerInterpreterComposition`）、および仮想レジスタセットを検証する。

本書のPC値は、WASM Code section payload先頭から命令先頭までのモジュール内オフセットである。テストが命令位置を参照するときは、`PC(I)`を「命令Iの最初のバイト位置 - Code section payload先頭位置」とする。関数body内の命令オフセットをPCとして直接使わない。

## 2. テストケース一覧

### GDB RSP プロトコル & 仮想レジスタ ({RSPMinimalSet}, gdb_rsp_protocol.md)
<!-- traceability: {RSPMinimalSet} {RSPChecksumVerify} {RspFragmentAssembly} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-DBG-01 | 停止要因問い合わせ (`?`) | デバッガアタッチ・停止状態 | `?` パケット送信 | 直近の停止理由（`T05thread:01;` = SIGTRAP, thread 1）を返す | `{RSPMinimalSet}` |
| TEST-DBG-02 | 仮想レジスタ全読み出し (`g`) | レジスタ値設定済み | `g` パケット送信 | `0:pc, 1:sp, 2:fp, 3:tos, 4..19:local0..15` の 20 レジスタが 各32-bit値をlittle-endianの4バイト表現（各8文字）にして連結返却する | 「仮想レジスタセット」 `{RSPMinimalSet}` |
| TEST-DBG-03 | 仮想レジスタ全書き込み (`G`) | 有効な20レジスタ分のhex文字列 | `G <hex>`を送信 | PC、SP、TOS、local0..15が更新され`OK`を返す。スタック容量超過、空スタックの非0 TOS、固定値FPへの非0書込みは`E01`となり状態を変えない | 「仮想レジスタセット」 |
| TEST-DBG-03b | 個別レジスタと実装能力の応答 | デバッガ停止中 | `p4`、`P4=2a000000`、`qSupported`を送る | little-endianの4バイト値でlocal0を個別読書きでき、`PacketSize=256`だけを広告する | `gdb_rsp_protocol.md` |
| TEST-DBG-03c | 不正な個別レジスタパケット | 停止中のデバッガ | 不正hex `p` と区切りなし `P` を送る | `E01`を返しPCとレジスタ状態を変更しない | `gdb_rsp_protocol.md` |
| TEST-DBG-04 | ゲストメモリ読み出し (`m`) | リニアメモリ初期化済み | `m <addr>,<len>` 送信 | 指定範囲のバイト列が hex 文字列として返却される | {RSPMinimalSet} |
| TEST-DBG-05 | ゲストメモリ読み出し境界外エラー | 範囲外 `addr` 指定 | `m <addr>,<len>` 送信 | `E01` エラーパケットが返却される | `{MemoryBoundaryCheck}` |
| TEST-DBG-06 | ゲストメモリ書き込み (`M`) | デバッグ構成でインタープリタとデバッガが有効 | `M <addr>,<len>:<hex>` 送信 | 境界内のメモリが上書きされ `OK` が返却される。デバッガはJITキャッシュを操作しない | `{MemoryBoundaryCheck}` |
| TEST-DBG-07 | ゲストメモリ書き込み境界外エラー | 範囲外 `addr` 指定 | `M <addr>,<len>:<hex>` 送信 | メモリは更新されず `E01` が返却される | `{MemoryBoundaryCheck}` |

### 実行制御 & ブレークポイント
<!-- traceability: {DebuggerInterpreterComposition} {Debug_Integrated} {WasmCodeSectionPC} {MultiModule_Support} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-DBG-08 | ソフトウェアブレークポイント追加・削除 (`Z0`/`z0`) | デバッガアタッチ状態 | `Z0,100,0` / `z0,100,0` 送信 | ブレークポイント集合への追加・削除が行われ `OK` が返却される | 「ブレークポイントリスト」 `{RSPMinimalSet}` |
| TEST-DBG-08b | ブレークポイント固定容量超過 | ブレークポイント表が満杯 | 追加の`Z0`を送る | `E01`を返し、既存項目を維持して新規項目を追加しない | `debugger.md` |
| TEST-DBG-08c | PCの32bit幅の超過 | PC=0、7、0xffffffffを登録済み | `Z0,100000000,0`と`z0,100000000,0`を送る | 両方とも`E01`を返し、PCと既存配列を変更しない | `gdb_rsp_protocol.md` |
| TEST-DBG-09 | ブレークポイントヒットによる実行停止 | PC=0x100 にブレークポイント設定 | `c`（継続実行）送信 | PC=0x100 到達時に実行が停止し、`T05thread:01;`（SIGTRAP）が返却される | 状態遷移図 |
| TEST-DBG-10 | 単一命令ステップ実行 (`s`) | 停止状態 | `s` 送信 | ちょうど 1 命令だけ実行され、PC が進んだ状態で再び `T05thread:01;` で停止する | `{RSPMinimalSet}` |
| TEST-DBG-11 | プログラム正常終了 | 終端命令実行 | `c` 送信 | プログラム終了時に `W00`（正常終了）が返却される | 状態遷移図 |
| TEST-DBG-33 | yield 中の再開位置の保存 | 後方分岐、命令数上限、明示的な譲渡、IPC 待ちで中断 | 別の PC を `P0`、`G`、`s`、`c` で指定し、元の PC またはアドレス省略で再開 | 拒否時は `E01` を返し、レジスタ、基本ブロック、注釈位置、待機操作を維持。同一 PC でのステップ後は PC 変更も可能。ループは 0 を返し、ホスト呼出しは 1 回で結果 42 を得る | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-34 | モジュール間呼出しの停止位置 | 3 モジュールの呼出し列、WASM 関数とホスト関数の再 export | 最深の関数で個別・一括のレジスタ操作を行い、復帰先で再読出し。yield 後にアドレス付き続行とローカル操作を試す | 停止ごとにモジュール、関数、PC が一致し、呼出し元のローカル値 7、10 と復帰位置を維持。WASM では PC 3 を拒否して PC 5 から再開。ホスト関数のローカルは 0 を返し個別書込みを拒否。全経路で結果 42 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-35 | PC・SP 編集後の入力不足 | ルートと子モジュールの 2 語値 | `P0` で破棄命令へ移動し、別の実行で `P1` と子の `G` により選択直前の SP を 4 語に縮める | 実行前にトラップし、変更後の PC・SP・注釈位置とオペランドを保つ | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-36 | SP 編集後のグローバル書込み | 可変 i64 の初期値 7、グローバル上限 4096・4097 | `global.set` の直前に `P1` で SP を 1 語に縮める | 両形式の値幅フラグで入力不足を検出して書込み前にトラップし、PC・SP・注釈位置、オペランドと初期値 7 を保つ | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-37 | 積和のステップ | 10 B の f32 積和 | STRICT と FAST の先頭で 1 ステップ実行する | STRICT は PC が 2、FAST は PC が 10、注釈位置が 8 進む | [mac.test.ts](experiments/tssim/tests/mac.test.ts) |

### デバッガ協調
<!-- traceability: {OneRuntimeOneGuest} {Debug_Standard_Env} {DebuggerInterpreterComposition} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-DBG-12 | デバッグ無効時のゼロオーバーヘッド | デバッガ未接続 | 通常構成を実行 | 通常構成はデバッガを保持せず、デバッグ分岐のない実行経路を維持する | `{DebuggerInterpreterComposition}` |
| TEST-DBG-13 | アタッチ中のインタープリタ専用実行 | `Interpreter + Debugger` 構成でデバッガアタッチ | 実行 | アタッチ中は常にインタープリタが実行され、JITへの動的切替もハンドラテーブル切替も発生しない | `{DebuggerInterpreterComposition}` |
| TEST-DBG-15 | メモリassertの値照合 | ゲストメモリと期待バイト値を登録済み | 実行後のメモリを検査する | 一致する条件は違反なし、不一致のアドレス・期待値・実値を違反として記録する | `{Debug_Integrated}`、[`requirement_list.md`](docs/requires/requirement_list.md) |
| TEST-DBG-27 | 入口呼出しの再開権限 | ゲストタスクを PC 3 で停止 | `s` の後に両タスクを繰り返し実行し、`c` で再開。協調 yield とホスト呼出しも挟む | PC 5 で停止を保ち、ホスト呼出しはゲストタスクで実行される。正常終了時は結果 42 と W00 が一度だけ得られる | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-28 | 通信障害時の終了と回収 | デバッガ接続済み、保留割り込みあり | 部分送信後の例外、切断の例外、遅延失敗を注入し、全体終了の再要求と再起動を試す | 切断先に未送信分を一度だけ渡す。タスクと割り込みを回収し COOS が停止する。遅延失敗は旧セッションだけに記録される | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-29 | 停止抑止の有効範囲 | 再 export した `sched_yield` で中断し、PC 3・5 にブレークポイントを設定 | `c` の保留中または完了後、`s` またはローカルステップの完了後に、同じモジュールの別の関数を呼ぶ | いずれも PC 3 で停止する。保留中の旧 `c` は E01 を返し、新しい `c` で PC 5 まで進んで停止する | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-30 | 完走後の部分送信 | 直接実行の `c`・`s` とゲストタスクの `c` で完走 | 送信を 1 回 2 バイトに制限し、途中で 0 バイトにしてから再開する。ACK から送信不能のまま全体終了する場合も試す | 未送信中はタスクが残り、次のコマンドを読まない。通常は全体終了前に `+$W00#b7` を一度だけ渡してタスクが終了する。送信不能時は切断処理に全量を一度だけ渡す | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-31 | 別モジュールからの復帰時の停止 | 入口の call（PC 3）と復帰先（PC 5）にブレークポイントを設定 | `s` で別モジュールの関数に入り、直接実行とゲストタスクで `c` を送る。ローカルステップ後の再開も試す | PC 5 で停止し、次の `c` で結果 42 と W00 を得る | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-DBG-32 | 終了応答の初回書込み例外 | 直接実行の `c` と最終命令の `s` で完走 | W00 を含む最初の書込みで例外を発生させ、全体終了時の再送を成功または失敗させる | `c` では終了応答だけ、`s` では ACK と終了応答を再送する。再送失敗時は同じ未送信分を切断処理に一度だけ渡し、COOS が停止する | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |

### 実ソケット GDB RSP リモート接続・対話セッション
<!-- traceability: {RSP_Transport_Selectable} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-DBG-20 | TCP ソケットリッスンとクライアント接続 | GDBServer 起動 | クライアントが TCP 接続し `?` 送信 | `+` ACK と `$T05thread:01;#...` が返り、対話デバッグセッションが確立される | [`gdb_rsp_protocol.md`](docs/specs/gdb_rsp_protocol.md), [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| TEST-DBG-21 | ソケット経由の仮想レジスタ読み書き | セッション接続中 | `g` および `G` パケット送信 | TCP ストリーム経由で 20 個の仮想レジスタが正しく取得・変更される | [`gdb_rsp_protocol.md`](docs/specs/gdb_rsp_protocol.md), [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| TEST-DBG-22 | ソケット経由のメモリ検査・書き換え | セッション接続中 | `m` および `M` パケット送信 | TCP ストリーム経由でメモリが読み書きされる。JITキャッシュ操作は発生しない | `{MemoryBoundaryCheck}` |
| TEST-DBG-23 | ソケット経由のブレークポイント停止とステップ | セッション接続中 | `Z0` 設定後 `c` / `s` 送信 | 指定 PC で正確にトラップ停止し、単歩ステップ実行で 1 命令進む | [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| TEST-DBG-24 | プログラム完走通知とソケット正常切断 | 完走、継続待ち、応答の部分送信中 | ランタイムを終了し、二重破棄と送信停止も試す | 応答の後に終了パケット `Wxx` が 1 件だけ続く。送信停止時は未送信分を 1 回だけ通信層へ渡す。旧接続は切断される | [`gdb_rsp_protocol.md`](docs/specs/gdb_rsp_protocol.md), [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| TEST-DBG-25 | デバッガSinkの静的差し替え | `DebuggerSink`互換のテスト用物理Sinkを構成 | TCPを使わず同じRSPバイト列をSinkへ入出力する | GDBServerはRSP解析を維持したまま物理Sinkだけを差し替えられ、デバッガの状態制御と応答が同一になる | `RSP_Transport_Selectable`, [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| TEST-DBG-26 | チェックサム不一致パケットの破棄 | デバッグセッション接続中 | 不正な 16 進表記の `M` または総和が異なる `Z0` に正常な `?` を連結する。チェックサム途中での分割も試す | 不正な先頭には `-` だけを返し、メモリとブレークポイントを保存する。追加受信なしで次の受付時に `?` に応答する | `{RSPChecksumVerify}`, `gdb_rsp_protocol.md` |

### 実装上の注意点に対応する検証
<!-- traceability: {DebuggerInterpreterComposition} {RSPChecksumVerify} {WasmCodeSectionPC} {RspFragmentAssembly} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {DebuggerInterpreterComposition} | デバッガとInterpreter実行拡張の同時接続拒否 | JITネイティブ実行拡張を接続したNativeInterpreter | native dispatch前にDebuggerをattachする | attach時に`assert`し、DebuggerとJIT拡張を同じInterpreterへ接続しない | [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| {DebuggerInterpreterComposition} | アタッチ中のインタープリタ専用実行 | `Interpreter + Debugger` 構成 | デバッガをアタッチして実行する | アタッチ中もインタープリタだけが実行され、JIT実行器およびデバッグ専用ハンドラテーブルへの切替は発生しない | [`debugger.md`](docs/components/tier3_plugins/debugger.md) |
| {RSPChecksumVerify} | GDB RSP チェックサム照合と再送制御（通信化け耐性） | GDB リモートセッション接続中 | チェックサムが不一致の破損パケットを送信 | サーバーはパケットを破棄し、NAK（`-`）を返信してクライアントに再送を要求する。 | [`debugger.md`](docs/components/tier3_plugins/debugger.md)、[`gdb_rsp_protocol.md`](docs/specs/gdb_rsp_protocol.md) |
| {RspFragmentAssembly} | RSP応答の部分送信と複数yield跨ぎ | COOS上のGDBServerへ長い応答を要求し、送信可能量を制限する | 複数回の協調実行と`recv`でACKおよび応答フレームを受信する | ACKに続いて完全な`$...#xx`フレームが届き、応答の欠落・重複・順序変更がない。1回のyield/recvでの完了を前提にしない | [`debugger.md`](docs/components/tier3_plugins/debugger.md) |

## 3. テスト検証実績と網羅状況
<!-- traceability: {DebuggerInterpreterComposition} -->

### Python の 3 試験の移行先

[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) は実際の WASM をロードし、[gdb_rsp_protocol.md](docs/specs/gdb_rsp_protocol.md) に従って `T05thread:01;`、20 レジスタと Code section payload 相対 PC を検査する。旧例の命令添字、4 レジスタ、`S05` は期待値から外した。

- TEST-DBG-01・TEST-DBG-02・TEST-DBG-10 は `41 2a 41 08 6a 0b` を PC 3 から実行する。各 `s` の後に PC 5、7、8 とスタック [42]、[42, 8]、[50] を照合し、`c` で結果 50 と `W00` を確認する。
- TEST-DBG-08・TEST-DBG-09・TEST-DBG-26 は `Z0,3,1` の総和 0x146 に対して末尾 45 を拒否し、46 を受理する。登録枠 1 件で 5 から 1 を加算するループの PC 10 に停止し、再開後も同じ位置で停止する。最上位の値 5、9 と更新前のローカル変数を照合し、解除後の結果 15 を検査する。
- TEST-DBG-11 は 10 からのカウントダウンを `c` で完走し、結果 0 と `W00` を確認する。旧例が観測したのはループの終了だけである。関数別の回数・時間・呼出辺は [guest_profiler_test_spec.md](docs/qa/tier3_plugins/guest_profiler_test_spec.md) の TEST-PROF-08・TEST-PROF-10 で検証する。

移行した 3 試験とフレーム受信の回帰試験はリポジトリ直下で次を実行する。

```bash
node --test --test-isolation=none experiments/tssim/tests/handoffs.test.ts
(cd experiments/lean4 && lake build Fireball.Tier3)
```

### 既存の検証範囲

`TEST-DBG-01..TEST-DBG-03`、`TEST-DBG-03b`、`TEST-DBG-03c` は停止応答とレジスタ、`TEST-DBG-04..TEST-DBG-07` はメモリ境界、`TEST-DBG-08`、`TEST-DBG-08b` は登録と容量超過を扱う。`TEST-DBG-25..TEST-DBG-26` は Sink の選択と不正パケット破棄を区別して確認する。

パケット解析、仮想レジスタ、メモリの読書き、固定容量ブレークポイント、チェックサム拒否、注入Sink、実TCP接続を検査する。
TEST-DBG-15 は [scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) でメモリの期待値と実値を照合する。

実行制御はTier 2の`RuntimeComposer.compose_execution`がデバッグ有効構成へ結線する。
Tier 3の`InterpreterExecutionControl`は、同じ NativeInterpreter の `step` からデバッグ用の継続を再開する。
命令位置の停止判定は構成時に選択されたC++アスペクトが行い、比較するPCはCode section payload相対である。
デバッガの停止要求はフックの状態であり、通常Interpreterの1命令実行APIや実行時モードへ追加しない。
通常構成の`void`アスペクトでは`if constexpr`が停止フックを除去する。
RSPの`c`はホストへ命令ごとに復帰しない。
仮想レジスタ、operand stack、メモリは停止した実行状態を借用する。
ブレークポイントの固定長配列はDebuggerが単独所有し、C++フックは同じ配列を借用する。
QAブロックドライバはローダメタデータ取得と既存のブロック試験だけに使用する。
その独自handlerを、命令停止の証拠へ含めない。

`20 00 41 0a 6a 0b`と`local0=5`では、旧QA経路は1回の`s`で3命令を進め、関数body内オフセット6、stack=[15]まで進んでいた。
構成済みフックの経路では`PC(41 0a)=5`、stack=[5]で停止する。
次の`s`は`PC(6a)=7`、stack=[5,10]で停止する。
同じ状態から`c`を再開すると結果15で正常終了する。
この反例を通常の回帰テストへ変更し、xfail指定を除去した。
撤回した1命令APIを用いた試行の成功件数は、仕様適合の証拠に採用しない。

| 要求 | 独立した期待値と観測 |
| :--- | :--- |
| TEST-DBG-08c | 32bit最大PCを含む固定配列を保存し、幅超過を0へ丸めずE01で拒否する |
| `TEST-DBG-10, TEST-DBG-23` | `PC(41 0a)=5` / `PC(6a)=7`と全stackを照合し、同じ呼出しから結果15へ継続する |
| TEST-DBG-09, TEST-DBG-10 | ブロック内の停止命令をCode section payload相対PCで指定し、書いたlocal0=7を使用して結果17へ継続する |
| `TEST-DBG-10` | call/call_indirectで呼出し先の先頭、endで呼出し元の次命令へ止まり、結果12を得る |
| `TEST-DBG-10` | ifの真偽それぞれの固定PC列と全stackを照合する |
| `TEST-DBG-10` | 2回のloopのPC・値履歴を照合し、結果0へ継続する。実行時制御フレームは保持しない |
| `TEST-DBG-10` | 各停止後の全65536byteを照合し、後続storeの先行実行を検出する |
| `TEST-DBG-10` | 多byte LEB128とi64/f32/f64の固定PC・全生ワードを照合する |
| `TEST-DBG-10` | host importの引数7を1回だけ記録し、後続命令を先行実行しない |
| `TEST-DBG-10, TEST-DBG-11` | `PC(unreachable)`でs/cが停止し、global更新とW00を発生させない |
| `TEST-DBG-12` | 通常native入口は160byteのABI領域を使い、debug hookを有効化せず、構成時weaveを呼ばない |
| `TEST-DBG-12, TEST-DBG-13` | 2002命令のcが既存native stepの1回で完了する |
| {DebuggerInterpreterComposition} | [`debugger.md`](docs/components/tier3_plugins/debugger.md)、JITとDebuggerの同時構成を生成前に拒否する |
| `TEST-DBG-12, TEST-DBG-13` | 通常構成と2つのデバッグ構成の状態・ブレークポイントを相互に変更しない |
| TEST-DBG-20..TEST-DBG-24 | 実TCPのsでlocal.getだけを実行し、同じ状態から結果498とW00を得る |

実TCPの同じ結線はScenario 7と8でも検査する。

2026-10-01の局所回帰では、Debugger、GDB remote、Scenario 7と8の38件が成功した。
skipとxfailは0件だった。
通常ランナーは31スイート、672件が成功した。
局所回帰と通常ランナーの件数は重複する。
通常入口だけのリンク結果ではデバッガのアスペクトと入口シンボルが0件だった。
停止要求無視、ブレークポイント無視、trap PC誤記録、命令ごとの復帰の4変異を一時ライブラリへ入れた。
それぞれ対応する試験が失敗し、対象欠陥の反証能力を確認した。
この有限集合をmutation coverageの測定結果へ扱わない。

## 4. 未検証・スコープ外

- VSCode / J-Link 実機ハードウェアを物理接続したエンドツーエンド通信テスト。

- 全opcode、全trap原因、任意アドレス指定、および別関数へのPC書換えの組合せは網羅しない。
- TEST-DBG-12の絶対実行時間と実機の容量適合は未計測である。通常構成のフック除去と命令ごとのホスト復帰がないことを、絶対性能の測定へ読み替えない。
