/**
 * text.ts — what the runner's modules do to a string before they show it, written once (SMD-4325).
 *
 * The helpers here decide what untrusted text reaches a terminal, a record or a PR body, and each was written out in
 * the modules that used it: a rule mended in one copy did not reach the others.
 *
 * Where the others are. Six files are hashed into the probe stamp (profile.ts's PROFILE_FILES): change one and the
 * probes must run again before a real session. They import only each other, brief.ts and record.ts, and this module
 * is not one of them: nothing hashed imports it, so an edit here voids no stamp. What the hashed files need they keep
 * among themselves, and the rest of the runner imports it from them:
 *   - guard.ts: isObject, codePointName, printable and shownText (hidden code points as <U+XXXX>, the one-line cut by code points);
 *   - session.ts: readNoFollow and writeNoFollow, which record.ts hands on;
 *   - probes.ts: developerGit, which fixture-git.ts wraps for the checks.
 * facts.ts keeps jsonOf and NOT_JSON, for claims.ts beside it.
 */

import { realpathSync } from "node:fs";
import { codePointName } from "./guard.ts";
import { HIDDEN_TEXT } from "./select.ts";

/**
 * A claim token masked wherever it appears in a text: `wc_` and its hex, and the markdown-escaped `wc\_` a server's
 * error or a model's report can carry (parity with the session hook's scrubber). One rule for every place the runner
 * writes words it did not make — a reply's detail, a hand-back comment, a release's reason, a PR's text. Three of the
 * four sites masked the plain form alone until SMD-4325. A token never reaches an agent session, so this is defence
 * in depth, which publish.ts's scanSecrets also backstops.
 */
export const maskTokens = (s: string): string => s.replace(/wc\\?_[0-9a-f]{6,}/gi, "wc_…");

/** A string on one line: every whitespace run closed to one space, trimmed, and cut at `max` UTF-16 units with an ellipsis. For a fragment of git's or a server's words in a message; text that may hide code points goes through guard.ts's shownText. */
export const oneLine = (s: string, max = 200): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * One of this host's own paths and the placeholder shown for it where the runner publishes (SMD-5199): the home as
 * `~`, the run's directory as `<run>`, a temp directory as `<tmp>`, and so on. The repository is public, and a path
 * names the maintainer and the runner's layout.
 */
export type HostPath = [path: string, placeholder: string];

/** The paths worth looking for, longest first, so a path under another (the run's directory under the home) is found as its own; one of a character or none (`/`, an unset one) is no path. */
const longestFirst = (paths: HostPath[]): HostPath[] => paths.filter(([p]) => p.length > 1).sort((a, b) => b[0].length - a[0].length);

/**
 * A path where it stands as a path (SMD-5199 review passes 1 to 4). Anything can come before it, an escape's letter
 * (`\n/Users/x`), a flag glued on (`-v/Users/x`) or a host (`file://host/Users/x`), so no start is looked for.
 * The rest differs by use:
 *   - `strict`, for the gate, which fails a commit (and costs a run) on a find: the path in its own case, as a Mac's
 *     home is spelled (`/Users/x`), so a lowercase route or URL path (`/users/me`) is no home; and a letter, a digit,
 *     `_` or `-` after it, or a `.` followed by a letter, a digit or `_`, means a name goes on past it, so the home
 *     `/Users/x` is no match in `/Users/xavier`, `/Users/x-old` or `/Users/x.old` (nor `/Users/x.Then`, a sentence
 *     run on);
 *   - loose, for the PR body, where replacing too much garbles a word at worst and too little names the maintainer:
 *     any case (a Mac's filesystem reads `/users/x` as `/Users/x`), and any but a letter or a digit ends it, so
 *     `/Users/x-old` shows as `~-old` and only `/Users/xavier` is left whole.
 * Claude Code's directory-name spelling (`-Users-x--local-…`, hostPathList) is matched in its own case, with no letter
 * or digit just after it, at the gate too: `-` is its separator, so `-Users-x-Projects` holds the home, and so does
 * `-Users-x-old`, which that spelling can't tell from the home's own `old` directory.
 */
const pathPattern = (p: string, strict: boolean): RegExp => {
  const body = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (p.startsWith("-")) return new RegExp(`${body}(?![A-Za-z0-9])`, "g");
  return strict ? new RegExp(`${body}(?![\\w-]|\\.\\w)`, "g") : new RegExp(`${body}(?![A-Za-z0-9])`, "gi");
};

/**
 * Text with each path given replaced by its placeholder, longest first, for text a person reads (the PR body, a
 * record), each matched loosely (pathPattern without `strict`). SMD-4998's, moved here from suites.ts by SMD-5199.
 */
export function scrubPaths(text: string, paths: HostPath[]): string {
  return longestFirst(paths).reduce((t, [p, w]) => t.replace(pathPattern(p, false), () => w), text);
}

/**
 * Any run's temp directory (live-run.ts `shortTmp`, `/private/tmp/obr-<8 hex>`), as given or through `/tmp`'s link,
 * whatever comes before it (an escape's letter, a glued flag, a host: review pass 5), but not `/var/tmp/obr-…`, which
 * is no run's; also as some JSON encoders escape it (`\/`) and as Claude Code names a directory after it
 * (`-private-tmp-obr-<hex>`), the spellings hostPathList gives this run's (review pass 3).
 */
const RUN_TMPS = [
  /(?<!\/var)(?:\/private)?\/tmp\/obr-[0-9a-f]{8}(?![0-9A-Za-z_-])/g,
  /(?<!\\\/var)(?:\\\/private)?\\\/tmp\\\/obr-[0-9a-f]{8}(?![0-9A-Za-z_-])/g,
  /(?<!-var)-(?:private-)?tmp-obr-[0-9a-f]{8}(?![0-9A-Za-z])/g,
];

/**
 * Text bound for the PR body with this host's paths replaced (SMD-5179, SMD-5199): each path given (scrubPaths), then
 * any run's temp directory as `<tmp>`, so a report naming another run's temp directory shows none either.
 */
export function scrubHost(text: string, paths: HostPath[]): string {
  return RUN_TMPS.reduce((t, re) => t.replace(re, "<tmp>"), scrubPaths(text, paths));
}

/** The shortest user name scrubUser replaces: a shorter one (`me`) is an ordinary word, which replacing would garble, and names little. */
export const USER_MIN = 3;

/** The placeholders the runner writes for this host's paths, its user and its names (SMD-4998, SMD-5199, SMD-5247, SMD-5270): scrubUser and scrubHostName pass over these whole, and only these. */
export const PLACEHOLDERS = ["<run>", "<tmp>", "<tmpdir>", "<state>", "<config>", "<install>", "<main-checkout>", "<repository>", "<checkout>", "<cache>", "<user>", "<host>"] as const;

/**
 * What may stand before the user name or a host name: no letter or digit, or a backslash escape's letter (`\n`, `\t`),
 * as JSON writes a line end or a tab inside a string, so a prompt at a line's start in a JSON-encoded transcript is
 * found (SMD-5270 review pass 2); or any JSON `\uXXXX` escape, as an encoder writes a curly quote or a dash before a
 * name (review pass 5); or a terminal escape ending in a letter or digit, so a coloured prompt in a report or a
 * recorded session is found (review passes 3 to 5):
 *   - its ESC raw, as JSON escapes it, or as text writes it (`\033`, `\e`, `\x1b`); or the 8-bit CSI, raw only;
 *   - a CSI sequence as ECMA-48 shapes it: parameter bytes (`0`-`?`: a colour's `;` and `:`, bash's bracketed paste
 *     `?2004`, `>4;2`), intermediate bytes (` `-`/`: zsh's cursor shape `ESC[2 q`), a final letter (`ESC[01;32m`,
 *     `grep --color`'s `ESC[K`); each run bounded, as every repeat here is (the regex engine's backtracking limit reads
 *     as no match: review pass 4);
 *   - a character-set or line-size choice (`ESC(B`, as `tput sgr0` writes; `ESC#8`), or a one-letter escape (`ESC7`).
 */
const NAME_BEFORE = String.raw`(?<=^|[^A-Za-z0-9]|\\[nrtbf]|\\[uU][0-9A-Fa-f]{4}|(?:\x1b|\\(?:[uU]001[bB]|033|e|x1[bB]))(?:\[[0-?]{0,256}[ -\/]{0,16}[A-Za-z]|[()#][0-9A-Za-z]|[0-9A-Za-z])|\x9b[0-?]{0,256}[ -\/]{0,16}[A-Za-z])`;

/**
 * Text bound for the PR body with the runner's own user name replaced by `<user>` (SMD-5247), as `ls -l`, `whoami`, a
 * process listing or an error prints it bare, after the host's paths have gone (scrubHost, scrubPaths). Used on
 * outside text only (the worker's, a session's, a tool's), never on the runner's own words or the branch's own file
 * names, which a name that is an ordinary word (`run`, `clone`) would garble.
 *   - Matched in its own case, as the system gives it and tools print it: so the name capitalised shows (review pass
 *     2's choice), and the repository's owner in mixed case is left whole, though its lowercase spelling, as in an
 *     image name, shows as `<user>-` and the rest.
 *   - Wherever no letter or digit adjoins it, so `<user>-mbp.local` and `@<user>` are replaced too (in the body
 *     replacing too much costs nothing, and too little names the maintainer: SMD-5199's rule), and after a JSON
 *     or terminal escape (NAME_BEFORE: `\n<user>`, SMD-5270 review passes 2 to 5).
 *   - The runner's own placeholders already in the text (PLACEHOLDERS, `<user>` among them) are passed over whole, so
 *     a name that is one of their words leaves them as they are, and a second pass changes nothing (review pass 1).
 *     Only those: the name in brackets of its own (`<name>`) is replaced (review pass 2).
 * A name shorter than USER_MIN, or none, replaces nothing.
 */
export function scrubUser(text: string, user: string | null | undefined): string {
  if (user == null || user.length < USER_MIN) return text;
  const name = user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const kept = PLACEHOLDERS.join("|");
  // One pass over the placeholders and the name: a placeholder matched is put back as it was. A user name holds no
  // `<`, so a match that starts with one is a placeholder.
  return text.replace(new RegExp(`${kept}|${NAME_BEFORE}${name}(?![A-Za-z0-9])`, "g"), (m) => (m.startsWith("<") ? m : "<user>"));
}

/**
 * This host's names as tools print them (SMD-5270), from what the system gives: `os.hostname()`, the computer name and
 * the local host name (live-run.ts `hostNamesOf`). macOS builds them from its owner's full name (`<First>s-MacBook-Pro`,
 * `<First>’s MacBook Pro`), so each names the maintainer. Each name as given, and a dotted one's first label too
 * (`hostname` without its `.local`); none shorter than USER_MIN, which would be an ordinary word, nor `localhost` (with
 * a domain after it or none), nor an address's digits, which name no one. Each once, whatever its case, the longest
 * first.
 */
export function hostNameSpellings(given: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const g of given) {
    const name = g?.trim() ?? "";
    for (const n of name.includes(".") ? [name, name.split(".")[0]!] : [name]) {
      // A colon is in no host name, only an address (`fe80::1`), as an address's digits and dots are.
      if (n.length < USER_MIN || /^localhost(?:\.|$)/i.test(n) || /^[0-9.]+$/.test(n) || n.includes(":")) continue;
      if (!out.some((o) => o.toLowerCase() === n.toLowerCase())) out.push(n);
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

/** The longest run of white space matched between the computer name's words (hostNamePattern, review pass 4). */
const WHITE_RUN = 256;

/**
 * The pattern of this host's names (hostNameSpellings), or null for none: the longest first, so a name and its first
 * label are matched whole; each name's own characters as themselves, but an apostrophe as any of its spellings (the
 * computer name's is the curly one, a tool or a person may write it straight, and a JSON encoder escapes the curly one,
 * as some escape a path: SMD-5199), and a space as any run of white space, a line end or a no-break space among them
 * (review pass 1), or of a JSON escape's line end or tab (`\n`, review pass 3). A run of spaces in the name is one, and
 * the run it matches is at most WHITE_RUN long: an unbounded run of white space after the computer name's first word
 * met the regex engine's backtracking limit, which reads as no match for the whole text, a name later in it included,
 * so the gate passed (review pass 4). A URL's percent-encoding is not matched.
 */
const hostNamePattern = (names: readonly string[]): string | null => {
  const kept = names.filter((n) => n.length >= USER_MIN).sort((a, b) => b.length - a.length);
  if (kept.length === 0) return null;
  return kept.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’‘]/g, String.raw`(?:['’‘]|\\[uU]201[89])`).replace(/ +/g, String.raw`(?:\s|\\[nrt]){1,${WHITE_RUN}}`)).join("|");
};

/**
 * Text bound for the PR body with this host's names (hostNameSpellings) replaced by `<host>` (SMD-5270), as `uname -a`,
 * `hostname`, a shell prompt or a tool's error prints them, after the host's paths have gone. Used where scrubUser is,
 * and before it (scrubNames), so a host name holding the user name shows as `<host>`, not `<user>-mbp`. Matched in any
 * case, as names are, wherever no letter or digit adjoins them (NAME_BEFORE); the runner's placeholders are passed over
 * whole, as scrubUser passes them, so a second pass changes nothing. No names, or none of USER_MIN, replace nothing.
 */
export function scrubHostName(text: string, names: readonly string[] | null | undefined): string {
  const alt = hostNamePattern(names ?? []);
  if (alt === null) return text;
  const kept = PLACEHOLDERS.join("|");
  return text.replace(new RegExp(`${kept}|${NAME_BEFORE}(?:${alt})(?![A-Za-z0-9])`, "gi"), (m) => (m.startsWith("<") ? m : "<host>"));
}

/** Whether a text holds one of this host's names, as scrubHostName would replace it: the gate's test (SMD-5270). */
export function hostNameIn(text: string, names: readonly string[] | null | undefined): boolean {
  const alt = hostNamePattern(names ?? []);
  return alt !== null && new RegExp(`${NAME_BEFORE}(?:${alt})(?![A-Za-z0-9])`, "i").test(text);
}

/** Outside text with this host's names, then the runner's user name, replaced (scrubHostName, scrubUser): the paths must have gone first. */
export const scrubNames = (text: string, user: string | null | undefined, hosts: readonly string[] | null | undefined): string => scrubUser(scrubHostName(text, hosts), user);

/**
 * The placeholders of the host's paths a text holds, each once, never the path itself: what the gate records of a path
 * it can't replace, each matched as `strict` (pathPattern). A path found is taken out before the shorter ones are
 * looked for, so the run's directory is named as `<run>`, not as the home it is under too; a line end stands in its
 * place, so the text either side can't join into a path that wasn't there.
 */
export function hostPathsIn(text: string, paths: HostPath[]): string[] {
  const found: string[] = [];
  let rest = text;
  for (const [p, w] of longestFirst(paths)) {
    // The gate's patterns all match in the path's own case (pathPattern), so a plain search rules a path out first.
    if (!rest.includes(p)) continue;
    const taken = rest.replace(pathPattern(p, true), "\n");
    if (taken === rest) continue;
    if (!found.includes(w)) found.push(w);
    rest = taken;
  }
  return found;
}

/** A path's real path, or null where it can't be read (one not made yet, or gone): `hostPathList`'s `real`. */
export const realOrNull = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * The host's paths each as given and as its real path (`real`, null where it can't be read), and each under
 * `/private/` also without it, as macOS's `/tmp`, `/var` and `/etc` links name it: a command or a report can spell a
 * path any of those ways. Each of those also as some JSON encoders and JavaScript escape it (`\/Users\/x`;
 * `JSON.stringify` leaves `/` as it is, which the plain spelling covers), and as Claude Code names a directory after
 * it (every character but a letter or a digit as `-`: `-Users-x--local-…`), which the worker's saved tool output and
 * temp files sit under (SMD-5199 review pass 2). A trailing `/` is dropped, a path of a character or none left out,
 * and each spelling kept once, with the first placeholder given for it.
 */
export function hostPathList(paths: HostPath[], real: (p: string) => string | null): HostPath[] {
  const out: HostPath[] = [];
  const add = (p: string, w: string): void => {
    if (p.length > 1 && !out.some(([q]) => q === p)) out.push([p, w]);
  };
  for (const [given, w] of paths) {
    const p = given.replace(/\/+$/, "");
    if (p.length <= 1) continue;
    const spellings: string[] = [];
    for (const s of [p, (real(p) ?? "").replace(/\/+$/, "")]) {
      if (s.length <= 1) continue;
      spellings.push(s);
      if (s.startsWith("/private/")) spellings.push(s.slice("/private".length));
    }
    for (const s of spellings) add(s, w);
    for (const s of spellings) add(s.replaceAll("/", "\\/"), w);
    for (const s of spellings) add(s.replace(/[^A-Za-z0-9]/g, "-"), w);
  }
  return out;
}

/**
 * Every RGI emoji sequence (Unicode's recommended-for-general-interchange set: a single emoji, its presentation
 * selector, a keycap, a skin tone, a flag, a tag sequence, a ZWJ sequence). Built from a string, since the `v` flag is
 * past the scripts' TypeScript target; Bun runs it.
 */
const RGI_EMOJI = new RegExp(String.raw`\p{RGI_Emoji}`, "gv");

/**
 * An RGI emoji that is a character shown as text by default and U+FE0F alone (`©️`, `™️`, `↔️`, `⚠️`, `❤️`): the
 * character shows the same with the selector or without it in many renderers, so the selector is a bit no reader can
 * be sure to see (SMD-5327 PR 2b review pass 6). A character shown as an emoji by default (`\p{Emoji_Presentation}`)
 * takes no selector in RGI, and a keycap, a ZWJ sequence or a tag sequence is three code points or more, so none of
 * those is this.
 */
const TEXT_BASE_SELECTED = /^\P{Emoji_Presentation}\u{FE0F}$/u;

/**
 * A text with U+FE0F taken out wherever it follows a character shown as text by default as a whole RGI emoji of two
 * code points (TEXT_BASE_SELECTED: `⚠️` becomes `⚠`, `™️` becomes `™`), and nowhere else: a keycap, a ZWJ sequence
 * (`❤️‍🔥`, `🏳️‍🌈`) and a tag sequence keep theirs, each matched whole by RGI_EMOJI first. Such a selector may change
 * nothing a reader sees, so it could carry a bit no reader can be sure of; taken out, the model reads what any reader
 * sees. feedback-html.ts applies it to the prose of a feedback item's HTML alone, GitHub's own emoji for a shortcode
 * among it (SMD-5327 PR 2b-2, restoring PR 2b review pass 7's strip on the HTML's real code markers); code keeps its
 * selector and is refused (`textSelectorIn`). A text with no U+FE0F is returned as it is.
 */
export function withoutTextSelectors(text: string): string {
  if (!text.includes("\u{FE0F}")) return text;
  return text.replace(RGI_EMOJI, (seq) => (TEXT_BASE_SELECTED.test(seq) ? seq.slice(0, -1) : seq));
}

/**
 * The first text character with its lone U+FE0F in a text (TEXT_BASE_SELECTED), as `<U+XXXX><U+FE0F>`, or null: the
 * selector `hiddenIn` lets through inside a whole RGI emoji. brief.ts `feedbackProblem` refuses one in a line
 * comment's file, and feedback-html.ts one in code, or one left in the model's text after prose's were taken out
 * (`withoutTextSelectors`; SMD-5327 PR 2b-2).
 */
export function textSelectorIn(text: string): string | null {
  if (!text.includes("\u{FE0F}")) return null;
  for (const m of text.matchAll(RGI_EMOJI)) if (TEXT_BASE_SELECTED.test(m[0])) return `${codePointName(m[0])}<U+FE0F>`;
  return null;
}

/**
 * Code points that show nothing and that HIDDEN_TEXT (select.ts, probe-stamped) lets through (review pass 6): U+1D159
 * MUSICAL SYMBOL NULL NOTEHEAD, U+16FE4 KHITAN SMALL SCRIPT FILLER, and any lone surrogate (category Cs, which a
 * string read from JSON can hold). Feedback refuses them (`hiddenIn`); a ticket, as on `main`, doesn't, until SMD-5580
 * (SMD-5327 PR 2b review pass 10, the maintainer's call (a)).
 */
const HIDDEN_BESIDES = /[\u{1D159}\u{16FE4}\p{Cs}]/u;

/** The first code point of HIDDEN_TEXT in a text, or with `besides` of HIDDEN_BESIDES too, as `<U+XXXX>`, a tab, a newline and a carriage return passed over. */
function firstHidden(text: string, besides: boolean): string | null {
  for (const ch of text) {
    if (ch === "\t" || ch === "\n" || ch === "\r") continue;
    if (HIDDEN_TEXT.test(ch) || (besides && HIDDEN_BESIDES.test(ch))) return codePointName(ch);
  }
  return null;
}

/**
 * The first hidden code point in a ticket's text as `<U+XXXX>`, or null if it has none: exactly the rule `main`'s
 * brief.ts read a ticket by, every code point of HIDDEN_TEXT but a tab, a newline or a carriage return, so an emoji's
 * U+FE0F, U+200D or tag character is refused wherever it stands (`⚠️`, `1️⃣`, `👨‍💻`, `🏳️‍🌈`), while U+1D159, U+16FE4
 * and a lone surrogate pass, as on `main` (HIDDEN_BESIDES is feedback's alone until SMD-5580). Tab, newline
 * and carriage return show, as spacing and line breaks, and are expected in a multi-line description. brief.ts
 * `ticketProblem` reads a ticket's fields by it, and rework.ts `reworkBoardReasons` a rework ticket's title, so a first
 * run reads its ticket exactly as on `main`, and a round takes no title its brief would refuse (SMD-5327 PR 2b review
 * passes 9 and 10, the maintainer's calls). select.ts's board check reads a first run's title by HIDDEN_TEXT too.
 */
export function hiddenInTicket(text: string): string | null {
  return firstHidden(text, false);
}

/**
 * The first hidden code point in a feedback item's text as `<U+XXXX>`, or null if it has none (SMD-5327 PR 2b, moved
 * here from brief.ts at review pass 4). As `hiddenInTicket`, with U+1D159, U+16FE4 and a lone surrogate refused besides
 * (HIDDEN_BESIDES, review pass 6), but ordinary emoji hold two invisible code points, U+FE0F (the presentation
 * selector) and U+200D (the zero-width joiner), and a flag's tag characters. Each passes only inside a whole RGI emoji
 * sequence (`👨‍💻`, `🏳️‍🌈`, `1️⃣`; review passes 3 to 5): every such sequence is taken out first, and what is left is
 * read code point by code point. So a joiner after an emoji that no emoji follows (`😀‍x`), or between two emoji that
 * make no sequence (`🟢‍🟢`, a bit per emoji a reader can't see), is refused, as is one after a letter or a selector at
 * the start. A sequence newer than Bun's Unicode data is refused too. A character shown as text by default with U+FE0F
 * alone (`©️`, `⚠️`, `❤️`) passes here, as the RGI emoji it is; feedback-html.ts takes it out of prose and refuses it in
 * code, and brief.ts `feedbackProblem` refuses it in a line comment's file, by `textSelectorIn` (SMD-5327 PR 2b-2).
 */
export function hiddenIn(text: string): string | null {
  return firstHidden(text.replace(RGI_EMOJI, ""), true);
}
