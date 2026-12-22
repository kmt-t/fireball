# 現在の開発段階

本ロードマップは、現在の移行段階と直近の移行条件だけを記録する。完了済み作業はここに残さない。

## 現在の段階（Phase 1: 仕様整理と検証基盤整備）

未コミット差分の整理と、旧 `experiments/pysim` を廃止した TypeScript 参照実装 `experiments/tssim` の位置づけ確定を行う。非 JIT コア先行、ローダの軽量構造検証、自然言語と形式仕様の役割分担を仕様へ反映する。あわせて Lean 4（Mathlib 非依存）と `tests/` の検証基盤を整備する。

## 次の段階

- **Phase 2（形式仕様・意味論・証明）**: WASM 構文、小ステップ操作的意味論、RPN 意味保存、公理的契約を Lean 4 で定義し証明する。Tier 1〜2 非 JIT コアの不変条件を Lean 4 で証明し、並行・活性 4 領域の `pyModelChecking` モデルを整備する。
- **Phase 3（最小本番 C23/C++23 コア実装と検証）**: COOS・IPC・メモリ・vSoC・ローダ・vMMIO・インタープリタ/RPN を `inc/`・`src/` へ実装する。本番実装は `tests/` と `experiments/tssim` で検証し、JIT は後続拡張として扱う。
