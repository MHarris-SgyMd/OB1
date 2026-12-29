/**
 * sql-rules.mjs — how the repo reads a .sql file's text.
 *
 * stripSqlComments blanks a file's comments in place, and blankSqlLiterals the
 * inside of its literals; supersededStatements
 * finds the statements `migrate.ts --reapply` leaves to a later migration; and
 * two rule lists hold what a .sql file may not run: the Supabase-isms
 * (SUPABASE_SQL_RULES, supabaseIsmsIn) and the statements that destroy rows
 * (DESTRUCTIVE_SQL_RULES, destructiveSqlIn).
 *
 * Moved out of config.mjs (SMD-4745), which keeps the embedding contract. The
 * other SQL reader, sqlMasked, behind ownedFunctionsIn and
 * ownedColumnCommentsIn, is plan-config.mjs's. sql-rules.mjs imports nothing.
 * migrate.ts, check-consistency.ts and the suites import it, and the migrate
 * image (db/Dockerfile) copies it beside migrate.ts.
 */

/**
 * SQL with its comments blanked and everything else kept in place — `--` to end
 * of line and slash-star block comments (nested, as Postgres nests them), outside string
 * literals ('…', '' doubled), quoted identifiers ("…") and dollar-quoted bodies,
 * whose inside is scanned the same way (a plpgsql body's `--` is a comment; its
 * literals are literals). Newlines are kept, so a line number in the result is
 * a line number in the source (SMD-1796; the literal-aware strip SMD-1316 asked
 * for — a `--` inside a string no longer hides the rest of its line). Read by
 * the three readers below — supersededStatements, supabaseIsmsIn (test-schema
 * [10]'s and check-consistency's Supabase-isms check) and destructiveSqlIn —
 * and called directly by test-schema, check-consistency and test-server;
 * plan-config.mjs's ownedFunctionsIn reads sqlMasked instead, which blanks literals
 * and bodies whole too, because a CREATE inside a body is not a definition.
 */
export function stripSqlComments(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  const blank = (s) => s.replace(/[^\n]/g, " ");
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === "-" && d === "-") {
      let j = text.indexOf("\n", i);
      if (j === -1) j = n;
      out += blank(text.slice(i, j));
      i = j;
      continue;
    }
    if (c === "/" && d === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (text[j] === "/" && text[j + 1] === "*") { depth++; j += 2; }
        else if (text[j] === "*" && text[j + 1] === "/") { depth--; j += 2; }
        else j++;
      }
      out += blank(text.slice(i, j));
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      // An E'…' string (016 has one) escapes with a backslash too: `E'\\''`
      // is one quote, and read as two plain quotes it would flip the parity of
      // every literal after it (first review pass).
      const escaped = c === "'" && /[Ee]$/.test(out) && !/\w[Ee]$/.test(out);
      let j = i + 1;
      while (j < n) {
        if (escaped && text[j] === "\\") { j += 2; continue; }
        if (text[j] === c) { if (text[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const end = text.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += tag + stripSqlComments(text.slice(i + tag.length, end)) + tag;
          i = end + tag.length;
          continue;
        }
      }
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Comment-stripped SQL with the inside of every string literal and
 * dollar-quoted body blanked, newlines kept: what is left is the file's own
 * statements, so a `;` in it ends one and a word in it is not a literal's or a
 * function body's. Quoted identifiers are kept. With `bodies` false a
 * dollar-quoted body is kept and read the same way (its literals blanked): the
 * file's code, a DO block's and a function's included, without its prose.
 */
function maskSqlBodies(code, bodies = true) {
  const blank = (s) => s.replace(/[^\n]/g, " ");
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i];
    if (c === "'" || c === '"') {
      const escaped = c === "'" && /[Ee]$/.test(out) && !/\w[Ee]$/.test(out);
      let j = i + 1;
      while (j < n) {
        if (escaped && code[j] === "\\") { j += 2; continue; }
        if (code[j] === c) { if (code[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      const end = Math.min(j, n - 1);
      out += c === '"' ? code.slice(i, end + 1) : c + blank(code.slice(i + 1, end)) + code.slice(end, end + 1);
      i = end + 1;
      continue;
    }
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(code.slice(i, i + 64));
      const end = m ? code.indexOf(m[0], i + m[0].length) : -1;
      if (m && end !== -1) {
        const inside = code.slice(i + m[0].length, end);
        out += m[0] + (bodies ? blank(inside) : maskSqlBodies(inside, false)) + m[0];
        i = end + m[0].length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

const CHECK_TABLE = String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(\S+)`;
const CHECK_ADD = new RegExp(String.raw`^${CHECK_TABLE}\s+ADD\s+CONSTRAINT\s+"?(\w+)"?\s+CHECK\s*(\(.*\))\s*(?:NOT\s+VALID)?$`, "is");
const CHECK_VALIDATE = new RegExp(String.raw`^${CHECK_TABLE}\s+VALIDATE\s+CONSTRAINT\s+"?(\w+)"?$`, "i");
const UNIQUE_INDEX_CREATE = /^CREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?\s+ON\s+(?:ONLY\s+)?"?([\w.]+)"?/i;
const CONSTRAINT_COMMENT = /^COMMENT\s+ON\s+CONSTRAINT\s+"?(\w+)"?\s+ON\s+(\S+)\s+IS\b/i;
const INDEX_COMMENT = /^COMMENT\s+ON\s+INDEX\s+(?:"?public"?\.)?"?(\w+)"?\s+IS\b/i;
const INDEX_DROP = /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?"?(\w+)"?(?:\s+(?:CASCADE|RESTRICT))?$/i;

/** True when the text is one parenthesised group: its first `(` closes at its last character. */
function oneGroup(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i === text.length - 1;
  }
  return false;
}

/**
 * The rules a migration makes that a later migration loosens, and each such
 * file's text with those statements blanked (SMD-3149).
 *
 * `migrate.ts --reapply` runs every file again, in order. A file that makes a
 * rule a later file loosened would make its own narrower one again and refuse
 * the rows the later one admits, and released migrations are frozen. Two
 * shapes of it:
 *
 *   - a CHECK over a list a later file widened (064's lineage kinds, which
 *     084, 111 and 151 each widen; 059's search arms, which 106 widens);
 *   - a unique index a later file drops (111's one standing subject a
 *     thought, which 130 replaces with one a thought and key).
 *
 * So the re-run leaves such a rule to the file that decides it last: the
 * earlier file's statement is blanked in the text the re-run runs, newlines
 * kept so an error's line is still the file's.
 *
 * Read narrowly, so nothing else is struck: a statement of the file's own (not
 * one inside a DO block or a function body, which guards itself), that is
 * `ALTER TABLE <t> ADD CONSTRAINT <c> CHECK (…) [NOT VALID]` and nothing more,
 * `ALTER TABLE <t> VALIDATE CONSTRAINT <c>`, or `CREATE UNIQUE INDEX <i> ON
 * <t> …`. A later file defines the constraint when its code — a block's or a
 * function's included, comments and string literals not — has an `ALTER TABLE
 * <t> … ADD CONSTRAINT <c>` on the same table; so a file that only names the
 * constraint in a message, or adds one of that name to another table, defines
 * nothing here. It drops the index when a statement of its own is `DROP INDEX
 * <i>` (one inside a block is guarded, as 120's drop of 084's index is, and
 * 084's CREATE … IF NOT EXISTS then finds the later shape standing). A file's
 * drop of the old constraint still runs; the last definer adds it back in the
 * same transaction. Whether it did is not this reader's to know — a later
 * file may add the constraint under a guard — so the migrator looks before it
 * commits (migrate.ts).
 *
 * A struck rule's own `COMMENT ON CONSTRAINT` or `COMMENT ON INDEX`, a
 * statement of the same file or of one before the file that decides the rule
 * last, is struck with it: the thing it comments on is not there at that
 * point of the re-run.
 *
 * @param files the migrations in order, each with its substituted SQL
 * @returns by file name, for each file with a statement left out: the text to
 *          run, and what was left to which file
 */
export function supersededStatements(files) {
  const tableOf = (t) => t.replace(/"/g, "").replace(/^public\./i, "").toLowerCase();
  const read = files.map(({ name, sql }) => {
    const code = stripSqlComments(sql);
    const top = maskSqlBodies(code);
    // The constraints this file adds, by table and name, wherever its code does: the table is the nearest
    // ALTER TABLE before the ADD in the same statement.
    const prose = maskSqlBodies(code, false);
    const defines = new Set();
    for (const m of prose.matchAll(/\bADD\s+CONSTRAINT\s+"?(\w+)"?/gi)) {
      const statement = prose.slice(prose.lastIndexOf(";", m.index) + 1, m.index);
      const tables = [...statement.matchAll(new RegExp(CHECK_TABLE, "gi"))];
      if (tables.length > 0) defines.add(`${tableOf(tables[tables.length - 1][1])}.${m[1].toLowerCase()}`);
    }
    const indexes = new Set([...prose.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?\s+ON\b/gi)].map((m) => m[1].toLowerCase()));
    const drops = new Set();
    const statements = [];
    let from = 0;
    for (let at = top.indexOf(";"); at !== -1; at = top.indexOf(";", from)) {
      const raw = top.slice(from, at);
      const text = raw.trim();
      const add = CHECK_ADD.exec(text);
      const validate = CHECK_VALIDATE.exec(text);
      const index = UNIQUE_INDEX_CREATE.exec(text);
      const onConstraint = CONSTRAINT_COMMENT.exec(text);
      const onIndex = INDEX_COMMENT.exec(text);
      const dropped = INDEX_DROP.exec(text);
      if (dropped) drops.add(dropped[1].toLowerCase());
      // [action, the kind of rule, table, name]. A comment on an index names no table: it takes the index's.
      const hit = add && oneGroup(add[3]) ? ["ADD", "constraint", add[1], add[2]]
        : validate ? ["VALIDATE", "constraint", validate[1], validate[2]]
        : index ? ["CREATE UNIQUE INDEX", "index", index[2], index[1]]
        : onConstraint ? ["COMMENT", "constraint", onConstraint[2], onConstraint[1]]
        : onIndex ? ["COMMENT", "index", "", onIndex[1]]
        : null;
      if (hit) {
        const [action, rule] = hit;
        const table = tableOf(hit[2]);
        const name = hit[3].toLowerCase();
        statements.push({
          action,
          comment: action === "COMMENT",
          rule,
          key: rule === "index" ? `index ${name}` : `${table}.${name}`,
          table,
          name,
          start: from + (raw.length - raw.trimStart().length),
          end: at + 1,
        });
      }
      from = at + 1;
    }
    return { name, sql, defines, indexes, drops, statements };
  });
  // The rules struck, each from the first file that loses a statement to the file that decides it last.
  const rules = new Map();
  const struck = read.map(() => []);
  read.forEach((file, i) => {
    for (const s of file.statements) {
      if (s.comment) continue;
      const after = read.map((f, j) => ({ f, j })).slice(i + 1);
      // A CHECK: the later files that define it. An index: only where a later file drops it, and then the last
      // file to drop it or make it decides.
      const later = s.action === "CREATE UNIQUE INDEX"
        ? (after.some(({ f }) => f.drops.has(s.name)) ? after.filter(({ f }) => f.drops.has(s.name) || f.indexes.has(s.name)) : [])
        : after.filter(({ f }) => f.defines.has(s.key));
      if (later.length === 0) continue;
      const by = later[later.length - 1].j;
      struck[i].push({ s, by });
      const rule = rules.get(s.key);
      if (!rule) rules.set(s.key, { first: i, by, table: s.table });
      else rule.by = Math.max(rule.by, by);
    }
  });
  read.forEach((file, i) => {
    for (const s of file.statements) {
      const rule = s.comment ? rules.get(s.key) : undefined;
      if (rule && i >= rule.first && i < rule.by) struck[i].push({ s: { ...s, table: s.table || rule.table }, by: rule.by });
    }
  });
  const out = new Map();
  read.forEach((file, i) => {
    if (struck[i].length === 0) return;
    let text = file.sql;
    const left = [];
    for (const { s, by } of struck[i].sort((x, y) => x.s.start - y.s.start)) {
      left.push({ action: s.action, rule: s.rule, table: s.table, name: s.name, by: read[by].name });
      text = text.slice(0, s.start) + text.slice(s.start, s.end).replace(/[^\n]/g, " ") + text.slice(s.end);
    }
    out.set(file.name, { sql: text, left });
  });
  return out;
}

/**
 * What a `.sql` file may not run in Daemonic Brain, each with the reason
 * (SMD-1796). Matched over the whole comment-stripped text, one hit per rule
 * and line, so a statement broken across lines is one hit — string literals
 * included, since `EXECUTE 'GRANT … TO service_role'` runs the grant as surely
 * as the bare statement does — so a header that quotes one of these to explain
 * its absence is not a hit, and a statement is.
 */
export const SUPABASE_SQL_RULES = Object.freeze([
  Object.freeze({ name: "service_role", re: /\bservice_role\b/i,
    msg: "names Supabase's `service_role` — a Supabase-managed role that does not exist on plain Postgres, where the statement fails (`role \"service_role\" does not exist`) and stops the file; grant the connecting role with `migrate.ts --grant` (db/grants.mjs ROLE_GRANTS) instead. String literals count (an EXECUTE string runs; a COMMENT ON … IS '…' is flagged too — reword it or move the word to a `--` comment)" }),
  Object.freeze({ name: "supabase-api-role", re: /\b(?:TO|FROM)\s+(?:(?:"?[A-Za-z_][A-Za-z0-9_]*"?|PUBLIC)\s*,\s*)*"?(?:authenticated|anon)\b"?/i,
    msg: "grants to, revokes from or scopes a policy to Supabase's `authenticated`/`anon` — API roles that do not exist on plain Postgres (`role \"authenticated\" does not exist` stops the file); EXECUTE is PUBLIC's by default, and Daemonic Brain's connecting role is granted through `migrate.ts --grant`" }),
  Object.freeze({ name: "auth-schema", re: /\bauth\.(?:uid|role|jwt|email)\s*\(|\bauth\.users\b/i,
    msg: "reaches GoTrue's `auth` schema (`auth.uid()`, `auth.role()`, `auth.users`), which exists only on Supabase — the statement fails elsewhere, and on Supabase Daemonic Brain's operator is not an Auth user, so such a policy denies every row; the operator model is SMD-1716" }),
  Object.freeze({ name: "supabase-prefix", re: /\bsupabase_[a-z0-9_]*/i,
    msg: "names a `supabase_`-prefixed role or schema, which exists only on Supabase" }),
  Object.freeze({ name: "rls", re: /\bENABLE\s+ROW\s+LEVEL\s+SECURITY\b|\bCREATE\s+POLICY\b/i,
    msg: "enables row-level security or creates a policy — in Daemonic Brain the connecting role is not the table's owner and has no BYPASSRLS, so RLS with no policy for it denies it every row, and every policy here was written for Supabase's roles; isolation is deferred by decision (SMD-1716), so drop the RLS block rather than port it" }),
]);
/**
 * Every SUPABASE_SQL_RULES hit in `text`: [{ rule, line, msg }], line numbers
 * in the source, one per (rule, line). Matched over the whole stripped text,
 * not per line, so a statement broken across lines — `to\n  authenticated`,
 * `ENABLE ROW LEVEL\n  SECURITY` — is a hit where a per-line scan missed it
 * (first review pass).
 */
export function supabaseIsmsIn(text) {
  const sql = stripSqlComments(text);
  const list = sqlHitList(sql, SUPABASE_SQL_RULES);
  for (const rule of SUPABASE_SQL_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : rule.re.flags + "g");
    for (const m of sql.matchAll(re)) list.add(rule.name, m.index);
  }
  return list.sorted();
}
/**
 * The hit list of one rule set over one comment-stripped text: `add(rule,
 * index)` records the (rule, line) once, with the rule's message; `sorted()`
 * returns the hits by line. Line numbers are the source's, since the strip
 * keeps newlines. supabaseIsmsIn and destructiveSqlIn share it.
 */
function sqlHitList(sql, rules) {
  const msgOf = new Map(rules.map((r) => [r.name, r.msg]));
  const seen = new Set();
  const hits = [];
  return {
    add(rule, index) {
      const line = sql.slice(0, index).split("\n").length;
      const key = `${rule}@${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      hits.push({ rule, line, msg: msgOf.get(rule) });
    },
    sorted: () => hits.sort((a, b) => a.line - b.line),
  };
}

/**
 * The statements a `.sql` file may never run, because each destroys rows a
 * brain already holds — CLAUDE.md's SQL-safety guard rail, read as what it
 * means (SMD-1936). A community file is pasted by hand into a running brain and
 * a migration is applied to every operator's, so a file that destroys rows
 * destroys a stranger's memory with no undo. The rail's four shapes, with DROP
 * SCHEMA beside DROP DATABASE (`DROP SCHEMA public CASCADE` is the reset that
 * takes every table with it), read from the comment-stripped text as
 * STATEMENTS rather than words: a `TRUNCATE` is a hit only when a table follows
 * it — `TABLE`, `ONLY`, a name, a format() placeholder (`%I`, `%1$I`) or the
 * `' ||` / `$tag$ ||` of dynamic SQL — so a trigger event (`BEFORE TRUNCATE ON t`: 046's refusing trigger, the rule
 * applied), a privilege (`GRANT TRUNCATE ON`) and the value `TG_OP = 'TRUNCATE'`
 * are not it; a `DELETE FROM` is a hit only when its statement — to its `;`, or
 * to the `)` that closes the CTE it sits in — carries no WHERE, so 034's
 * `DELETE FROM query_log` with the WHERE on the next line passes where
 * upstream's same-line grep failed it, and `DELETE FROM t;` and `DELETE FROM t
 * RETURNING id;` fail; DROP TABLE and DROP DATABASE/SCHEMA/OWNED wherever they
 * stand outside a quoted identifier. String literals are read, as
 * SUPABASE_SQL_RULES reads them: `EXECUTE 'TRUNCATE ' || quote_ident(t)` runs
 * the truncate. A `--` comment quoting a statement is not a hit, so a header
 * may say why the file has none. check-consistency check 21 holds every
 * .sql git tracks to these through destructiveSqlIn().
 */
export const DESTRUCTIVE_SQL_RULES = Object.freeze([
  Object.freeze({ name: "drop-table",
    msg: "drops a table — a SQL file adds to a brain and never removes what it holds (CLAUDE.md's SQL-safety rail: a file must never destroy existing rows); a scratch table is `CREATE TEMP TABLE … ON COMMIT DROP`, as migration 016's `_rte_in` is, and a table an operator no longer wants is theirs to drop by hand, outside any file. String literals count (an EXECUTE string runs); a word in prose belongs in a `--` comment" }),
  Object.freeze({ name: "drop-database",
    msg: "drops a database, a schema, or everything a role owns (`DROP OWNED BY`) — every table in it and every row with it (CLAUDE.md's SQL-safety rail: a file must never destroy existing rows); no file in this repository builds or resets a database, and an operator's reset is theirs to run by hand. String literals count; a word in prose belongs in a `--` comment" }),
  Object.freeze({ name: "truncate",
    msg: "truncates a table (CLAUDE.md's SQL-safety rail: a file must never destroy existing rows); a trigger event (`BEFORE TRUNCATE ON t`, which REFUSES it) and a privilege (`GRANT TRUNCATE ON`) are not this statement and pass. String literals count (an EXECUTE string runs); a word in prose belongs in a `--` comment, or reworded (`'never truncated'`)" }),
  Object.freeze({ name: "unqualified-delete",
    msg: "a DELETE FROM whose statement has no WHERE clause of its own — every row of the table (CLAUDE.md's SQL-safety rail: a file must never destroy existing rows); name the rows (`WHERE id = $1`, on any line of the statement; a `WHERE true` on a TEMP table the file itself made, as 016's `_rte_in`, is the letter of the rule) — a WHERE inside a subquery or a USING source does not count, nor one inside a string when the file runs the DELETE itself. String literals count (an EXECUTE string or a format() template is read to its `;` or closing `)`); a statement quoted in prose belongs in a `--` comment" }),
]);
/**
 * What may follow TRUNCATE for it to be the statement: the TABLE/ONLY keywords,
 * then a bare or quoted name that is not the keyword ending a trigger event or a
 * privilege list (`ON`, `OR`, `TO`, …), a format() placeholder (`%I`, `%s`, the
 * positional `%1$I`), or the closing quote — `'` or a dollar tag — and `||` of a
 * statement built by concatenation. A keyword inside a quoted identifier
 * (`SELECT "TRUNCATE" FROM t`, `"my TRUNCATE"`) names a column, not a
 * statement: destructiveSqlIn skips a match that blankSqlLiterals marks as
 * one (first and second review passes).
 */
const TRUNCATE_TARGET = String.raw`\bTRUNCATE\b\s*(?:(?:TABLE|ONLY)\s+)*(?:"|%(?:\d+\$)?[Is]|(?:'|\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)\s*\|\||(?!(?:ON|OR|TO|FROM|AND|THEN|ELSE|END|IN|IS|WHEN)\b)[\p{L}_][\p{L}\p{N}_$.]*)`; // \p: an unquoted name may be non-ASCII (`TRUNCATE Übersicht`), matched with the u flag
/** What blankSqlLiterals writes over the inside of a quoted identifier, so a caller can tell one from a string literal (blanked to spaces). */
export const IDENT_FILL = "~";
/**
 * `sql` (comments already stripped) with the inside of every string literal
 * blanked to spaces and of every quoted identifier to IDENT_FILL, the quotes
 * kept and every position where it was, a dollar-quoted body scanned within
 * its own bounds (an apostrophe in a `$$…$$` value cannot open a literal that
 * runs to the end of the file — second review pass) and its tags left alone —
 * so a `(`, `)`, `;` or WHERE inside a literal moves no statement boundary and
 * qualifies nothing (first review pass), and a keyword inside `"…"` is known
 * for the column name it is. The quote rules are stripSqlComments's: `''`
 * doubled, an E'…' string escaping with a backslash, `$tag$` grammar. Check
 * 69 in check-consistency.ts reads a migration's brackets and commas through
 * it too, so a `')'` default moves no argument list (SMD-5690).
 */
export function blankSqlLiterals(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      const escaped = c === "'" && /[Ee]$/.test(out) && !/\w[Ee]$/.test(out);
      let j = i + 1;
      while (j < n) {
        if (escaped && sql[j] === "\\") { j += 2; continue; }
        if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out += c + sql.slice(i + 1, j).replace(/[^\n]/g, c === "'" ? " " : IDENT_FILL) + (j < n ? c : "");
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += tag + blankSqlLiterals(sql.slice(i + tag.length, end)) + tag;
          i = end + tag.length;
          continue;
        }
      }
    }
    out += c;
    i++;
  }
  return out;
}
/** A closing dollar tag followed by `||`: the statement is a dollar-quoted string concatenated onward, read raw like a `'…'` one. */
const DOLLAR_CONCAT = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$\s*\|\|/;
/** Where the statement continuing at `from` ends in `text`: its `;`, or the text's end. */
function statementEnd(text, from) {
  const i = text.indexOf(";", from);
  return i === -1 ? text.length : i;
}
/**
 * Whether the statement that continues at `from` in `text` carries a WHERE of
 * its own: read to its `;`, to the `)` that closes the parenthesis it sits in
 * (a CTE's `WITH d AS (DELETE FROM …)`, a `format('DELETE FROM %I', t)`), or
 * the end of the text, and a WHERE counts only at depth 0 — one inside a
 * subquery in USING or in a format() argument qualifies nothing (first review
 * pass). `text` is the literal-blanked copy for a statement the file runs, the
 * raw copy for one inside a string — `'…'`, or a dollar-quoted one concatenated
 * onward — whose WHERE may be concatenated on.
 */
function whereQualifies(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") { if (depth === 0) return false; depth--; }
    else if (c === ";") return false;
    else if (depth === 0 && (c === "w" || c === "W") && /^where\b/i.test(text.slice(i, i + 6)) && !/\w/.test(text[i - 1] ?? "")) return true;
  }
  return false;
}
/**
 * Every DESTRUCTIVE_SQL_RULES hit in `text`: [{ rule, line, msg }], line numbers
 * in the source (stripSqlComments keeps newlines), one per (rule, line), sorted
 * by line. Comments excepted; string literals and dollar-quoted bodies read.
 */
export function destructiveSqlIn(text) {
  const sql = stripSqlComments(text);
  const flat = blankSqlLiterals(sql);
  const list = sqlHitList(sql, DESTRUCTIVE_SQL_RULES);
  // A keyword inside a quoted identifier names a column (`"my TRUNCATE"`), not a statement.
  const inIdentifier = (i) => flat[i] === IDENT_FILL;
  for (const m of sql.matchAll(/\bDROP\s+TABLE\b/gi)) if (!inIdentifier(m.index)) list.add("drop-table", m.index);
  for (const m of sql.matchAll(/\bDROP\s+(?:DATABASE|SCHEMA|OWNED)\b/gi)) if (!inIdentifier(m.index)) list.add("drop-database", m.index);
  for (const m of sql.matchAll(new RegExp(TRUNCATE_TARGET, "giu"))) if (!inIdentifier(m.index)) list.add("truncate", m.index);
  for (const m of sql.matchAll(/\bDELETE\s+FROM\b/gi)) {
    if (inIdentifier(m.index)) continue;
    // A DELETE inside a string literal, or inside a dollar-quoted string that
    // is concatenated onward (`$q$DELETE FROM $q$ || t || ' WHERE …'` — third
    // review pass), is dynamic SQL: its statement is the string's text and
    // whatever is concatenated onto it, so it is read in `sql`; one the file
    // runs is read in `flat`, where a literal cannot move its boundary or
    // qualify it.
    const end = m.index + m[0].length;
    const inLiteral = flat[m.index] === " " || DOLLAR_CONCAT.test(flat.slice(end, statementEnd(flat, end)));
    if (!whereQualifies(inLiteral ? sql : flat, end)) list.add("unqualified-delete", m.index);
  }
  return list.sorted();
}
