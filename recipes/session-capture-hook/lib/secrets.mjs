/**
 * lib/secrets.mjs — the session hook's secret scan and its redaction of a text
 * (SMD-2127; moved here by SMD-4338): the named patterns, the entropy rule, a
 * hit's span, a key block grown over its lines, the marker a span becomes, and
 * OB1_CAPTURE_ON_SECRET read as a mode. It imports nothing: the agent runner's
 * gate and the brain's sensitivity table read the same patterns. An episode's
 * redaction, which renders the summary, stays with the summary.
 */

// ── Secret scan ──────────────────────────────────────────────────────────────

function entropyBits(token) {
  const counts = new Map();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) { const p = n / token.length; h -= p * Math.log2(p); }
  return h;
}

/**
 * The span a high-entropy token's redaction takes (SMD-2127; its first review
 * pass found the token a proper subset of the secret, so a fragment was sent
 * where the episode used to be refused). The token is widened over `/`-joined
 * runs that read as more of it — base64 carries `/`, which the token class
 * leaves out so a path splits into segments — a run of four or more with a
 * digit or a capital and not word-shaped, so a path's `Projects/x/` beside a
 * token stays. Then, `=` and `_` being in the class, `LINEAR_API_KEY=lin_api_…`
 * is ONE token: the span starts after a snake-case `NAME=` — an underscore
 * required, since a base64 body carries `=` too and never `_` — so the marker
 * keeps the name, as the assignment rule's does. The judgement is the token's
 * as matched; only the span moves.
 */
function tokenSpan(text, at, end) {
  const RUN = /[A-Za-z0-9+_=-]/;
  // A run reads as more of the token when it is four or more, carries a digit
  // or both cases, has no hyphen (`SMD-2127`) and is not word-shaped —
  // `HEAD`, `README` are words, not base64 (second review pass).
  const tokenish = (run) => run.length >= 4 && !run.includes("-") && (/[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run))) && (run.match(/[a-z]{3,}/g) ?? []).join("").length / run.length < 0.6;
  const leftRun = (slash) => { let i = slash; while (i > 0 && RUN.test(text[i - 1])) i--; return i; };
  const rightRun = (slash) => { let i = slash + 1; while (i < text.length && RUN.test(text[i])) i++; return i; };
  // A run that does not read as token joins too when the run beyond it does:
  // a base64 body's own short or lowercase run sits between two longer ones,
  // and stopping at it left a fragment (second review pass: 2% of random keys).
  for (;;) {
    if (text[at - 1] !== "/") break;
    const i = leftRun(at - 1);
    if (tokenish(text.slice(i, at - 1))) { at = i; continue; }
    if (text[i - 1] === "/") { const j = leftRun(i - 1); if (tokenish(text.slice(j, i - 1))) { at = j; continue; } }
    break;
  }
  for (;;) {
    if (text[end] !== "/") break;
    const i = rightRun(end);
    if (tokenish(text.slice(end + 1, i))) { end = i; continue; }
    if (text[i] === "/") { const j = rightRun(i); if (tokenish(text.slice(i + 1, j))) { end = j; continue; } }
    break;
  }
  const t = text.slice(at, end);
  const eq = t.indexOf("=");
  if (eq > 0 && t.length - eq - 1 >= 16 && /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(t.slice(0, eq))) at += eq + 1;
  return [at, end];
}

/** The patterns, named so a refusal can say WHAT kind of thing it saw without showing it. */
export const SECRET_PATTERNS = [
  ["anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["openai key", /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/], // not an anthropic key, which the rule above names — a marker naming both would say what was not there (SMD-2127)
  ["aws access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/],
  ["slack token", /\bxox[aboprs]-[A-Za-z0-9-]{10,}/],
  ["google api key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/],
  ["sendgrid key", /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/],
  ["linear key", /\blin_api_[A-Za-z0-9]{20,}/],
  ["hugging face token", /\bhf_[A-Za-z0-9]{30,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,}){2,4}/], // three segments, or a JWE's five — the tail went out with three (third review pass)
  // The whole block when its footer is there, so a redaction takes the body
  // with the header (SMD-2127); the header alone is still a hit.
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----)?/], // PGP's armor says BLOCK (third review pass)
  // A rule with a `v` group names the VALUE as the span a redaction takes and
  // the offset a refusal prints — `LINEAR_API_KEY=[redacted:…]` keeps the name;
  // the `d` flag records the group's indices (SMD-2127). A value that begins
  // with `[` is a placeholder — `[YOUR_API_KEY]`, `[redacted]`, the hook's
  // own marker — not a value: the marker must not be a hit on the second scan.
  // SMD-4663: the rule starts at the `://` and reads the scheme back from there, so a long run of words joined by `.`,
  // `-` or `+` is read once. Tried at each word, it read to the run's end each time, and 400 KB took seconds.
  // SMD-4718: the user may be empty. `redis://:<password>@cache:6379/0` is Redis's own form; read with a user of one
  // character or more, it was no URL, and its password was sent. A scheme may follow `_` (`ab_postgres://`), as a
  // credential's name may, but not a letter or a digit: `1https://` is still none.
  // SMD-4864: a password may hold a `/`, as `openssl rand -base64` makes one (`redis://u:ab+c/d9Qz==@cache`). Read to
  // its first `/`, it found no `@` and was sent whole. A password with no `/` is read as before. One with a `/` is read
  // as base64 is written: letters, digits, `+`, `=`, `_` and `-` in up to nine parts, a digit, `+` or `=` among them,
  // and ends at its `@`, which a host must follow: no white space but `\r`, `\n` or a byte-order mark (which the
  // brain strips; review pass 4), no closing `)`, `]`, `}`, `>`, `,` or `;`, and no second `@`, nor their fullwidth
  // forms, which the brain folds to these (review pass 3). So a host's port and path are not taken for a user's
  // password when the port is a placeholder (`localhost:${PORT}/@vite/client`), `PORT` in any case, digits before a
  // `?`, `#` or `;` (`localhost:3000#/profile/@alice`), or up to five digits before a `/` (`host:8080/a1@b`), nor a
  // drive's path (`file://C:/proj2/icon@3x.png`), nor an IPv6 host's, whose parts hold a `:` (review
  // passes 1 and 2). Another word as the port, before a path with a digit and an `@`, is still read. No part holds a
  // `:`, so a start never reads on into the next URL.
  ["url with a password", /:\/\/(?<=(?<![a-z0-9])[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]*:(?<v>(?!\[)(?:[^\s/]{4,}(?=@)|(?!\d{1,5}\/|port\/|(?<=file:\/\/[a-z]:)\/)(?=[^\s@]{4})(?=[A-Za-z/_-]*[\d+=])[\w+=-]*(?:\/[\w+=-]*){1,8}(?=@(?![^\S\r\n\ufeff]|[)\]}>,;@\uff09\uff3d\uff5d\uff1e\uff0c\uff1b\uff20]))))@/di],
  ["slack webhook url", /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/],
  // The connector form SETUP.md documents, `…/mcp?key=<raw key>` (and the root's `…/?key=` clients
  // set up before the proxy still hold), on any path: URLs are blanked
  // before the hex rule runs, so this one reads the full text (fourth review pass).
  ["access key in a URL", /[?&](?:key|api[_-]?key|access[_-]?token|token|secret|sig|signature|x-amz-signature)=(?<v>[A-Za-z0-9._~%+/=-]{16,})/di],
  ["bearer token", /\b[Bb]earer\s+(?<v>[A-Za-z0-9._~+/=-]{20,})/d],
  // A credential ASSIGNED: `x-brain-key: <hex>`, `MCP_ACCESS_KEY=…`, `api_key = "…"`. Not DATABASE_URL:
  // a URL without a password is an address, and one with is caught above.
  // Not MCP_ACCESS_KEYS (plural): that value holds name:scope:DIGEST records by construction (keygen.ts), and a session quoting deploy/.env's line is not leaking a key (third review pass).
  // The name may carry an env-var prefix (`AWS_SECRET_ACCESS_KEY=`, `MY_API_KEY=`,
  // `SECRET_KEY_BASE=`, `GITHUB_TOKEN=`): `\b` never sits between `_` and a
  // letter, so a rule that began at the word let every prefixed spelling by
  // (eleventh review pass). Bare `token` needs a prefix — "a token of appreciation".
  // The VALUE must be a value: `${VAR}`, `$VAR`, `<placeholder>`, `process.env.X`,
  // `os.environ[...]`, `session.accessToken,` are references, and a session that
  // quoted compose.yaml's own `OB1_LLM_API_KEY=${OB1_LLM_API_KEY:-}` refused
  // itself (twelfth review pass). A value with no digit is a placeholder or a
  // name — `your-api-key-goes-here`, `REPLACE_WITH_YOUR_KEY`, `********`,
  // `get_random_secret_key()` — each refused a whole session (thirteenth); a
  // real key without a digit is rare, and the entropy rule reads one of 32+.
  // SMD-4663: no unbounded loop over a name's prefix. The old loops only moved where a match began: tried after each
  // `_` of a long run, they read to the run's end each time, and on 400 KB went past JSC's backtracking limit and found
  // nothing, not even a key after the run. The lookbehind lets a name start after `_`, so `MY_API_KEY` is found from
  // its `API_KEY`. A prefixed `token` reads at most eight words before it. A match can start at any of them, so any
  // bound matches the same texts, but not within JSC's limit: with a bound of one (one word and `_token`) the rule
  // passed it sooner than an unbounded chain did, after 56,000 lines of `X_TOKEN=a.b.c.d.e.f.g.h` (review pass 2),
  // and two was enough. Eight leaves room above two.
  ["credential assignment", /(?<![A-Za-z0-9])(?:x-brain-key|MCP_ACCESS_KEY|OB1_[A-Z_]*KEY|OB1_SMOKE_KEY|api[_-]?key|access[_-]?token|auth[_-]?token|secret(?:[_-]?(?:access[_-]?)?key)?(?:[_-]?base)?|(?:[A-Z0-9]+_){1,8}token|bearer)\b["']?\s*[:=]\s*(?<q>["'`‘“«])?(?<v>(?!\$|<|%|\{|\[|process\.env\b|os\.environ\b|Deno\.env\b|import\.meta\.env\b|[A-Za-z_]\w*(?:\.\w+)+[,;)]?(?:\s|$))(?=[^\s"'`‘’“”«»]*\d)[^\s"'`‘’“”«»]{16,})/di],
  // A credential handed to a command by flag: `--api-key <value>` has no `=`
  // (twelfth review pass). Hyphenated compounds (`--client-secret`,
  // `--refresh-token`), `=` as well as a space; not a path, a `%VAR%`, or
  // docker's `--secret id=…,src=…` spec, and the value carries a digit
  // (thirteenth). A password's floor is six, as in the assignment rule.
  ["credential flag", /(?<![\w-])--(?:[a-z]+-)*(?:api-?key|access-?token|auth-?token|client-?secret|refresh-?token|token|secret(?:-?key)?)(?:\s+|=)(?<q>["'`‘“«])?(?<v>(?!\$|<|%|\[|[\/~.]|\w+=)(?=[^\s"'`‘’“”«»]*\d)[^\s"'`‘’“”«»]{16,})/di],
  ["password flag", /(?<![\w-])--(?:[a-z]+-)*password(?:\s+|=)(?<q>["'`‘“«])?(?<v>(?!\$|<|%|\[|[\/~.]|\w+=)[^\s"'`‘’“”«»]{6,})/di],
  // A password can be short — `POSTGRES_PASSWORD=hunter2` reached the brain under the 16-character floor (first review pass).
  // SMD-4542: a second keyword is no value (`password: password = <it>` takes the second's); a getter's call is
  // stepped over to its default (`os.environ.get("X", "<it>")`); and after an opening quote a value that reads as a
  // token — a digit in it, no whole word of three letters or more — runs to its closing quote on the line, spaces and
  // all, though its first word is short (`password="Kp7m Wq2z R9x"`).
  // - Review pass 1: `${…}` stays a value, as before, since an exclusion sent `${PG_PW:-<it>}`'s default; and quoted
  //   prose or a placeholder (`"Enter your password"`, `"<your password>"`) is read as before, not blanked.
  // - Review pass 2: nor does the quoted branch start a value at a placeholder's `{`, `<` or `$` (`"{{ db_pass_2 }}"`,
  //   `"<pw 1>"`), which db/sensitivity.ts's own password rule skips too.
  // - Review pass 3: a bare reference (`process.env.X`, `os.environ[…]`, `getenv(…)`) stays a value, as before.
  //   Excluding it left `password = process.env.X || "<it>"` with no finding, so refuse sent it whole, the model's
  //   excerpt carried it, and the brain read `PGPASSWORD=process.env.X` standard. The getter's receiver is dotted names
  //   of letters (`os.`, `process.`), so a password glued onto the getter (`<it>getenv(`) is not taken for one.
  // - Review pass 4: a getter's call whose default is already a whole marker, the argument's last, is no value, or the
  //   second scan would find the call once the first had blanked its default.
  // - Review pass 5: the step-over applies only when the default ends the argument. A nested call or an expression
  //   there (`getenv("A", getenv("B"))`, `"<it>" + SUFFIX`) is read as before, the outer call blanked, not half-blanked
  //   into a line the second scan would refuse.
  // - Review pass 6: the default is a quoted literal closed by its own quote's partner, then `,` or `)`. A bare name
  //   (`getenv("X", DEFAULT_PW).encode()`) let the value run past the call's `)`, and a mismatched quote past the
  //   default's end, each into a line the second scan refused; both are read as before, the call blanked.
  // SMD-4768: a password's name is any word that ends in `password`, digits and all (`OB1_DB_PASSWORD`, `PG2_PASSWORD`),
  // or ends in it and a number (`PASSWORD2`, `REDIS_PASSWORD_2`). Read as `\b[A-Z_]*PASSWORD\b`, a name with a digit in
  // it was no name, and its value was sent. A word after it (`PASSWORD_FILE`, `PASSWORD_HASH`) names something else, and
  // so does a word of digits and `password`, which no variable is (`1Password: <word>` is a product's name). The name is
  // found where `password` stands, and only digits are read back from there, so a run of `_` and digits is read once.
  // - Review pass 1: the value's guard reads a name as main did. Read with digits, it took a weak password for a name
  //   (`password=Password123: x`) and a quoted value from its name on (`'PASSWORD2=<a b c>'`), and sent each, where main
  //   blanked them. A name with a digit given as another's value is blanked as that value, and its own value after it
  //   (SMD-4713).
  ["password assignment", /(?:\bpasswd|password(?<!(?<!\w)\d+password)(?:_?\d+)?)\b["']?\s*[:=]\s*(?:(?:[A-Za-z_]+\.)*(?:environ\.get|getenv|env\.get|ENV\.fetch)\s*\(\s*["'`][^"'`\n]*["'`]\s*,\s*(?=(?:"[^"'`‘’“”«»\n]*"|'[^"'`‘’“”«»\n]*'|`[^"'`‘’“”«»\n]*`|‘[^"'`‘’“”«»\n]*’|“[^"'`‘’“”«»\n]*”|«[^"'`‘’“”«»\n]*»)\s*[,)]))?(?<q>["'`‘“«])?(?<v>(?!\[|(?:passw(?:or)?d|[A-Z_]*PASSWORD|PGPASSWORD)\b["']?\s*[:=]|(?:[A-Za-z_]+\.)*(?:environ\.get|getenv|env\.get|ENV\.fetch)\s*\(\s*["'`][^"'`\n]*["'`]\s*,\s*["'`‘“«]\[redacted:[^\]\n]*\]["'`’”»]\s*[,)])(?:(?<=["'`‘“«])(?=[^"'`‘’“”«»\n]*\d)(?![^"'`‘’“”«»\n]*\b[a-z]{3,}\b)[^\s"'`‘’“”«»{<$][^"'`‘’“”«»\n]{5,}(?=["'`’”»])|[^\s"'`‘’“”«»]{6,}))/di],
  // Daemonic Brain's own access keys are 64 hex characters (keygen.ts), as are
  // their digests — told apart only by where they sit: a digest follows
  // `name:scope:` in MCP_ACCESS_KEYS or `sha256:`; a bare 64-hex run is a key
  // until proven otherwise (second review pass: the mixed-case rule let every
  // hex string by). …and not the everyday spellings of a digest:
  // `SHA256=<hex>`, `--sha256 <hex>`, `sha256: <hex>`,
  // and `sha256sum`'s own output shape, `<hex>  file` — two spaces then the name (fifth review pass:
  // an actionlint pin line refused a session; sixth: a lookbehind on the WORD sha256sum excused any
  // hex later on that line, a key included). The gap is whitespace on its line, never a line break (SMD-4546:
  // `\s{2}` read a blank line as the gap, and a bare key on its own line before one went out); a non-breaking or
  // other Unicode space is a gap still, as db/sensitivity.ts reads it after its fold (review pass 3).
  // SMD-4767: the rule looks for a hex digit where it stands before it reads back. Bun's JIT skips to the next place a
  // match can start, but not when the rule's first text of a width (one-byte or two-byte) holds hex in certain shapes
  // (a run of 16 hex digits, a short git sha): then, in text of that width, each place in a run of white space
  // ran the lookbehinds, each reading back over the run, and 400 KB took over 90 s. The lookahead keeps every match:
  // each starts with a hex digit (`0x` with its `0`). The 96- or 128-hex rule reads so too.
  // A work claim's token (migration 115, SMD-3598): `wc_` and 64 lowercase hex digits, which proves a claim to any
  // agent under the key that holds it. The 64-hex rule never sees it — its lookbehind refuses a run after `_` — and
  // the entropy rule skips hex (SMD-3615). Read on the raw text, a URL's included. An underscore beside it does not
  // excuse it (markdown's `_…_`, a `claim_` prefix), nor upper case (a model may echo one so): the token is the run.
  // Nor does a letter or digit glued before it (SMD-4544: `xwc_…`, `%3Dwc_…` went out, a lookbehind refusing them), nor
  // a hex character glued after it (review pass 1: `wc_<hex>expires`, `…Done`, `…2026` went out, a guard reading 65
  // hex as no token): the run of 64 or more is the token, blanked whole. A name ending in `wc` right before `_` and a
  // digest is unlikely, and a shorter run is still no token.
  ["work-claim token", /wc\\?_[0-9a-f]{64,}/i], // `wc\_` as markdown escapes it (SMD-3602)
  ["64-hex token (a raw key, or a digest out of its context)", /(?=[0-9a-f])(?<![0-9a-f])(?<!:(?:read|write|capture|forward):)(?<!sha-?256\s*[:=]\s*)(?<!--sha-?256\s+)(?<![A-Za-z0-9_-])(?:0x)?[0-9a-f]{64}(?![0-9a-f])(?!(?<=(?:^|\n)[ \t]*(?:0x)?[0-9a-f]{64})[^\S\r\n\u2028\u2029\v\f]{2}\S)/i],
  // SMD-4592. A hex key of 96 or 128 digits (a 64-byte secret, an expanded ed25519 key) is found as the 64-hex rule
  // finds its own, by a rule of its own so that rule's name and marker stay. A SHA-384 or SHA-512 digest is no key in
  // these spellings: `sha512:`, `SHA384=`, `--sha512 <hex>`, and `sha512sum`'s or `b2sum`'s `<hex>  file`. Over 3.6
  // million transcript lines, no 96- or 128-hex run of digits and letters was in a prompt or an answer, so nothing else
  // is exempt. A run of 32, 40 or 48 (an id, a git sha) or past 128 (a device's EDID dump, pasted from ioreg) is no key
  // here. Unlike the 64-hex rule, no letter, `_` or `-` before the key spares it (review pass 3: `_<hex>_`, markdown's
  // italics, and `key_<hex>` were missed); only a hex digit at either end does, so a longer run is never cut into one.
  // It looks for a hex digit before it reads back, as the 64-hex rule does (SMD-4767, above).
  // A Nostr secret key: `nsec1` and 58 bech32 characters, in any case; the entropy rule's mixed-case test never passes
  // it. Nothing at either end spares it: not `_` or a name before it (review pass 1: `_nsec1…_` and `key_nsec1…` were
  // missed), nor a letter glued after it (review pass 3: a plural, `nsec1…s are secret`, was missed too).
  ["96- or 128-hex token (a raw key, or a digest out of its context)", /(?=[0-9a-f])(?<![0-9a-f])(?<!sha-?(?:384|512)\s*[:=]\s*)(?<!--sha-?(?:384|512)\s+)(?:0x)?(?:[0-9a-f]{128}|[0-9a-f]{96})(?![0-9a-f])(?!(?<=(?:^|\n)[ \t]*(?:0x)?(?:[0-9a-f]{128}|[0-9a-f]{96}))[^\S\r\n\u2028\u2029\v\f]{2}\S)/i],
  ["nostr secret key", /nsec1[02-9ac-hj-np-z]{58}/i],
];

/** The patterns that read the URL-blanked text: shapes, not prefixes. */
const URL_BLIND = new Set(["64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/** The patterns that read where a line starts, left out of a soft-wrapped view's pass (SMD-4543). */
const LINE_BOUND = new Set(["64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/** What may follow a name in the rules: an assignment's `:` or `=`, after an optional quote and spaces, or a flag's or a
 * bearer token's white space, a line break included. */
const SEPARATOR = /["']?\s*[:=]|\s/y;
/**
 * A rule's every match, in order, but a value that ends in a name gives the name back to the next search (SMD-4713). A
 * value runs to the next space or quote, so with nothing between it took in the next name, and the search went on after
 * it: `api_key = MY_SVC_9_api_key= <it>` blanked the name and sent `<it>`, as `--api-key <v>(--token <it>` did. The name
 * given back is the run of letters, digits, `_` and `-` at the value's end, before its final `:` or `=`, or before a
 * quote, spaces and a `:` or `=`, or white space, after the value (`api_key=<v1>x_api_key = <v2>`). The next search
 * starts at that run, and a name in it is found as anywhere else. The run is not read back past the value's start, and
 * the next match's value starts after this one's end, so a value is read at most twice. Every rule's value starts after
 * its match does, so the search always moves on; the check that it does keeps a rule added otherwise from looping.
 */
function* matchesOf(input, re) {
  // Copies with the `g` and `y` flags for each scan: the table's own objects stay stateless for exec.
  const flags = re.flags.replace(/[gy]/g, "");
  const g = new RegExp(re.source, `${flags}g`), y = new RegExp(re.source, `${flags}y`);
  for (let from = 0, m; (m = searchFrom(input, g, y, from));) {
    yield m;
    from = m.index + m[0].length;
    const v = m.indices?.groups?.v;
    if (!v) continue;
    let name = -1;
    if (input[v[1] - 1] === ":" || input[v[1] - 1] === "=") name = v[1] - 1;
    else { SEPARATOR.lastIndex = v[1]; if (SEPARATOR.test(input)) name = v[1]; }
    let start = name;
    while (start > v[0] && /[A-Za-z0-9_-]/.test(input[start - 1])) start--;
    if (start < name && start > m.index) from = start;
  }
}

/**
 * How much text one search reads, when a search of the whole text finds nothing (SMD-4714). Bun's regex engine (JSC)
 * gives up on a search after a budget of backtracking steps and reports no match, with no error, and one search spends
 * that budget over every place it tries. The `credential assignment` rule's guard spends it on a value of dotted words,
 * which it turns down: a key after about 1.3 MB of `api_key=a.b.c.d.e.f.g.h` lines, or about 0.8 MB of lines of one
 * long dotted value, was missed and sent, and after 376 KiB of such `OB1_API_KEY=` lines, a name the rule reads from
 * two starts (review passes 2 and 3). One other rule spends it only on a shape made to (`password assignment`, a getter
 * whose default is the hook's own marker, from 515 KB); no other missed a key after 4 MB of any of 690 near-misses. The
 * budget counts steps, but differs by platform: Linux's is about a tenth smaller than macOS's. A window is SEARCH_WINDOW
 * characters where a match may start, read with SEARCH_LEAD characters before it for the rules' lookbehinds and
 * SEARCH_TAIL after it for their lookaheads: 84 KiB, which goes four times or more into the shortest text that spent the
 * budget, on macOS and on Linux. Those figures are Bun 1.4.3's: 1.5.0 missed no key after 48 MB (SMD-5689), and the
 * windows are for the Buns before it, since the hook runs on its user's.
 */
export const SEARCH_WINDOW = 64 * 1024, SEARCH_LEAD = 4 * 1024, SEARCH_TAIL = 16 * 1024;

/**
 * The first match of `g` at or after `from`, within JSC's budget (SMD-4714). `g` and `y` are one rule with the `g` and
 * the `y` flag. The text is searched whole first, as before: a spent budget only hides a match, never makes or moves
 * one, so a match found so is the one `g.exec` always found. When none is found and the rest of the text is longer than
 * SEARCH_WINDOW + SEARCH_TAIL, it may have been hidden, and the rest is searched a window at a time. A start a window
 * finds is matched again by `y` on the whole text, at that place alone, and kept only if it matches there, so the match
 * is the whole text's and runs on past the window; a start only the window's edges made (a lookbehind that read less
 * than the text holds) is passed over, and the window searched on from the next place. A start past the window is left
 * to the next window, which reads it with its own lead and tail. What a window cannot find is a start the rule decides
 * only by reading before the window's lead or past its tail (review pass 1): a value with no white space whose first
 * digit, or the end of its dotted words, lies past the tail, 16 KiB or more from its start. Such a key after a run that
 * spent the budget is missed, as on main, whose search found nothing either.
 */
export function searchFrom(input, g, y, from) {
  g.lastIndex = from;
  const m = g.exec(input);
  if (m || input.length - from <= SEARCH_WINDOW + SEARCH_TAIL) return m;
  for (let at = from; at < input.length; at += SEARCH_WINDOW) {
    const lead = Math.max(0, at - SEARCH_LEAD), piece = input.slice(lead, at + SEARCH_WINDOW + SEARCH_TAIL), stop = at + SEARCH_WINDOW - lead;
    g.lastIndex = at - lead;
    for (let w; (w = g.exec(piece)) && w.index < stop;) {
      y.lastIndex = lead + w.index;
      const whole = y.exec(input);
      if (whole) return whole;
      g.lastIndex = w.index + 1;
    }
  }
  return null;
}

/**
 * Scan a text. Returns [] when clean, else one entry per finding: the pattern's
 * name and where — `at`, a 0-based character offset, to `end` — never the
 * matched text; the FIRST match of each pattern, or every match with
 * `{ every: true }`, which a redaction needs (SMD-2127). Besides
 * the patterns: a 32+ character token of mixed case and digits with high
 * entropy — a key or token by shape. What is NOT a token: hex (a sha, a digest, a uuid —
 * no mixed case), a path (split at its slashes), a URL's path or query (a
 * document id), a base64 data URI, a file name, and a word-shaped identifier
 * (`getUserAccountBalanceById2026Version3`: mostly lowercase runs). The bar is
 * 4.5 bits per character under 48 characters and 4.2 from there — a real key
 * measures 5 and up; an identifier 4.4 (first review pass: six realistic
 * false positives, each of which would have refused a whole session). `skip`
 * lists `[at, end)` spans another scan has judged whole: a hit wholly inside one
 * is passed over (SMD-4502). `{ softWrap: true }` reads the named patterns once
 * more over the text's soft-wrapped view (softWrapped, below) and returns the
 * union, at the text's own offsets (SMD-4543).
 */
export function scanForSecrets(text, { every = false, skip = [], softWrap = false } = {}) {
  const findings = [];
  // URLs and base64 payloads blanked in place (offsets kept) for the shape
  // rules — the 64-hex rule and the token scan: a hex id in a URL's path (a
  // sha256 repository's commit, a blob) is an address, not a pasted key (third
  // review pass). The named patterns run over the full text — a key inside a
  // URL's query is caught by its prefix or by the `?key=` rule above.
  const urlBlanked = (t) => t
    .replace(/\bhttps?:\/\/[^\s)>\]"']+/gi, (u) => " ".repeat(u.length))
    .replace(/\bbase64,[A-Za-z0-9+/=]+/g, (b) => " ".repeat(b.length));
  const blanked = urlBlanked(text);
  // The view's pass (SMD-4543) leaves out the rules that read a line's start: the 64-hex rule's `sha256sum` exemption
  // wants its digest at the start of a line, which a joined line no longer is.
  const named = (input, inputBlanked, view) => { for (const [name, re] of SECRET_PATTERNS) {
    if (view && LINE_BOUND.has(name)) continue;
    for (const m of matchesOf(URL_BLIND.has(name) ? inputBlanked : input, re)) {
      // The span: the `v` group's indices where the rule names a value, else the match.
      let [at, end] = m.indices?.groups?.v ?? [m.index, m.index + m[0].length];
      if (m.groups?.q) {
        // The rule consumed an OPENING quote, so the value runs to its close,
        // spaces included — `password: "correct horse battery"` — where the
        // class stopped at the first space and the tail was sent (second
        // review pass). No close on the line: the class's stop stands.
        const close = m.input.indexOf(QUOTE_CLOSE[m.groups.q] ?? m.groups.q, end), line = m.input.indexOf("\n", end);
        const closes = close !== -1 && (line === -1 || close < line);
        // On the soft-wrapped view (SMD-4543 review pass 1) the close must be the value's own: at most one wrap from the
        // value's start, no other quote before it, and no letter, digit or underscore after it — or an unclosed quote
        // ran on to an apostrophe or a later quote and blanked the prose between. Judged from the value's start, so the
        // quoted branch, whose value ends at its own close, is held to it too (review pass 2: `'<it>⏎I'll` blanked the
        // `I`). A view's finding that fails is dropped; the text's own reading of that value stands.
        if (view && !(closes && ownClose(text, at, close))) continue;
        if (closes) end = close;
      } else if (m.indices?.groups?.v && end === m.index + m[0].length) {
        // A value class of `[^\s"']` runs to the next space: a closing bracket,
        // backtick or full stop after the value is the sentence's, not the
        // secret's, and stays in the text — two characters at most, `x).`; a
        // longer run is the value's own (first and second review passes).
        // SMD-4864: only a value that ends its match ran to a space. One the match goes past ends where the rule says,
        // as a URL's password ends at its `@`, so its ending is its own: `redis://u:zq8pw;:@cache` sent the `;:`.
        for (let n = 0; n < 2 && end > at + 1 && /[.,;:)\]}`>]/.test(m.input[end - 1]); n++) end--;
      }
      // A hit wholly inside a span another scan judged is that scan's (SMD-4502): passed over, so the rule's next
      // match, outside it, is still this scan's first.
      if (judgedElsewhere({ at, end }, skip)) continue;
      findings.push({ reason: name, at, end });
      if (!every) break;
    }
  } };
  named(text, blanked, false);
  if (softWrap) { const view = softWrapped(text); if (view !== text) named(view, urlBlanked(view), true); }
  for (const m of blanked.matchAll(/[A-Za-z0-9+_=-]{32,}/g)) {
    const t = m[0];
    if (!/[a-z]/.test(t) || !/[A-Z]/.test(t) || !/[0-9]/.test(t)) continue;
    if (/^[\w.-]+\.(?:md|ts|mjs|js|json|sql|yml|yaml|txt|sh)$/.test(t)) continue; // a file name
    const wordish = (t.match(/[a-z]{3,}/g) ?? []).join("").length / t.length;
    if (wordish >= 0.6) continue; // an identifier, not a key
    if (entropyBits(t) < (t.length >= 48 ? 4.2 : 4.5)) continue;
    const [at, end] = tokenSpan(blanked, m.index, m.index + t.length); // the span, the token widened and its name dropped (SMD-2127)
    if (judgedElsewhere({ at, end }, skip)) continue;
    findings.push({ reason: "high-entropy token", at, end });
  }
  findings.sort((a, b) => a.at - b.at || a.end - b.end);
  // The two passes can find one span twice, and without `every` a rule once in each: the first of each kept, in one
  // pass over a key set (a text of thousands of findings stays linear).
  const seen = new Set();
  return findings.filter((f) => { const k = every || f.reason === "high-entropy token" ? `${f.reason}\u0000${f.at}\u0000${f.end}` : f.reason; if (seen.has(k)) return false; seen.add(k); return true; });
}
/** Whether the quote at `close` closes the value that starts at `at` in a soft-wrapped view: at most one line break between,
 * no other quote between, and no letter, digit or underscore after it, in the text as written (SMD-4543 review passes 1
 * and 2). */
const ownClose = (text, at, close) => {
  const between = text.slice(at, close);
  return (between.match(/\r\n|\r|\n/g) ?? []).length <= 1 && !/["'`‘’“”«»]/.test(between) && !/[\p{L}\p{N}_]/u.test(text[close + 1] ?? "");
};
/**
 * A text's SOFT-WRAPPED view (SMD-4543): a lone line break read as spaces, one for each of its characters, so every
 * offset is the text's own. A quoted value carried to its closing quote only on its line was cut at a soft wrap —
 * `password = "correct horse⏎battery staple 42"` blanked `correct` and sent the rest — where the summary keeps the
 * outcome's lines. A blank line still ends a value: a paragraph break is not a wrap.
 */
export const softWrapped = (t) => t.replace(/(?<![\r\n])(?:\r\n|\r|\n)(?![\r\n])/g, (m) => " ".repeat(m.length));

// ── Redaction (SMD-2127) ─────────────────────────────────────────────────────

/** How a hit is met: `redact` (the default) blanks the span and sends the rest; `refuse` drops the episode, as every hit was met before SMD-2127. */
export const SECRET_MODES = ["redact", "refuse"];
/**
 * OB1_CAPTURE_ON_SECRET as a mode, or an error naming what it takes — read once
 * by main() for the hook path, --dry-run and --check: a misspelling takes
 * neither mode in silence (a hook that took `refuse` for a typo would drop
 * sessions its operator meant to keep; one that took `redact` would send what
 * its operator meant to hold back).
 */
export function secretMode(env = process.env) {
  const raw = env.OB1_CAPTURE_ON_SECRET;
  if (raw === undefined || raw === "") return { mode: "redact" };
  if (SECRET_MODES.includes(raw)) return { mode: raw };
  return { error: `OB1_CAPTURE_ON_SECRET takes ${SECRET_MODES.join(" or ")}, not "${raw}"` };
}
/** A typographic quote or a guillemet closes with its partner; the straight quotes and the backtick with themselves (third review pass: pass 2's extension knew `"` and `'`, and a value in curly quotes still sent its tail). */
const QUOTE_CLOSE = { "‘": "’", "“": "”", "«": "»" };
/** The reasons whose span is KEY MATERIAL — what a block of base64 lines is made of. */
const KEY_MATERIAL = new Set(["high-entropy token", "private key block", "64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/**
 * A whitespace-delimited run that reads as a line of a key block: base64
 * characters alone, thirty-two or more (or four or more ending in `=`, a
 * block's padded last line), with a digit or both cases, and not word-shaped
 * — a long word or a camel-case identifier beside a token is not key material.
 */
const blockLine = (run) => /^[A-Za-z0-9+/=]+$/.test(run) && (run.length >= 32 || (run.length >= 4 && run.endsWith("="))) && (/[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run))) && (run.match(/[a-z]{3,}/g) ?? []).join("").length / run.length < 0.6;
/**
 * A run that is contiguous key material — base64 characters alone, four or
 * more, with a digit or both cases. NO word-shape guard (fifth review pass): a
 * real key line can read word-shaped by chance, and a run adjacent to a
 * CONFIRMED block line is key material whatever its shape — contiguity beats
 * the per-run heuristic, and the coarse backstop must not share the detector's
 * word-shape blind spot. Taken only once a full block line is in hand — and
 * the hit's own line can be that block line, so a word beside a key alone on
 * its line is taken: a camel-case word, a capitalised word beside a base64
 * key's line. Beside a line of hex alone, a capitalised word with no key-shaped
 * run beyond it is not (SMD-4588, `growBlock`).
 */
const contiguousKey = (run) => run.length >= 4 && /^[A-Za-z0-9+/=]+$/.test(run) && (/[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run)));
/** A line of hex alone, in any case, an `0x` or `0X` before it or not. */
const hexLine = (run) => /^(?:0x)?[0-9a-f]+$/i.test(run);
/** A capitalised word — a capital, then lower case only: the sentence-opening word a hex key's line meets in prose (SMD-4588). */
const capitalisedWord = (run) => /^[A-Z][a-z]+$/.test(run);
/** Whether the next run on, beyond a capitalised word in the direction of growth, is key-shaped — a capitalised word too: then the growth before SMD-4588 went on past the word, and the word is taken (SMD-4588 review pass 3). */
const keyAfter = (n) => !!n && contiguousKey(n.run);
/**
 * What one redaction knows of its text, read once (SMD-4781): where the line breaks are, a line's reading as a block
 * line, and where each growth from a given place ends (`growBlock`). `lineBreakAtOrBefore(i)` is the last `\n` at or
 * before `i`, or -1; `lineBreakAtOrAfter(i)` is the first at or after `i`, or the text's length. It holds its `text`,
 * which `growBlock` reads from it, so an index is never read against another text (the soft-wrapped view has the same
 * offsets and other line breaks).
 */
const textIndex = (text) => {
  const breaks = [];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) breaks.push(i);
  // The first break at or after `i`, as an index into `breaks`.
  const firstFrom = (i) => { let lo = 0, hi = breaks.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (breaks[mid] < i) lo = mid + 1; else hi = mid; } return lo; };
  return {
    text,
    lineBreakAtOrBefore: (i) => { const k = firstFrom(i + 1) - 1; return k < 0 ? -1 : breaks[k]; },
    lineBreakAtOrAfter: (i) => { const k = firstFrom(i); return k < breaks.length ? breaks[k] : text.length; },
    lines: new Map(),
    growths: new Map(),
  };
};
/**
 * A key-material span grown over the block it sits in. The hit's own
 * whitespace-run is re-taken when it reads as a block line — the `/tail`
 * `tokenSpan` left out of a bare token to spare a path — then the runs on
 * either side that read as block lines, and the key-shaped runs beyond them
 * (`contiguousKey`) — when the hit's own line is hex alone, a capitalised word
 * with no key-shaped run beyond it excepted (`keyAfter`).
 * A block of base64 — a PEM body, PGP armor, a wrapped blob — was blanked run
 * by run, and a `/` at the span's edge (base64 carries `/`, which the token
 * class leaves out) stopped the growth, so an interior line with no run of
 * thirty-two, or a short trailing line, went out verbatim, the second scan
 * clean, where the episode used to be refused (third and fourth review
 * passes). A run that is not a block line — a token in a path or a sentence, a
 * `NAME=value` — keeps its tight span; a block split by such a run leaves key
 * material the growth cannot reach; a span that ends up crossing a newline is
 * a multi-line blob the caller REFUSES (SMD-2127 scope call), so the block need
 * not be blanked precisely — only detected.
 *
 * `index` is the text's `textIndex`, the text read from it, shared by every finding of one redaction, so the work stays
 * linear in the text and its findings (SMD-4781): a line's reading is made once, and so is each step of a growth. Where a growth stands — the
 * place, the direction, whether a block line has been met, whether the hit's line is hex — decides where it ends, so
 * a growth that reaches a place another has stood at ends where that one did. Before, each finding read its whole line
 * and grew over the whole block, and each step read the text back to its start.
 */
function growBlock(index, at, end) {
  const { text } = index;
  const runStart = (i) => { let j = i; while (j > 0 && !/\s/.test(text[j - 1])) j--; return j; };
  const runEnd = (i) => { let j = i; while (j < text.length && !/\s/.test(text[j])) j++; return j; };
  let anchored = false, hex = false;
  {
    // The hit's own LINE, snapped to only when it is a single block-shaped run
    // — a wrapped blob's line, its `/tail` included — never a path or a
    // sentence, which carry spaces or short word segments (fourth review pass:
    // a run-boundary snap swallowed `/Users/.../` and a trailing `/HEAD`).
    const ls = index.lineBreakAtOrBefore(Math.max(at - 1, 0)) + 1;
    const le = index.lineBreakAtOrAfter(end);
    // The key is everything the reading below reads: the line alone. A reading that came to depend on the finding (its
    // reason, its span) would have to join the key, or each later finding on the line takes the first one's reading.
    const key = `${ls},${le}`;
    let snap = index.lines.get(key);
    if (snap === undefined) {
      const line = text.slice(ls, le), trimmed = line.trim(), from = ls + (line.length - line.trimStart().length);
      snap = trimmed && !/\s/.test(trimmed) && blockLine(trimmed) ? { at: from, end: from + trimmed.length, hex: hexLine(trimmed) } : null;
      index.lines.set(key, snap);
    }
    if (snap) { ({ at, end } = snap); anchored = true; hex = snap.hex; }
  }
  const grow = (up) => {
    // A line of hex alone never grows over a capitalised word with no key-shaped run beyond it: a hex key wrapped over lines
    // goes on in hex, never in `Please rotate it.` or `the API Token`, and taking one made the key a multi-line block, the
    // whole episode refused where its one line is blanked (SMD-4588). Any other key-shaped run beside it — a hex tail, a
    // password, a short base64 run — is taken as before (review pass 1: a rule taking only hex of the key's case sent a
    // password pasted under the key), and so is a word a key-shaped run follows, a capitalised word included — a label
    // before its value (`Password⏎<pw>`, `Client Secret⏎<v>`, `Password⏎Sunshine`; review passes 2 and 3: sparing the
    // label sent the value the span had blanked). So the span is the one before SMD-4588 less at most that one word at
    // each end: every run that growth took is key-shaped, so it took such a word and stopped there.
    let full = anchored;
    // The next run on, past the white space at `from` (up) or `to` (down); null when no white space is there. The white
    // space is read from the place outward, never the text from its start (SMD-4781).
    const next = (from, to) => {
      let j = up ? from : to;
      if (up) while (j > 0 && /\s/.test(text[j - 1])) j--;
      else while (j < text.length && /\s/.test(text[j])) j++;
      if (j === (up ? from : to)) return null;
      const s = up ? runStart(j) : j;
      const e = up ? j : runEnd(j);
      return { s, e, run: text.slice(s, e) };
    };
    const stood = [];
    for (;;) {
      // The key is everything the steps below read. Anything else a step comes to read (a cap on the growth, the other
      // end, the finding's reason) must join it, or a growth takes another's end and is wrong with no error.
      const key = `${up ? "u" : "d"}${hex ? 1 : 0}${full ? 1 : 0}${up ? at : end}`;
      const ends = index.growths.get(key);
      if (ends !== undefined) { if (up) at = ends; else end = ends; break; }
      stood.push(key);
      const n = next(at, end);
      if (!n) break;
      const { s, e, run } = n;
      if (blockLine(run)) { if (up) at = s; else end = e; full = true; continue; }
      if (full && contiguousKey(run) && !(hex && capitalisedWord(run) && !keyAfter(next(s, e)))) { if (up) at = s; else end = e; continue; }
      break;
    }
    for (const key of stood) index.growths.set(key, up ? at : end);
  };
  grow(true); grow(false);
  return [at, end];
}
/** Whether a finding lies wholly inside one of the `[at, end)` spans another scan has judged (SMD-4502). */
export const judgedElsewhere = (f, skip) => skip.some(([at, end]) => f.at >= at && f.end <= end);
/** The marker a span becomes: what kind of thing was there — never how long, never what. */
export const redactionMarker = (reasons) => `[redacted:${reasons.join(", ")}]`;
/**
 * Every span the scan finds, blanked in place. Overlapping and adjacent spans
 * are ONE — the live case was a credential assignment, a linear key and a
 * high-entropy token at one site — sorted by start, and the text is built once,
 * left to right, each span read at the input's own offsets (SMD-4781; it was
 * replaced right to left in copies of the whole text).
 * Returns { text, spans, blocks }: `spans` are the single-line redactions taken,
 * each its reasons and its offset in the text returned (where its marker sits);
 * `blocks` are the spans that cross a newline — a multi-line key blob the caller
 * refuses rather than trust a precise blanking (SMD-2127). Nothing of the match.
 * `skip` lists `[at, end)` spans of the text another scan has already judged
 * whole: a finding wholly inside one is left as it is (SMD-4502, the summary's
 * listed prompts and title, which the scan of each whole prompt judged).
 * `softWrap` scans the text's soft-wrapped view too (SMD-4543, the outcome): a span
 * crossing only a soft wrap is a value cut by a wrap, blanked, not a block.
 */
export function redactSecrets(text, { skip = [], softWrap = false } = {}) {
  const spans = [];
  // Key material grown over its block first (third review pass). Findings come
  // sorted by start, and the coalescing below reads them in that order; growth
  // can break it, since past a block line a span grows left over key-shaped
  // runs, a `name=value` run of base64 characters among them, and a merged span
  // then keeps the earlier finding's start (SMD-4590).
  const index = textIndex(text);
  const found = scanForSecrets(text, { every: true, skip, softWrap }).map((f) => { if (!KEY_MATERIAL.has(f.reason)) return f; const [at, end] = growBlock(index, f.at, f.end); return { ...f, at, end }; });
  for (const f of found) {
    const last = spans[spans.length - 1];
    // Whether this finding is key material grown over lines, judged on its own span (SMD-4543 review pass 1): whether
    // the first line break at or after its start comes before its end. Looked up, not read from the span, since every
    // finding grown over one block spans the whole block (SMD-4781).
    const kmLines = KEY_MATERIAL.has(f.reason) && index.lineBreakAtOrAfter(f.at) < f.end;
    if (last && f.at <= last.end) { last.end = Math.max(last.end, f.end); if (!last.reasons.includes(f.reason)) last.reasons.push(f.reason); last.kmLines ||= kmLines; continue; }
    spans.push({ reasons: [f.reason], at: f.at, end: f.end, kmLines });
  }
  // A span crossing a newline is MULTI-LINE key material — a pasted key block.
  // The scope call (SMD-2127): a blob is REFUSED, not redacted, since a precise
  // blanking of a block leaked over four review passes (a fragment the second
  // scan could not see); only a secret confined to one line is blanked and
  // sent. Marked before the offsets shift; the span is blanked here too (so the
  // text a bug might still send is best-effort clean), but a block makes the
  // caller refuse.
  // Under softWrap (SMD-4543) a span crossing only a soft wrap is a value, not a block, unless key material in it grew
  // over its block's lines — judged on that finding's own span, not on the merged span's reasons (review pass 1: a
  // wrapped value merged with a one-line token was dropped as a block, blanked and never counted).
  const view = softWrap ? softWrapped(text) : text;
  for (const span of spans) span.multiline = text.slice(span.at, span.end).includes("\n") && (view.slice(span.at, span.end).includes("\n") || span.kmLines);
  for (const span of spans) delete span.kmLines;
  // The spans are in order and apart (each starts past the last one's end, or the two were merged), so the text is
  // built once, left to right: replacing each span in a copy of the whole text was quadratic in their number (SMD-4781).
  const parts = [];
  let from = 0;
  for (const span of spans) {
    // A merge that let a span start inside the last one would leave text out and move every later offset, with no error.
    if (span.at < from) throw new Error("redactSecrets: a span starts inside the one before it");
    parts.push(text.slice(from, span.at), redactionMarker(span.reasons));
    from = span.end;
  }
  parts.push(text.slice(from));
  const out = parts.join("");
  // The spans as they sit in the text RETURNED — each marker's place, where a
  // reader of the blanked text looks — an earlier marker having moved every
  // later one (second review pass: the offsets were the input's).
  let delta = 0;
  for (const span of spans) { const taken = span.end - span.at; span.at += delta; span.end = span.at + redactionMarker(span.reasons).length; delta += span.end - span.at - taken; }
  return { text: out, spans: spans.filter((x) => !x.multiline), blocks: spans.filter((x) => x.multiline) };
}
/**
 * `<reason> at char N in <source>` per span, for the message, the log and the
 * dry run — one entry per reason and source, its offsets listed to three and
 * counted past that, eight entries then a count (first review pass: a password
 * in each of thirty prompts was thirty identical entries and a 1.4 KB line).
 * The offset is into the prompt, the outcome or the title named — `--dry-run`
 * prints each — or into the text as rendered.
 */
export function describeRedactions(rs) {
  const groups = new Map();
  for (const r of rs) { const k = `${r.reason}\u0000${r.in}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r.at); }
  const entries = [...groups].map(([k, ats]) => { const [reason, place] = k.split("\u0000"); return `${reason} at char${ats.length === 1 ? "" : "s"} ${ats.slice(0, 3).join(", ")}${ats.length > 3 ? ` and ${ats.length - 3} more` : ""} in ${place}`; });
  return entries.slice(0, 8).join("; ") + (entries.length > 8 ? `; and ${entries.length - 8} more` : "");
}
const countRedactions = (n) => `${n} redaction${n === 1 ? "" : "s"}`;

export { countRedactions };
