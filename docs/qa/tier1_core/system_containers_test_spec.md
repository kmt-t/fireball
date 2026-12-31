# 静的コンテナ語彙 テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`system_containers.md`](docs/components/tier1_core/system_containers.md)
参照実装: [containers.ts](experiments/tssim/src/tier1_core/containers.ts)

検索ビューの単調縮小、ビット書き込みの近傍非破壊、探索範囲と参照回数を検証する。可変ストレージでは、固定容量、拒否時の状態保全、削除後の再利用、借用ビューへの追従を検証する。

## 2. テストケース一覧
<!-- traceability: {FixedCapacityStorage} {META_BinarySearch} {PackedBitView} {FlatViewNarrowing} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-CONT-01 | 登録値、不在キー、対数探索 | 0〜1024要素の整列済み表 | 先頭・中間・末尾・不在キーを検索する | キーの偶奇と範囲から得た期待値に一致する。キー参照は `bit_length(n) + 1` 回以下、値の取得は一致時の1回に限る | {META_BinarySearch} |
| TEST-CONT-02 | `narrow`の単調縮小性 | 任意のビュー | `narrow(lo, hi)`を連続適用 | 各段の区間が前段の部分集合になる（決して広がらない） | narrow 不変条件 |
| TEST-CONT-03 | `slice`の単調縮小性・境界クランプ | 任意のビュー | 区間外のfirst/lastを指定 | デバッグ時はassert、リリース相当では現在区間へクランプ | slice |
| TEST-CONT-04 | `flat_set_view.contains`は値を返さない | 集合ビュー | `contains(key)` | bool のみを返し、値列を保持しない | contains |
| TEST-CONT-05 | `bit_view`の隣接要素非破壊 | 2bit幅、複数要素 | 1要素を`put`で書き換え | 隣接要素のビットが変化しない | {PackedBitView} |
| TEST-CONT-06 | `bit_view`のバイト境界非依存slice | 非バイト境界のfirstでslice | slice実行 | ビット原点が端数を吸収し、正しく動作する | bit_view「バイト境界の制約を課さない」 |
| TEST-CONT-07 | `Bits`は1,2,4のみ許容 | Bits=3等の不正値 | BitView構築 | `static_assert`相当（TS では`assert`）で拒否される | 「8ビットの約数のみ」 |
| TEST-CONT-08 | 基数表による局所探索 | 空バケットを含む2範囲の表 | 登録値、空バケット、表外のキーを検索する | 結果が一致する。実体参照は選択範囲内で対数上限以下となる。空バケットと表外では実体を読まない | `radix_binary_tree_view` |
| TEST-CONT-10 | mapとsetの型分離 | - | 型定義を確認 | `flat_set_view`は値列フィールドを持たない（`flat_map_view`の特殊形として実装されていない） | 「なぜ4つに分けるか」 |
| TEST-CONT-11 | 所有と借用 | 不変ストレージを構築 | 複数回 View を取得する | 同じ記憶域を参照し、集合に値列がない | 固定容量ストレージと非所有ビューの分離 |
| TEST-CONT-12 | 生成時の整列と全要素保存 | 未整列でキーが一意の入力 | 読み取り専用ストレージを生成して全キーを検索する | キー順となり、全てのキーと値の対応を保存する。呼び出し側の入力を変更しない | Storage生成時のキー順 |
| TEST-CONT-13 | 静的ソート配列コンテナのソート維持挿入・削除 | 構築済みマップ | 要素挿入 / 削除 | 任意順序での挿入・削除後も常にペア配列の昇順ソート状態が維持され、二分探索の不変条件が保たれる | 静的ソート配列挿入・削除 |
| TEST-CONT-14 | 可変ストレージの固定長配列事前確保とエントリカウンタ管理 | 容量指定で可変ストレージ構築 | 新規挿入、既存キー更新、容量超過挿入および削除 | 固定長バッファと有効エントリ数を保ち、既存キー更新と新規挿入は`True`、容量超過の新規挿入は状態を変えず`False`、削除はインプレースシフトされて空き末尾スロットをクリアする | 「固定長配列と有効エントリカウント規約」, `{GLOBAL_Policy_Memory}`, `{META_NoStdVector}` |
| TEST-CONT-15 | 読み取り専用ビットビュー | 幅1・2・4の不変な状態列 | 全体と部分範囲を読み、公開APIと境界を検査する | 整数表現から導いた値と一致する。両ビューに`put`がない。範囲外の読み出しと拡張を拒否する | `ReadOnlyBitStorage` |
| TEST-CONT-16 | 非単調射影の索引順 | 元のキー順と射影順が異なる3キー | 生成・挿入・削除後に検索する | 登録値と不在結果が正しい。射影後の表外は挿入拒否・検索不在となり、表の内容と容量を保つ | `radix_binary_tree_view` |
| TEST-CONT-17 | マップと基数表の操作履歴 | 容量0〜8、射影なし・バイト順反転の索引 | 最大60回の挿入・更新・拒否・削除・クリアを行う | 各段で全内容と検索結果が辞書モデルに一致する。固定バッファ、末尾クリア、基数境界、借用追従を保つ | `{FixedCapacityStorage}` |
| TEST-CONT-18 | 集合の操作履歴 | 容量0〜8、重複を含むキー | 最大60回の挿入・拒否・削除・クリアを行う | 各段で全キーと所属判定が集合モデルに一致する。拒否と重複挿入では内容を保つ。固定バッファと借用追従を保つ | `{FixedCapacityStorage}` |
| TEST-CONT-19 | 多段ビット部分範囲への書き込み | 幅1・2・4、任意の初期バイト列 | 非バイト境界を含む多段sliceへ最大30回書き込む。範囲外添字と不正値も指定する | 整数モデルから導いた全バイト列に一致する。指定要素以外は保存される。拒否時は全バイトが不変である | {PackedBitView} |
| TEST-CONT-20 | 絞り込みの連続適用 | 空表を含む一意なキー列 | 2〜6回のキー範囲による絞り込みを行う | 線形フィルタで求めた部分集合と一致する。除外済みのキーを復元しない | {FlatViewNarrowing} |
| TEST-CONT-21 | ビット状態列の一括更新 | 最終バイトに未使用領域を持つ幅1・2・4の表 | 借用後にfill・put・clearを行う | 全論理要素と借用ビューへ更新が反映される。裏打ちバッファの同一性と容量を保つ | {PackedBitView} |
| TEST-CONT-22 | 可変 map / set の部分 View 失効 | 全体と多段の部分 View を借りる | 既存値更新、重複、拒否、不在削除、追加、削除と再挿入、全消去を行う | 値更新に追従し、キー追加・削除の成功と全消去で部分 View の再使用を assert で拒否する。全体 View は有効である | {FlatViewNarrowing}、{FixedCapacityStorage} |

### 形式検証の確認項目
<!-- traceability: {META_BumpAllocator} {FixedCapacityStorage} {PackedBitView} -->

基本コンテナは [Containers.lean](experiments/lean4/Fireball/Tier1/Core/Containers.lean)、ビット詰めビューの整列と区間は [PackedBitView.lean](experiments/lean4/Fireball/Foundation/PackedBitView.lean) で証明する。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-CONT-01 | BumpArena 非重複確保とリセット | `bump_alloc_non_overlapping`, `bump_reset_zero` | `sorry` なしで証明成立 |
| FORMAL-CONT-02 | 固定長リングの有界性と満杯拒否 | `ring_push_bounded`, `ring_full_rejects` | `sorry` なしで証明成立 |
| FORMAL-CONT-03 | BitSet 書き込みの直交性 | `bitSet_get_same`, `bitSet_get_other` | `sorry` なしで証明成立 |
| FORMAL-CONT-04 | ビット詰めビューの区間と整列 | `slice_valid`、`element_fits`、`disjoint` | 絞り込みで構築条件を保存し、各要素が記憶域内の単一バイトに収まり、異なる要素のビット区間は重ならない |
| FORMAL-CONT-05 | 半開区間内の二分探索 | `FlatSearch.boundary_exact` | 比較述語が境界の手前だけで真なら、区間長が $2^k$ 未満のとき、比較予算 $k$ で境界を返す |
| FORMAL-CONT-06 | 基数境界の差分更新 | `FlatSearch.bucket_insert` | 基数 p の要素の追加・削除で変化するのは p より後の境界のみで、増減幅は1となる |

### 実装上の注意点に対応する検証
<!-- traceability: {FixedCapacityStorage} {PackedBitView} {FlatViewNarrowing} {FlatSetViewIndependent} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {PackedBitView} | `bit_view`の許可ビット幅と拒否境界 | 1/2/4bitと3/5/8bitの候補がある | 各ビット幅で構築を試行する | 正本で許可する1/2/4bitでは構築でき、3/5/8bitでは拒否される | [`system_containers.md`](docs/components/tier1_core/system_containers.md) |
| {PackedBitView} | 原点と区間の境界 | 2 バイトの記憶域を用意する | 2 bit 幅・原点 7、4 bit 幅・原点 2、末尾超過を試し、整列した要素を二段階で切り出して書く | 不正な構築は記憶域を変更せず拒否する。バイト境界以外でも要素境界から切り出せ、隣接要素は変化しない | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |
| {FlatViewNarrowing} | ビューの単調縮小性（親スパン拡張の絶対禁止） | 任意の構築済みビュー | 親ビューの境界外（`first < self.first` または `last > self.last`）を指定して `slice` | デバッグビルドではアサーション違反で停止し、リリースビルドでは未定義動作を避けるため現在の区間へクランプする（いずれの場合もビューは縮小のみ可能で親境界を超えて拡張されない）。 | [`system_containers.md`](docs/components/tier1_core/system_containers.md), `{FlatViewNarrowing}` |
| {FlatSetViewIndependent} | `flat_set_view` と `flat_map_view` の型分離（不要メンバの排除） | 集合判定コンテナの構築 | フィールド構成を走査 | `flat_set_view` は値列スパンを持たず、キー列だけで所属判定できる。 | [`system_containers.md`](docs/components/tier1_core/system_containers.md) 「なぜ4つに分けるか」 |
| {FixedCapacityStorage} | ミュータブルストレージの動的拡張禁止と借用中Viewへの動的伝播 | 可変ストレージ構築とView借用 | 要素追加・削除 | 動的な再確保を一切行わず固定長バッファ内でインプレースシフトが完結する。借用中の全体ViewはStorageのcount更新とシフト済みバッファに即座に追従して正しく二分探索できる。 | [`system_containers.md`](docs/components/tier1_core/system_containers.md), `{GLOBAL_Policy_Memory}`, `{META_NoStdVector}` |

## 3. テスト検証実績と網羅状況

[system_containers.test.ts](experiments/tssim/tests/system_containers.test.ts) の試験名に `TEST-CONT-01..TEST-CONT-08`、`TEST-CONT-10..TEST-CONT-22` を記す。旧 Python のビット操作、検索・絞り込み、集合、基数表、整列と満杯時の操作は TS の実体を使って検査する。01・04・08 はキー列への実アクセスを記録し、17・18 は独立した辞書と各操作後に照合する。ローダーの同一ハッシュ候補と区間逆引きは [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) で確認する。

- ルートから `node --test --test-isolation=none experiments/tssim/tests/{system_containers,containers_vmmio_loader}.test.ts` で実行する。
- `npm --prefix experiments/tssim run bench:lookup` で [low_latency_lookup_bench.ts](experiments/tssim/benchmarks/low_latency_lookup_bench.ts) を実行する。整数キー表の先頭、中央、末尾、範囲内の欠番、上限外を同じ比率で引く。URI のハッシュ算出と文字列照合は含まない。
- 両方式の期待値を検査し、ウォームアップ後に順序を交替して各6回測る。各回で合計値を照合し、1検索当たりの時間の中央値を取る。千件から百万件への時間の増加倍率が、二分探索では線形探索の1/5未満であることを確認する。比較回数の上限は時間と独立に検査する。

2026-12-29、Linux x86_64、AMD Ryzen 3 7335U、Node.js v24.22.1 の実測値。各条件で成功6回、失敗・スキップ各0回。キー数を千倍にした際の増加倍率は二分探索3.02倍、線形探索3212.52倍だった。

| キー数 | 二分探索 (ns/検索) | 線形探索 (ns/検索) |
| ---: | ---: | ---: |
| 1,000 | 53.1 | 302.9 |
| 10,000 | 79.1 | 5,679.8 |
| 100,000 | 106.4 | 56,334.0 |
| 1,000,000 | 160.5 | 972,961.0 |

## 4. 未検証・スコープ外

- C++23実装のゼロコスト性、物理配置、標準ソート関数の採用は別途コードレビューおよび実機・ベンチマーク検証で扱う。
- 性質ベース検証は容量0〜8、有限のキー領域、有限長の操作列を対象とし、全入力や全履歴の完全探索は主張しない。
- TS の契約違反は assert で検証する。C++ のリリースビルドにおける範囲外 slice のクランプは未検証。
- `RingBuffer`と`StaticVector`の個別API契約は本ケースIDへ混在させない。ログのFIFO・上書きはロギングのテスト仕様を正本とする。
