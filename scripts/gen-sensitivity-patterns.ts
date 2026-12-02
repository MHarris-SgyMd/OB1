#!/usr/bin/env bun
/**
 * gen-sensitivity-patterns.ts — writes the Chrome capture extension's
 * data/sensitivity-patterns.json from db/sensitivity.ts (SMD-4721).
 *
 * The extension refuses a capture in the browser, before any request is built,
 * by the brain's own sensitivity patterns. It cannot import TypeScript, so it
 * reads them from a JSON file, and that file was once a hand-kept copy: it had
 * drifted from the core both ways (Anthropic, OpenAI project and Slack bot keys
 * and OpenSSH private keys passed it; a bare nine-digit number was refused).
 * This generates the file instead, and check-consistency.ts check 58 holds the
 * committed copy to exactly what it renders, and holds the extension's reader
 * (lib/sensitivity.js) to sensitivityOf's verdict over a table of probes.
 * gmail-smart-pull needs no file: it imports the core under Bun, and
 * recipeSensitivityProblems holds its tagger to the same probes (PR 3).
 *
 * The file carries all that sensitivityOf does, so the reader can do the same:
 * the fold (NFKC, the hidden characters dropped), the URL blanking the hex-key
 * rules read through, and each restricted and personal rule. Every flag and
 * construct the core uses (lookbehind, named groups, back references, `u`)
 * runs in Chrome 120, the extension's floor; the `d` flag, which only records
 * a match's indices, is dropped.
 *
 *   bun scripts/gen-sensitivity-patterns.ts   # rewrite the extension's file
 *
 * `renderSensitivityPatterns`, `sensitivityProblems` and
 * `recipeSensitivityProblems` are exported so check 58 compares the file and
 * runs both readers without writing.
 */
import { writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { FOLD_FORM, HIDDEN_RANGES, PATTERNS, SECRET_SHAPES, URL_BLANKS, URL_BLIND, sensitivityOf, sensitivityText } from "../db/sensitivity.ts";

const NOTE =
  "Generated from db/sensitivity.ts by scripts/gen-sensitivity-patterns.ts — do not edit by hand (SMD-4721). " +
  "lib/sensitivity.js reads it as the brain's sensitivityOf reads its patterns; the repository's consistency check 58 holds both to the core.";

/** The extension's path for the file, from the repository's root. */
export const SENSITIVITY_PATTERNS_FILE = "integrations/chrome-capture-extension/data/sensitivity-patterns.json";
/** The extension's reader, from the repository's root. */
export const SENSITIVITY_READER_FILE = "integrations/chrome-capture-extension/lib/sensitivity.js";
/** gmail-smart-pull's tagger, which imports the core under Bun (SMD-4721 PR 3), from the repository's root. */
export const RECIPE_SENSITIVITY_FILE = "recipes/gmail-smart-pull/scripts/lib/sensitivity.mjs";

const flagsOf = (flags: string) => flags.replace("d", "");
/** The hidden characters as a class of `\\u{…}` escapes: the core builds its class from the raw code points, which would put invisible and bidirectional characters into a tracked file. */
const hiddenClass = `[${HIDDEN_RANGES.map(([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`).join("")}]`;
type Rule = { pattern: string; flags: string; label: string; urlBlind?: true };

/** The exact contents the file must have, given db/sensitivity.ts: two-space indent, a trailing newline. */
export function renderSensitivityPatterns(): string {
  const restricted: Rule[] = [
    ...PATTERNS.restricted.map(([pattern, flags, label]) => ({ pattern, flags: flagsOf(flags), label })),
    ...SECRET_SHAPES.map(([label, re]): Rule => ({ pattern: re.source, flags: flagsOf(re.flags), label, ...(URL_BLIND.has(label) ? { urlBlind: true as const } : {}) })),
  ];
  const personal: Rule[] = PATTERNS.personal.map(([pattern, flags, label]) => ({ pattern, flags: flagsOf(flags), label }));
  return JSON.stringify({
    note: NOTE,
    fold: { normalize: FOLD_FORM, hidden: { pattern: hiddenClass, flags: "gu" } },
    urlBlanks: URL_BLANKS.map((re) => ({ pattern: re.source, flags: re.flags })),
    restricted,
    personal,
  }, null, 2) + "\n";
}

const cp = (...points: number[]) => String.fromCodePoint(...points);
const fullwidth = (s: string) => [...s].map((c) => (/[0-9]/.test(c) ? cp(0xff10 + Number(c)) : c === "-" ? cp(0xff0d) : c)).join("");

/**
 * Texts the extension's reader must judge as sensitivityOf does: at least one
 * for every rule of the core (sensitivityProblems refuses a rule no probe
 * meets), plus the fold (full-width digits, a zero-width space inside a word),
 * a hex key inside a URL (which the hex rules read blanked), and plain notes.
 */
export const SENSITIVITY_PROBES: readonly string[] = [
  "call 555-12-3456", "ssn 123 45 6789", "passport AB1234567 renewed", "12345678901 is my account", "routing 12345678901",
  "key sk-abcdefghijklmnop", `key sk-ant-api03-${"a".repeat(40)}`, `key sk-proj-${"a".repeat(40)}`, "token xoxb-123456789012-abcdefghijkl",
  "Notes. The password: hunter2 for the router.", "my wifi password is Tr0ub4dor&3", "card 4111 1111 1111 1111", "amex 3782 822463 10005",
  "pw: s3cr3t!x", "my pin is 4821", "secret: abcd1234efgh5678", `glpat-${"b".repeat(20)}`, `bot 123456789:${"A".repeat(35)}`,
  `sk-ant-${"a".repeat(24)}`, "AKIAABCDEFGHIJKLMNOP", `ghp_${"a".repeat(36)}`, `AIza${"a".repeat(35)}`, `sk_live_${"a".repeat(24)}`,
  `SG.${"a".repeat(22)}.${"b".repeat(43)}`, `lin_api_${"a".repeat(24)}`, `hf_${"a".repeat(32)}`, `npm_${"a".repeat(36)}`,
  `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`, "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA",
  "postgres://user:hunter22@db.example/x", `https://hooks.slack.com/services/T0ABCDEF/B0ABCDEF/${"a".repeat(20)}`,
  "https://x.example/mcp?key=abcdef1234567890abcd", "Authorization: Bearer abcdefghij1234567890abcd", "MCP_ACCESS_KEY=abcd1234efgh5678ijkl",
  "--api-key abcd1234efgh5678ijkl", "--password hunter22", "PGPASSWORD=hunter22", `claim wc_${"a".repeat(64)}`,
  `commit ${"ab12".repeat(16)} landed`, `key ${"ab12".repeat(24)} end`, `nsec1${"q".repeat(58)}`,
  `see https://x.example/${"ab12".repeat(16)}/view`, `call ${fullwidth("555-12-3456")}`, `pass${cp(0x200b)}word: hunter2`,
  "took 50 mg at noon", "started metformin", "glucose was 110 this morning", "she was diagnosed with it", "salary is 90000", "paid $500 for it",
  "Met Sarah on Friday about GraphQL.", "order number 123456789 shipped", "build CI20261201 passed",
  // Review pass 1: a personal marker beside a key (restricted wins, whichever the reader reads first), a hex run
  // inside a base64 payload (standard only once the second blank runs), and a nostr key before a hex key (the core
  // names the hex rule, which comes first in its order, so a reader that moves the urlBlind rules last fails).
  `took 50 mg with key sk-ant-${"a".repeat(24)}`, `data:image/png;base64,${"ab12".repeat(16)}`, `nsec1${"q".repeat(58)} and key ${"ab12".repeat(16)}`,
];

type Reader = { detectSensitivity(text: string): Promise<{ tier: string; labels: string[] }> };

/** The extension's lib/sensitivity.js, loaded as the service worker loads it, reading the given JSON in place of its fetch. */
function loadReader(source: string, json: string): Reader {
  const sandbox: Record<string, unknown> = {
    console: { warn() {}, error() {}, log() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => JSON.parse(json) }),
  };
  runInNewContext(source, sandbox);
  return sandbox.OBSensitivity as Reader;
}

/**
 * What keeps the extension from reading as the core does, as text: each rule
 * of the core with a global or sticky flag or that no probe meets, and each
 * probe the reader (over the given JSON) judges otherwise than sensitivityOf —
 * tier or labels.
 */
export async function sensitivityProblems(readerSource: string, json: string): Promise<string[]> {
  const problems: string[] = [];
  const folded = SENSITIVITY_PROBES.map(sensitivityText);
  const blanked = folded.map((t) => URL_BLANKS.reduce((v, re) => v.replace(re, (m) => " ".repeat(m.length)), t));
  const rules: [string, RegExp, boolean][] = [
    ...[...PATTERNS.restricted, ...PATTERNS.personal].map(([source, flags, label]) => [label, new RegExp(source, flags), false] as [string, RegExp, boolean]),
    ...SECRET_SHAPES.map(([label, re]) => [label, new RegExp(re.source, flagsOf(re.flags)), URL_BLIND.has(label)] as [string, RegExp, boolean]),
  ];
  rules.forEach(([label, re, urlBlind], n) => {
    if (/[gy]/.test(re.flags)) problems.push(`the core's rule ${n} (${label}) is global or sticky (${re.flags}): test() would keep its place between texts, in the core and in the browser alike`);
    if (!(urlBlind ? blanked : folded).some((t) => re.test(t))) problems.push(`the core's rule ${n} (${label}) meets no probe: add one to SENSITIVITY_PROBES`);
  });
  const reader = loadReader(readerSource, json);
  for (const probe of SENSITIVITY_PROBES) {
    const want = sensitivityOf(probe);
    const got = await reader.detectSensitivity(probe);
    if (got.tier !== want.tier || JSON.stringify([...got.labels]) !== JSON.stringify(want.labels)) {
      problems.push(`${JSON.stringify(probe.slice(0, 40))}: the extension reads ${got.tier} (${[...got.labels].join(", ")}), the core ${want.tier} (${want.labels.join(", ")})`);
    }
  }
  return problems;
}

/**
 * Texts holding contact details, each with the contact reasons the recipe must
 * add to the core's verdict: alone, beside a personal marker, and beside a key
 * (restricted, which a contact never adds to). Every other probe holds none.
 */
export const CONTACT_PROBES: readonly (readonly [string, readonly string[]])[] = [
  ["write to ana.b@example.com today", ["email"]], ["call 555-123-4567 after lunch", ["phone"]],
  ["glucose was 110, write to ana.b@example.com", ["email"]], [`key sk-ant-api03-${"a".repeat(40)} from ana.b@example.com`, ["email"]],
];

type RecipeDetect = (text: string) => { tier: string; reasons: string[] };
/**
 * What keeps gmail-smart-pull's tagger from the core's verdict, as text. Each
 * probe's answer is fixed: a text the core restricts is restricted with the
 * core's labels alone; any other gives the core's personal labels and then the
 * probe's own contact reasons (none but on CONTACT_PROBES), personal exactly
 * when there are any. The contact reasons are the check's, not the module's,
 * so a tagger that adds a marker of its own, or adds one where no contact is,
 * fails.
 */
export function recipeSensitivityProblems(detect: RecipeDetect): string[] {
  const problems: string[] = [];
  const cases: (readonly [string, readonly string[]])[] = [...SENSITIVITY_PROBES.map((p) => [p, []] as const), ...CONTACT_PROBES];
  for (const [probe, contacts] of cases) {
    const core = sensitivityOf(probe);
    const reasons = core.tier === "restricted" ? core.labels : [...core.labels, ...contacts];
    const tier = core.tier === "restricted" ? "restricted" : reasons.length > 0 ? "personal" : "standard";
    const got = detect(probe);
    if (got.tier !== tier || JSON.stringify(got.reasons) !== JSON.stringify(reasons)) {
      problems.push(`${JSON.stringify(probe.slice(0, 40))}: the recipe reads ${got.tier} (${got.reasons.join(", ")}), not ${tier} (${reasons.join(", ")})`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const out = join(dirname(fileURLToPath(import.meta.url)), "..", SENSITIVITY_PATTERNS_FILE);
  writeFileSync(out, renderSensitivityPatterns());
  console.log(`wrote ${out}`);
}
