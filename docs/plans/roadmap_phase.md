# 現在の開発段階

本ロードマップは、現在の移行段階と直近の移行条件だけを記録する。完了済み作業はここに残さない。

## 現在の段階（Phase 1: `tssim` 検証・仕様整合）

TypeScript 参照実装 `experiments/tssim`（`wasm32` 仮想機械語評価・固定容量コンテナ・Loader の記述子配列検索・構成から導出する vMMIO TLB・3-Bank キャッシュ・Tier 2 RPN 注釈プール）を仕様正本と完全整合させ、WebAssembly Core Spec `.wast` の機械検査（`wast2json` + `interp`/`interp-rpn`/`jit`）と TypeScript レビュープロセス（`.agents/skills/ts-review/`）を確立する。Lean 4（Mathlib 非依存）と 4 領域 `pyModelChecking` の機械ゲートは先行整備済みである。

## 次の段階

ゲスト向け SDK とポーティングガイドは Phase 2 で参照実装を使って整備し、Phase 3 で本番コアと対象ボードに適用する。作業範囲と確認方法は [backlog_list.md](docs/plans/backlog_list.md) に示す。

- **Phase 2（`tssim` 残ギャップ解消とテスト/仕様精査）**: 残る複雑度超過関数の分割、引数付き終端 `call`・`entryStackWords > 0` ブロック・vIRQ 階層配送等の整合、`docs/qa/` と設計書の陳腐化記述整理を完了する。
- **Phase 3（最小本番 C23/C++23 コア実装と検証）**: `tssim` 完了を前提条件として、COOS・IPC・メモリ・vSoC・ローダ・vMMIO・インタープリタ/RPN を `inc/`・`src/`・`tests/` へ実装し、実機（STM32C562 / Renode）および Core Spec ワークロードで検証する。JIT は後続拡張として扱う。
