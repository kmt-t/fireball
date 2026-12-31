# Fireball Model Checking Workspace

並行性・活性の検査対象と各モデルが対応する設計書は [document_structure.md](../../docs/architecture/document_structure.md) §5.2 に従う。

## 規約

- 状態空間は `pyModelChecking.Kripke` で定義し、`build_model(*, guards: bool = True)` でガード無効化変異検査（`guards=False` で違反状態が到達可能になること）を必須とする。
- Python コードでは `typing.Any` を完全禁止とし、具象型・`TypedDict`・`Protocol` を用いる。
- `models/` の各モデルは対象設計書を `BACKS` に記す。IPC の受信選択では [select_trace.py](select_trace.py) が到達可能なモデルの分岐を出力し、[verify_ipc_select_trace.mjs](../../tools/fireball/ipc_select_trace/verify_ipc_select_trace.mjs) が そのラベルから導いた期待値を TS の起床入口を含む観測と照合する。

## 実行

```bash
.venv/bin/python -m experiments.model_checking.runner
```
