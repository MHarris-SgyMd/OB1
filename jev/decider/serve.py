#!/usr/bin/env python3
"""serve.py (SMD-2052) — decider-4b behind the ob1-jev/1 contract.

The typed-decision tier (SMD-2050) serves Verdict v1.4 from jev/serve.ts on
onnxruntime under Bun. SemIf, the ticket's original second model, is gated on
HF (401) and unobtainable; decider-4b (Mapika/decider-4b, an independent Jev
reproduction over Qwen3.5-4B, Apache-2.0) is the obtainable, measured
alternative (SMD-1961: 82.5%/93.1% on the long-doc set). This process serves the
SAME contract (server-portable/jev-contract.ts) over decider's MPS runtime, so a
caller compares decider and Verdict by OB1_JEV_BASE_URL / OB1_JEV_MODEL alone.

  ~/decider-probe/.venv/bin/python jev/decider/serve.py     # serve 127.0.0.1:8021

Endpoints (ob1-jev/1): GET /health, GET /info, POST /decide.
Knobs: JEV_HOST (127.0.0.1), JEV_PORT (8021), DECIDER_MODEL (Mapika/decider-4b).
"""
import hashlib, importlib.util, json, math, os, time
from pathlib import Path
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, PlainTextResponse
import uvicorn


def _load_contract():
    """jev/contract.py, the ob1-jev/1 request rule both Python tiers load (SMD-4746): beside this file, where a copy
    of the tier run outside a checkout keeps it, else one directory up, where a checkout keeps it. Two that differ, one
    in each place, stop the tier: which is meant is not this file's to guess. Loaded by path: a tier run as a script
    has its own directory on sys.path but not the one above, and under `python -I`, as the H2O LaunchAgent runs it,
    neither."""
    here = Path(__file__).resolve().parent
    found = [p for p in (here / "contract.py", here.parent / "contract.py") if p.is_file()]
    if not found:
        raise SystemExit(f"contract.py is neither in {here} nor in {here.parent}: a checkout keeps it as jev/contract.py, "
                         f"and a copy of serve.py run on its own needs a copy of it beside")
    if len(found) == 2 and found[0].read_bytes() != found[1].read_bytes():
        raise SystemExit(f"two contract.py that differ, {found[0]} and {found[1]}: remove the one this tier is not to use")
    spec = importlib.util.spec_from_file_location("jev_contract", found[0])
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


contract = _load_contract()
CONTRACT, INSUFFICIENT, problem = contract.CONTRACT, contract.INSUFFICIENT, contract.problem
MAX_OPTIONS, MAX_BATCH, MAX_TEXT, MAX_BODY = contract.MAX_OPTIONS, contract.MAX_BATCH, contract.MAX_TEXT, contract.MAX_BODY
INSUFFICIENT_LABEL = "insufficient evidence"
MAX_TOKENS = 32_768  # decider's state limit (decider_config.json max_state_tokens); passed on every call, since decide()'s own default cuts the context at 1,536 (SMD-3058)
MODEL_NAME = "decider-4b"
PACK = os.environ.get("DECIDER_PACK", "0") == "1"  # one decide() for the decisions that share a context (SMD-3058)
REPO = os.environ.get("DECIDER_MODEL", "Mapika/decider-4b")

# rules fingerprint: the label-building + decider's own per-type calibration (opaque here)
RULES = "decider-ai/1.5.0; labels: binary=[true,false,insufficient], choice=[It is <desc>...,insufficient]; decider applies its own per-type temperature (calibration internal), adapter reports logits=ln(p), temperature=1.0"
rules = hashlib.sha256(RULES.encode()).hexdigest()[:16]

# The model, and what /info and every answer say of it: set by load(), before the server starts.
d = MODEL_INFO = INFO = None


def load():
    """Fetch the weights (or find them in the cache), pin them, load the model and pay its first call. Run by main,
    not at import (SMD-4746), so the module imports without the model, its download or the decider package.
    Returns the revision and the load's milliseconds, which main prints."""
    global d, MODEL_INFO, INFO
    from huggingface_hub import snapshot_download
    from decider.infer import Decider
    path = snapshot_download(REPO)
    revision = Path(path).name  # snapshots/<commit>/
    # weights pin: sha256 of the safetensors index (multi-file model), else the file
    idx = Path(path) / "model.safetensors.index.json"
    one = Path(path) / "model.safetensors"
    wsrc = idx if idx.exists() else one
    weights_sha = hashlib.sha256(wsrc.read_bytes()).hexdigest() if wsrc.exists() else "unknown"
    t0 = time.time()
    model = Decider(path, device=os.environ.get("DECIDER_DEVICE", "mps"))
    model.decide("warmup", [{"question": "warmup?", "options": ["a", "b"]}])  # pay init once
    load_ms = (time.time() - t0) * 1000
    MODEL_INFO = {
        "name": MODEL_NAME, "source": REPO, "revision": revision,
        "weights_sha256": weights_sha, "calibrator_sha256": "builtin", "rules": rules,
    }
    INFO = {"contract": CONTRACT, "model": MODEL_INFO, "kinds": ["binary", "choice"],
            "max_options": MAX_OPTIONS, "max_batch": MAX_BATCH, "max_tokens": MAX_TOKENS}
    d = model  # last: the routes' guard reads d, so they answer only once all three are set and the model is warm
    return revision, load_ms

def labels_ids(dd):
    if dd["kind"] == "binary":
        p = dd["proposition"]
        return [f"true: {p}", f"false: not {p}", INSUFFICIENT_LABEL], ["true", "false", INSUFFICIENT]
    labels = [f"It is {o['description']}" for o in dd["options"]] + [INSUFFICIENT_LABEL]
    ids = [o["id"] for o in dd["options"]] + [INSUFFICIENT]
    return labels, ids

def result_from(dd, ids, probs_list):
    # decider returns calibrated probabilities; report logits=ln(p) with temperature 1.0
    # so a spike can still recalibrate (divide by a new T, softmax).
    s = sum(probs_list) or 1.0
    probs = [p / s for p in probs_list]
    logits = [math.log(max(p, 1e-9)) for p in probs]
    probabilities = {i: p for i, p in zip(ids, probs)}
    sel_i = max(range(len(probs)), key=lambda k: probs[k])
    selected = ids[sel_i]
    # The decision's id only when it has one: the contract's `id` is an optional string, and the client reads a
    # null beside an absent id as another decision's result (SMD-3115, found on jev/h2o/serve.py, which had it too).
    res = {
        **({"id": dd["id"]} if dd.get("id") is not None else {}), "kind": dd["kind"], "probabilities": probabilities,
        "selected": selected, "abstained": selected == INSUFFICIENT,
        "p_insufficient": probabilities.get(INSUFFICIENT, 0.0),
        "logits": logits, "temperature": 1.0,
        "tokens": 0, "truncated": False,
    }
    if dd["kind"] == "binary":
        pt, pf = probabilities.get("true", 0.0), probabilities.get("false", 0.0)
        res["p_true"] = (pt / (pt + pf)) if (pt + pf) > 0 else None
    return res

app = FastAPI()
# Until load() has run there is no model to answer with: a start other than this file's own (`uvicorn serve:app`)
# would otherwise answer /health ok, /info null and every decide with a 500 (SMD-4746 review pass 1).
NOT_LOADED = "the model is not loaded: run this file, whose main loads it before it serves"

@app.get("/health")
@app.head("/health")
def health(): return PlainTextResponse("ok") if d is not None else PlainTextResponse(NOT_LOADED, status_code=503)

@app.get("/info")
def info(): return JSONResponse(INFO) if d is not None else JSONResponse({"error": NOT_LOADED}, status_code=503)

@app.post("/decide")
async def decide(req: Request):
    if d is None: return JSONResponse({"error": NOT_LOADED}, status_code=503)
    raw = await req.body()
    if len(raw) > MAX_BODY: return JSONResponse({"error": f"the body is over {MAX_BODY} bytes"}, status_code=413)
    try:
        body = json.loads(raw)
    except Exception:
        return JSONResponse({"error": "the body is not JSON"}, status_code=400)
    prob = problem(body)
    if prob: return JSONResponse({"error": prob}, status_code=400)
    if body.get("model") is not None and body["model"] != MODEL_NAME:
        return JSONResponse({"error": f"this service serves {MODEL_NAME}, not {body['model']}"}, status_code=409)
    t = time.time()
    decs = body["decisions"]
    results = [None] * len(decs)
    # One decide() per context: by default each decision alone, as the model was measured; with DECIDER_PACK=1,
    # every decision of the request that shares a context in one call, which reads the context once and asks the
    # questions after it in one row (decider's multi-question layout; SMD-3058 measures what that changes).
    groups = {}
    for i, dd in enumerate(decs):
        groups.setdefault(dd["context"] if PACK else i, []).append(i)
    try:
        for idxs in groups.values():
            ctx = decs[idxs[0]]["context"]
            # The context's own token count, as decider's prompt builder encodes it ("Context:\n" + context), so a
            # result says how much the model read; MAX_TOKENS is passed because decide() otherwise reads the first
            # 1,536 tokens alone and says nothing (SMD-3058).
            n = len(d.m.tok.encode("Context:\n" + ctx, add_special_tokens=False))
            asked = [(i, *labels_ids(decs[i])) for i in idxs]
            r = d.decide(ctx, [{"question": decs[i].get("proposition") or decs[i]["question"], "options": labels} for i, labels, _ in asked], max_ctx_tokens=MAX_TOKENS)
            for (i, _, ids), ri in zip(asked, r):
                res = result_from(decs[i], ids, ri["probs_list"])
                res["tokens"], res["truncated"] = min(n, MAX_TOKENS), n > MAX_TOKENS
                results[i] = res
    except Exception as e:
        # the contract's 500 shape ({error}), as jev/serve.ts returns on a model failure
        return JSONResponse({"error": f"the model failed: {str(e)[:200]}"}, status_code=500)
    return JSONResponse({"contract": CONTRACT, "model": MODEL_INFO, "results": results, "ms": (time.time() - t) * 1000})

if __name__ == "__main__":
    revision, load_ms = load()
    host, port = os.environ.get("JEV_HOST", "127.0.0.1"), int(os.environ.get("JEV_PORT", "8021"))
    print(f"jev-decider: {MODEL_NAME} ({REPO}@{revision[:8]}) loaded in {load_ms:.0f} ms; serving {CONTRACT} on http://{host}:{port}; "
          f"{'one call per shared context (DECIDER_PACK=1)' if PACK else 'one call per decision'}", flush=True)
    uvicorn.run(app, host=host, port=port, log_level="warning")
