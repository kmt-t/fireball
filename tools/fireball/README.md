# Fireball 固有の検証・拡張チェック (`tools/fireball/`)

汎用ドキュメント検証エンジン（[spec-integrator](../spec-integrator/README.md)）から切り出した、Fireball プロジェクト固有の検査・トレース照合・拡張プロンプトをここに集約する。汎用チェックやコマンド全体の入口は [tools/README.md](../README.md) を参照する。

## 切り出されている機能一覧

| 種別 | パス | 機能・検査内容 | 実行元 |
| :--- | :--- | :--- | :--- |
| 文書整合（依存図同期） | [doc_contracts/architecture_dependency_sync.test.mjs](doc_contracts/architecture_dependency_sync.test.mjs) | [architecture_overview.md](../../docs/architecture/architecture_overview.md) のコンポーネント一覧・Mermaid 依存図と [document_dependencies.json](../../docs/architecture/document_dependencies.json) の完全一致を検証する。 | `check-doc.sh` |
| 文書整合（証拠マトリクス・シミュレータ同期） | [doc_contracts/evidence_matrix_sync.test.mjs](doc_contracts/evidence_matrix_sync.test.mjs) | [product_verification_matrix.md](../../docs/qa/product_verification_matrix.md) と各コンポーネント設計書の証拠宣言・実ファイルの 3 者一致、および [experiments/tssim/README.md](../../experiments/tssim/README.md) と RPN オペコード数・`RUNTIME_API_SLOTS`・ベンチマーク見出しの一致を検証する。 | `check-doc.sh` |
| 文書整合（IPC 受信選択契約） | [doc_contracts/ipc_select_obligation.test.mjs](doc_contracts/ipc_select_obligation.test.mjs) | [os_coos.md](../../docs/components/tier1_core/os_coos.md) ↔ [ipc_router.md](../../docs/components/tier1_interface/ipc_router.md) の `SelectDetach` 義務宣言、WIT 操作、QA 試験 ID、`guarantee_preservation` プロンプト接続およびオフライン checksheet を検証する。 | `check-doc.sh` |
| トレース照合（契約パーサ） | [ipc_select_trace/ipc_select_obligation.mjs](ipc_select_trace/ipc_select_obligation.mjs) | `SelectDetach` 義務宣言・WIT・QA・プロンプトを読み込む共通アダプタ（上記契約テストと下記のトレース照合で共有）。 | `doc_contracts/`・`ipc_select_trace/` |
| トレース照合（CTL モデル ↔ TS 実測） | [ipc_select_trace/verify_ipc_select_trace.mjs](ipc_select_trace/verify_ipc_select_trace.mjs) | [select_trace.py](../../experiments/model_checking/select_trace.py) が返す CTL 到達 3 分岐と TS シミュレータの起床入口・陰性対照 3 件・変異 3 種・証拠欠落 2 件を照合する。 | `check-src.sh -g formal` |
| トレース照合（TS 変異ワーカー） | [ipc_select_trace/mutate_coos_worker.mjs](ipc_select_trace/mutate_coos_worker.mjs) | `worker_threads` 内で [coos.ts](../../experiments/tssim/src/tier1_core/coos.ts) にインメモリ変異（`stale` / `late` / `exit`）を注入して [select_trace.ts](../../experiments/tssim/tests/select_trace.ts) を実行する。 | `verify_ipc_select_trace.mjs` |
| 拡張 LLM プロンプト | [prompts/link_guarantees.prompt](prompts/link_guarantees.prompt) | [spec-integrator.yaml](../../spec-integrator.yaml) の `guarantee_preservation` チェックで使用する契約保証・反例探索プロンプト。 | `spec-integrator`（`llm-judge` 等） |

## 固有チェックのみの単独実行

Fireball 固有のチェックだけを個別に実行する場合はリポジトリ直下で次を実行する。

```bash
# Fireball 固有の文書整合・契約テストのみ実行
node --test --test-isolation=none \
  tools/fireball/doc_contracts/ipc_select_obligation.test.mjs \
  tools/fireball/doc_contracts/evidence_matrix_sync.test.mjs \
  tools/fireball/doc_contracts/architecture_dependency_sync.test.mjs

# IPC 受信選択のモデル ↔ TS トレース照合のみ実行
node tools/fireball/ipc_select_trace/verify_ipc_select_trace.mjs .venv/bin/python
```
