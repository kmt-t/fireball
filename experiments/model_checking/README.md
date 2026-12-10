# Fireball Model Checking Workspace

並行性・活性の 4 領域（スケジューラ `coos_channel`、IPC ハンドオフ `csp_handoff`、割り込み境界 `interrupt_boundary`、サービス障害隔離 `service_fault_isolation`）に対する `pyModelChecking` モデル検査ワークスペース。

## 規約

- 状態空間は `pyModelChecking.Kripke` で定義し、`build_model(*, guards: bool = True)` でガード無効化変異検査（`guards=False` で違反状態が到達可能になること）を必須とする。
- Python コードでは `typing.Any` を完全禁止とし、具象型・`TypedDict`・`Protocol` を用いる。
- 既存の `docs/**/formal/*_model.py` は、`spec-integrator` のパス対応完了まで現行ゲート維持のため保持し、準備完了後に恒常 4 領域のモデルを `models/` 配下へ移管する。

## 実行

```bash
.venv/bin/python -m experiments.model_checking.runner
```
