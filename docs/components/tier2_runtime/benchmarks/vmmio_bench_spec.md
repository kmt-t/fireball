# vMMIO アドレス変換 ベンチマーク仕様書 (vMMIO Benchmark Specification)

## 1. 目的と対象範囲
<!-- traceability: {vMMIO_TrapAndEmulate} {PhysicalPassthrough} {DynamicMmap} {UnifiedAccessModel} {META_FlatMapIndexed} {META_RestrictedPhysicalAccess} -->

正本: [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)

本ベンチマークは、vMMIO仮想アドレス空間（Bit 31 == 1、Stage 2 / 3）を対象とする。ソフトウェアTLBのヒット遅延、TLBミス時のPTE探索、およびFunction Codeごとのディスパッチ遅延を測定する。

## 2. ベンチマーク測定項目一覧
<!-- traceability: {GOTCHA-VMMIO-02} -->

BENCHMARK-VMMIO-01..BENCHMARK-VMMIO-04 ではヒットと再登録を分け、同じページ列で探索コストを比較する。デバイス配送（BENCHMARK-VMMIO-05）と解除後の拒否（BENCHMARK-VMMIO-06）は成功経路の平均に含めない。

| ベンチマーク ID | 測定対象 | 計測単位 | 合格基準 | 紐付け |
| :--- | :--- | :--- | :--- | :--- |
| **BENCHMARK-VMMIO-01** | Direct-Mapped TLBのヒット遅延 | ns/hit, M ops/sec | ヒット解決が $O(1)$ で完了する | `runtime_vmmio.md` |
| **BENCHMARK-VMMIO-02** | Folding XORハッシュの計算遅延 | ns/op, M ops/sec | ハッシュ計算が均等分散し、低コストである | `runtime_vmmio.md` GOTCHA-VMMIO-02 |
| **BENCHMARK-VMMIO-03** | TLBミス時のPTE探索と再登録 | ns/walk, M ops/sec | 二分探索によるPTE解決を計測する | {META_FlatMapIndexed} |
| **BENCHMARK-VMMIO-04** | TLBヒットとPTE探索の相対性能 | Ratio | TLBヒットがPTE探索より高速である | `runtime_vmmio.md` {META_RestrictedPhysicalAccess} |
| **BENCHMARK-VMMIO-05** | vMMIO にマップした静的デバイスへのアクセス（ホスト import の syscall を除外） | ns/dispatch | ハンドラ呼出しの遅延を記録する | `runtime_vmmio.md` |
| **BENCHMARK-VMMIO-06** | マッピング解除後の未登録ページ検出 | ns/check, trap rate | `TRAP_UNREGISTERED_PAGE`を検出してアクセスを遮断する | {META_RestrictedPhysicalAccess} |

通常アクセスでは管理情報の現在の所有者と実行タスクを照合し、マッピング解除ではPTEとTLBを削除して未登録ページとして遮断する。動作の正本は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) とする。

## 3. TS での再現手順
<!-- traceability: {vMMIO_TLB} {META_FlatMapIndexed} -->

[translation.ts](experiments/tssim/benchmarks/vmmio/translation.ts) を Node.js 24 以上で実行する。

```sh
cd experiments/tssim
npm run bench:vmmio
```

SHM 単体の PTE 上限 16 件から TLB 16 枠、シフト (4, 5) を計時外で導出する。8 ページずつの SHM を 2 件用意し、先頭を 0 と 8 に置く場合と、0 と 16 に置く場合を比較する。全ページを事前に読み込み、同じ順序で 131072 回読む。前者は全ヒット、後者は全ミスとなることをカウンタの差で確認する。読出し値の総和も照合する。04 は探索時間の中央値をヒット時間の中央値で割った値とする。

02 は同じシフトとマスクで 20 bit の全 VPN を走査し、16 枠の出現回数を計時外で照合する。05 は固定 IPCR ページ内の 16 語をハンドラ経由で読み、06 は事前に読み込んだ全ページを解除して未登録エラーを数える。全件が未登録となることを要求する。

3 回の予備実行後、計測順を交互に反転して 9 回の中央値を表示する。表示値にはループと結果の集計を含む。Node.js の版、OS、CPU アーキテクチャを併記し、実機のサイクル数や計算量の証明には用いない。
