"""contract.py (SMD-4746) — the Python tiers' ob1-jev/1 request rule, as server-portable/jev-contract.ts states it.

jev/h2o/serve.py and jev/decider/serve.py each carried a copy of `jevRequestProblem`, and both had drifted from it:
three messages were worded otherwise, a text's length was counted in code points where TypeScript counts UTF-16
units, a blank was what Python's strip() strips rather than what JavaScript's trim() does, a null `model` or `id`
passed as absent where TypeScript reads it as given and refuses it, and an array was refused as no object where
TypeScript reads it as one with no fields. This module is the one copy; both tiers load it by path, for the
reason their _load_contract gives.

jev/contract-cases.json holds the rule's answers to a table of bodies, taken from `jevRequestProblem` itself:
jev/test-jev.ts holds the TypeScript rule to it, and jev/test_contract.py holds this module to it, so a message changed
on one side alone fails one of the two.
"""

CONTRACT = "ob1-jev/1"
INSUFFICIENT = "__insufficient_evidence__"
MAX_OPTIONS, MAX_BATCH, MAX_TEXT, MAX_BODY = 24, 64, 20_000, 8 * 2 ** 20

# What JavaScript's String.prototype.trim strips: WhiteSpace and LineTerminator (ECMA-262), the characters of Unicode's
# Space_Separator category and the byte-order mark among them. Python's str.strip() takes another set: it strips
# U+001C-U+001F and U+0085, which trim keeps, and keeps U+FEFF, which trim strips.
JS_SPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008"
    "\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def utf16_length(s):
    """A string's length as JavaScript's `.length` counts it: UTF-16 code units, so a character past U+FFFF is two. A
    lone surrogate, which JSON lets through, is one."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def _text(v):
    """The contract's field rule: a string, not blank as trim() reads it, of at most MAX_TEXT UTF-16 units."""
    return isinstance(v, str) and len(v.strip(JS_SPACE)) > 0 and utf16_length(v) <= MAX_TEXT


def _fields(v):
    """A JSON value as `!v || typeof v !== "object"` and a destructuring read it: an object's members; an array, an
    object with none of the fields this rule reads; anything else, None (not an object), null too, which `!v`
    refuses though `typeof null` is "object"."""
    if isinstance(v, dict):
        return v
    if isinstance(v, list):
        return {}
    return None


def problem(body):
    """None when an ob1-jev/1 request is well formed, else its first problem, naming the decision: jevRequestProblem's
    answer, word for word. A key present with null counts as given, as `!== undefined` reads it."""
    b = _fields(body)
    if b is None:
        return "the body is not a JSON object"
    if "model" in b and not _text(b["model"]):
        return "`model`, when given, is a non-empty string"
    decisions = b.get("decisions")
    if not isinstance(decisions, list) or not decisions:
        return "`decisions` is a non-empty array"
    if len(decisions) > MAX_BATCH:
        return f"{len(decisions)} decisions in one request; at most {MAX_BATCH}"
    for i, d in enumerate(decisions):
        at = f"decision {i}"
        dd = _fields(d)
        if dd is None:
            return f"{at} is not an object"
        if "id" in dd and (not isinstance(dd["id"], str) or utf16_length(dd["id"]) > MAX_TEXT):
            return f"{at}: `id`, when given, is a string of at most {MAX_TEXT} characters"
        if not _text(dd.get("context")):
            return f"{at}: `context` is a non-empty string of at most {MAX_TEXT} characters"
        kind = dd.get("kind")
        if kind == "binary":
            if not _text(dd.get("proposition")):
                return f"{at}: a binary decision's `proposition` is a non-empty string of at most {MAX_TEXT} characters"
        elif kind == "choice":
            if not _text(dd.get("question")):
                return f"{at}: a choice's `question` is a non-empty string of at most {MAX_TEXT} characters"
            options = dd.get("options")
            if not isinstance(options, list) or not options or len(options) > MAX_OPTIONS:
                return f"{at}: a choice has 1 to {MAX_OPTIONS} options"
            seen = set()
            for j, o in enumerate(options):
                oo = _fields(o)
                if oo is None or not _text(oo.get("id")) or not _text(oo.get("description")):
                    return f"{at}, option {j}: `id` and `description` are non-empty strings"
                oid = oo["id"]
                if oid == INSUFFICIENT:
                    return f"{at}, option {j}: `{INSUFFICIENT}` is the tier's own option"
                if oid in seen:
                    return f"{at}, option {j}: `{oid}` is given twice"
                seen.add(oid)
        else:
            return f'{at}: `kind` is "binary" or "choice"'
    return None
