/**
 * commitlint.config.ts — enforce the project's commit grammar (SMD-1808).
 *
 * NOT config-conventional: SMD-1804 declined Conventional Commits because the
 * house grammar is readable and the release fragment's type/bump fields feed
 * tooling. commitlint is the tool, not the grammar — a custom parserPreset makes
 * it enforce THIS grammar:
 *   [<category>] <subject>            where <category> is CLAUDE.md's PR set + core/docs/resources
 *   a [core] subject ends in (SMD-NNNN)                       — ticket-ref, warn
 *   every finding bullet of a review-pass body carries (caught: …)  — caught-tag, warn
 *   a bullet's (caught: …) tag is the last thing on it        — caught-tag-last, error
 *   and names one of commit-grammar's MECHANISMS              — caught-tag-known, error
 * The two errors (SMD-2076) hold what mechanism-yield can count: a tag it
 * cannot read lands on main as `unparsed` or `unknown:<name>`, and history is
 * not rewritten once pushed, so the lint is the only place to catch one.
 * `[core]` is a change to the project's own code (SMD-3765). `[fork]`, its name
 * before, is still accepted and held to the same rule, so a branch begun before
 * the rename lints as it did; new commits say `[core]`. check-consistency's
 * check 52 reads these categories, since commit-lint reads only a PR's commits.
 * No length cap: subjects run to ~1,169 characters by design (they are sentences),
 * and a cap would fail the record. The rule is SHAPE, not length.
 *
 * The tag and review-pass grammar is imported from commit-grammar.ts — the same
 * definition scripts/mechanism-yield.ts counts yield with, so the two cannot
 * disagree (the Verify: they report the same tagged count for a range).
 *
 * Run (no root package.json; the project pins by exact version; --bun because
 * bunx otherwise honours the CLI's node shebang where node exists, and this
 * config is a .ts loaded under bun — SMD-1870):
 *   bunx --bun @commitlint/cli@19.6.1 --config scripts/commitlint.config.ts --from <base> --to <head>
 *   bunx --bun @commitlint/cli@19.6.1 --config scripts/commitlint.config.ts --edit <file>   (the hook)
 *   bun scripts/commitlint.config.ts --self-check   (the rules over fixture messages, as commitlint calls them)
 * Merge commits are commitlint's default ignore, so "Merge origin/main …" and
 * "Merge pull request …" are skipped.
 */

import { isReviewPass, bulletsOf, readTag, MECHANISMS } from "./commit-grammar.ts";

/** A string cut to `max` characters, an ellipsis marking the cut. */
function cut(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/**
 * A tagged bullet as the messages name it, the way mechanism-yield's WARN lines
 * point at a row: its head (the finding, before the last "(caught") and its
 * tail (from there), each quoted, so the writer sees what follows the tag.
 */
function named(bullet: string): string {
  const idx = bullet.toLowerCase().lastIndexOf("(caught");
  return `${JSON.stringify(cut(bullet.slice(0, idx).trim(), 50))} ending ${JSON.stringify(cut(bullet.slice(idx), 80))}`;
}

/** A review-pass commit's finding bullets, or none when the subject is no review pass (mechanism-yield gates the same way, SMD-1808). */
function reviewFindings(header: string | null | undefined, body: string | null | undefined): string[] {
  return isReviewPass(header ?? "") ? bulletsOf(body ?? "").findings : [];
}

/** CLAUDE.md's contribution categories less plugins, plus the project's own `core`, `docs`, `resources` — and `fork`, `core`'s name before SMD-3765. */
const CATEGORIES = ["core", "fork", "extensions", "primitives", "recipes", "schemas", "integrations", "skills", "docs", "resources"];
/** The categories that are the project's own code, held to ticket-ref. */
const OWN = new Set(["core", "fork"]);

const config = {
  parserPreset: {
    parserOpts: {
      // Built from CATEGORIES so the header regex and type-enum share one list.
      headerPattern: new RegExp(`^\\[(${CATEGORIES.join("|")})\\] (.+)$`),
      headerCorrespondence: ["type", "subject"],
    },
  },
  plugins: [
    {
      rules: {
        // A [core] subject ends in its ticket. A category contribution (e.g.
        // [recipes] …) is a community PR that need not carry an SMD ticket.
        "ticket-ref": ({ type, header }: { type?: string | null; header?: string | null }) => {
          if (!OWN.has(type ?? "")) return [true];
          const ok = /\(SMD-\d+[^()]*\)\s*$/.test(header ?? "");
          return [ok, `a [${type}] subject should end in its ticket, (SMD-NNNN)`];
        },
        // Only a review-pass commit is held to the tag, and only its FINDING
        // bullets (bulletsOf drops run-results and "green"/"verified" bullets).
        // A pass whose finding is in the subject with no bullets passes. This
        // one is the missing tag, a warning; a tag that is present is held by
        // the two rules below, errors.
        "caught-tag": ({ header, body }: { header?: string | null; body?: string | null }) => {
          const untagged = reviewFindings(header, body).filter((f) => readTag(f) === null);
          const detail = untagged.map((f) => JSON.stringify(cut(f, 50))).join(", ");
          return [untagged.length === 0, `a review-pass finding bullet has no (caught: …) tag: ${detail}`];
        },
        // A bullet that carries "(caught" must end in a tag readTag reads: the
        // tag is the last thing on the bullet, a period at most after it
        // (TAG_TAIL_RE). Prose after the tag, or more than one mechanism
        // ("cold-read, run-it": a commit's tag takes one, changes/README.md),
        // reads as `unparsed` in mechanism-yield's table (SMD-2076).
        "caught-tag-last": ({ header, body }: { header?: string | null; body?: string | null }) => {
          const unparsed = reviewFindings(header, body).filter((f) => readTag(f)?.unparsed === true);
          return [unparsed.length === 0, `a review-pass finding bullet carries "(caught" but does not end in a readable tag — (caught: <mechanism>[; held: …]), one mechanism, is the last thing on the bullet, a period at most after it: ${unparsed.map(named).join("; ")}`];
        },
        // …and its mechanism is one of the five. A finding a purpose-built
        // harness caught is `run-it` (`probe` is not a sixth, SMD-2076); an
        // unknown one reads as `unknown:<name>` in mechanism-yield's table.
        "caught-tag-known": ({ header, body }: { header?: string | null; body?: string | null }) => {
          const unknown = reviewFindings(header, body).filter((f) => readTag(f)?.known === false);
          return [unknown.length === 0, `a review-pass finding bullet's tag names a mechanism outside {${MECHANISMS.join(", ")}} (a purpose-built harness is run-it): ${unknown.map(named).join("; ")}`];
        },
      },
    },
  ],
  rules: {
    "type-enum": [2, "always", CATEGORIES],
    "type-empty": [2, "never"],
    "ticket-ref": [1, "always"],
    "caught-tag": [1, "always"],
    "caught-tag-last": [2, "always"],
    "caught-tag-known": [2, "always"],
  },
};

export default config;

// ---------------------------------------------------------------------------
// Self-check — the caught-tag rules over fixture messages, called as commitlint
// calls a plugin rule (the parsed header and body), and the levels they run at.
// ---------------------------------------------------------------------------
function selfCheck(): number {
  let bad = 0;
  const ok = (cond: unknown, label: string) => { if (!cond) { console.error(`FAIL ${label}`); bad++; } };
  const rule = config.plugins[0].rules;
  /** The [valid, message] of each caught-tag rule on one commit. */
  const lint = (header: string, body: string) => ({
    tag: rule["caught-tag"]({ header, body }),
    last: rule["caught-tag-last"]({ header, body }),
    known: rule["caught-tag-known"]({ header, body }),
  });
  const PASS = "[core] Review pass 2: the two gaps the first pass left (SMD-1)";

  const mid = lint(PASS, "- the auth suite counted a skipped row as a pass (caught: cold-read). test-auth 758/758.");
  ok(mid.last[0] === false && mid.known[0] === true && mid.tag[0] === true, "a tag with prose after it fails caught-tag-last alone");
  ok(String(mid.last[1]).includes('"the auth suite counted a skipped row as a pass"') && String(mid.last[1]).includes('"(caught: cold-read). test-auth 758/758."'), `caught-tag-last names the bullet's head and quotes its tail (${mid.last[1]})`);

  const reed = lint(PASS, "- a fixture the guard never reached (caught: cold-reed)");
  ok(reed.known[0] === false && reed.last[0] === true && reed.tag[0] === true, "an unknown mechanism fails caught-tag-known alone");
  ok(String(reed.known[1]).includes('"a fixture the guard never reached"') && String(reed.known[1]).includes('"(caught: cold-reed)"'), `caught-tag-known names the bullet's head and quotes its tail (${reed.known[1]})`);
  ok(lint(PASS, "- a stream the harness aborted mid-answer (caught: probe)").known[0] === false, "probe is a spelling of run-it, not a mechanism: a new tag naming it fails");

  const good = lint(PASS, "- a finding, the tag last (caught: cold-read).\n- one with a held clause (caught: mutant; held: test-live [17] (two rows))\n- a tag wrapped onto\n  the next line (caught: run-it)\n\nGreen after:\n- test-auth 758/758");
  ok(good.tag[0] && good.last[0] && good.known[0], "well-formed tags pass, a period after the closing paren included");

  const bare = lint(PASS, "- a finding with no tag at all");
  ok(bare.tag[0] === false && bare.last[0] === true && bare.known[0] === true, "a bullet with no tag fails caught-tag alone (the warning)");

  const notPass = lint("[core] A change (SMD-1)", "- prose (caught: cold-read). then more\n- (caught: cold-reed)");
  ok(notPass.tag[0] && notPass.last[0] && notPass.known[0], "a commit that is no review pass is held to none of the three");

  const levels = config.rules;
  ok(levels["caught-tag"][0] === 1, "caught-tag (no tag) stays a warning");
  ok(levels["caught-tag-last"][0] === 2 && levels["caught-tag-last"][1] === "always", "caught-tag-last is an error, always");
  ok(levels["caught-tag-known"][0] === 2 && levels["caught-tag-known"][1] === "always", "caught-tag-known is an error, always");

  if (bad === 0) console.log("commitlint.config.ts self-check PASS");
  return bad === 0 ? 0 : 1;
}

if (import.meta.main && process.argv.includes("--self-check")) process.exit(selfCheck());
