#!/usr/bin/env python3
"""test_contract.py (SMD-4746) — jev/contract.py's request rule, held to jevRequestProblem's own answers.

jev/contract-cases.json is a table of bodies and the answer server-portable/jev-contract.ts's `jevRequestProblem` gives
each; jev/test-jev.ts [1] holds the TypeScript rule to it. This holds the Python one to it, word for word, with the
standard library alone, and Bun for [4]. CI runs it, `python3 jev/test_contract.py`, in jev/h2o/test_serve.py's step.

  [1] every case: problem(body) is the table's answer
  [2] each message the rule has is some case's answer that no other message gives, and each of its fields takes two
      values among those cases; both tiers bind problem to this module's, define none of their own, and keep their
      _load_contract the same
  [3] where a tier finds contract.py: beside serve.py, else one directory up; two that differ, or none, stop it
  [4] a differential, each body answered by jevRequestProblem in Bun and by problem() here: 3,000 bodies drawn from a
      seed; a grid of every text field given every edge value; each character of the Basic Multilingual Plane alone
      as a context; and contract.py's constants against jev-contract.ts's. It needs Bun on PATH, as CI's job has it.
"""
import ast, importlib.util, json, random, re, shutil, subprocess, sys, tempfile
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("jev_contract", HERE / "contract.py")
contract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(contract)

passed = failed = 0


def check(ok, what):
    global passed, failed
    if ok:
        passed += 1
        print(f"  ✓  {what}")
    else:
        failed += 1
        print(f"  ✗  {what}")


def expand(v):
    """The table's shorthand for long or repeated values, as test-jev.ts expands it: {"$repeat": s, "n": k} is the
    string s k times over, or k copies of any other value."""
    if isinstance(v, list):
        return [expand(x) for x in v]
    if isinstance(v, dict):
        if "$repeat" in v and "n" in v:
            r, n = v["$repeat"], v["n"]
            return r * n if isinstance(r, str) else [expand(r) for _ in range(n)]
        return {k: expand(x) for k, x in v.items()}
    return v


cases = json.loads((HERE / "contract-cases.json").read_text(encoding="utf-8"))

print("\n[1] contract.problem gives jevRequestProblem's answer to every case of jev/contract-cases.json")
for case in cases:
    got = contract.problem(expand(case["body"]))
    check(got == case["problem"], f"{case['name']}: {json.dumps(got, ensure_ascii=False)[:90]}"
          + ("" if got == case["problem"] else f", where jevRequestProblem says {json.dumps(case['problem'], ensure_ascii=False)[:90]}"))

print("\n[2] the table covers every message, and both tiers load contract.py")
answers = {c["problem"] for c in cases if c["problem"] is not None}


def message_pattern(node):
    """A returned string as a pattern: its literal text, a module constant's value where an f-string names one
    (MAX_TEXT, INSUFFICIENT), and a group for each other field. None for any other expression, which the check below
    refuses rather than skips."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return re.escape(node.value)
    if isinstance(node, ast.JoinedStr):
        parts = []
        for v in node.values:
            if isinstance(v, ast.Constant):
                parts.append(re.escape(v.value))
            elif isinstance(v.value, ast.Name) and v.value.id.isupper() and hasattr(contract, v.value.id):
                parts.append(re.escape(str(getattr(contract, v.value.id))))
            else:
                parts.append("(.+?)")
        return "".join(parts)
    return None


# Every message problem() can return, read from contract.py's own source.
tree = ast.parse((HERE / "contract.py").read_text())
problem_def = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "problem")
returns = [r.value for r in ast.walk(problem_def) if isinstance(r, ast.Return) and not (isinstance(r.value, ast.Constant) and r.value.value is None)]
shapes = [message_pattern(v) for v in returns]
check(all(shapes), f"each of problem()'s {len(returns)} messages is a string or an f-string, which this check can read"
      + ("" if all(shapes) else f"; not: {[ast.unparse(v)[:60] for v, sh in zip(returns, shapes) if not sh]}"))
# A message is met only by an answer no other message's pattern takes: a message of fields alone, which would match
# every answer, is met by none. By return site, not by text: two sites returning one message cover neither, as either
# could be dropped unseen.
alone = {k for k, sh in enumerate(shapes) if sh and any(re.fullmatch(sh, a) and not any(re.fullmatch(o, a) for j, o in enumerate(shapes) if o and j != k) for a in answers)}
unmet = [sh for k, sh in enumerate(shapes) if sh and k not in alone]
check(len(shapes) >= 14 and not unmet, f"each of problem()'s {len(shapes)} messages is the answer to some case that no other message would give"
      + (f"; not: {unmet}" if unmet else ""))
# Each field of a message (a decision's index, an option's, a count, an id) takes two values among the cases it
# answers, so no message passes with one value written into any of its fields (review passes 1 to 3 each found one).
fixed = []
for sh in shapes:
    if not sh or "(.+?)" not in sh:
        continue
    groups = [m.groups() for a in answers if (m := re.fullmatch(sh, a))]
    for k in range(sh.count("(.+?)")):
        if len({g[k] for g in groups}) < 2:
            fixed.append(f"field {k + 1} of {sh}")
check(not fixed, "each field of each message takes two values among the cases it answers"
      + (f"; one value only: {fixed}" if fixed else ""))
check(any(c["problem"] is None for c in cases), "the table holds well-formed bodies, which the rule must pass")


def binds_contract_problem(path):
    """Whether a tier's serve.py binds `problem` once, at module level, to contract.problem, `contract` being what
    _load_contract() returns, and defines no problem of its own."""
    tree = ast.parse(path.read_text())
    bound = {}
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                names = target.elts if isinstance(target, ast.Tuple) else [target]
                values = node.value.elts if isinstance(target, ast.Tuple) and isinstance(node.value, ast.Tuple) else [node.value] * len(names)
                for t, v in zip(names, values):
                    if isinstance(t, ast.Name):
                        bound.setdefault(t.id, []).append(ast.unparse(v))
    defines = any(isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == "problem" for n in ast.walk(tree))
    return bound.get("problem") == ["contract.problem"] and bound.get("contract") == ["_load_contract()"] and not defines


def refuses_on_problem(path):
    """Whether a tier's serve.py asks `prob = problem(body)` of a request and returns when prob is set: the answer
    used, not only the call made."""
    nodes = list(ast.walk(ast.parse(path.read_text())))
    asks = any(isinstance(n, ast.Assign) and [ast.unparse(t) for t in n.targets] == ["prob"] and ast.unparse(n.value) == "problem(body)" for n in nodes)
    refuses = any(isinstance(n, ast.If) and ast.unparse(n.test) == "prob" and any(isinstance(b, ast.Return) for b in n.body) for n in nodes)
    return asks and refuses


def loader_of(path):
    """A tier's _load_contract, as its syntax tree, docstring and all: both tiers keep one, and they must not drift."""
    tree = ast.parse(path.read_text())
    return ast.dump(next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_load_contract"))


for tier in ("h2o", "decider"):
    path = HERE / tier / "serve.py"
    check(binds_contract_problem(path) and refuses_on_problem(path),
          f"jev/{tier}/serve.py binds problem to contract.problem, contract to _load_contract(), refuses a request on its answer, and defines no problem of its own")
check(loader_of(HERE / "h2o" / "serve.py") == loader_of(HERE / "decider" / "serve.py"),
      "the two tiers' _load_contract are the same function, so [3]'s runs of the H2O tier's hold the decider's too")
# The H2O tier imports with the standard library alone, so its binding is checked in the module too.
spec = importlib.util.spec_from_file_location("h2o_serve", HERE / "h2o" / "serve.py")
h2o = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h2o)
check(h2o.problem is h2o.contract.problem and h2o.contract.__file__ == str((HERE / "contract.py").resolve()),
      f"the H2O tier's problem is the checkout's jev/contract.py's ({h2o.contract.__file__})")

print("\n[3] where a tier finds contract.py: beside serve.py, else one directory up; two that differ, or none, stop it")


def load_from(layout):
    """Load jev/h2o/serve.py from a scratch directory laid out as `layout` says ({relative path: contract.py's text}),
    and say which contract.py it took, or the SystemExit it raised."""
    root = Path(tempfile.mkdtemp(prefix="jev-contract-"))
    try:
        (root / "h2o").mkdir()
        shutil.copy(HERE / "h2o" / "serve.py", root / "h2o" / "serve.py")
        for rel, text in layout.items():
            (root / rel).write_text(text)
        spec = importlib.util.spec_from_file_location("h2o_serve_scratch", root / "h2o" / "serve.py")
        module = importlib.util.module_from_spec(spec)
        try:
            spec.loader.exec_module(module)
        except SystemExit as e:
            return f"exit: {e}"
        return str(Path(module.contract.__file__).relative_to(root.resolve()))
    finally:
        shutil.rmtree(root)


real = (HERE / "contract.py").read_text()
other = real.replace("is not a JSON object", "is not an object at all")
check(load_from({"h2o/contract.py": real}) == "h2o/contract.py", "a lone copy: contract.py beside serve.py is the one loaded")
check(load_from({"contract.py": real}) == "contract.py", "a checkout: contract.py one directory up is the one loaded")
check(load_from({"h2o/contract.py": real, "contract.py": real}) == "h2o/contract.py", "the same contract.py in both places: the one beside, as they agree")
both = load_from({"h2o/contract.py": other, "contract.py": real})
check(both.startswith("exit: two contract.py that differ") and both.count("contract.py") == 3 and "/h2o/contract.py" in both,
      f"two that differ stop the tier, naming both ({both[:70]})")
none = load_from({})
check(none.startswith("exit: contract.py is neither in ") and none.count("jev-contract-") == 2,
      f"none stops the tier, naming both places it looked ({none[:70]})")

print("\n[4] a differential: drawn bodies, a built grid and a character sweep, each answered by jevRequestProblem in Bun and by problem() here")

# The table above holds the cases a reader can name; four review passes each found a branch it missed (a field the
# cases gave one value, the order of two problems in one body, a type no case held). The draw reaches past them:
# mostly valid bodies, each changed in one to three places, so a body often has several problems and the rule must
# name the first, as TypeScript does; one in twenty is a bare value. The same seed gives the same bodies on every run.
rng = random.Random(4746)
SPACES = [chr(c) for c in (0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2000, 0x2005, 0x200A, 0x2028, 0x2029, 0x202F,
                           0x205F, 0x3000, 0xFEFF, 0x1C, 0x85, 0x180E, 0x200B)]
LONG = {"ascii 20000": "x" * 20000, "ascii 20001": "x" * 20001, "astral 10000": "\U0001F600" * 10000,
        "astral 10001": "\U0001F600" * 10001, "two-byte 20001": "\u00e9" * 20001}
IDS = ["a", "b", " a", "a ", "A", "__insufficient_evidence__", "__INSUFFICIENT_EVIDENCE__", " __insufficient_evidence__"]


def odd_value():
    """A JSON value the rule must judge: wrong types, blanks of either set, the bounds, the tier's own id."""
    kind = rng.randrange(9)
    if kind == 0:
        return rng.choice([None, True, False, 0, 7, -1, 1.5])
    if kind == 1:
        return rng.choice([[], {}, ["x"], {"a": 1}])
    if kind == 2:
        return "".join(rng.choice(SPACES) for _ in range(rng.randrange(1, 4)))
    if kind == 3 and rng.random() < 0.3:
        return LONG[rng.choice(sorted(LONG))]
    if kind == 4:
        return rng.choice(IDS)
    if kind == 5:
        return rng.choice(["binary", "choice", "Binary", "CHOICE", "score", ""])
    return rng.choice(["x", "q", "c", "p", "d"]) + rng.choice(["", " ", "\u200b", "\u0085"])


def valid_decision():
    if rng.random() < 0.5:
        return {"id": f"d{rng.randrange(9)}", "kind": "binary", "proposition": "p", "context": "c"}
    n = rng.choice([1, 2, 3, 24])
    return {"kind": "choice", "question": "q", "context": "c",
            "options": [{"id": rng.choice(IDS) if rng.random() < 0.15 else f"o{k}", "description": "d"} for k in range(n)]}


def perturb(body):
    """One change at a random place: a field set to an odd value, removed, or added where it does not belong, the
    decisions grown by one or to about their bound, or two options given one id; and after one change in eighty,
    `decisions` replaced by an odd value."""
    decisions = body["decisions"]
    where = rng.randrange(6)
    if where == 0:
        body[rng.choice(["model", "decisions"])] = odd_value()
    elif where == 1 and isinstance(decisions, list) and rng.random() < 0.3:
        body["decisions"] = decisions + [valid_decision() for _ in range(rng.choice([1, 62, 63, 64]))]
    elif isinstance(decisions, list) and decisions:
        d = rng.choice(decisions)
        if not isinstance(d, dict):
            return
        options = d.get("options")
        if where in (2, 3) or not isinstance(options, list) or not options:
            key = rng.choice(["id", "kind", "context", "proposition", "question", "options"])
            if rng.random() < 0.3:
                d.pop(key, None)
            else:
                d[key] = odd_value()
        elif where == 4:
            o = rng.choice(options)
            if isinstance(o, dict):
                o[rng.choice(["id", "description"])] = odd_value()
        else:
            a, b = rng.sample(range(len(options)), 2) if len(options) > 1 else (0, 0)
            if isinstance(options[a], dict) and isinstance(options[b], dict):
                options[b]["id"] = options[a].get("id")
    if rng.random() < 0.0125:
        body["decisions"] = rng.choice([None, "abc", 7, {}, [], [7], [[]]])


def generated_body():
    if rng.random() < 0.05:
        return odd_value()
    body = {"decisions": [valid_decision() for _ in range(rng.randrange(1, 5))]}
    if rng.random() < 0.3:
        body["model"] = "m"
    for _ in range(rng.randrange(1, 4)):
        perturb(body)
    return body


drawn = [generated_body() for _ in range(3000)]

# A draw misses what is rare: review pass 5 found a long text padded with blanks, U+001D to U+001F, a lone surrogate,
# an option id of 10,001 astral characters and a choice of 25 options, none of them drawn as a body's first problem.
# So two sets more, built:
#  - the grid: each text field the rule reads, given each edge value, at the second decision (or option) of a body
#    otherwise valid; then choices of 0 to 26 options and batches about the bound;
#  - the sweep: each character of the Basic Multilingual Plane, the lone surrogates among them, alone as a context, so
#    the blank set is held character by character.
SURROGATE, ASTRAL = chr(0xD800), chr(0x1F600)
EDGE_VALUES = (
    [None, True, 7, [], {}, ""]
    + [chr(c) for c in sorted({ord(c) for c in contract.JS_SPACE}
                              | {0x00, 0x1C, 0x1D, 0x1E, 0x1F, 0x85, 0xAD, 0x180E, 0x200B, 0x200C, 0x2060})]
    + [LONG[k] for k in sorted(LONG)]
    + ["x" * 19998 + "  ", "x" * 19999 + "  ", "  " + "x" * 19999, "x" * 19999 + SURROGATE, "x" * 20000 + SURROGATE,
       SURROGATE, ASTRAL * 9999 + "xy", ASTRAL * 9999 + "xyz"]
)
FIELDS = ["model", "id", "context", "proposition", "question", "option id", "option description"]


def binary():
    return {"kind": "binary", "proposition": "p", "context": "c"}


def choice(n=2):
    return {"kind": "choice", "question": "q", "context": "c",
            "options": [{"id": f"o{k}", "description": "d"} for k in range(n)]}


def placed(field, value):
    """A valid body of two decisions, `field` given `value` at the second (at its second option, for an option's)."""
    second = binary() if field in ("id", "context", "proposition") else choice()
    body = {"decisions": [binary(), second]}
    if field == "model":
        body["model"] = value
    elif field.startswith("option "):
        second["options"][1][field[len("option "):]] = value
    else:
        second[field] = value
    return body


grid = ([placed(f, v) for f in FIELDS for v in EDGE_VALUES]
        + [{"decisions": [choice(n)]} for n in range(27)]
        + [{"decisions": [binary() for _ in range(n)]} for n in (1, 63, 64, 65, 66)])
sweep = [{"decisions": [{"kind": "binary", "proposition": "p", "context": chr(c)}]} for c in range(0x10000)]
sets = [("drawn", drawn), ("grid", grid), ("sweep", sweep)]
bodies = drawn + grid + sweep
RULE = (HERE.parent / "server-portable" / "jev-contract.ts").resolve()
script = (
    f"import * as c from {json.dumps(RULE.as_uri())};"
    "const bodies = JSON.parse(await Bun.stdin.text());"
    "console.log(JSON.stringify({ answers: bodies.map((b) => c.jevRequestProblem(b)), constants: {"
    " CONTRACT: c.JEV_CONTRACT, INSUFFICIENT: c.INSUFFICIENT_EVIDENCE, MAX_OPTIONS: c.JEV_MAX_OPTIONS,"
    " MAX_BATCH: c.JEV_MAX_BATCH, MAX_TEXT: c.JEV_MAX_TEXT, MAX_BODY: c.JEV_MAX_BODY_BYTES } }));"
)
bun = shutil.which("bun")
if bun is None:
    check(False, "Bun is on PATH, to answer the bodies with jevRequestProblem (CI's job installs it; install it to run this here)")
else:
    run = subprocess.run([bun, "-e", script], input=json.dumps(bodies), capture_output=True, text=True, timeout=120)
    got = json.loads(run.stdout) if run.returncode == 0 else None
    check(got is not None and len(got["answers"]) == len(bodies),
          f"Bun answered the {len(bodies)} bodies" + ("" if got else f": {run.stderr.strip()[:200]}"))
    if got:
        answers = iter(got["answers"])
        for name, these in sets:
            theirs = [next(answers) for _ in these]
            mine = [contract.problem(b) for b in these]
            differ = [(b, t, m) for b, t, m in zip(these, theirs, mine) if m != t]
            refused = sum(t is not None for t in theirs)
            distinct = len({t for t in theirs if t is not None})
            check(not differ, f"{name}: problem() gives jevRequestProblem's answer to each of its {len(these)} bodies "
                  f"({refused} refused, {distinct} distinct answers)"
                  + "".join(f"; for {json.dumps(b)[:120]}: {json.dumps(m)[:80]}, where it says {json.dumps(t)[:80]}"
                            for b, t, m in differ[:2]))
            if name == "drawn":
                check(refused > len(these) // 2 and distinct > 100,
                      f"the draw reaches the rule's branches: {refused} refused, {distinct} distinct answers")
            if name == "sweep":
                blank = {c for c, t in enumerate(theirs) if t is not None}
                check(blank == {ord(c) for c in contract.JS_SPACE},
                      f"the characters jevRequestProblem reads as blank are JS_SPACE's {len(contract.JS_SPACE)}, no more, no fewer"
                      + ("" if blank == {ord(c) for c in contract.JS_SPACE} else f"; it reads {sorted(map(hex, blank))}"))
        constants = {k: getattr(contract, k) for k in got["constants"]}
        check(constants == got["constants"], f"contract.py's constants are jev-contract.ts's ({got['constants']})"
              + ("" if constants == got["constants"] else f"; here {constants}"))

print(f"\n{passed + failed} assertions: {passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
