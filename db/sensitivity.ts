/**
 * sensitivity.ts — the sensitivity patterns and tiers `db/backfill-metadata.ts`
 * writes, and the hold-back `db/weekly-digest.ts` and `db/lint-sweep.ts`'s Tier 3
 * keep a row from a model by (SMD-3318).
 *
 * The patterns began as `recipes/thought-enrichment/sensitivity-patterns.json`'s,
 * copied when the recipe's backfill-sensitivity.mjs moved to `db/`, and were
 * widened when weekly-digest came to rely on them (review passes 3 and 4): a password
 * after `_`, in JSON or as `passwd`/`pwd`, provider keys with a hyphenated
 * prefix (`sk-proj-`, `sk-ant-`) and GitHub, AWS, Slack and Google shapes, an
 * SSN written with spaces, dots or dashes; and `financial_amount`, which
 * backtracked quadratically over a long run of digits and never matched a
 * `$` after a space, reads `$` and three digits; a password named in prose
 * (`password for gmail:`, `**Password**:`, `wifi pass:`, `pw:`, a table cell)
 * with a value carrying a digit or a symbol; a bare `token:` or `secret:`; an
 * Amex number; GitLab and Telegram tokens; and the session-capture hook's own
 * table (SECRET_SHAPES, below). The text is read NFKC-folded (fullwidth digits
 * and colons as ASCII) with zero-width, bidirectional and filler characters
 * dropped, so none hides a word. Review pass 5 measured the other way, over
 * 8,115 ordinary notes, and narrowed the rules that held too much, since a
 * backfill never lowers a tier it wrote: an SSN is dashed, or named (`SSN`,
 * `TIN`, `tax id`) when written bare or spaced; a passport number follows the
 * word; a password's value is no placeholder (`[…]`, `<…>`, `${…}`, `***`,
 * `xxx`), no stopword (`the`, `derived`, `required`) and no ticket id, and a
 * bare `pass:` or `pw:` takes six characters with a digit or a symbol (so
 * "review pass 2:" and "tests pass: 1432 passed" stay standard); a PIN is
 * four to eight digits; a card number keeps one separator throughout; a
 * `token:` is no placeholder; and a diagnosis is a verb ("was diagnosed",
 * "diagnosed with"), not the word. A denylist still misses what it does not
 * name (a homoglyph, digits of another script, a secret in prose without a
 * digit or a symbol): it narrows what leaves the box, it does not prove
 * nothing does.
 * Each entry is [source, flags, label]; none is global, so a test keeps no
 * state between thoughts.
 *
 * A tier's rank: absent, empty and `standard` (any case, any surrounding
 * white space) 0, `personal` 1, `restricted` 2; anything else (a number,
 * `secret`) is no tier this ranks, and a writer leaves it.
 */

import type { SQL } from "bun";

export const PATTERNS: { readonly restricted: readonly (readonly [string, string, string])[]; readonly personal: readonly (readonly [string, string, string])[] } = {
  restricted: [
    [String.raw`\b\d{3}[-‐-―]\d{2}[-‐-―]\d{4}\b`, "", "ssn_pattern"],
    [String.raw`\b(?:ssn|ss#|social security(?: number| no\.?)?|i?tin|tax ?id)\b[^\n\d]{0,20}\b\d{3}[-\s.‐-―]?\d{2}[-\s.‐-―]?\d{4}\b`, "i", "ssn_pattern"],
    [String.raw`\b(?:[Pp]assport|PASSPORT)\b[^\n]{0,30}?\b[A-Z]{1,2}\d{6,9}\b`, "", "passport_pattern"],
    [String.raw`\b\d{8,17}\b[^\n]{0,80}\b(account|routing|iban)\b`, "i", "bank_account"],
    [String.raw`\b(account|routing)\b[^\n]{0,80}\b\d{8,17}\b`, "i", "bank_account"],
    [String.raw`\b(sk-|pk_live_|sk_live_|ghp_|gho_|AKIA)[A-Za-z0-9]{10,}`, "i", "api_key"],
    [String.raw`\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}`, "i", "api_key"],
    [String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})`, "", "api_key"],
    [String.raw`(?<![A-Za-z0-9])(?:pass(?:word|wd|phrase)|pwd)["']?\s*[:=]\s*["'\`]?(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?!(?:the|a|an|see|none|n\/a|never|not|no|is|in|it|its|set|from|derived|required|optional|same|empty|blank|redacted|hidden|masked|unchanged|stored|kept|prompt|prompted|asked|given|use|unset|null|true|false|off|on|yes)\b)[^\s"'\`]{3,}`, "i", "password_value"],
    [String.raw`\b(?:pass(?:word|wd|phrase|code)|pwd|passwort|contrase[nñ]a|mot de passe|wachtwoord|senha)\b[^\n:=|\`]{0,30}?(?:[:=|]|\b(?:is|was)\b)[\s*"'\`|]*(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?![A-Z]{2,}-\d+\b)(?=[^\s"'\`*|]*[\d!@#$%^&*])[^\s"'\`*|]{4,}`, "i", "password_value"],
    [String.raw`(?<![\d.,-])\b\d{4}([\s-]?)\d{4}\1\d{4}\1\d{4}\b(?![-.]\d)`, "", "credit_card"],
    [String.raw`(?<![\d.,-])\b3[47]\d{2}([\s-]?)\d{6}\1\d{5}\b(?![-.]\d)`, "", "credit_card"],
    [String.raw`(?<![A-Za-z0-9])(?:pass|pw)\**\s*[:=]\s*\**["'\`]?(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?![A-Z]{2,}-\d+\b)(?=[^\s"'\`*|]*[\d!@#$%^&*])[^\s"'\`*|]{6,}`, "i", "password_value"],
    [String.raw`(?<![A-Za-z0-9])pin\b[^\n:=|\d]{0,20}?(?:[:=]|\b(?:is|was)\b)[\s*"'\`]*\d{4,8}(?![\d.,:/-])`, "i", "password_value"],
    [String.raw`\b(?:token|secret|client[_ -]?secret|api[_ -]?key)\b["']?\s*[:=]\s*["']?(?![\[<$%{\`]|_{3,}|\*{3,}|\.{3}|x{3,}\b)(?=[^\s"']*\d)[^\s"']{12,}`, "i", "api_key"],
    [String.raw`\bglpat-[A-Za-z0-9_-]{20,}`, "", "api_key"],
    [String.raw`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`, "", "api_key"],
  ],
  personal: [
    [String.raw`\b\d+\s*mg\b(?!\s*\/\s*(dL|kg|L|ml))`, "i", "medication_dosage"],
    [String.raw`\b(pregabalin|metoprolol|losartan|lisinopril|aspirin|atorvastatin|sertraline|metformin|gabapentin|prednisone|insulin|warfarin)\b`, "i", "drug_name"],
    [String.raw`\b(glucose|a1c|cholesterol|blood pressure|bp|hrv|bmi)\b[^\n]{0,80}\b\d+`, "i", "health_measurement"],
    [String.raw`\b(?:(?:was|been|got|am|is|were|being)\s+diagnosed|diagnosed\s+with|prediabetic|diabetic|arrhythmia|ablation)\b`, "i", "medical_condition"],
    [String.raw`\b(salary|income|net worth|401k|ira|portfolio)\b[^\n]{0,80}\b\$?\d`, "i", "financial_detail"],
    [String.raw`\$\d{3,}`, "i", "financial_amount"],
  ],
};
/**
 * `recipes/session-capture-hook/lib/secrets.mjs`'s SECRET_PATTERNS, copied
 * whole (2026-11-17, review pass 4): the provider keys, credential and
 * password assignments, URLs that carry a password or a `?key=`, bearer
 * tokens, private-key blocks, work-claim tokens, hex keys of 64, 96 or 128
 * digits and Nostr secret keys the brain's own session capture refuses.
 * Copied, not imported: the hook is pasted into a user's own settings, and
 * `db/` code ships without it. Each is restricted, its name the label. Keep
 * the two in step when either changes: `db/test-live.ts` [51] compares this
 * table with the hook's text. The comments are the hook's and describe it
 * there: here the `d` flag is dropped (a test needs no indices), the hex-key
 * rules read the text with its URLs blanked as the hook's URL_BLIND does
 * (below), and the hook's entropy rule is not copied (review pass 5: it reads
 * any 32-character mixed run, ids and hashes included, and a backfill would
 * make each hit permanent).
 */
export const SECRET_SHAPES: readonly (readonly [string, RegExp])[] = [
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
  // with `[` is a placeholder — `[YOUR_API_KEY]`, `[redacted]`, this script's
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
/** The hook's URL_BLIND: the rules that read the text with its URLs and base64 payloads blanked, as the hook runs them (a hex id in a URL's path is an address). */
export const URL_BLIND: ReadonlySet<string> = new Set(["64-hex token (a raw key, or a digest out of its context)", "96- or 128-hex token (a raw key, or a digest out of its context)"]);
/**
 * The hook's search within JSC's budget, and the window it reads when a search of the whole text finds nothing
 * (`recipes/session-capture-hook/lib/secrets.mjs`, SMD-4714), copied as SECRET_SHAPES is; `db/test-live.ts` [51] holds
 * the two equal. JSC gives up on a search after a budget of backtracking steps and reports no match, with no error: a
 * key after about 1.3 MB of `api_key=a.b.c.d.e.f.g.h` lines was read as standard on Bun 1.4.3 (1.5.0 missed none after
 * 48 MB, SMD-5689). Every rule here, the brain's own included, is searched so.
 */
export const SEARCH_WINDOW = 64 * 1024, SEARCH_LEAD = 4 * 1024, SEARCH_TAIL = 16 * 1024;
/** The first match of `g` at or after `from`, within JSC's budget: the hook's searchFrom, whose comment says what a window cannot find. */
export function searchFrom(input: string, g: RegExp, y: RegExp, from: number): RegExpExecArray | null {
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
/** A rule's test of a text, read as searchFrom reads it: the rule's `g` and `y` copies made once. */
const finder = (re: RegExp) => {
  const flags = re.flags.replace(/[gy]/g, ""), g = new RegExp(re.source, `${flags}g`), y = new RegExp(re.source, `${flags}y`);
  return (text: string) => searchFrom(text, g, y, 0) !== null;
};
const RESTRICTED = [
  ...PATTERNS.restricted.map(([source, flags, label]) => [finder(new RegExp(source, flags)), label, false] as const),
  ...SECRET_SHAPES.map(([name, re]) => [finder(new RegExp(re.source, re.flags.replace("d", ""))), name, URL_BLIND.has(name)] as const),
];
/** What the hook's blanking spaces out, in order: each URL, then each base64 payload. */
export const URL_BLANKS: readonly RegExp[] = [/\bhttps?:\/\/[^\s)>\]"']+/gi, /\bbase64,[A-Za-z0-9+/=]+/g];
/** The hook's blanking: each URL and base64 payload spaced out, offsets kept. */
const blankUrls = (text: string) => URL_BLANKS.reduce((t, re) => t.replace(re, (m) => " ".repeat(m.length)), text);
const PERSONAL = PATTERNS.personal.map(([source, flags, label]) => [finder(new RegExp(source, flags)), label] as const);
/**
 * Characters that show nothing and hide inside a word: the soft hyphen, the combining grapheme joiner, the Hangul
 * fillers, the Arabic letter mark, the Mongolian vowel separator, zero-width and bidirectional controls, variation
 * selectors and their supplement (U+E0100–E01EF), the BOM, and the tag characters (U+E0000–E007F; outside the BMP,
 * the class is read with the `u` flag).
 */
export const HIDDEN_RANGES: readonly (readonly [number, number])[] = [
  [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e],
  [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];
const HIDDEN = new RegExp(`[${HIDDEN_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join("")}]`, "gu");

export type Tier = "restricted" | "personal" | "standard";

/** The Unicode normalization the text is read under; the browser's copy reads it from its file (SMD-4721). */
export const FOLD_FORM = "NFKC";

/** Text as the patterns read it: NFKC-folded, the HIDDEN characters dropped. */
export function sensitivityText(text: string): string {
  return text.normalize(FOLD_FORM).replace(HIDDEN, "");
}

/** A thought's tier by the patterns, with the labels that set it: the first restricted match alone, else every personal one. */
export function sensitivityOf(raw: string): { tier: Tier; labels: string[] } {
  const text = sensitivityText(raw);
  let blanked: string | undefined;
  for (const [finds, label, urlBlind] of RESTRICTED) {
    if (finds(urlBlind ? (blanked ??= blankUrls(text)) : text)) return { tier: "restricted", labels: [label] };
  }
  const labels = PERSONAL.filter(([finds]) => finds(text)).map(([, label]) => label);
  return labels.length ? { tier: "personal", labels: [...new Set(labels)] } : { tier: "standard", labels: [] };
}

/** A tier's rank: 0 absent, empty or standard (any case, any surrounding white space), 1 personal, 2 restricted; null for anything else, which is left. */
export function tierRank(v: unknown): number | null {
  if (v === null || v === undefined) return 0;
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  return t === "" || t === "standard" ? 0 : t === "personal" ? 1 : t === "restricted" ? 2 : null;
}

/**
 * A tier in SQL as tierRank reads it: lower-cased, JavaScript's white space (its trim's: the no-break and Unicode
 * spaces and the BOM too) stripped from both ends. The class carries those characters raw, so the database must be
 * UTF8 (the stack's is): a LATIN1 database cannot hold them and refuses the statement.
 */
export const sqlTier = (expr: string) => `lower(regexp_replace(${expr}, '^[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g'))`;

export const RANK: Readonly<Record<Tier, number>> = { standard: 0, personal: 1, restricted: 2 };
export const TIER_OF_RANK: readonly Tier[] = ["standard", "personal", "restricted"];

// ── The hold-back: what keeps a row from a model (weekly-digest, lint-sweep's Tier 3) ──

/** The rows whose whole text one statement reads for the patterns: a window of long documents is read a batch at a time, never whole. */
export const PATTERN_BATCH = 100;
/** The bytes one statement of that read takes, where a caller gives them (lint-sweep: octet_length; a row past it alone): a batch of long documents is not held at once. */
export const PATTERN_BYTES = 16 * 1024 * 1024;

/** The tiers held back: `restricted` always, `personal` unless the caller includes it. */
export const heldTiers = (includePersonal: boolean): readonly string[] => (includePersonal ? ["restricted"] : ["restricted", "personal"]);

/**
 * Whether `public.thoughts` has `schemas/enhanced-thoughts`' sensitivity_tier column, found in the catalog, not
 * information_schema, which hides a column the role may not read. With `mustRead`, such a column throws `refusal`:
 * a reader that cannot see the column cannot hold back the rows it marks.
 */
export async function sensitivityColumn(sql: SQL, mustRead: boolean, refusal: string): Promise<boolean> {
  const [cols] = await sql`
    SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                   WHERE attrelid = 'public.thoughts'::regclass AND attname = 'sensitivity_tier' AND NOT attisdropped) AS has_sensitivity`;
  const has = Boolean(cols.has_sensitivity);
  if (mustRead && has) {
    const [{ readable }] = await sql`SELECT has_column_privilege('public.thoughts', 'sensitivity_tier', 'SELECT') AS readable`;
    if (!readable) throw new Error(refusal);
  }
  return has;
}

/**
 * The SQL conditions, each led by AND, that leave out a row whose tier is one the text array `param` names: by the
 * column where `hasColumn`, and by `metadata.sensitivity_tier` always, each read as tierRank reads it. The tier a row's
 * metadata carries counts as the column's does: an import through the ingestion pipeline sets the facet, and the column
 * keeps its default 'standard' (SMD-2493). Without the column the key is the tier.
 */
export function tierExcluded(hasColumn: boolean, param: string): string {
  let where = "";
  if (hasColumn) where += ` AND (sensitivity_tier IS NULL OR ${sqlTier("sensitivity_tier")} <> ALL(${param}))`;
  where += ` AND (metadata->>'sensitivity_tier' IS NULL OR ${sqlTier("metadata->>'sensitivity_tier'")} <> ALL(${param}))`;
  return where;
}

/**
 * The ids the patterns hold back among `rows`: each row's `sent` (what its prompt would carry) and its whole text, read
 * again, PATTERN_BATCH at a time, so a secret past the part sent is seen. A row that second read does not return
 * (deleted, or out of sight) is held back too. `onText`, given, sees each row's whole text as it is read (lint-sweep's
 * Tier 3 puts it to the egress gate's marker). A row's `bytes`, given (its size in bytes), ends a batch at PATTERN_BYTES.
 */
export async function heldByPatterns(sql: SQL, rows: readonly { id: string; sent: string; bytes?: number }[], tiers: readonly string[], onText?: (id: string, text: string) => void): Promise<Set<string>> {
  const held = new Set<string>();
  const hold = new Set(tiers);
  for (let i = 0; i < rows.length;) {
    let n = 0;
    for (let size = 0; i + n < rows.length && n < PATTERN_BATCH && (n === 0 || size + (rows[i + n].bytes ?? 0) <= PATTERN_BYTES); n++) size += rows[i + n].bytes ?? 0;
    const batch = rows.slice(i, i + n);
    i += n;
    const texts = (await sql.unsafe("SELECT id::text AS id, content FROM thoughts WHERE id = ANY($1::uuid[])", [sql.array(batch.map((r) => r.id), "TEXT")])) as { id: string; content: string }[];
    const whole = new Map(texts.map((t) => [t.id, t.content]));
    for (const r of batch) {
      const text = whole.get(r.id);
      if (text !== undefined) onText?.(r.id, text);
      if (text === undefined || hold.has(sensitivityOf(`${r.sent}\n${text}`).tier)) held.add(r.id);
    }
  }
  return held;
}
