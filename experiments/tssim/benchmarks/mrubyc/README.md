# mruby/c 共通リファレンス（課題 49-A）

[reference.rb](reference.rb) は 1 から 100 の平方を配列に積み、逆順で取り出して加算する。期待値を `n(n+1)(2n+1)/6` から独立に計算する。mruby 4.0.0 の mrbc で生成した RITE0400 形式の 251 B を [reference.hex](reference.hex) に固定した。Ruby コンパイラはゲストに含めない。

[reference.c](reference.c) は mruby/c 4.0.0 の低水準 API で 1 VM を起動する。rrt0 はリンクせず、浮動小数点は既定の double、固定プールは 16 KiB とする。毎回新しいプロセスまたはインスタンスで `run()` を一度だけ呼ぶ。正常完了時は 0 を返し、`result()` が指す `result_size()` バイトが標準出力に相当する。末尾の改行を含む。Wasm 版は HAL が出力を直接捕捉する。wasi-libc の数値書式処理が参照する FD 操作 3 個は、開いた FD が存在しないため BADF を返す。

## 再現手順

Linux x86-64、Node.js 24、Bash、xxd、WABT、Clang と wasm-ld 21.1.8、wasi-libc、Arm Toolchain for Embedded 23.1.0 の clang・ld.lld・llvm-size を使った。mruby/c の[公式リリース](https://github.com/mrubyc/mrubyc/releases/tag/release4.0.0)から生成済みヘッダ付きアーカイブを初回に取得し、SHA-256 を検証する。手元のアーカイブを使う場合は `MRUBYC_ARCHIVE` に絶対パスを指定する。

```bash
cd experiments/tssim/benchmarks/mrubyc
bash build.sh
bash check.sh
```

- `WASI_SYSROOT` は `include/wasm32-wasi` と `lib/wasm32-wasi/libc.a` の親（既定は `/usr`）。計測時は Ubuntu の `wasi-libc 0.0~git20250726.3f7eb4c-4` を使用した。`CC_HOST`、`WASM_LD`、`CC_ARM` で各ツールを指定できる。
- `MRBC` に mruby 4.0.0 の mrbc の絶対パスを指定すると、Ruby ソースから再コンパイルして固定入力とバイト単位で照合する。
- [build.sh](build.sh) は `-Oz` で通常版とプール計測版を別に生成する。Wasm の `--compress-relocations` は再配置後に即値の余分なバイトを取り除き、`call_indirect` のテーブル番号 0 も 1 B にする。
- [check.sh](check.sh) と [check.ts](check.ts) は同じ入力の埋め込み、終了状態、出力、import なしのインスタンス化、メモリの初期・最大 1 ページを検査する。Fireball と WAMR に渡すファイルは `build/wasm/plain.wasm`。生成物と外部ソースは `build/` に置き、配布時には各依存物のライセンスを確認する。

## 測定結果

2026-12-31、通常版のサイズをバイト単位で記録した。Native ホスト版と Node.js の Wasm 版は通常版・計測版ともに終了値 0、出力 `338350` と改行を確認した。

| 対象 | 格納量 | 静的RAMまたはリニアメモリ |
| --- | ---: | ---: |
| Linux x86-64 Native | 102,052 | 26,208 |
| Cortex-M33 部分リンク | 50,148 | 18,886 |
| Cortex-M33 ライブラリ解決後 | 59,328 | 18,900 |
| wasm32 | 99,293 | 静的領域の終端 32,960、C スタック予約込みの終端 41,152、論理上限 65,536 |

ELF は llvm-size の text + data と data + bss を集計した。静的 RAM にプールを含む。ホスト版は動的ライブラリを除く。Cortex-M33 は run・result・result_size を根に部分リンクし、次に標準ライブラリと ABI 補助関数を解決した。ボード起動処理、スタック、最終配置の余白を除く。実機実行は未確認。

Wasm はファイル全体を数えた。初期データは 1,024 番地から始まり、静的領域にプールを含む。C スタックの予約は 8,192 B。通常版の実行前後で内容が変わった 4 KiB ページは 3、4、5、7、8、9、10 の 7 枚。初期化時の書込みや実行中に元に戻った値はこの差分から分からない。物理 RAM のピーク算出にはメモリの配置と実行時の書込みの計測が必要になる。

| 計測版 | 使用中ブロックの最大観測値 | プール内管理領域 | 合計 |
| --- | ---: | ---: | ---: |
| Linux x86-64 | 7,340 | 672 | 8,012 |
| wasm32 | 6,160 | 344 | 6,504 |

プール初期化直後から VM 終了までの `MRBC_USE_ALLOC_PROF` による観測値に、`mrbc_alloc_statistics` の total − used − free を加えた。上流の `mrbc_raw_alloc_no_free` にはプロファイラを呼ばない経路がある。表の合計は観測値であり、断片化を含めて起動を保証できる最小プール量は未確定。計測版の Wasm は 99,864 B。

[最小構成の予算](../../../../docs/architecture/resource_budget_estimation.md) に対し、通常版をそのまま ROM に置くとゲスト単体で 989 B 超える。定義関数は 413、import は 0。Minimal と Standard の関数上限 256 を超える。課題 49-B で Fireball の Loader と実行経路を評価する。
