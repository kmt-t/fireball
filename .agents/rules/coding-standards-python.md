---
name: coding-standards-python
description: "Python コーディング標準（モデル検査・補助ツールとそのテスト共通: typing.Any 禁止、明確な型注釈、変異検査、Ruff）"
globs: ["experiments/model_checking/**/*.py", "tools/**/*.py", ".agents/hooks/**/*.py"]
paths: ["experiments/model_checking/**/*.py", "tools/**/*.py", ".agents/hooks/**/*.py"]
scope: GLOBAL
---

# Fireball Python コーディング標準

本規約はモデル検査（`experiments/model_checking/`）、Python 製の補助ツール（フックを含む）とそれらのテストに適用する。

## 1. 型安全性

- **`typing.Any` / `object` の禁止**:
  - 静的型解析の形骸化を防ぐため、引数・戻り値・フィールドに `typing.Any` と `object` を使用しない。
  - 標準コンテナ（`dict` / `set` / `list`）を使ってよいが、要素型は具体的な型で明示する。
- **Union と `None` の扱い**:
  - `T | None` は「未設定」「無効」の意味だけに限定し、`x if x is not None else default` のような暗黙の既定値補完で契約をぼかさない。
  - 成功・失敗を表す結果型を使う場合は、`Result[T, Never]` / `Result[Never, E]` のように `typing.Never` を活用する。

## 2. 即時失敗とテスト品質

- 内部契約違反（事前条件・事後条件・不変条件）は、最初に確定できる境界で `assert` により即座に停止させる。詳細は [コード設計の原則](code-design-principles.md) を参照する。
- 仕様上スキップが許可された任意依存の `ImportError` を除き、広すぎる `except Exception` や失敗の握りつぶしを禁止する。
- テストは戻り値や件数だけでなく、仕様が要求する状態・副作用・境界条件を `assert` で検証する。
- 失敗を期待するテストでは、対象が送出する具体的な例外型だけを捕捉し、テスト自身の `AssertionError` を同じ `except` で握りつぶさない。
- テスト専用モジュール（`pytest` / `unittest` / `mock`）やテスト用フックを本体コードへ持ち込まない。

## 3. Gotchas と不変条件

- 形式モデルとそのテストのコメントや docstring に、対応する固有識別子（例: `GOTCHA-COOS-01`, `FORMAL-COOS-01`）と設計理由を明記し、仕様書（Markdown）・実装・テスト間で一致させる。
- Python 固有の実装詳細や一時的回避策を、製品仕様や上位契約へ昇格させない。

## 4. 形式検証モデル（`pyModelChecking`）

- 対象 4 領域（スケジューラ・IPC ハンドオフ・割り込み境界・障害隔離）に限定し、Kripke 構造による状態空間定義と CTL / LTL 式で記述する。
- **変異検査（`guards=False`）**: 正常系で式が PASS するだけでなく、必ず `guards=False` のガード無効化経路を用意し、仕様違反状態に到達して式が確実に FAIL することを検証する。

## 5. 実行環境と Lint

- Python バージョンはルート [pyproject.toml](../../pyproject.toml) の `requires-python` を正本とし、環境管理は `uv` を標準とする。
- 任意依存（プラットフォーム依存ツール等）は `try ... except ImportError` でガードし、未導入環境ではクリーンにスキップ（終了コード 0）させる。
- フォーマット・Lint はルート [ruff.toml](../../ruff.toml) に準拠し、`ruff check` / `ruff format` を実行する。
