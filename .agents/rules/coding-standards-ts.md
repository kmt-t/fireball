---
name: coding-standards-ts
description: "TypeScript コーディング標準（検証ツール・スクリプト・tssim 共通: Node.js 24+ ネイティブ実行、strict 型安全性、any 禁止、境界検証）"
globs: ["tools/spec-integrator/**/*.ts", ".agents/skills/**/*.ts", "experiments/**/*.ts", "**/*.ts"]
scope: GLOBAL
---

# Fireball TypeScript コーディング標準

本ドキュメントは、Fireball プロジェクトにおける検証ツール（`tools/spec-integrator`）、スキル補助スクリプト（`.agents/skills/**/scripts/*.ts`）、および実験用参照実装（`experiments/tssim/`）における TypeScript 実装規約を定義する。

## 1. 実行環境と構成

- **Node.js `>=24` ネイティブ実行**を前提とする（`type: "module"`、`.ts` ファイルをビルドステップなしで `node` から直接実行する）。
- コンパイル時専用構文を避け、`tsconfig.json` で以下を有効化する:
  - `strict: true`
  - `noUncheckedIndexedAccess: true`
  - `erasableSyntaxOnly: true`（`enum` / `namespace` / parameter properties 禁止）
  - `verbatimModuleSyntax: true`（型 import は `import type` を明示）
  - `allowImportingTsExtensions: true`（相対 import は `.ts` 拡張子を明示）
  - `noImplicitOverride: true`
  - `noFallthroughCasesInSwitch: true`
- 外部依存は最小限に抑え、組み込み API（`node:fs`, `node:path`, `node:util`, `node:sqlite`, `node:test`, `node:assert/strict`, グローバル `fetch`）を優先する。

## 2. 型安全性と境界検証

- **`any` の完全禁止**: `any` 型および無検査の `as SomeType` キャストによる型安全性の形骸化を禁止する。
- **外部入力（JSON / YAML / 環境変数 / HTTP 応答）**: `unknown` として受け取り、型ガード関数または明示的パーサでフィールドごとに検証する。
- **契約違反と通常エラーの分離**:
  - 内部契約違反・不変条件違反は `node:assert/strict` または明示的な `Error` で即座に失敗させる（暗黙のフォールバックや空 catch による握りつぶしを禁止する）。
  - 仕様上想定された失敗や分類結果は、判別可能 union（`{ ok: true; ... } | { ok: false; ... }` や明示的ステータス型）で返す。
- **非 null アサーション `!` の抑制**: 原則として `if` 絞り込みで解消し、配列境界や存在確定済み箇所などやむを得ない場合のみ局所的に使う。
- **Tier 依存方向と責務境界**: `docs/architecture/document_structure.md` の依存方向を守り、検証スクリプトや実験コードの実装詳細を製品仕様の契約へ昇格させない。
- **テスト用バックドア禁止**: テスト専用フックやモック分岐を本体モジュールへ埋め込まない。

## 3. Gotchas と不変条件

- 設計仕様・テストから得られた勘所や不変条件は、関連する関数・モジュールのコメントに識別子（例: `GOTCHA-COOS-01`）と共に理由を記載する。
- コメントには現行仕様の用語を使い、実装の都合を設計契約のように書かない。

## 4. 検証

- 型検査は `tsc --noEmit`（エラー 0 件）、単体テストは `node --test` を使う。
- 日常の検証はコスト 0 のローカル検証に限定し、外部 API 呼び出しはユーザー明示指示時のみ実行する。
