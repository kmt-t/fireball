---
name: cpp-production-review
description: 本番の inc/・src/・tests/ に実装した C23/C++23 コードを、仕様・形式契約・組込み制約・RAM/ROM予算・複雑度・Tier境界に照らしてレビューするときに使う。明示依頼による部品単位の仕様照合にも対応する。
---

# C++ Production Review

## 目的

本番プロダクションコード（`inc/`・`src/`）および本番テスト（`tests/`）が、要求仕様・自然言語仕様（主張と必要定理）・形式仕様（WIT / Lean 4 / 4 領域モデル検査）・組込み C23/C++23 規約・資源予算を満たしているかを監査する。評価条件と重大度は [cpp production review rubric](references/cpp_production_review_rubric.md)、言語規約は [C++ コーディング標準](../../rules/coding-standards-cpp.md)、設計原則は [コード設計の原則](../../rules/code-design-principles.md) を正本とする。

## 対象

ユーザーが指定した `inc/`・`src/`・`tests/` のファイルまたはコンポーネントと、直接関係する要求・コンポーネント仕様（自然言語の主張・定理）・WIT・形式仕様（`.lean` / `*_model.py`）・予算資料（[`resource_budget_estimation.md`](../../../docs/architecture/resource_budget_estimation.md)）を調べる。広い構造境界を扱う場合は [`document_structure.md`](../../../docs/architecture/document_structure.md) と [`architecture_overview.md`](../../../docs/architecture/architecture_overview.md) を先に確認する。

## 仕様照合（明示依頼時）

[共通手順と台帳](../../rules/spec-code-audit.md) の順序を優先し、通常レビューの実装調査やテストに先立って台帳を起こす。

対象主張の tssim 監査を先に済ませ、本番 C23/C++23 も仕様と直接照合する。

- 実行記録と全ての一致行（読解を含む）に、コンパイラと版、最適化、対象（ホスト・Cortex-M33・RISC-V/32 等）、`NDEBUG` の有無、`FB_CONF_*` の値、選択されたテンプレート引数を付ける。該当なしも明示する。別構成や実機へ外挿せず、コンパイル時に消えた分岐は実行済みに数えない。
- `refines` では整数幅・符号・シフト量を WASM と照合し、対象経路の未定義動作を読解とホスト ASan・UBSan 実行で調べる。未検出の根拠は通過経路に限り、未定義動作が残る経路の結果は保証できない。
- `assumes` では `assert` が消えても両義務が成立するか、参照・ビューの寿命と所有者が利用時まで有効かを確認する。`preserves` では検査と利用の間の割り込み・中断、失敗戻り値の呼び出し元までの伝播を追う。`bounds` では同じ構成の RAM・ROM・スタック計測と合算範囲を確認する。
- 差分試験を根拠に使う行では `oracle_overlap` の適用に際し、①対応する tssim 台帳行が一致、②観測が主張に必要な差を区別、③仕様版・構成・入力列が同一、④本番側で対象経路を通過した記録あり、の各証拠を示す。全て揃った試験範囲だけに使い、資源量・割り込み・実機メモリ配置など共通モデル外には使わない。

## 手順

1. **正本と契約を確定する**:
   - 対象コンポーネントの要求、自然言語仕様（主張・導出に必要な定理・境界契約・GOTCHA）、WIT 契約、形式仕様（Lean 4 または対象領域の `pyModelChecking` モデル）を確認する。
   - 対象コンポーネント以外の詳細や未決定事項を実装側の都合で推測・補完しない。
2. **機械ゲートとビルド・テストを確認する**:
   - 変更範囲に絞って C++ ゲートおよび対象テストを実行し、結果を実ファイルと照合する。
   ```bash
   ./tools/check-src.sh -g cpp
   ```
   - `tools/check-src.sh` の `lizard` 複雑度設定（`-C 15 -L 100`）に本番コード（`inc/`・`src/`）の除外エントリが追加されていないか確認する。
3. **契約と処理経路の単純化を監査する**:
   - [コード設計の原則](../../rules/code-design-principles.md) §2.1 に従い、境界入口の `assert` で事前条件・不変条件を確定し、下流の再判定分岐・防衛的フォールバック・不要な状態複製を削れているか追う。
   - 通常の失敗（外部入力拒否、資源不足、仕様上の I/O 失敗）は `std::expected` 等の明示的戻り値で返し、内部契約違反（`assert`）を戻り値やフォールバックへ変換していないか確認する。
4. **ルーブリックを適用する**:
   - [cpp production review rubric](references/cpp_production_review_rubric.md) の全評価軸（仕様・形式契約整合、コンパイラ/言語規約、メモリ/所有権、静的確定・ROM/RAM 配置、計算量/複雑度/コード規模、Tier 境界、デッドコード/テスト真実性）を確認する。
5. **所見をまとめる**:
   - 重大度（CRITICAL / MAJOR / MINOR）を判定し、対象コードのファイル・行・関数と、根拠となる要求・仕様・形式契約・規約条項を併記する。未ビルドまたは未実行のテストがあれば未確認範囲として明記する。

## チェックリスト

- **契約・形式整合**: 自然言語仕様の主張・定理、WIT 契約、Lean 4 / モデル検査の不変条件が本番実装と一致する。
- **コンパイラ・言語規約**: Clang 17+（`[[clang::musttail]]` 前提）、C23/C++23、`-fno-exceptions`、`-fno-rtti`、`fireball` 名前空間、拡張子（`.hxx` / `.cxx` / `.c`）を守る。
- **メモリ・コンテナ**: `malloc` / `free` / 通常 `new` / `delete`、動的 STL コンテナ、`std::function`、`std::iostream` / `std::format`、生 `void*` 操作がない。
- **静的確定・ROM/RAM 配置**: 不変データが `constexpr` / `consteval` / `constinit` で ROM 配置され、テンプレート肥大やマクロ乱用がない。
- **小規模性・複雑度・計算量**: 関数ごとに CCN <= 15・NLOC <= 100（本番 allowlist 0 件）を満たし、ホットパスが $O(1)$ / $O(\log N)$ である。
- **Tier 境界・テスト**: 下位 Tier からの逆流・責務混在がなく、テストが状態・副作用・境界を直接 `assert` / 検証している。

## 結果

全指摘を **CRITICAL（仕様・安全境界・組込み禁止規約違反）**、**MAJOR（設計原則・複雑度・予算・保守性違反）**、**MINOR（可読性・コメント・軽微改善）** に分類し、総合判定（PASS / CONDITIONAL / FAIL）、根拠ファイルと行、未検証範囲を報告した時点で完了とする。
