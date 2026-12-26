# TypeScript コード評価ルーブリック (TypeScript Review Rubric)

本ルーブリックは、Fireball プロジェクトの TypeScript コード（`experiments/tssim`・`tools/spec-integrator`・補助 `.ts` スクリプト）に対する品質・仕様整合・型安全・制約適合性の評価基準を定める。

---

## 1. 重大度（Severity）の判定基準

- **CRITICAL（重大な欠陥 / ブロッキング）**:
  - 要求・自然言語仕様の主張/定理・WIT 契約・形式仕様（Lean 4 / モデル検査）の不変条件に反する実装、または実装都合による無断の仕様改変（Runtime API 契約削除、ステンシル廃止等）。
  - `any` 型の使用、外部入力（JSON / YAML / 環境変数 / HTTP 応答 / WASM バイナリ）の未検証受け入れ、または型安全性を形骸化する無検査 `as SomeType` キャスト。
  - `experiments/tssim/src/` における `Map` / `Set` の使用、`FB_CONF_*` 静的メモリ予算（静的合計 21KB / 物理 RAM 全体 32KB）の超過、Tier 依存方向の逆流（例: Tier 1→2/3、Tier 2→3 の直接 import）。
  - `experiments/tssim/src/` の JIT / Interpreter ホットパスにおける実行時フラグ分岐（構築時束縛できる `runPlain`/`runInstrumented` や `stepFast`/`stepDebug` の再判定）、または非サポート提案（`0xFD`/`0xFE`/Memory64 等）の黙認。
  - 仕様書や `tssim` への `x64`（SysV / Windows x64 / RWX 等）・RV32I エミュレータ・C++ 二重検証の混入。
  - テスト用バックドアやモック分岐の本体モジュールへの埋め込み、空 `catch` による例外握りつぶし。
- **MAJOR（主要な改善項目 / 設計・保守規約違反）**:
  - 仕様が `flat_map_view` / `flat_set_view` / `radix_binary_tree_view` / ダイレクトマップ TLB を定めている検索経路での全件線形探索（`for` 走査・`.find()`・`.findIndex()`・`.indexOf()`）。
  - 複雑度超過（`lizard` の CCN > 15 または NLOC > 100）。
  - `experiments/tssim` のベンチマークで、純トレース `body_b` と `wasm32` ラッパー `mod_b` / JS トランポリン費用を混同・合算して報告していること。
  - `erasableSyntaxOnly` / `verbatimModuleSyntax` / `allowImportingTsExtensions` 等の Node 24+ 規約違反や不要な外部依存の追加。
  - 入口で確定済みの契約に対する下流の再判定分岐、事前条件違反の防衛的フォールバック、不要な状態複製（[code-design-principles.md](../../../rules/code-design-principles.md) 違反）。
  - ホットパスの線形探索（$O(N)$）や毎反復の不要な状態同期（abort 経路のみへ遅延できるローカル書き戻し等）。
  - テストが代理指標（件数・非空・ログ文字列等）のみを確認し、独立オラクルとの値・メモリ・副作用・trap 理由を直接検証していないこと（[verification-antipatterns.md](../../../rules/verification-antipatterns.md) 違反）。
- **MINOR（軽微な指摘 / 推奨改善）**:
  - 現行仕様用語・GOTCHA ID・不変条件理由のコメント不足。
  - 未使用 import / 変数 / dead helper、不要な非 null アサーション `!`（`if` 絞り込みで解消可能な箇所）。
  - ファイル名・関数名の責務との軽微な乖離や重複ヘルパー。

---

## 2. 評価軸

### 2.1 仕様・形式契約との一致性
- `docs/components/**` の自然言語仕様・WIT・Lean 4・4 領域モデル検査と実装の遷移・データレイアウト・エラーコードが一致しているか。
- `tssim` で未実装・縮小検証している範囲を、明示的に未検証 / ギャップとして記録しているか（完了・適合と過大主張していないか）。
- `tssim` の実装詳細やハーネス制約を製品仕様へ逆流させていないか。

### 2.2 型安全性・境界検証・Node 24+ 適合
- `tsconfig.json` で厳格フラグ一式が有効で、`tsc --noEmit` がエラー 0 件か。
- ビルドステップなし（`node` 直接実行）で動作し、`import type`・`.ts` 相対拡張子・組み込み API 優先を守っているか。
- 内部契約違反（`assert` / `Error`）と仕様上の通常エラー（判別可能 union）が分離されているか。

### 2.3 `tssim` 固有制約（組込み写像・JIT 品質評価）
- 動的連想配列（`Map` / `Set`）や非確定ヒープ成長に依存せず、固定長配列・TypedArray・オフセット表で構成されているか。
- `FB_CONF_*` の容量定数と実確保バイト数が静的合計 21KB / 物理 RAM 全体 32KB 予算内に収まっているか。
- JIT が共通コード領域・Runtime API テーブル・ステンシル構造を維持し、ホットパスに実行時モード分岐や不要なローカル同期を持たないか。
- 評価指標（静的/動的 wasm32 命令数・`body_b`・`mod_b`・`api_calls`）が分離・再現可能に出力されているか。

### 2.4 複雑度・計算量・保守性
- 関数が CCN <= 15・NLOC <= 100 に収まり、巨大なディスパッチ・解析・コンパイル関数が責務単位に分割されているか（データ駆動テーブルや小規模ヘルパーの活用）。
- ホットパスが $O(1)$ / $O(\log N)$ で動作し、不要な再走査・再計算（LEB128 再デコード等）を含まないか。

### 2.5 Tier 境界・テスト真実性
- `composition/` のみが全 Tier を組み立て、下位 Tier が上位 Tier を import していないか（アーキテクチャテストで機械検証済みか）。
- `tests/` が独立オラクル（Node.js native `WebAssembly.Instance` や公式 `.wast` テスト）に対して戻り値・全メモリ・trap 理由・符号付きゼロ/NaN・境界外アクセス無副作用を直接検証しているか。
- 差分テストで非対象（VMMIO、非サポート提案）の除外理由が明示されているか。
