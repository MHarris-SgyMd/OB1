/**
 * publish.ts — the publish step (SMD-4087 cut 3a; docs/agent-runner.md, "A run, step by step" steps 8-9 and "What the
 * runner publishes"). On a run that passed the gate, the runner publishes as its GitHub App: it confirms the claim with
 * a day-lease renewal (it must renew clean — no `ticketClosed`, no lapse another claim took over), pushes the one
 * branch from its bare repository to this repo under the runner's prefix (`agent/`), opens a draft PR with a body it
 * builds, comments the PR link on the ticket, and only then sets the claim's lease to a week. With the PR open and the
 * week's lease set, it stamps the claim waiting on the maintainer (SMD-4596), best-effort: the publish stands whatever
 * the stamp comes to. The maintainer reviews and merges; the runner never merges, and a ruleset locking `main` to
 * repository admins keeps the App from it (.github/rulesets/main-merge.json).
 *
 * Two pieces, both pure of I/O but for injected dependencies, so the self-check (publish-check.ts) drives them offline:
 *
 *   - `buildPrBody` composes the PR body from the run's own computed fields (the ticket, the diff's stat, the gate, the
 *     sessions, how the resume ended) and then, after the secret scan, the model text: the worker's report, the resumed
 *     worker's own words, and the review's findings addressed and open — each in a code block whose fence is longer
 *     than any run of backticks inside it, so nothing in that model text renders, links or mentions anyone, and the
 *     whole body stays under GitHub's 65,536-character cap (docs, "What the runner publishes"). A section the scanner
 *     flags is withheld, not shown.
 *   - `publish` runs the sequence over an injected GitHub client (the push and the draft PR), the claim client's renew
 *     (claims.ts) and the Linear comment (board.ts). It never throws: a push or PR failure, or a renewal that couldn't
 *     land, comes back as a result the caller (cut 3b's live-run wiring) turns into a hand-back or a step left owed.
 *
 * The real GitHub client is github.ts (cut 3b-1), the runner's GitHub App; the reads before a publish are precheck.ts
 * (cut 3b-2a), and the wiring into the live run is cut 3b-2b. This module is the logic and its offline self-check, with
 * no token and no network — the same shape cuts 2c-1 (claims.ts) and 2c-2 (board.ts) were built in before the live run
 * called them.
 */

import { comment } from "./board.ts";
import { claimsDir, renewClaim, stampWaiting, writeToken, type ClaimReply, type StampReply } from "./claims.ts";
import type { Fetch } from "./facts.ts";
import type { ScanSecrets } from "./gate.ts";
import type { PrecheckAnswer } from "./precheck.ts";
import type { CheckRun, ResumeKind, ReviewUnread, RoundPushable } from "./run.ts";
import type { SuiteResult, SuitesOutcome } from "./suites.ts";
import { shownText } from "./guard.ts";
import { updateRecord, type GateSummary, type OwedStep, type SessionCost } from "./record.ts";
import type { Gql } from "../../db/linear-api.ts";
import { maskTokens, scrubHost, scrubNames, type HostPath } from "./text.ts";
import { rawText, scrubToken } from "./github.ts";

// ── The PR body ────────────────────────────────────────────────────────────────────────────────────────────────────

/** GitHub's hard cap on a PR body; the whole body the runner builds stays under it. */
export const BODY_CAP = 65_536;
/** Each model-text section (the worker's report, the resumed worker's words, the findings addressed and open) is capped before it goes in the body; two full sections together exceed the body cap, where the backstop below drops them whole (a single full section still fits). */
export const SECTION_CAP = 33_000;
/** The diff's stat is derived from the branch (its file names are the agent's), so it too is capped and fenced. */
export const DIFFSTAT_CAP = 8_000;

/** The inputs `buildPrBody` composes, all computed by the runner; the worker's report and words and the review's findings are the only model text. */
export type PrBodyInput = {
  ticket: string;
  branch: string;
  /** The base the commit published was gated against (run.ts `Publishable.base`). */
  base: string;
  /** The run's own base when the commits were put on `main` after the gate (SMD-5306), so `base` is that `main`; null otherwise. */
  runBase: string | null;
  /** `git diff --stat base branch`, as the runner took it. */
  diffStat: string;
  gate: GateSummary;
  sessions: SessionCost[];
  /** The worker session's report on the commit published (model text). */
  workerReport: string;
  /** How the one resume ended (run.ts): the body says so in the runner's words. */
  resume: ResumeKind;
  /** The resumed worker's own words when it took the way out or made no new commit (model text), else null. */
  resumeReport: string | null;
  /** The findings the review's second read found a taken resume addressed (model text). */
  addressed: string[];
  /** The findings listed open: the review's own not addressed, with the second read's answers, then its new problems (model text). */
  openFindings: string[];
  /** The directories whose base packages the runner installed before the worker started (run.ts). */
  installed: string[];
  /** The checks the worker ran in its sandbox, as the runner read them from its calls (run.ts checksRan), the latest run.ts CHECKS_CAP: each command is the worker's own text, its ending the runner's reading. */
  checks: CheckRun[];
  /** How many earlier checks the cap left out. */
  checksOmitted: number;
  /** Whether the runner couldn't read the review's first report (run.ts, SMD-5130): the body says so in its own words, since the report's listed text can be withheld or cut. */
  reviewUnread: ReviewUnread;
  /** The suites the runner ran itself after the gate, in containers with no network (run.ts, SMD-4998): each one's ending is the runner's reading, a failure's output tail the branch's code's text. */
  suites: SuitesOutcome;
  /** This host's own paths, each with its placeholder (live.ts: run.ts `RunDeps.hostPaths`, and the run's directory as `<run>`): the body shows none of them (SMD-5179, SMD-5199). */
  hostPaths: HostPath[];
  /** The runner's own user name (live.ts: run.ts `RunDeps.hostUser`), shown as `<user>` in outside free text (SMD-5247); null when none is known, and then no name is replaced. */
  hostUser: string | null;
  /** This host's names (live.ts: run.ts `RunDeps.hostNames`, text.ts hostNameSpellings), shown as `<host>` in outside free text, before the user name (SMD-5270); none, and no name is replaced. */
  hostNames: string[];
};

/**
 * The sentence for a run whose review finished but whose first report the runner couldn't read (SMD-5130), or null.
 * Its text, when there is any, is listed with the open findings; but the scan can withhold that section and the body's
 * cap can drop it, so this line, the runner's own, is what says the branch had no review the runner could act on.
 */
export function unreadReviewLine(unread: ReviewUnread): string | null {
  if (unread === "empty") return "**The review's report was empty, so the runner took no findings from it** and did not resume the worker. Read the diff as unreviewed.";
  if (unread === "unparsed") return "**The runner couldn't read the review's report as findings** (it had no line in the form the review's brief asks for), so it took none and did not resume the worker. The report's text is listed with the open findings below, when the body holds it.";
  return null;
}

/** GitHub's cap on a PR title, in characters. */
export const TITLE_CAP = 256;

/** The PR title's category, fixed for every run (the maintainer, 2026-12-01): the runner can't know a ticket's own. */
export const TITLE_PREFIX = "[agent]";

/**
 * The PR title, in the house shape `[category] Short description (SMD-NNNN)` (CLAUDE.md): the fixed `[agent]`, the
 * ticket's own title and its id. The title is the maintainer's text, which the brief already checked for a character
 * that doesn't show (brief.ts ticketProblem), and never the agent's. Capped at GitHub's 256 characters, the ticket's
 * title cut so the id is always kept.
 */
export function prTitle(identifier: string, title: string): string {
  const head = `${TITLE_PREFIX} `;
  const tail = ` (${identifier})`;
  const cps = [...title.replace(/\s+/g, " ").trim()];
  const room = TITLE_CAP - head.length - tail.length;
  return head + (cps.length > room ? `${cps.slice(0, room - 1).join("")}…` : cps.join("")) + tail;
}

/**
 * The body's line for how the resume ended, in the runner's own words; none when no resume ran. `words`: whether the
 * resumed worker's own words follow in the body, so the line points at them only when they do. A resume that wrote no
 * new bundle is all the run can see of the way out: one that forgot to bundle commits it made reads the same.
 */
export function resumeLine(kind: ResumeKind, words = false): string | null {
  const below = (what: string): string => (words ? `; ${what} below` : "");
  switch (kind) {
    case "none":
      return null;
    case "taken":
      return "**The worker was resumed with the review's findings,** and the review read what it changed (its second read). Its commit is the one published.";
    case "way-out":
      return `**The worker was resumed with the review's findings, but wrote no new bundle** (the way out). The reviewed commit is published, with the findings open${below("its words are")}.`;
    case "no-commit":
      return `**The worker was resumed with the review's findings, but made no new commit.** The reviewed commit is published, with the findings open${below("its words are")}.`;
    case "not-taken":
      return "**The worker was resumed with the review's findings, but its changes were not taken** (the run's record says why). The reviewed commit is published, with the findings open.";
  }
}

/** Whether the resumed worker left words to show: the body's resume line points at them only when their section follows. */
const hasWords = (report: string | null): report is string => report !== null && report.trim() !== "";

/**
 * Scrub a relayed error/detail string before it enters a record field (`owed[].why`, `reason`): both a claim token and a
 * GitHub token shape masked. These strings reach the run record and the stable run summary, and a cut-3b GitHub client's
 * git-push error could echo a token-bearing remote URL. Its errors must be token-free (see `GitHubClient`), but scrub
 * defensively here so one 3b slip can't leak a token onto disk or the brain.
 */
const scrubDetail = (s: string): string => scrubToken(maskTokens(s), null);

/** The most of a pre-publish check's reason a result carries (precheck.ts's own cap is lower; this holds for any check). */
const PRECHECK_CAP = 2000;

/** A thrown value as a short one-line string for an owed step's `why`; `scrubDetail` is still applied before it is recorded. */
const errText = (e: unknown): string => rawText((e as Error)?.message ?? e).slice(0, 160);

/**
 * A fence of backticks one longer than the longest run of backticks anywhere in the text (at least three). A closing
 * fence must be at least as long as the opening one and sit on its own line, so a fence longer than any run inside the
 * text cannot be reproduced by the text: the model output can't break out of the code block (docs, "What the runner
 * publishes"; the PR-body rule).
 */
export function fenceFor(text: string): string {
  let longest = 0;
  let run = 0;
  for (const ch of text) {
    if (ch === "`") {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/** Wrap text in a code block with a fence long enough to contain it, each fence on its own line. */
function fenced(text: string): string {
  const f = fenceFor(text);
  return `${f}\n${text}\n${f}`;
}

/**
 * Text cut to its last `max` code points, a line the cut splits dropped and the cut marked at the top: a suite's tail,
 * whose end (its failures, its summary) matters most.
 */
function lastOf(text: string, max: number): string {
  const cps = [...text];
  if (cps.length <= max) return text;
  const kept = cps.slice(-max).join("");
  const whole = kept.indexOf("\n");
  return `…[cut to its last ${max} characters]\n${whole === -1 ? kept : kept.slice(whole + 1)}`;
}

/** Text as an inline code span delimited by more backticks than any run inside it, so the text can't close it. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const d = "`".repeat(longest + 1);
  return `${d} ${text} ${d}`;
}

/** Cut text to a cap on code points, marking where it was cut; never splits inside a surrogate pair. */
function cap(text: string, max: number): string {
  const cps = [...text];
  return cps.length > max ? `${cps.slice(0, max).join("")}\n…[truncated at ${max} characters]` : text;
}

/**
 * One section of model text for the PR body, or a round's comment (`buildRoundComment`): masked of tokens, scanned, and
 * either fenced under a heading that names it unverified, or — if the scanner flagged anything — withheld with a count
 * and no content (`withheld` true).
 */
function modelSection(heading: string, text: string, scanSecrets: ScanSecrets): { section: string; withheld: boolean } {
  // Cap first, then scan and show the SAME text. The scanner runs on exactly what the body will show, never on
  // unbounded input — a regex scanner can silently hit a backtrack limit on a huge string and miss a secret
  // (regex-backtrack-limit-silent), and a secret past the cap would be truncated away unseen anyway.
  const shown = cap(maskTokens(text), SECTION_CAP);
  const found = scanSecrets(shown);
  if (found.length > 0) {
    return { section: `### ${heading}\n\n_Withheld: the secret scanner flagged this text (${found.length} finding(s)); it is kept in the run record, not shown here._`, withheld: true };
  }
  return { section: `### ${heading}\n\n_Unverified model output: the runner did not write this and does not vouch for it._\n\n${fenced(shown)}`, withheld: false };
}

/**
 * The sentence for a run whose review did not finish, or null (SMD-4490, SMD-4516). Such a run goes on to the gate
 * (run.ts), so whatever a person reads of it says so: the PR body here, and the hand-back comment (live.ts). With no
 * review session at all there is nothing to say: the run ended before its review.
 */
export function unreviewedLine(sessions: SessionCost[]): string | null {
  const reviews = sessions.filter((s) => s.role === "review");
  return reviews.length > 0 && !reviews.some((s) => s.ended === "result") ? "**The review session did not finish, so this branch was not reviewed by the runner.** No review findings were taken." : null;
}

/** The most of one check's command the PR body shows. */
export const CHECK_COMMAND_CAP = 200;

/** The most of the failed suites' output tails the PR body shows, in all: each tail gets an even share of it (its fence and its name's line besides). */
export const SUITE_TAILS_CAP = 6_000;

/**
 * The suites the runner ran itself, for the PR body (SMD-4998): each one's ending and time, in the runner's words (a
 * suite it didn't start says so and why, with no time), then the tail of each that didn't pass, under its own name
 * outside its fence. A tail is the output of the branch's own code (or, for a container that didn't start, Bun's or
 * podman's error), so it is fenced, each line shown with hidden code points named, masked of tokens, cut to its even
 * share of SUITE_TAILS_CAP, and all of them withheld if the scanner flags any. With the step not run, the runner says why.
 */
function suitesSection(outcome: SuitesOutcome, scanSecrets: ScanSecrets): string {
  const heading = "### Suites the runner ran in a container";
  if (outcome.kind === "not-run") {
    // The reason can carry an install's or podman's own words (a URL among them): fenced and scanned, not prose.
    const why = cap(maskTokens(shownText(outcome.why, 600)), 600);
    return scanSecrets(why).length > 0
      ? `${heading}\n\nNot run; its reason is withheld (the secret scanner flagged it). CI runs these suites on this PR.`
      : `${heading}\n\nNot run (CI runs these suites on this PR):\n\n${fenced(why)}`;
  }
  const NOT_RUN = "not run: ";
  const started = (r: SuiteResult) => !(r.note ?? "").startsWith(NOT_RUN);
  const ending = (r: SuiteResult) => (r.ok === true ? "passed" : r.ok === false ? "did not pass" : "no result");
  // The note is the runner's own fixed text; the tails below are what the containers printed.
  const lines = outcome.results.map((r) => (started(r)
    ? `${ending(r).padEnd(12)} ${r.suite} (${Math.round(r.ms / 1000)} s)${r.note !== null ? `: ${r.note}` : ""}`
    : `${"not run".padEnd(12)} ${r.suite}: ${(r.note ?? "").slice(NOT_RUN.length)}`)).join("\n");
  const intro = outcome.results.some(started)
    ? "_The runner ran these itself after the gate, each in a container with no network, where a suite's own stub servers work and nothing outside it is reachable: the suites the worker's sandbox can't run. A failure doesn't stop this PR; CI runs every suite again._"
    : "_The runner started none of its container suites (each line says why); CI runs every suite on this PR._";
  const failed = outcome.results.filter((r) => r.ok !== true && r.tail.trim() !== "");
  if (failed.length === 0) return `${heading}\n\n${intro}\n\n${fenced(lines)}`;
  // Masked whole before each line is cut, and the scanner reads the uncut text too, so a token the cut splits is caught.
  const share = Math.floor(SUITE_TAILS_CAP / failed.length);
  const tails = failed.map((r) => {
    const masked = maskTokens(r.tail);
    return { r, masked, shown: lastOf(masked.split("\n").map((l) => shownText(l, 300)).join("\n"), share) };
  });
  const found = scanSecrets(tails.map((t) => t.masked).join("\n\n"));
  const flagged = found.length > 0 ? found : scanSecrets(tails.map((t) => t.shown).join("\n\n"));
  if (flagged.length > 0) return `${heading}\n\n${intro}\n\n${fenced(lines)}\n\n_The output of those that didn't pass is withheld: the secret scanner flagged it (${flagged.length} finding(s)). CI's run of the same suites shows it._`;
  const parts = tails.map(({ r, shown }) => `${codeSpan(shownText(r.suite, 120))}${r.note === "the container didn't start" ? " (the error starting its container, Bun's or podman's words)" : ""}:\n\n${fenced(shown)}`);
  return `${heading}\n\n${intro}\n\n${fenced(lines)}\n\nThe output's tail of each that didn't pass, as its container printed it (not the runner's words), the end of each kept, each up to ${share} characters:\n\n${parts.join("\n\n")}`;
}

/**
 * The checks the worker ran, for the PR body (SMD-4973): the runner's reading of its calls, each line saying whether
 * the command passed, where it ran and the command itself. The commands are the worker's text, so they are fenced,
 * each shown with hidden code points named and cut to CHECK_COMMAND_CAP, and the whole is withheld if the secret
 * scanner flags it. With none, the runner says so.
 */
function checksSection(checks: CheckRun[], omitted: number, scanSecrets: ScanSecrets): string {
  const heading = "### Checks the worker ran";
  if (checks.length === 0) return `${heading}\n\nNone: the worker ran no \`bun\` or \`bunx\` command in the session that made the commit published.`;
  const ending = (c: CheckRun) => (c.ok === true ? "passed" : c.ok === false ? "did not pass" : "no result");
  const lines = checks.map((c) => `${ending(c).padEnd(12)} ${c.resumed ? "(resume) " : ""}in ${shownText(c.dir, 80)}: ${shownText(maskTokens(c.command), CHECK_COMMAND_CAP)}`).join("\n");
  const found = scanSecrets(lines);
  if (found.length > 0) return `${heading}\n\n_Withheld: the secret scanner flagged the commands (${found.length} finding(s)); the worker's transcript, kept with the run's record, has them._`;
  const before = checks.some((c) => c.resumed) && checks.some((c) => !c.resumed) ? " Those not marked (resume) ran before the resume, on the commit the review read." : "";
  const earlier = omitted > 0 ? ` The latest ${checks.length} are listed; ${omitted} earlier ${omitted === 1 ? "check is" : "checks are"} left out.` : "";
  return `${heading}\n\n_The runner's reading of the worker's Bash calls: whether each passed, where it ran, and the command as the worker gave it. The sandbox can't run the suites that need a database or a local server; CI runs them, and the runner runs the local-server ones it knows (below).${before}${earlier}_\n\n${fenced(lines)}`;
}

/** The facts section, the checks the worker ran and the diff stat — the runner's own computed output, with no model text but the worker's commands in the checks (fenced and scanned, checksSection) and the branch's file names in the diff stat (fenced). */
function factsBlock(input: PrBodyInput, scanSecrets: ScanSecrets): string {
  const parts: string[] = [];
  parts.push("## Agent runner — automated draft");
  parts.push(
    `The agent runner produced this branch for **${input.ticket}** and stopped at a draft PR for review. No person wrote this change; a maintainer reviews and merges it.`,
  );
  const facts = [
    `**Ticket:** ${input.ticket}`,
    `**Base:** \`${input.base}\``,
    // The commits were put on `main` after the review read them (SMD-5306): said, so the reviewer knows what the review saw.
    ...(input.runBase !== null ? [`**Put on \`main\`:** \`main\` changed a workflow file after the run's base \`${input.runBase}\`, so the runner put the branch's commits on \`main\` at \`${input.base}\` and gated them again. The worker and the review worked on the run's base.`] : []),
    `**Branch:** \`${input.branch}\``,
    `**Gate:** ${input.gate.pass ? "passed" : `failed — ${input.gate.failed.join(", ") || "see the run record"}`}`,
  ];
  if (input.gate.ciCheckFiles.length > 0) {
    // Bounded so the facts block can never dominate the body (the backstop drops only model sections): CI-check files
    // are few (a check by its name, and what the base's checks load, gate.ts), but a branch may add any number of
    // checks, so the line is capped; the gate puts the files the base holds first, so the cap cuts added ones first.
    // The line says why these are named and other changed files are not: a check runs one, or loads it (SMD-5063).
    // A file the branch deleted is named too, so it speaks of the branch and not of a copy. A name is the branch's
    // own text: one that holds a backtick is fenced by a longer run, so it cannot end its code span and write Markdown.
    const files = input.gate.ciCheckFiles.slice(0, 50);
    const more = input.gate.ciCheckFiles.length - files.length;
    facts.push(
      `**CI-relevant files changed:** ${files.map((f) => (f.includes("`") ? codeSpan(f) : `\`${f}\``)).join(", ")}${more > 0 ? `, and ${more} more` : ""} — CI's checks run or load these from the branch, so the checks on this PR ran with each as the branch has it: changed, added or deleted.`,
    );
  }
  facts.push(
    input.installed.length > 0
      ? `**Packages installed:** ${input.installed.map((d) => `\`${d}\``).join(", ")}, from the base's lockfiles before the worker started.`
      : "**Packages installed:** none.",
  );
  parts.push(facts.join("  \n"));
  parts.push(checksSection(input.checks, input.checksOmitted, scanSecrets));
  parts.push(suitesSection(input.suites, scanSecrets));
  const sess = input.sessions
    .map((s) => `- ${s.role}: ${s.turns ?? "?"} turns${s.costUsd !== null ? `, $${s.costUsd.toFixed(2)}` : ""}${s.ended !== "result" ? ` (ended ${s.ended})` : ""}`)
    .join("\n");
  if (sess) parts.push(`### Sessions\n\n${sess}`);
  // A run goes on to the gate when its review did not finish (run.ts), so the body says so: no findings section then
  // means no review, not a review that found nothing (SMD-4490).
  const unreviewed = unreviewedLine(input.sessions);
  if (unreviewed !== null) parts.push(unreviewed);
  const unread = unreadReviewLine(input.reviewUnread);
  if (unread !== null) parts.push(unread);
  const resumed = resumeLine(input.resume, hasWords(input.resumeReport));
  if (resumed !== null) parts.push(resumed);
  const stat = input.diffStat.trimEnd();
  if (stat !== "") parts.push(`### Changed files\n\n${fenced(cap(stat, DIFFSTAT_CAP))}`);
  return parts.join("\n\n");
}

/** Outside free text bound for the body (the worker's, a session's, a tool's) with this host's paths replaced (scrubHost), then its names and the runner's own user name (scrubNames, SMD-5247, SMD-5270): the paths first, so a path holding a name shows as its placeholder. */
const scrubBody = (t: string, input: HostWords): string => scrubNames(scrubHost(t, input.hostPaths), input.hostUser, input.hostNames);

/** What a body's scrub replaces (`PrBodyInput`'s three host fields): this host's paths, its names and the runner's user name. */
type HostWords = Pick<PrBodyInput, "hostPaths" | "hostUser" | "hostNames">;

/**
 * The body's inputs with this host's paths replaced by their placeholders (SMD-5179), and in outside free text the
 * runner's user name as well (SMD-5247): the worker's commands, its report and words, and the suites' output tails.
 * The rest get the paths alone, since a name that is an ordinary word (`run`, `clone`, `test`) would garble them:
 *   - the runner's own words: a suite's note, a check's directory label, the suites step's reason (suites.ts already
 *     replaced the name in the tools' words it quotes, before its cuts), and the review's findings (run.ts replaced
 *     the name in the review's words before framing them in its own, review pass 4);
 *   - the names of the branch's own files and directories: the diff's stat, the CI-check files, where a check ran and
 *     the directories installed. The pushed branch shows them anyway, so replacing the name there would hide nothing
 *     and leave the reviewer looking for a file that isn't there (review pass 3).
 * Before any section is cut, so no cut leaves part of a path or a name the replacing can't match, and before the scan,
 * which reads what is shown.
 */
function withoutHostPaths(input: PrBodyInput): PrBodyInput {
  const s = (t: string): string => scrubBody(t, input);
  const p = (t: string): string => scrubHost(t, input.hostPaths);
  const suites: SuitesOutcome = input.suites.kind === "not-run"
    ? { kind: "not-run", why: p(input.suites.why) }
    : { kind: "ran", results: input.suites.results.map((r) => ({ ...r, note: r.note === null ? null : p(r.note), tail: s(r.tail) })) };
  return {
    ...input,
    diffStat: p(input.diffStat),
    workerReport: s(input.workerReport),
    resumeReport: input.resumeReport === null ? null : s(input.resumeReport),
    addressed: input.addressed.map(p),
    openFindings: input.openFindings.map(p),
    checks: input.checks.map((c) => ({ ...c, command: s(c.command), dir: p(c.dir) })),
    suites,
    gate: { ...input.gate, ciCheckFiles: input.gate.ciCheckFiles.map(p) },
    installed: input.installed.map(p),
  };
}

/**
 * The PR body (docs, "What the runner publishes"). The facts first, then the model text, each section fenced and
 * scanned: the worker report, the resumed worker's words (when it took the way out or made no new commit), the findings
 * the review's second read found addressed, and the open findings. If the whole body would pass GitHub's cap, the model
 * sections are dropped (never truncated mid-fence, which could free the text) and a note put in their place, so the
 * body is always well-formed and under cap. Before its section is cut, each input has this host's paths replaced
 * (SMD-5179), and each input of outside text the runner's user name as well (SMD-5247, withoutHostPaths). The paths are
 * replaced again in the whole body as built (SMD-5199), so a section added later can't carry one through; the name is
 * not (SMD-5247 review pass 1): it can be an ordinary word (`runner`, `agent`), and the whole body holds the runner's
 * own words, which it would rewrite. So a section added later that holds outside text must pass it through scrubBody.
 * A placeholder holds no backtick or line end, so the replacing can't free fenced text.
 */
export function buildPrBody(given: PrBodyInput, scanSecrets: ScanSecrets): string {
  const input = withoutHostPaths(given);
  const scrub = (t: string): string => scrubHost(t, input.hostPaths);
  const facts = factsBlock(input, scanSecrets);
  const lines = (xs: string[]): string[] => xs.filter((f) => f.trim() !== "");
  const sections = [modelSection("Worker report", input.workerReport, scanSecrets).section];
  if (hasWords(input.resumeReport)) sections.push(modelSection("The resumed worker's words (on changes not in this PR, if any)", input.resumeReport, scanSecrets).section);
  const addressed = lines(input.addressed);
  if (addressed.length > 0) sections.push(modelSection("Findings the review's second read found addressed", addressed.join("\n\n"), scanSecrets).section);
  const open = lines(input.openFindings);
  if (open.length > 0) sections.push(modelSection("Open review findings", open.join("\n\n"), scanSecrets).section);
  return underCap(facts, sections, scrub, "The worker's report and words and the review's findings were too large for the PR body; they are kept in the run record.").text;
}

/**
 * The runner's facts, then the model sections, this host's paths replaced in the whole (`scrub`), within GitHub's cap
 * (BODY_CAP, a comment's as a PR body's): too large, the model sections are dropped whole, never cut mid-fence (which
 * could let the text out), and `omitted` said in their place (`trimmed` true).
 */
function underCap(facts: string, sections: string[], scrub: (t: string) => string, omitted: string): { text: string; trimmed: boolean } {
  // The whole text's replacing is after the build and before the cap's measure: a placeholder can be longer than its path.
  const full = scrub(`${facts}\n\n${sections.join("\n\n")}\n`);
  if (full.length <= BODY_CAP) return { text: full, trimmed: false };
  const trimmed = scrub(`${facts}\n\n### Model output omitted\n\n_${omitted}_\n`);
  return { text: trimmed.length <= BODY_CAP ? trimmed : `${cap(trimmed, BODY_CAP - 64)}\n`, trimmed: true };
}

/** What a rework round's comment on its PR is built from (`buildRoundComment`): the runner's facts, and the round's model text as run.ts handed it to the push. */
export type RoundCommentInput = HostWords & {
  ticket: string;
  pr: number;
  /** The round's number. */
  n: number;
  /** The head the round pushed (run.ts `RoundPushable.head`). */
  head: string;
  /** Each feedback item as the review answered it, R1 first (run.ts `RoundPushable.items`: its answers already have this host's paths and names replaced). */
  items: RoundPushable["items"];
  /** The review's answers past the last item (`RoundPushable.stray`). */
  stray: string[];
  /** The findings listed open, the review's new problems among them (`RoundPushable.openFindings`). */
  openFindings: string[];
  /** The worker's report on the work pushed (run.ts `RoundResult.workerReport`: a taken resume's where one was taken), null where none was kept. */
  workerReport: string | null;
};

/**
 * A rework round's comment on its PR, as a person posts it until SMD-5328 has the App post it (SMD-5327 PR 2d review
 * pass 4, the maintainer's call 7 of "Decided by the maintainer, 2026-12-30 (PR 2d)"): the round, its ticket and the
 * head it pushed, in the runner's words; then the review's answers to the feedback items, the open findings and the
 * worker's report, each one model section as the PR body's are (`modelSection`: masked, capped, scanned, fenced, or
 * withheld where the scanner flags it), this host's paths replaced as the PR body's are, and the whole within GitHub's
 * cap (`underCap`). `withheld` names each section the scanner withheld, and `trimmed` says the model sections were
 * dropped for the cap, so the person posting it is told (review pass 5).
 */
export function buildRoundComment(input: RoundCommentInput, scanSecrets: ScanSecrets): { text: string; withheld: string[]; trimmed: boolean } {
  const p = (t: string): string => scrubHost(t, input.hostPaths);
  const state = (i: RoundPushable["items"][number]): string => (i.addressed ? "addressed" : i.answered ? "open" : "unanswered");
  const answers = [
    ...input.items.map((i, k) => `R${k + 1} (${state(i)})${i.answered && i.answer.trim() !== "" ? `: ${p(i.answer)}` : ""}${i.second.trim() !== "" ? `; the second read: ${p(i.second)}` : ""}`),
    ...input.stray.filter((t) => t.trim() !== "").map((t) => `Past the last item: ${p(t)}`),
  ];
  const open = input.openFindings.filter((f) => f.trim() !== "").map(p);
  const parts: [string, string][] = [["The review's answers to the feedback", answers.join("\n")]];
  if (open.length > 0) parts.push(["Open review findings", open.join("\n\n")]);
  if (hasWords(input.workerReport)) parts.push(["Worker report", scrubBody(input.workerReport, input)]);
  const made = parts.map(([heading, text]) => ({ heading, ...modelSection(heading, text, scanSecrets) }));
  const facts = `**Agent runner — rework round ${input.n} on ${input.ticket}: pushed ${input.head} to this PR, #${input.pr}.**`;
  const capped = underCap(facts, made.map((m) => m.section), p, "The review's answers, the open findings and the worker's report were too large for a comment; the round's sessions are kept in its run directory.");
  return { text: capped.text, withheld: made.filter((m) => m.withheld).map((m) => m.heading), trimmed: capped.trimmed };
}

/** The short, computed comment the runner posts on the ticket with the PR link — no model text. */
export function prLinkComment(ticket: string, pr: { number: number; url: string }): string {
  return `**Agent runner — opened a draft PR for review: [#${pr.number}](${pr.url}).**\n\nThe runner's GitHub App pushed the branch to this repo and opened the PR as a draft. CI runs on it; a maintainer reviews and merges (the runner does not merge). ${ticket} stays claimed by the runner while the PR is open.`;
}

// ── The publish sequence ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * The GitHub operations the publish step needs, injected so the self-check stubs them; the real client is github.ts's
 * `appClient`. Neither operation's `detail`, nor any message it throws (which `publish` records in an owed step), may
 * carry the App's token: github.ts authenticates without a token in a URL that git could echo on a failed push, and
 * scrubs the token from its errors. The runner never writes a token to a record. A failure marked `final` is one no
 * retry mends (a push that isn't a fast-forward, or that GitHub itself refuses; a PR with no commits, a bad base, or
 * someone else's PR from the branch): the ticket goes to a person instead of the publish being left owed.
 */
export type GitHubClient = {
  /** Push the gated commit from the runner's bare repository to this repo as the one branch (`<commit>:refs/heads/<branch>`, no tags, hooks off, no force), whatever the branch's ref holds by then. A failure says `final` when no retry mends it, and `unsent` when it stopped before the push ran (no token, say), so nothing can have reached GitHub. A final one says `workflow` when GitHub refused it for a workflow file the App may not write (github.ts `WORKFLOW_REFUSAL`, SMD-5306). */
  pushBranch: (opts: { branch: string; commit: string }) => Promise<{ ok: true } | { ok: false; detail: string; final?: boolean; unsent?: true; workflow?: true }>;
  /**
   * Fetch `main` as GitHub has it now into the bare repository, keep it there as github.ts GITHUB_MAIN_REF (its one ref
   * write, SMD-5327 PR 2b review pass 6), and give its commit (SMD-5306): run.ts reads its workflows against the gated
   * commit's before the suites. `kept` says whether the ref was written: a write that fails still gives the commit,
   * `kept: false` with why in `detail` (review pass 7), which a first run's step 7 reads as any other answer and a round
   * (round-run.ts `roundBase` and `mainAtStep7`, SMD-5327 PR 2c-1) takes as a stop, its gate proving `main` by that
   * ref, save at step 7 for the very `main` the round merged, which the ref holds since the base. Optional, so a
   * stub needn't stand in for it; the App's client has it. Its `detail` carries no token, as the push's.
   */
  fetchMain?: () => Promise<{ ok: true; sha: string; kept?: boolean; detail?: string } | { ok: false; detail: string }>;
  /**
   * Open a draft PR on this repo from the pushed branch, returning its number and URL. Must be idempotent: if a PR already
   * exists for this head, return it as `{ ok: true, number, url }` rather than failing — a publish that fails here is
   * retried whole (owed `publish`), so without this a lost response would loop on "a PR already exists" (422) or open a
   * duplicate. It should also not throw (a transport failure is `{ ok: false }`); `publish` guards a throw regardless.
   */
  openDraftPr: (opts: { title: string; head: string; base: string; body: string }) => Promise<{ ok: true; number: number; url: string } | { ok: false; detail: string; final?: boolean }>;
};

/** What `publish` takes from its environment. */
export type PublishDeps = {
  github: GitHubClient;
  /** The hermetic fetch claims.ts uses, for the renew. */
  fetch: Fetch;
  /** The stable brain's REST base, from the brain check (claims.ts `brainReady`). */
  base: string;
  /** The runner's agent-kind brain key, for the renew. */
  brainKey: string;
  /** The runner's own directory; the claim's token is kept under `<runnerDir>/claims/` (claims.ts). */
  runnerDir: string;
  /** The Linear client, for the PR-link comment (board.ts). */
  gql: Gql;
  /** The clock, for the owed steps' timestamps; the self-check pins it. */
  now?: () => Date;
};

/** The publish step's input: the claim to renew, the PR to open, and the pre-publish check the caller runs (step 8). */
export type PublishInput = {
  /** The run's directory, so the PR number is recorded. */
  dir: string;
  ticket: string;
  claimId: string;
  token: string;
  piece?: string | null;
  /** The day's lease the claim already holds, renewed at step 8 to confirm the claim is clean before publishing (86400). */
  leaseDaySeconds: number;
  /** The week's lease, set only after the PR opens (step 9, CLAUDE.md step 5; 604800), so a failed publish doesn't over-hold. */
  leaseWeekSeconds: number;
  /** The branch to push, `agent/smd-<n>-<slug>`. */
  branch: string;
  /** The commit the gate passed: what is pushed, so a ref moved after the gate pushes nothing it didn't check. run.ts resolves the imported branch to it once, gates it and records it (the record's `head`, `RunResult.publishable`). */
  commit: string;
  /** The PR's base branch. Its head is `branch`, the branch just pushed: one field, so the PR can't name another. */
  baseBranch: string;
  /** The PR title. It must be runner-computed or gate-scanned text (the live run's is `prTitle`, from the ticket's own title and id) — never raw model output. GitHub renders a title as plain text and fires no mentions, and `publish` masks tokens in it, but it does not scan it. */
  title: string;
  /** The body, already built by `buildPrBody` (masked, scanned and fenced there); `publish` forwards it unchanged. */
  body: string;
  /**
   * The step-8 re-checks the caller runs against Linear and the claims (the ticket is still In Progress, still
   * labelled, its description unedited since the brief, and nobody's work but this run's own). Injected so this cut's
   * self-check drives it offline; the reads are precheck.ts's `prePublishCheck`.
   */
  precheck: () => Promise<PrecheckAnswer>;
};

/** How far publish got. `published` true means the PR is open and its number recorded; otherwise the caller hands back or leaves a step owed. */
export type PublishResult = {
  published: boolean;
  pushed: boolean;
  prNumber: number | null;
  prUrl: string | null;
  /** The confirming renewal before publishing (step 8) landed clean — the claim is held. The week lease is set after the PR opens, best-effort. */
  leaseRenewed: boolean;
  /** The claim was stamped waiting on the maintainer once the PR opened (SMD-4596). Best-effort: false owes nothing and changes no other field; the run's record says why in a note. */
  stamped: boolean;
  /** The PR-link comment on the ticket landed. */
  commented: boolean;
  /** Steps to retry next tick (a failed comment, or a retryable renew: kind "publish"). */
  owed: OwedStep[];
  /** A non-retryable condition — the ticket changed, the claim was taken over, released, or closed: stop and hand to a person. */
  handToPerson: boolean;
  /** With `handToPerson`: the ticket was closed (the precheck read it closed, or the renewal said so). The caller releases the claim and leaves the ticket as the person left it, rather than handing it back to Backlog. */
  closed: boolean;
  /** With `handToPerson`: a person or another holder acted on the ticket or its work (the check's `acted`; at the renewal, another claim on the work or the claim ended), so the caller hands the ticket over, leaving it as it is. A stop that is nobody's act (the brain refused the renewal, a read the check couldn't complete) is not. */
  acted: boolean;
  /** Where the sequence stopped: the check before publishing, the confirming renewal, the push, the draft PR, `done` once the PR is open, or (said by the live run's wiring, never by publish) `error` for a throw of its own. The caller says it in its own words; `reason` may carry other people's text (a claim label, a branch name) and goes to the run's record alone. */
  step: "precheck" | "renew" | "push" | "pr" | "done" | "error";
  /** True only at `step` `push`, when the push stopped before it ran (the client's `unsent`: no token, or the bare repository's config unread), so nothing reached GitHub. A push that ran and failed, or threw, may have landed; one refused for good (`handToPerson`) didn't. */
  unsent: boolean;
  /** True only at `step` `push`, a final stop: GitHub refused the push for a workflow file the App may not write (SMD-5306). The branch touches no `.github/` path, so `main` changed a workflow since the run's base. Nothing reached GitHub. */
  workflow: boolean;
  reason: string;
};

const mk = (over: Partial<PublishResult> & { reason: string; step: PublishResult["step"] }): PublishResult => ({
  published: false,
  pushed: false,
  prNumber: null,
  prUrl: null,
  leaseRenewed: false,
  stamped: false,
  commented: false,
  owed: [],
  handToPerson: false,
  closed: false,
  acted: false,
  unsent: false,
  workflow: false,
  ...over,
});

/** How a renewal before publishing reads (docs step 8, CLAUDE.md step 4): clean to publish, owed to retry, or hand to a person. */
type RenewVerdict = { ok: true } | { ok: false; handToPerson: boolean; retryable: boolean; reason: string; closed?: boolean; acted?: boolean };

/** Map a renew reply to the publish decision. A renewal that revived a lapsed claim another claim took over, a closed ticket, or any final refusal hands the ticket to a person; a retryable refusal or a transport error leaves the publish owed. */
export function renewVerdict(reply: ClaimReply): RenewVerdict {
  if (reply.kind === "renewed") {
    if (reply.ticketClosed) return { ok: false, handToPerson: true, retryable: false, closed: true, reason: `the ticket closed (${reply.ticketClosed.statusType}) before publishing` };
    if (reply.revived && (reply.revived.others.length > 0 || reply.revived.unreadable || reply.revived.more > 0)) {
      // Another claim seen on the work is an act; claims that couldn't be read are a read the renewal couldn't complete.
      const seen = reply.revived.others.length > 0 || reply.revived.more > 0;
      return { ok: false, handToPerson: true, retryable: false, acted: seen, reason: seen ? `the claim had lapsed and another claim was made or renewed on its work${reply.revived.unreadable ? " (some unreadable)" : ""}` : "the claim had lapsed, and the claims made or renewed on its work meanwhile couldn't be read" };
    }
    return { ok: true };
  }
  if (reply.kind === "unattributed") {
    return reply.retryable
      ? { ok: false, handToPerson: false, retryable: true, reason: "the registry can't attribute the key yet (retry next tick)" }
      : { ok: false, handToPerson: true, retryable: false, reason: "the registry can't attribute the key (an operator must act)" };
  }
  if (reply.kind === "error") return { ok: false, handToPerson: false, retryable: true, reason: `the renewal couldn't reach the brain: ${reply.detail}` };
  if (reply.kind === "ended") return { ok: false, handToPerson: true, retryable: false, closed: !!reply.ticketClosed, acted: true, reason: `the claim has ended${reply.ticketClosed ? " (the ticket closed)" : ""}` };
  if (reply.kind === "work-claimed") return { ok: false, handToPerson: true, retryable: false, acted: true, reason: "the work is held by another claim" };
  if (reply.kind === "refused") return { ok: false, handToPerson: true, retryable: false, reason: `${reply.code}: ${reply.detail}` };
  // A `claimed`/`released` reply to a renew is a shape the runner doesn't expect: hand to a person.
  return { ok: false, handToPerson: true, retryable: false, reason: `unexpected renew reply: ${reply.kind}` };
}

/** The note a `maintainer` stamp carries: what is asked of the maintainer, computed, no model text. */
export const stampNote = (prNumber: number): string => `draft PR #${prNumber} for review`;

/**
 * One line for the run's record saying what the stamp came to (SMD-4596), never the token: `stampWaiting`'s details are
 * masked already, and the line is scrubbed again as every relayed string is.
 */
export function stampLine(reply: StampReply): string {
  if (reply.kind === "stamped") return `the claim was stamped waiting on the maintainer${reply.changed ? "" : " (it already read so)"}`;
  const why = reply.kind === "no-route" ? "the brain has no such route yet (a release from before SMD-4596)" : reply.kind === "refused" ? `refused ${reply.code}: ${reply.detail}` : reply.detail;
  return scrubDetail(`the claim was not stamped waiting on the maintainer (the publish stands; the review list reads it from its week's lease): ${why}`).slice(0, 400);
}

/**
 * Publish a passed run as the runner's App (docs steps 8-9): confirm the claim with a day-lease renewal (clean), push
 * the branch to this repo, open the draft PR, record its number, set the lease to a week now the PR is open, stamp the
 * claim waiting on the maintainer, and comment the PR link on the ticket. Never throws — a throwing precheck or renewal, a push or PR failure, and a failed
 * comment each come back as a result (owed to retry, or handed to a person), never a rejection, so a tick can't crash
 * with the claim orphaned. The pre-publish re-checks (the ticket read and "nobody's work") are the injected
 * `precheck`; the real GitHub client is github.ts (cut 3b-1), and the wiring that turns a non-published result into a
 * hand-back is cut 3b-2b.
 */
export async function publish(input: PublishInput, deps: PublishDeps): Promise<PublishResult> {
  const at = (): string => (deps.now ? deps.now() : new Date()).toISOString();
  const owedPublish = (why: string, step: PublishResult["step"]): PublishResult => mk({ step, owed: [{ kind: "publish", why: scrubDetail(why), at: at() }], reason: scrubDetail(why) });

  // Step 8 — the ticket is still In Progress, labelled, unedited since the brief, and nobody's work but this run's own.
  // The check reads Linear and the claims (precheck.ts), which can throw; a throw is transient, so the publish is left
  // owed to retry, never propagated — an uncaught throw here would crash the tick with the claim still held (orphaned).
  let pre: Awaited<ReturnType<PublishInput["precheck"]>>;
  try {
    pre = await input.precheck();
  } catch (e) {
    return owedPublish(`the pre-publish check threw: ${errText(e)}`, "precheck");
  }
  // The check's reason can carry other people's text (a claim label, a branch name): scrubbed and capped like every
  // other. Scrubbed before it is cut, so a cut can't leave a token's head that the scrubber no longer knows.
  if (!pre.ok) return mk({ step: "precheck", handToPerson: true, closed: pre.closed === true, acted: pre.acted === true, reason: `pre-publish check failed: ${scrubDetail(rawText(pre.reason)).slice(0, PRECHECK_CAP)}` });

  // Step 8 — confirm the claim with a day-lease renewal; publish only on a clean renewal (the week lease waits for the PR).
  let renewReply: ClaimReply;
  try {
    renewReply = await renewClaim(deps.fetch, deps.base, deps.brainKey, { id: input.claimId, token: input.token, lease_seconds: input.leaseDaySeconds, branch: input.branch });
  } catch (e) {
    return owedPublish(`the renewal before publishing threw: ${errText(e)}`, "renew");
  }
  const verdict = renewVerdict(renewReply);
  if (!verdict.ok) {
    return mk({ step: "renew", handToPerson: verdict.handToPerson, closed: verdict.closed === true, acted: verdict.acted === true, owed: verdict.retryable ? [{ kind: "publish", why: `renew before publishing: ${verdict.reason}`, at: at() }] : [], reason: `renew before publishing: ${verdict.reason}` });
  }

  // Step 9 — push the branch to this repo. The GitHub client does a real git push and REST call in cut 3b, so guard
  // a throw (a dropped connection) as well as a returned failure: either leaves the publish owed to retry (a failure
  // marked `final` goes to a person instead), the claim still held at the day lease the step-8 renewal confirmed
  // (`leaseRenewed` true) — never a thrown rejection.
  let push: Awaited<ReturnType<GitHubClient["pushBranch"]>>;
  try {
    push = await deps.github.pushBranch({ branch: input.branch, commit: input.commit });
  } catch (e) {
    return mk({ step: "push", leaseRenewed: true, owed: [{ kind: "publish", why: `the push threw: ${scrubDetail(errText(e))}`, at: at() }], reason: "the push threw" });
  }
  if (!push.ok && push.final) return mk({ step: "push", leaseRenewed: true, handToPerson: true, workflow: push.workflow === true, reason: `the push was refused: ${scrubDetail(push.detail)}` });
  if (!push.ok) return mk({ step: "push", leaseRenewed: true, unsent: push.unsent === true, owed: [{ kind: "publish", why: `the push failed: ${scrubDetail(push.detail)}`, at: at() }], reason: `the push failed: ${scrubDetail(push.detail)}` });

  // Step 9 — open the draft PR on this repo from the pushed branch, guarded the same way. `openDraftPr` is idempotent (see its
  // type), so the owed retry re-runs the step without duplicating the PR. The title is masked of tokens (it must already
  // be runner-computed or gate-scanned, per PublishInput.title); the body was masked, scanned and fenced by buildPrBody.
  let pr: { ok: true; number: number; url: string } | { ok: false; detail: string; final?: boolean };
  try {
    pr = await deps.github.openDraftPr({ title: maskTokens(input.title), head: input.branch, base: input.baseBranch, body: input.body });
  } catch (e) {
    return mk({ step: "pr", leaseRenewed: true, pushed: true, owed: [{ kind: "publish", why: `opening the draft PR threw: ${scrubDetail(errText(e))}`, at: at() }], reason: "opening the draft PR threw" });
  }
  if (!pr.ok && pr.final) return mk({ step: "pr", leaseRenewed: true, pushed: true, handToPerson: true, reason: `the branch was pushed but GitHub refused the draft PR: ${scrubDetail(pr.detail)}` });
  if (!pr.ok) return mk({ step: "pr", leaseRenewed: true, pushed: true, owed: [{ kind: "publish", why: `the branch was pushed but the draft PR couldn't be opened: ${scrubDetail(pr.detail)}`, at: at() }], reason: `the branch was pushed but the draft PR couldn't be opened: ${scrubDetail(pr.detail)}` });

  const owed: OwedStep[] = [];

  // Step 9 / CLAUDE.md step 5 — the PR is open, so bump the claim to a week. Write the token to the week lease regardless
  // of the renewal below landing: a transport failure here must not leave the token at the day lease, which step 0 would
  // then keep renewing with and let an open-PR claim lapse over a weekend (the runner ticks only in business hours).
  // Written before the record names the PR, so a stop between the two leaves no published run at the day's lease.
  try {
    writeToken(claimsDir(deps.runnerDir), { id: input.claimId, token: input.token, ticket: input.ticket, piece: input.piece ?? null, lease_seconds: input.leaseWeekSeconds });
  } catch {
    // The resume/reconcile rewrites the token file; step 0 renews from whatever lease it reads.
  }

  // Record the PR number as soon as it exists, with its link's comment owed in the same write (cut 3b-3b review pass 1):
  // a stop before the comment lands leaves it for step 0, which comes off the record once it is said. A record-write
  // throw is swallowed (the PR is open regardless): step 0's reconcile finds the PR from GitHub then.
  const linkOwed: OwedStep = { kind: "comment", why: `comment the PR link on ${input.ticket}`, at: at(), about: "pr-link" };
  let linkInRecord = false;
  try {
    updateRecord(input.dir, (r) => { r.step = "publish"; r.pr = pr.number; r.owed.push(linkOwed); });
    linkInRecord = true;
  } catch {
    // The PR is open; don't unpublish over a record-write failure.
  }
  // The brain is live at the day lease the step-8 renewal set, so this renewal is a best-effort immediate bump.
  try {
    await renewClaim(deps.fetch, deps.base, deps.brainKey, { id: input.claimId, token: input.token, lease_seconds: input.leaseWeekSeconds, branch: input.branch });
  } catch {
    // Best-effort: the token now targets the week lease, so step 0's next renewal bumps the brain to it.
  }

  // Step 9 — the PR is open and the week's lease set, so the next move is the maintainer's: stamp the claim so
  // (SMD-4596). Only here, after both, so a stamp never precedes a failed publish. Best-effort: a stamp refused, a brain
  // with no such route (a release from before the stamps), or one that can't be reached is one line in the run's record,
  // and nothing else changes — nothing is owed, and the review list still reads the claim from its week's lease.
  let stamp: StampReply;
  try {
    stamp = await stampWaiting(deps.fetch, deps.base, deps.brainKey, { id: input.claimId, token: input.token, note: stampNote(pr.number) });
  } catch (e) {
    stamp = { kind: "error", detail: `set_claim_waiting threw: ${errText(e)}` };
  }
  try {
    const line = stampLine(stamp);
    updateRecord(input.dir, (r) => { r.notes.push(line); });
  } catch {
    // The note is for the record's reader; the publish does not wait on it.
  }

  // Step 9 — comment the PR link on the ticket. A Linear outage leaves the comment owed (step 0 retries), not fatal: it
  // is in the record already, written with the PR's number, and the result says so too (live.ts adds it only if the
  // record lacks it). Said, it comes off the record.
  const cm = await comment(deps.gql, input.ticket, prLinkComment(input.ticket, pr));
  if (!cm.ok) owed.push({ ...linkOwed, why: `comment the PR link on ${input.ticket}: ${scrubDetail(cm.detail)}` });
  else if (linkInRecord) {
    try {
      updateRecord(input.dir, (r) => { r.owed = r.owed.filter((o) => !(o.kind === "comment" && o.about === "pr-link" && o.at === linkOwed.at)); });
    } catch {
      // Said once more by step 0 at worst.
    }
  }

  return mk({ step: "done", published: true, pushed: true, prNumber: pr.number, prUrl: pr.url, leaseRenewed: true, stamped: stamp.kind === "stamped", commented: cm.ok, owed, reason: `published draft PR #${pr.number}` });
}
