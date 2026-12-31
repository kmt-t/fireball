# 静的コンテナ語彙 コンポーネント設計書 {VERIFY_BENCHMARK} {VERIFY_LLM}
<!-- evidence:
     benchmark: experiments/tssim/benchmarks/low_latency_lookup_bench.ts
     implementation: experiments/tssim/src/tier1_core/containers.ts
     test: docs/qa/tier1_core/system_containers_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_FlatMapIndexed} {META_BinarySearch} {META_NoStdVector} {GLOBAL_Policy_Memory} {META_ZeroCostAbstraction} {GLOBAL_StaticScalability} -->
本コンポーネントは、Fireball 全体で共有されるコンテナ語彙を定義する。複数の Tier が同じ参照パターンを必要とするため、各所で個別に説明せず本書を型定義の正本とする。

検索語彙は **3 種類（Set / Map / RadixBinaryTree）× 2 世代（ReadOnly / Mutable）× Storage / View** で構成する。View は各種類に1つだけ存在し、常に読み取り専用である。Bit は検索語彙とは別の密な状態表である。

| 型 | 答える問い | 参照方法 | 主な用途 |
| :--- | :--- | :--- | :--- |
| `ReadOnlyFlatMapView` | 「キー `K` に対応する値は何か」 | 絞り込み + **二分探索** $O(\log n)$ | vMMIO PTE表、IPCサービスレジストリ |
| `ReadOnlyFlatSetView` | 「キー `K` は含まれるか」 | 絞り込み + **二分探索** $O(\log n)$ | ブレークポイントPC集合、vMMIO許可アドレス範囲 |
| `ReadOnlyRadixBinaryTreeView` | 「キー `K` に対応する値は何か（基数＋二分探索）」 | **Radix Table** ($O(1)$) + **有界二分探索** $O(\log n)$ | 大規模な整列済みキー列の区間検索 |
| `fireball::bit_view<Bits>` | 「添字 `i` の状態は何か」 | 添字による**直接参照** $O(1)$ | 権限ニブル、フラグ列 |

**なぜ 4 つに分けるか**:
- **map と set を分ける**: 集合は値列を持たない。`Value` を `void` や擬似型で埋めた map として表現すると、存在しない値列に対する参照を型が持ち続けることになる。集合の問いは「含まれるか」であって「何が入っているか」ではないため、返すものも真偽であり値ではない。
- **純粋 flat_map と Radix Binary Tree を分ける**: `radix_binary_tree_view` は基数プレフィックスによる $O(1)$ 粗索引境界テーブル（Radix Table）と、境界内に有界化されたソート済みキー列の二分探索を統合した複合ビューである。手動の `slice().find()` を都度組み合わせる代わりに、型として不変条件（$O(1)$ 境界解決 + $O(\log n)$ 局所探索）をカプセル化する。
- **探索する型と探索しない型を分ける**: `bit_view` は、疎なキー空間の探索構造ではない。密な添字空間を扱うビット詰め表である。キー列を持たない `flat_map_view` の特殊形として表すことは技術的には可能である。しかし、「`flat_*_view` は二分探索する」という期待を裏切る。密な状態表を探索対象と誤解させるおそれもある。

### 非所有ビューと実体ストレージの体系化マトリクス (Storage & View Matrix)
<!-- traceability: {GLOBAL_Policy_Memory} {GLOBAL_StaticScalability} {META_NoStdVector} {OneRuntimeOneGuest} -->
メモリ所有権とビューを厳格に分離し、要素の追加（`insert`）や削除（`remove`）等の変更操作はすべて **可変ストレージ（Mutable Storage）** の責務とする。非所有ビュー（View）は探索・走査に専念し、一切の変更操作を提供しない。また、下位互換用のエイリアスは全廃し、正規のクラス名のみを直接使用する。

所有権は単一の Storage が持つ。Storage 自身は View をメンバとして重複保持しない。検索する側は Storage の生存期間内で全体 View を借用し、繰り返し検索する経路では同じ View を再利用できる。

| 種類 | ReadOnly Storage | Mutable Storage | 非所有 ReadOnly View |
| :--- | :--- | :--- | :--- |
| **FlatSet** | `ReadOnlyFlatSetStorage<K>` | `MutableFlatSetStorage<K>` | `ReadOnlyFlatSetView<K>` |
| **FlatMap** | `ReadOnlyFlatMapStorage<K, V>` | `MutableFlatMapStorage<K, V>` | `ReadOnlyFlatMapView<K, V>` |
| **RadixBinaryTree** | `ReadOnlyRadixBinaryTreeStorage<V>` | `MutableRadixBinaryTreeStorage<V>` | `ReadOnlyRadixBinaryTreeView<V>` |

Storage は生成時および変更時にキー順を維持する。RadixBinaryTree の Storage は整列済みエントリに加えて Radix Table も更新する。なお TS 参照実装（`MutableRadixBinaryTreeStorage`）では挿入・検索・削除のすべてを `project(key)` 変換後のキーに対して行うため、可変 Radix では同一射影値へ衝突しない単射な `KeyProjection` を前提とする（不変索引の `ReadOnlyRadixBinaryTreeView` のみ同一ハッシュバケット内の述語走査を許す）。検索・絞り込みは各 View の責務とし、Storage に検索メソッドを追加しない（View 取得は C++ 契約の `view()` に対し、TS 参照実装では不変 Storage が `asView()`・可変 Storage が `view()`、削除は TS が `remove()` を用いる）。

`BitView`、`ReadOnlyBitStorage`、`MutableBitStorage`、`RingBuffer`、`StaticVector` はこの検索コンテナ行列の対象外であり、密な状態表または順序付き逐次コンテナとして独立に定義する。

**固定長配列と有効エントリカウント規約 ({FixedCapacityStorage})**: <!-- definition: {FixedCapacityStorage} -->
- **固定長事前確保バッファ**: `mutable_*_storage` は、動的リサイズ（`std::vector` 等のヒープ再確保）を完全に禁止する。インスタンス化時に `Capacity` サイズの固定長内部バッファを一括して事前確保する。
- **有効エントリカウンタ (`count`)**: バッファ内に格納されている有効なエントリ数を整数値で追跡する（`0 ≤ count ≤ Capacity`）。
- **容量上限到達時の動作**: 未登録キーの `insert` 呼び出し時、`count ≥ Capacity` であればメモリ再確保を行わず即座に `false` を返却する。既存キーの更新は `count` を増加させずインプレースで上書きし `true` を返却する。
- **インプレースシフト削除とスロットクリア**: 要素削除時はバッファ内で要素をインプレースで前方にシフトし、空いた末尾スロットは即座に初期値へクリアして `count` をデクリメントする。
- **全体 View の追従**　可変 Storage が貸し出す全体 View は、常に固定バッファの先頭 `count` 要素を参照する。追加・削除・シフト・全消去を反映し、実体を複製しない。
- **部分 View の失効**　可変 map / set から `slice`・`narrow` で切り出した区間は、多段の切り出しも含め、キー追加・削除の成功時と全消去時に失効する。件数が戻っても復活しない。失効後の検索、再絞り込み、件数・空判定は契約違反として assert で検出する。既存値の更新は部分 View に反映する。重複挿入、満杯拒否、不在キーの削除では失効しない。
- **可変 Radix の上限**　エントリ容量と別にバケット数 $K$ を構築時に指定し、境界表を $K+1$ 要素で固定する。射影後の基数 $p$ が $K$ 以上なら挿入は状態を変えず `false`、検索と削除は不在とする。
- **アロケータからのメモリ供給とライフサイクル管理 (`OneRuntimeOneGuest`)**:
  各ストレージコンテナは、外部から渡された連続メモリ領域（`std::span` またはアロケータにより切り出されたバッファスライス）を受け取ってゼロアロケーションで初期化できる。ストレージのメモリ供給とライフサイクルは、使用する層（ゲストまたはシステム基盤）に応じて以下のように直交分離される。
  - **ゲスト層（WASMモジュール内）**: 1ランタイム1ゲスト原則（`OneRuntimeOneGuest`）のもと、モジュールロード時に親ランタイムの専用バンプアロケータから各コンテナの裏打ちストレージ（RAM/XN）が順次切り出される。モジュール破棄時は個別オブジェクトの破棄走査を行わず、アリーナごと $O(1)$ で一括解放される。
  - **システム層（カーネル・仮想化基盤）**: COOS カーネル、vMMIO コントローラ、IPC ルータ、メモリマネージャ、デバッガ等のシステム基盤が常駐・運用するシステムコンテナの裏打ちストレージは、固定容量バッファまたは固定長システムヒープを管理するシステム用アロケータ（`System_Allocator`）から供給される。システム稼働中に発生するタスクの登録/終了、PTE マッピングの増減、チャネルの登録/破棄に対して、コンテナやエントリ単位での個別解放（`deallocate`）と再利用を決定論的に実現する。

**標準の `std::flat_map` / `std::flat_set` を採用しない理由**:
C++23 標準の `std::flat_map` / `std::flat_set` はコンテナアダプタであり、既定の下位コンテナに `std::vector` を使う。そのため、無制約な動的再確保に伴うレイテンシ揺らぎとメモリ断片化を排除する制約に抵触する。本アーキテクチャでは、用途別アロケータまたは固定長バッファと `count` の追跡による決定論的かつ安全なストレージを採用する。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 1 (主要システムコンポーネント: Primary Component)** に属する。実行時の振る舞いも状態も持たないヘッダオンリーの型語彙（Vocabulary）であり、各 Tier（Tier 2 の vMMIO、Tier 3 の JIT エントリ検索等）は本書で定義された非所有ビュー型（`flat_map_view`, `flat_set_view`, `radix_binary_tree_view`, `bit_view`）を利用して具象データを操作する。JITエントリ集合は少数の疎キーであるため`flat_map_view`を使い、Radix索引は基数表の容量を確保できる大規模索引に限る。本書は下位 Tier の具象データ構造や内部ヘッダには一切依存せず、純粋な型語彙の提供に専念する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {META_FlatMapIndexed} {META_BinarySearch} {GLOBAL_StaticScalability} -->
- **`flat_map_view<Key, Value>`**: **AoS（Array of Structures）構造**を採用し、昇順ソート済みのエントリ配列（`std::span<const flat_map_entry<Key, Value>>`）の非所有ビューで構成される疎マップ。キーと値のペアを単一配列で連続保持し、C++ 標準の `std::sort`（`constexpr` 対応）や `std::lower_bound` をそのまま利用できる。
- **`flat_set_view<Key>`**: 昇順ソート済みのキー列のみを指す非所有ビュー。所属判定を行う。
- **`radix_binary_tree_view<Key, Value, RadixShift>`**: 基数テーブル（Radix Table / $O(1)$ スカラー開始インデックス配列：サイズ $K+1$、バケット $p$ の区間は `[table[p], table[p+1])`）とソート済みエントリ配列の局所二分探索をカプセル化した多段索引ビュー。
- **`bit_view<Bits>`**: 1 要素が 1 バイト未満の密なビット詰め表を指す非所有ビュー。添字で直接読み書きする。

### 3.2 内部ブロック図
<!-- traceability: {META_FlatMapIndexed} {META_BinarySearch} -->
```mermaid
%% not-a-topology: Shape of the container vocabulary
graph LR
    OWN["各コンポーネントが所有する実体<br/>constexpr ROM 配列 / static 配列"]
    FMV["flat_map_view Key,Value<br/>sorted keys + values"]
    FSV["flat_set_view Key<br/>sorted keys only"]
    RBTV["radix_binary_tree_view Key,Value<br/>Radix Table + sorted entries"]
    BV["bit_view Bits<br/>packed states, dense"]
    COARSE["粗索引<br/>Bank / FC tier / URI scheme"]
    R1["optional Value : O(log n)"]
    R2["bool : O(log n)"]
    R3["state : O(1)"]
    R4["optional Value : O(log n)"]

    OWN -- "view over" --> FMV
    OWN -- "view over" --> FSV
    OWN -- "view over" --> RBTV
    OWN -- "view over" --> BV
    COARSE -- "bounds" --> FMV
    COARSE -- "bounds" --> FSV
    FMV -- "narrow / slice" --> FMV
    FSV -- "narrow / slice" --> FSV
    RBTV -- "find" --> R4
    BV -- "slice" --> BV
    FMV -- "find" --> R1
    FSV -- "contains" --> R2
    BV -- "at / put" --> R3
```

### 3.3 主要なクラス・構造体・配列・定数

#### 疎マップビュー（flat_map_view）
<!-- traceability: {META_BinarySearch} {META_ZeroCostAbstraction} {META_FlatMapIndexed} -->
AoS（Array of Structures）構造に基づく、昇順ソート済みの (Key, Value) ペア配列に対する非所有ビュー。粗索引による範囲絞り込みと二分探索を合成し、$O(\log N)$ でキーを特定して対応する値を取り出す。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| エントリ配列区間 | 昇順ソート済みの (Key, Value) ペア配列への読み取り専用ビュー（二分探索対象） | データ範囲 | `std::span<const flat_map_entry<Key, Value>>` |

#### 疎集合ビュー（flat_set_view）
<!-- traceability: {META_BinarySearch} {META_ZeroCostAbstraction} -->
ソート済みキー列のみに対する非所有ビュー。値列を持たない。

**型分離の設計理由と不変条件 (`{FlatSetViewIndependent}`)**: {FlatSetViewIndependent} <!-- definition: {FlatSetViewIndependent} -->
`flat_set_view` を `flat_map_view` のダミー値付き特殊形として実装せず独立した型としているのは、不要な値列ポインタの保持によるメモリおよびレジスタ浪費を完全に防ぐためである。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| キー区間 | 対象区間のキーへの読み取り専用ビュー | データ範囲 | `std::span<const Key>` |

**共通の不変条件（map / set）**: キー区間の要素は狭義単調増加であり、重複キーは存在しない。この不変条件が二分探索の正当性を与える。ビューの生成元がこれを破った場合の挙動は未定義である。

**共通の設計上の性質（map / set）**:
- **借用の表現**　C++ の不変な範囲は単一スパン（ポインタと長さ）で表す。可変 Storage では全体 View が現在の件数を参照し、部分 View は取得時の構造変更世代を照合する。TS はキー列と値列を分けて借用する。いずれも集合には値列を持たせない。
- **合成可能**: 絞り込み操作は同じビュー型を返すため、粗索引による絞り込みを多段に重ねられる。
- **添字の取り違えを型で防ぐ**: 生の開始・終了インデックス対を返す設計では、呼び出し側が誤った配列と組み合わせても検出できない。ビューは区間を 1 つの値として束ねるため、この誤りが表現できない。

#### ビット詰めビュー（bit_view）
<!-- traceability: {GLOBAL_StrictMemoryLimit} {META_ZeroCostAbstraction} -->
1 要素が 1 バイト未満の密な状態表を指す非所有ビュー。**探索を行わない**——添字による直接参照のみであり、索引化による検索最適化の対象外である。

ビューが保持する状態は、裏打ちバイト列 `storage_`、論理要素 0 のビット位置 `origin_`、および論理要素数 `count_` の3メンバである。`storage_` は `put()` を許すため可変バイト列ビューだが、ビュー自身は記憶域を所有せず、区間情報も不変である。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 記憶域 | ビット詰めされた状態列の格納領域 | データ範囲 | `std::span<std::byte>` |
| ビット原点 | 記憶域先頭から論理要素 0 までのビットオフセット | ビット位置 | 32bit符号なし（`slice` の端数を吸収） |
| 要素数 | 区間が保持する論理要素数 | エントリ数 | 32bit符号なし |

状態表のメモリ密度を明示し、保持量を用途に応じて抑えるため、本語彙はビット幅を型の一部として扱う。実機ごとの容量適合性は対象プラットフォームで検証する。

| `Bits` | 1バイトあたり要素数 | 本プロジェクトでの用途 |
| ---: | ---: | :--- |
| 1 | 8 | 真偽フラグ列 |
| 2 | 4 | 4 状態の密な列 |
| 4 | 2 | vMMIO PTE の権限ニブル |

**設計上の制約**:
- `{PackedBitView}` の幅・原点・範囲の条件を構築時に満たす。幅は型の `static_assert` で検査する。8 ビット以上の表には `std::span<T>` を使う。
- `slice()` の開始添字にバイト境界の制約を課さない。ビット原点フィールドが端数を吸収する。
- 読み出しは `(byte >> shift) & mask` に展開する。マスクはビット幅で決まり、シフト量はビット位置の下位 3 ビットで決まる。
- 書き込みは同一バイト内の読み出し・マスク・書き戻しで完結し、隣接要素のビットを破壊しない。

```text
// inc/fireball_containers.hxx での定義形式 (C++23)
namespace fireball {

template <class Key, class Value>
struct flat_map_entry {
  Key key;
  Value value;
  constexpr auto operator<=>(const flat_map_entry& other) const noexcept {
    return key <=> other.key;
  }
  constexpr auto operator==(const flat_map_entry& other) const noexcept -> bool {
    return key == other.key;
  }
};

// 疎マップ: ソート済みペア列（AoS）に対する絞り込みと二分探索。値を返す。
template <class Key, class Value>
class flat_map_view {
 public:
  constexpr explicit flat_map_view(
      std::span<const flat_map_entry<Key, Value>> entries) noexcept;
  constexpr auto narrow(const Key& lo, const Key& hi) const noexcept -> flat_map_view;
  constexpr auto slice(std::size_t first, std::size_t last) const noexcept -> flat_map_view;
  constexpr auto find(const Key& k) const noexcept -> std::optional<Value>;
  constexpr auto size() const noexcept -> std::size_t;
  constexpr auto empty() const noexcept -> bool;
};

// 疎集合: 値列を持たない。所属のみを答える。
template <class Key>
class flat_set_view {
 public:
  constexpr auto narrow(const Key& lo, const Key& hi) const noexcept -> flat_set_view;
  constexpr auto slice(std::size_t first, std::size_t last) const noexcept -> flat_set_view;
  constexpr auto contains(const Key& k) const noexcept -> bool;
  constexpr auto size() const noexcept -> std::size_t;
  constexpr auto empty() const noexcept -> bool;
};

// 基数二分探索木索引: O(1) Radix Table + O(log n) 有界二分探索 (KeyProjection 対応)
template <typename Key, typename Value, std::size_t RadixShift, typename KeyProjection = std::identity>
class radix_binary_tree_view {
 public:
  constexpr explicit radix_binary_tree_view(
      std::span<const Key> keys,
      std::span<const Value> values,
      std::span<const std::size_t> radix_table,
      KeyProjection proj = {}) noexcept;
  constexpr auto find(const Key& k) const noexcept -> std::optional<Value>;
  constexpr auto size() const noexcept -> std::size_t;
  constexpr auto empty() const noexcept -> bool;
};

// 密: 添字で直接引くビット詰め状態表。探索は提供しない。
template <std::size_t Bits>
class bit_view {
  static_assert(Bits == 1 || Bits == 2 || Bits == 4,
                "Bits must divide a byte; use std::span<T> for 8 bits or wider");
 public:
  constexpr auto at(std::size_t i) const noexcept -> std::uint8_t;
  constexpr void put(std::size_t i, std::uint8_t v) const noexcept;
  constexpr auto slice(std::size_t first, std::size_t last) const noexcept -> bit_view;
  constexpr auto size() const noexcept -> std::size_t;

 private:
  std::span<std::byte> storage_;
  std::size_t origin_;
  std::size_t count_;
};

// 読み取り専用 AoS 実体ストレージ: 不変ソート済みペア配列を所有、非所有ビュー生成
template <class Key, class Value, std::size_t N>
struct read_only_flat_map_storage {
  std::array<flat_map_entry<Key, Value>, N> entries{};
  constexpr auto view() const noexcept -> flat_map_view<Key, Value>;
  constexpr auto size() const noexcept -> std::size_t { return N; }
};

// 固定容量 AoS 可変実体ストレージ: 固定長事前確保バッファ、エントリカウント追跡、ソート維持挿入・削除
template <class Key, class Value, std::size_t Capacity>
struct mutable_flat_map_storage {
  std::array<flat_map_entry<Key, Value>, Capacity> entries{};
  std::size_t count{0};
  std::size_t revision{0};  // 部分ビューの失効判定用

  // constexpr 標準ソート（std::sort で entries をキー昇順に並び替え）
  constexpr auto sort() noexcept -> mutable_flat_map_storage&;
  // ソート順序を維持したまま要素を挿入（既存キーなら更新: true、容量超過なら拒否: false、新規挿入: true）
  constexpr auto insert(const Key& k, const Value& v) noexcept -> bool;
  // ソート順序を維持したまま要素をインプレースシフト削除（存在すれば削除: true、なければ: false）
  constexpr auto erase(const Key& k) noexcept -> bool;
  constexpr auto is_sorted() const noexcept -> bool;
  constexpr auto view() const noexcept -> flat_map_view<Key, Value>;
  constexpr auto size() const noexcept -> std::size_t { return count; }
  constexpr auto capacity() const noexcept -> std::size_t { return Capacity; }
};

}  // namespace fireball
```

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {META_BinarySearch} {LowLatencyLookup} {GLOBAL_StrictMemoryLimit} {META_ZeroCostAbstraction} -->
- **疎なキーの検索**: `FlatMapView` と `FlatSetView` は、現在のビューに含まれる昇順のキーを二分探索する。現在のビューの要素数を $n$ とすると、検索の計算量は $O(\log n)$ である。全件ビューでは $n=N$ となる。
- **キー範囲による絞り込み**: `narrow(lo, hi)` は現在のビュー内で境界を二分探索し、該当する非所有サブビューを返す（`{FlatViewNarrowing}`）。 <!-- definition: {FlatViewNarrowing} --> 返されたビューに対する検索は、そのサブビューの要素数を $n$ として $O(\log n)$ である。再度の絞り込みは現在のビュー内で行い、除外済みの要素を復元しない。
- **Radix 索引の更新**　整列・登録・削除・検索で同一のキー射影を使う。射影は対象キーを区別できる安定した変換とし、元キー順の保存は不要とする。基数は射影した符号なしキーを `RadixShift` ビット右シフトして得る。境界 `table[b]` は基数が $b$ 未満のエントリ数である。基数 $p$ の追加・削除では $b>p$ の境界のみを 1 増減する。値の更新時は境界を変えない。全消去で境界をすべて 0 にする。
- **Radix 検索**　基数表から $O(1)$ で得た半開区間だけを二分探索する。区間の要素数を $n$ として $O(\log n)$ とし、検索中に表の再構築や整列を行わない。不変索引では同じハッシュを持つ候補を許し、一致範囲内で述語を適用する。ROM の `find_interval` は開始位置の恒等射影を使う。区間がバケットをまたぐため、開始位置列全体から検索位置以下の最後の開始位置を求め、終端を含まないことを検査する。
- **ビット詰めアクセス**（`{PackedBitView}`） <!-- definition: {PackedBitView} --> 構築条件は `Bits ∈ {1, 2, 4}`、`origin % Bits = 0`、`origin + count * Bits ≤ 8 * storage.size()` とする。位置と要素数は非負整数とし、範囲検査では算術オーバーフローを許さない。論理添字 `i < count` の開始位置 `bit = origin + i * Bits` は幅の倍数で、幅は 8 を割り切る。従って `(bit % 8) + Bits ≤ 8` が成立し、要素は `byte = bit >> 3` の 1 バイトに収まる。`slice(first, last)` は原点を `first * Bits` 進め、要素数を `last - first` とするため、条件を保存する。
- **AoS 標準ソートと二分探索 (Standard Sort & Binary Search)**: 自前のソート関数（連動ヒープソート等）を再実装せず、C++ 標準の `std::sort` と射影付き `std::lower_bound` を利用する。`std::sort` は C++20 の `constexpr` に対応する。

- **小規模表**: 追加の索引メモリを必要としない `FlatMapView` の二分探索を用いる。データ件数だけからキャッシュライン数やキャッシュミスの有無は断定せず、Radix Table の効果とメモリコストは対象環境で測定して判断する。
- **検索方式の選択**: 読み取り量とエントリ数が大きく、全域二分探索が広い範囲を読む表には `RadixBinaryTreeView` を使い、基数表で狭い連続範囲へ絞ってキャッシュ汚染を抑える。エントリ数が小さい表は基数表を持たず `FlatMapView` の二分探索を使う。アクセス局所性がある固定表は、キーをXOR折りたたみして選ぶダイレクトマップキャッシュを併用する。

[containers.ts](experiments/tssim/src/tier1_core/containers.ts) の探索範囲、実体参照回数、借用とビット操作の検査は [system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) に対応付ける。

### 4.2 状態遷移図

本コンポーネントは値型の語彙であり、それ自体は状態遷移を持たない。ビューは区間に関して不変（immutable）であり、絞り込み操作は元のビューを変更せず新しいビューを返す。`bit_view` の `put()` は指す先の記憶域を更新するが、ビュー自身の区間は変化しない。

### 4.3 内部シーケンス
<!-- traceability: {META_BinarySearch} -->
```mermaid
sequenceDiagram
    participant C as Caller
    participant I as Coarse Index (e.g. URI Prefix)
    participant V as flat_map_view

    C->>I: bounds_for(key)
    I-->>C: first and last
    C->>V: slice(first, last)
    V-->>C: flat_map_view (narrowed)
    C->>V: find(key)
    Note over V: binary search within the window only
    V-->>C: value or empty
```

## 5. インターフェース定義

### 5.1 公開API
外部コンポーネントから利用する型語彙の契約を定義する。

#### キー範囲による絞り込み（narrow）
<!-- traceability: {META_BinarySearch} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 疎ビュー（map / set）を、キーが指定範囲に収まる部分区間へ狭める。 |
| シグネチャ | `narrow(lo: Key, hi: Key) -> (同じビュー型)` |
| 引数 | `lo`: 下限キー（含む）<br>`hi`: 上限キー（含む） |
| 戻り値 | 狭められたビュー（該当なしの場合は空ビュー） |
| 事前条件 | 下限が上限以下であること |
| 事後条件 | 戻り値の区間は必ず元の区間の部分集合である |
| 不変条件 | ビューは決して広がらない。この単調性により多段絞り込みが安全に合成できる |

#### 添字区間による絞り込み（slice）

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 粗索引が区間の位置を既に知っている場合に、添字で直接ビューを狭める。3 型すべてが提供する。 |
| シグネチャ | `slice(first: index, last: index) -> (同じビュー型)` |
| 引数 | `first`: 開始添字（含む）<br>`last`: 終了添字（含まない） |
| 戻り値 | 狭められたビュー |
| 事前条件 | 開始が終了以下であり、両者が現在の区間内にあること（境界外指定は契約違反として `assert` で即時遮断） |
| 補足 | `bit_view` では開始添字にバイト境界の制約を課さない。ビット原点が端数を吸収する |
| エラー時の挙動 | 区間外指定（`first < self.first`、`first > last`、または `last > self.last`）はプログラミングエラーとして `assert` で即座に拒否し、暗黙のクランプを行わない |
| 単調縮小不変条件 | **設計理由と不変条件 (`{FlatViewNarrowing}`)**: ビューのスライスおよびナローイングは親ビューの区間（`[self.first, self.last)`）を単調縮小（縮小または同等）させることのみを許可し、親の境界外（`first < self.first` または `last > self.last`）を指定した拡張は例外またはアサーション違反により厳格に遮断される。ビューが親スパンの境界を超えて拡張できると、外部メモリ領域への不正アクセス（バッファオーバーラン）を引き起こすため、ビューの縮小性を静的不変条件として強制する。 {FlatViewNarrowing} |

#### 区間内探索（find）
<!-- traceability: {META_BinarySearch} {LowLatencyLookup} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | `flat_map_view` の現在区間に限定してキーを二分探索し、対応する値を返す。 |
| シグネチャ | `find(key: Key) -> optional<Value>` |
| 戻り値 | 一致する値。存在しない場合は空 |
| 期待する結果 | 区間長 $n$ に対し $O(\log n)$ の比較回数で完了する |
| 補足 | 区間外に同一キーが存在しても発見しない。絞り込みが正しいことは呼び出し側の責務である |

#### 所属判定（contains）
<!-- traceability: {META_BinarySearch} {LowLatencyLookup} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | `flat_set_view` の現在区間に限定してキーの所属を二分探索で判定する。 |
| シグネチャ | `contains(key: Key) -> bool` |
| 戻り値 | 区間内に存在すれば真 |
| 期待する結果 | 区間長 $n$ に対し $O(\log n)$ の比較回数で完了する |
| 補足 | 値を返さないため、値列を持たない記憶域に対して使用できる。ブレークポイント判定のように「あるか否か」のみが問われる用途に用いる |

#### 添字による状態参照（at / put）
<!-- traceability: {GLOBAL_StrictMemoryLimit} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | `bit_view` の論理添字に対して状態を読み書きする。 |
| シグネチャ | `at(i: index) -> state`<br>`put(i: index, v: state) -> void` |
| 引数 | `i`: 論理添字（ビュー区間の先頭を 0 とする） |
| 期待する結果 | 単一バイトのロードとシフト・マスクで完了する |
| 事前条件 | 添字が区間内であること。`put` の値が `Bits` に収まること（デバッグビルドでアサート） |
| 不変条件 | 隣接要素のビットを破壊しないこと。`put` は読み出し・マスク・書き戻しを 1 バイト内で完結させる |

`ReadOnlyBitStorage` は初期バイト列を所有し、部分範囲を含めて読取りだけを許す。`MutableBitStorage` は構築時に論理要素数分の記憶域を確保する。`fill` は全要素を同じ値に設定し、最終バイトの余りを 0 にする。`clear` は 0 で埋める。既存の借用ビューにも更新を反映する。

### 5.2 URI/IPCインターフェース

本コンポーネントはヘッダオンリーの型語彙であり、IPCインターフェースを持たない。

### 5.3 利用箇所
<!-- traceability: {META_FlatMapIndexed} {GLOBAL_StrictMemoryLimit} -->

| 利用コンポーネント | 型 | 用途 | 絞り込みに用いる粗索引 |
| :--- | :--- | :--- | :--- |
| JIT エントリ索引（JIT 実行拡張） | ソート済み固定容量配列 | WASM PC からネイティブコードへの変換 | Radixなし。少数エントリの二分探索 $O(\log n)$ |
| vMMIO PTE表 (`runtime_vmmio`) | `flat_map_view` | 仮想ページ番号 (VPN) から PTE への変換 | ファンクションコード (FC) による Tier 区分 |
| vMMIO 許可アドレス (`system_config_details`) | `flat_set_view` | 物理アドレスが許可範囲に属するかの判定 | なし（`FB_CONF_VMMIO_ALLOWED_ADDRS` で有界） |
| IPCルータ (`ipc_router`) | `flat_map_view` | サービスURI からチャネルIDへの解決 | URI スキーマ・ドメインの前方一致 |
| ブレークポイント集合（デバッグ実行拡張） | `flat_set_view` | 実行中PCがブレークポイントかの判定 | なし（件数が `FB_CONF_DEBUG_MAX_BREAKPOINTS` で有界） |

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {META_BinarySearch} {LowLatencyLookup} -->
- **目標**: クリティカルパス（インタープリタ実行ループ内のブレークポイント判定）での参照コストを最小化する。
- **方策**: Loader のファイル位置と公開名は記述子配列を直接二分探索する。少数のJITエントリはRadix表を設けず、ソート済み固定容量配列を二分探索する。

### 6.2 メモリ制約と方策
<!-- traceability: {GLOBAL_Policy_Memory} {META_NoStdVector} {GLOBAL_StrictMemoryLimit} {GLOBAL_StaticScalability} -->
- **目標**: 無制約な動的メモリ確保を排除し、状態表のメモリ密度を最大化する。
- **方策**: 固定容量のストレージ型が実体配列を所有し、ビュー型が借用する。実体は静的領域、ROM上の`constexpr`配列、または許可された独自ヒープAPIで確保する。ビューは実体を複製しないが、参照先と長さ等を持つ記述子の容量を消費する。集合は値列を持たないため、所属判定だけの表ではキー列だけを確保する。加えて `{PackedBitView}` により、2値・4値しか取らない状態表を 1/8〜1/4 のサイズで保持する。

### 6.3 安全性制約と方策
<!-- traceability: {META_CompileTimeValidation} {META_ZeroCostAbstraction} -->
- **目標**: 索引の取り違え、区間外アクセス、隣接ビットの破壊を防止する。
- **方策**: キー区間と値区間をビューとして束ねることで、両者を取り違えた組み合わせをそもそも表現できなくする。絞り込み操作の単調縮小性により、合成した絞り込みが区間外へ広がることはない。`{PackedBitView}` の幅と原点の整列条件により、1 要素がバイトを跨ぐ場合の部分書き込みを設計から排除する。探索を持つ型と持たない型、値を返す型と返さない型を分離することで、密な状態表を誤って探索対象として扱う設計や、存在しない値列への参照を型で阻む。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {PackedBitView} {FlatViewNarrowing} -->

| 検証対象 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **ビット詰め境界の近傍非破壊 (`{PackedBitView}`)** | [PackedBitView.lean](experiments/lean4/Fireball/Foundation/PackedBitView.lean) の `slice_valid`、`element_fits`、`disjoint`。`Bits ∈ {1,2,4}`・`origin % Bits = 0`・総ビット範囲内のもと、`slice` の条件保存・1 B 内収容・隣接要素間の非重複を証明 | [system_containers.test.ts](experiments/tssim/tests/system_containers.test.ts) の `TEST-CONT-21` 等でマスク書込み・借用ビュー反映を確認 |
| **二分探索・Radix 境界・基礎コンテナ** | [Containers.lean](experiments/lean4/Fireball/Tier1/Core/Containers.lean) の `FlatSearch.boundary_exact`（`skip` 単調区間・`last - first < 2^fuel` のもと `≤ fuel` 回比較で境界到達）、`FlatSearch.bucket_insert`（1 件挿入・削除による境界変化）、`BumpArena`（非重複・`reset`）、`RingState`（容量上限・満杯拒否）、`bitSet`（指定ビットのみ書換え）を証明 | `TEST-CONT-01`〜`08`、`TEST-CONT-10`〜`19` で実比較回数・ハッシュバケット衝突・昇順維持を確認 |
| **疎ビュー単調縮小 (`{FlatViewNarrowing}`)・可変コンテナ (`{FixedCapacityStorage}`)** | `narrow` / `slice` の縮小不変条件および `MutableFlatMapStorage` / `MutableFlatSetStorage` / `MutableRadixBinaryTreeStorage` の部分ビュー失効・昇順管理は Lean 4 モデル対象外 | `TEST-CONT-20`、`TEST-CONT-22`（`assert` 境界検出・部分ビュー失効・容量超過拒否）で直接確認 |

### 7.2 検証モデルと反証可能性
`pyModelChecking` による状態遷移モデルは設定しない（静的型・検索境界が対象）。Lean 4 モデルはビット配置・抽象二分探索ステップ・基本状態遷移を検証し、C++ コンテナ実装前の配列操作・部分ビュー失効・実メモリアクセス回数は [system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) および参照実装 [containers.ts](experiments/tssim/src/tier1_core/containers.ts) の単体テストで確認する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) である。テストケース ID と実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
ホスト実機依存の挙動およびターゲット向け `constexpr` 展開の確認は [system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) およびターゲット単体テストにより確認する。

## 8. 設計判断と参考実装

### 8.1 参考実装リスト

| 名称 | 参照先URL/文献名 | 採用/考慮する理由 |
| :--- | :--- | :--- |
| Radix Tree & Static Binary Search Tree | アルゴリズム定石 (Knuth TAOCP Vol.3) | 基数プレフィックス粗索引＋ソート済み配列二分探索の合成モデルの参照元 |
| C++23 `std::flat_map` / `std::flat_set` | ISO/IEC 14882:2024 | 疎ビューのインターフェース設計の参照元。所有責務と下位コンテナ `std::vector` が本プロジェクトに不適合 |
| `std::span` | ISO/IEC 14882:2020 | 非所有ビューの設計定石として。8ビット以上の密な表には本型をそのまま用いる |
| `std::bitset` / `std::vector<bool>` | ISO/IEC 14882:2020 | ビット詰め表現の先行例。固定長・非所有・多値状態のいずれも満たさないため直接は採用しない |
