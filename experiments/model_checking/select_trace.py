"""Export the reachable single-channel select fragment, including the termination branch."""

import json

from pyModelChecking.CTL import modelcheck

from .models.csp_handoff_model import build_model, properties


def export_select() -> None:
    model = build_model(guards=True)
    prop = next(p for p in properties() if p["name"] == "select_detaches_receiver")
    if not model.S0.issubset(modelcheck(model, prop["formula"])):
        raise ValueError(prop["name"])
    reachable = set(model.S0)
    todo = list(reachable)
    while todo:
        for target in model.next(todo.pop()):
            if target not in reachable:
                reachable.add(target)
                todo.append(target)
    waits = [s for s in reachable if "select_wait" in model.labels(s)]
    if len(waits) != 1:
        raise ValueError("expected one reachable select_wait")
    branches = [sorted(model.labels(s)) for s in model.next(waits[0])]
    print(json.dumps({"property": prop["name"], "branches": sorted(branches)}))


if __name__ == "__main__":
    export_select()
