/**
 * round-push.ts — a rework round's step 8 and its leased push (SMD-5327 PR 2c-3a; docs/agent-runner.md, "Responding to
 * review", "Before the push" and "The push"; "Decided by the maintainer, 2026-12-29"). run.ts `run` leaves a round that
 * passed its gate and step 7 at its gate with no outcome, its entry in the published run's record open, and hands back
 * `RoundResult.pushable`; `roundPush` takes it from there, in the same tick and under the same hold of the runner's lock
 * (PR 2d's `live-run --rework` calls it), in this order:
 *
 *   1. step 8 (precheck.ts `preRoundPushCheck`), tried again while it throws: ROUND_TRIES tries, ROUND_WAITS_MS apart
 *      (the maintainer's call, 2026-12-29, "3 tries, 30 s then 90 s"), then an environment end marked `step8End`;
 *   2. the PR's feedback read again (rework-reads.ts `readFeedback`, one GraphQL read, tried again while unread as step 8
 *      is, never tried with no read token; SMD-5327 PR 2c-3b), and on that one answer, in turn: an answer of another PR
 *      ends the round marked `step8End`; the PR no longer open hands it over, as step 8's PR merged or closed does; the
 *      PR closed or reopened since agent-rework's add, or approved by the maintainer's login since it, placed after the
 *      add for certain (rework.ts `actsSinceAdd`), ends it short, whatever else is in doubt (review pass 2, "Clear act
 *      wins"); with no such act, a read incomplete, a time it can't place (an act in the add's own second among them),
 *      no maintainer login, feedback or a window's start or end handed to it that isn't what the round started with (an
 *      end not agent-rework's add among them, PR 2d), an item
 *      made or edited in a bound's own second, and the feedback the round took no longer the window's (rework.ts
 *      `takenFeedbackChanged`: an item edited or withdrawn, or one in the window it didn't take) each end it before its
 *      push, marked `step8End`, as a read past its tries or with no token does ("Decided by the maintainer", 2026-12-22,
 *      2026-12-29 and 2026-12-30; review passes 1 and 2);
 *   3. the claim's renewal with the published run's token (claims.ts `renewClaim`, read by `renewalOf`), tried again as
 *      step 8 is; past the lease's end as the published run's record knows it, the ticket's claims listed too and read
 *      as step 0 reads them (claims.ts `listClaims`, `othersSinceLapse`); a claim the renewal or that list finds no
 *      longer the runner's is written into the published run's record (`claimLost`, as step 0 writes one), in the
 *      write that ends the round's entry, and hands the round over, as a token gone does, a hand-over step 0 settles
 *      at its next tick (`RoundPushEnd.claimLost`);
 *   4. `main` read again (round-run.ts `mainAtStep7`; the maintainer's call, 2026-12-28, item 18): anything but carried
 *      on ends the round before its push, an environment end marked `step7End`;
 *   5. the head written into the round's entry (round-run.ts `writeRoundHead`) and the round's record stepped to
 *      `publish`, before any git runs for the push;
 *   6. the leased push (github.ts `appClient` `pushRound`), read as `pushOf` says, then one write of the entry's end
 *      with what came of the push (`pushed`, `endedAt`, `ended`, `outcome`), then the round's own record's outcome.
 *
 * Each end is data (`RoundPushEnd`): what SMD-5328 writes for it (the label, the comment, the claim's release, stamp or
 * lease) is not done here, and no fate is written. A round's record and entry are written as run.ts writes them (the
 * entry first, so step 0 settles a round stopped between the two by the entry's outcome: reconcile.ts `settleRound`).
 *
 * This module imports nothing that imports reconcile.ts, report.ts or dry-run.ts (type imports aside: github.ts's of
 * reconcile.ts), and round.ts, record.ts, rework-reads.ts and round-run.ts never import it.
 */

import { basename } from "node:path";
import { claimsDir, lapseBound, LAPSED_OTHERS, listClaims, mayHaveLapsed, othersSinceLapse, readToken, renewalOf, renewClaim, tokenState, type StoredToken } from "./claims.ts";
import type { GitRun } from "./gate.ts";
import { shownText } from "./guard.ts";
import { botLogin, PUSH_BRANCH, type RoundGitHub } from "./github.ts";
import { prEndedReason, preRoundPushCheck, type Briefed, type RoundLabels, type RoundPrecheckAnswer, type RoundPrecheckDeps, type RoundWork } from "./precheck.ts";
import { OBJECT_ID } from "./rebase.ts";
import { isRound, readRecord, updateRecord, type Outcome, type ReworkRound } from "./record.ts";
import { readFeedback } from "./rework-reads.ts";
import { actsSinceAdd, takenFeedbackChanged, type PrFeedback } from "./rework.ts";
import { endRoundEntry, mainAtStep7, roundTakenDigest, windowStartOf, writeRoundHead, type MainRead, type RoundInput } from "./round-run.ts";
import type { RoundPushable } from "./run.ts";
import { maskTokens, oneLine } from "./text.ts";

/** How many times step 8, the feedback's read, the claim's renewal and the push are each tried before the round ends (the maintainer's call, 2026-12-29). */
export const ROUND_TRIES = 3;
/** The waits between those tries, in turn: 30 seconds, then 90 (the maintainer's call, 2026-12-29: "about 2 minutes in all"). */
export const ROUND_WAITS_MS: readonly number[] = [30_000, 90_000];
/**
 * How many of `roundPush`'s steps are tried again so: step 8, the feedback's read (PR 2c-3b: one GraphQL read for its
 * three checks), the claim's renewal and the push. A read added later, tried so, adds one here (SMD-5327 PR 2c-3a
 * review pass 3), and ROUND_PUSH_WAITS_MIN with it.
 */
export const ROUND_RETRIED_STEPS = 4;
/** The wait before try `k` (from 0; none before the first): ROUND_WAITS_MS in turn, its last again past its end. */
const waitBefore = (k: number): number => ROUND_WAITS_MS[k - 1] ?? ROUND_WAITS_MS[ROUND_WAITS_MS.length - 1];
/**
 * The longest the waits of `roundPush` last, in minutes: each retried step's (ROUND_RETRIED_STEPS) waits before its
 * ROUND_TRIES tries but the first, two minutes today, eight in all. report.ts RUN_MAX_MIN counts it, beside the read of
 * `main` just before the push (one more of step 7's, STEP7_READ_MIN there); each try's own time is within the minutes
 * RUN_MAX_MIN allows over, as a first run's publish is.
 */
export const ROUND_PUSH_WAITS_MIN = (ROUND_RETRIED_STEPS * Array.from({ length: ROUND_TRIES - 1 }, (_, i) => waitBefore(i + 1)).reduce((a, b) => a + b, 0)) / 60_000;

/**
 * What `roundPush` takes: the round's own record's directory (run.ts `RunResult.dir`) and number (`RoundResult.n`);
 * from `RoundResult.pushable`, the head to push, the head the round started from (the lease), the `main` the head
 * holds last and step 7's merge; the published run, its record's directory, its PR, branch and claim; the ticket as the
 * round's brief carried it and the labels it was taken with (precheck.ts `roundLabelsOf`, read from the same board row,
 * kept in memory: docs, "Before the push"); the feedback the round took and where its window starts and ends (`round`,
 * the very `RoundInput` run() was given: SMD-5327 PR 2c-3b; its end from PR 2d), which the read before the push
 * compares, held first to the digest of them the round's own record keeps (record.ts `RoundOf.taken`; review pass 1),
 * the end to agent-rework's add in `labels` (PR 2d); the App's login,
 * which owns the PR; the runner's bare repository; and the runner's directory, where the claim's token is (claims.ts
 * `claimsDir`).
 */
export type RoundPushInput = {
  dir: string;
  n: number;
  pushable: Pick<RoundPushable, "head" | "startHead" | "ciBase" | "step7Merge">;
  published: { dir: string; pr: number; branch: string; claimId: string };
  briefed: Briefed;
  labels: RoundLabels;
  round: Pick<RoundInput, "since" | "windowEnd" | "items">;
  bot: string | null;
  bareRepo: string;
  runnerDir: string;
};

/**
 * What `roundPush` reads and writes with: step 8's readers (`precheck`, whose fetch and brain key renew the claim too,
 * and whose fetch, config and read token read the PR's feedback again),
 * and step 8's check itself (`step8`, precheck.ts `preRoundPushCheck` where not given: a self-check stands one in);
 * GitHub through the App (`github`: the push, where the branch is, and `main` read again, the very client run() was
 * given, under the same hold of the bare repository's lock); the runner's git, for `mainAtStep7`'s reads; the brain's
 * readiness (claims.ts `brainReady`, its base); and the clock and a sleep, so the waits between tries can be stood in.
 */
export type RoundPushDeps = {
  precheck: RoundPrecheckDeps;
  step8?: (input: { briefed: Briefed; labels: RoundLabels; own: RoundWork }, deps: RoundPrecheckDeps) => Promise<RoundPrecheckAnswer>;
  github: Pick<RoundGitHub, "pushRound" | "branchHead"> & { fetchMain: () => Promise<MainRead> };
  git: GitRun;
  brain: () => Promise<{ ok: true; base: string } | { ok: false; detail: string }>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
};

/**
 * How a round's push ended, for SMD-5328 to act on:
 *   - `pushed`: the push landed; `published`, `agent-rework` to come off;
 *   - `again`: step 8 answered `again` (`agent-rework` added again, nothing else found); an environment end, the label
 *     kept, its entry marked `again`, counted toward no cap;
 *   - `step8End`: step 8's reads, the feedback's read, or the claim's renewal (the ticket's claims listed after it among
 *     them), kept failing past their tries (or the claim's token couldn't be read); or the feedback's read had no read
 *     token, or answered another PR; or, with no act placed after agent-rework's add for certain (`short` wins over
 *     each of these: review pass 2), it answered incomplete, with a time it can't place (an act in the add's own
 *     second among them), or with no maintainer login to read it by, untried again; or the feedback and window's start
 *     the push was handed aren't those the round started with; or an item of the window's was made or edited in a
 *     bound's own second; or the feedback the round took was edited or withdrawn since, or the window holds an item the
 *     round didn't take (SMD-5327 PR 2c-3b and its review passes 1 and 2); an environment end, the label kept, its
 *     entry marked `step8End`, counted toward no cap (the push's outages are `env`, marked so too);
 *   - `step7End`: `main` read again just before the push answered anything but carried on, or GitHub refused the push for
 *     a workflow; an environment end, the label kept, its entry marked `step7End`, counted toward no cap;
 *   - `env`: the push couldn't be sent past its tries, or was sent and not seen landed by the read after its last try
 *     (`pushed` `maybe`: it may land after that read), or may have landed with where the branch is unread (`maybe`
 *     too); step 0 settles a `maybe` from the PR; an environment end, the label kept, its entry marked `step8End`, so
 *     counted toward no cap unless its push landed (the maintainer's call, 2026-12-29, review pass 1: "Uncounted");
 *   - `short`: the push refused before it was sent, for good (the head doesn't descend from the one the round started
 *     from, or the bare repository's config was tampered with); or, before the renewal, the PR closed or reopened since
 *     agent-rework's add, or approved by the maintainer since it, for certain, whatever else is in doubt (SMD-5327 PR
 *     2c-3b; the maintainer's calls, 2026-12-30, "Ends short, counted" and, at review pass 2, "Clear act wins"); a
 *     work failure, the label off, the claim held and stamped waiting on the maintainer, counted;
 *   - `handed-over`: someone acted (step 8's reasons; the PR found merged or closed by the feedback's read after it, as
 *     step 8 hands that over; the push's lease found the branch moved, GitHub refused it, or it
 *     overwrote the branch; the branch at another commit, or gone, after a push not known to have landed, or the lease
 *     found it moved after such a push, each `pushed` `maybe`, as the round's own push may be under the other's), or
 *     step 8 couldn't confirm the ticket as the round left it (a limit or a read of the runner's, nobody's act:
 *     `acted` false), or the claim is no longer the runner's (`claimLost`); the label off, the claim to release,
 *     counted;
 *   - `closed`: step 8 found the ticket closed, deleted or archived (`closed`, its entry marked `closed` too): handed
 *     over, the claim to release, the ticket left as the person left it (`labelKept`: nothing written to it), counted.
 * A refusal that would leave the push `no` after a try sent and not known to have landed reads where the branch is
 * first (`unlessLanded`, review pass 3): at the round's head, the push landed (`pushed` yes: the end `pushed`, a
 * hand-over kept one); elsewhere or unread, `maybe`, the end's kind kept; still at the head the round started from,
 * `no`.
 *
 * `acted`: someone acted on the ticket or its work (every `handed-over` end but step 8's read limits, which a first
 * run's publish hands back as a work failure: publish.ts `PublishResult.acted`, live.ts), false on `closed`, as a
 * first run's check answers a closed ticket, and on every end not handed over; the entry is marked `acted` too.
 * `claimLost`: the claim is no longer the runner's, its renewal having said so (`claimLost` written into the
 * published run's record in the entry's end's write) or its token gone. Step 0 owns that hand-over: at its next tick
 * it settles the published run `handed-over` (reconcile.ts `taken`), owing the claim's release, the label and the
 * comment itself, so SMD-5328 writes nothing for such an end. `pushed` is what the entry says of the push (null where
 * none was tried), and `note` the runner's words, which the entry and the round's record keep.
 *
 * A write that throws (the published run's record or the round's own unwritable) returns no end: `roundPush` throws,
 * PR 2d writes nothing for SMD-5328, and step 0 settles the round (reconcile.ts `settleRound`): with its entry's
 * outcome where its end was written, else as one that died at its step, a work failure, counted, its worker session
 * having begun. A disk failure there spends a round (docs, "The push"; open for the maintainer).
 */
export type RoundPushEnd = { kind: "pushed" | "again" | "step8End" | "step7End" | "env" | "short" | "handed-over" | "closed"; outcome: Outcome; labelKept: boolean; pushed: "yes" | "no" | "maybe" | null; acted: boolean; closed: boolean; claimLost: boolean; note: string };

/** A clean one-line fragment of an error's or a reply's words, for a note. */
const trunc = (s: string, n = 200): string => oneLine(maskTokens(s ?? ""), n);
const errOf = (e: unknown): string => trunc(String((e as Error)?.message ?? e));

/**
 * Tries `f` up to ROUND_TRIES times, waiting ROUND_WAITS_MS between, while it answers `again`, with the words of each
 * failed try; the first `done` is the answer.
 */
async function tried<T>(sleep: (ms: number) => Promise<void>, f: () => Promise<{ done: T } | { again: string }>): Promise<{ done: T } | { failed: string[] }> {
  const why: string[] = [];
  for (let k = 0; k < ROUND_TRIES; k++) {
    if (k > 0) await sleep(waitBefore(k));
    const r = await f();
    if ("done" in r) return r;
    why.push(r.again);
  }
  return { failed: why };
}

/** The tries' words for a note: how many, and the last's. */
const failedWords = (why: string[]): string => `${why.length} tries, the last: ${trunc(why.at(-1) ?? "no words", 240)}`;

/**
 * The round's step 8, its feedback's read, its renewal, its read of `main` and its push (the module's header says each in turn), returning how
 * it ended. Throws, writing nothing, where the records aren't those of a round left pushable by run(): the round's own
 * record a round's of this number, of the published run given, at its gate with no outcome and a gate that passed, its
 * head and start head the pushable's; the published run's record naming the PR, branch and claim given, and holding the
 * round's entry open with no head written. A write that throws (the record unwritable) propagates, as run()'s do: PR
 * 2d writes nothing for SMD-5328, and step 0 settles the round (`RoundPushEnd` says how).
 */
export async function roundPush(input: RoundPushInput, deps: RoundPushDeps): Promise<RoundPushEnd> {
  const { dir, n, pushable, published } = input;
  const { head, startHead } = pushable;
  const refuse = (why: string): never => {
    throw new Error(`rework round ${n} can't be pushed: ${why}`);
  };
  // The records first, nothing written: a difference is a caller's or the records', as round-run.ts `roundStart` reads it.
  if (!OBJECT_ID.test(head) || !OBJECT_ID.test(startHead)) refuse("its head, or the head it started from, is no full commit id");
  if (!PUSH_BRANCH.test(published.branch)) refuse(`${shownText(published.branch, 80)} is no branch the runner pushes`);
  const own = readRecord(dir);
  const round = own.round;
  if (!isRound(own) || round === undefined) refuse("its record is no round's");
  else {
    if (round.n !== n) refuse(`its record is round ${shownText(round.n, 20)}'s`);
    if (round.published !== basename(published.dir)) refuse(`its record is of the published run ${shownText(round.published, 80)}, not ${basename(published.dir)}`);
    if (round.startHead !== startHead) refuse("its record started from another head");
  }
  if (own.outcome !== null || own.step !== "gate" || own.gate?.pass !== true) refuse(`its record isn't at a gate that passed with no outcome (step ${shownText(own.step, 20)}, outcome ${shownText(own.outcome, 20)})`);
  if (own.head !== head) refuse(`its record's head is ${shownText(own.head, 12)}, not ${head.slice(0, 12)}`);
  const pub = readRecord(published.dir);
  if (pub.pr !== published.pr || pub.branch !== published.branch || pub.claimId !== published.claimId) refuse("the published run's record names another PR, branch or claim");
  const entry: ReworkRound | undefined = (Array.isArray(pub.rounds) ? pub.rounds : []).filter((x) => typeof x === "object" && x !== null && x.n === n && x.run === own.run).at(-1);
  if (entry === undefined) refuse("its entry isn't in the published run's record");
  else if (entry.endedAt !== undefined || entry.pushed !== undefined || (typeof entry.pushedHead === "string" && entry.pushedHead !== "")) refuse("its entry has ended, or holds a head or a push already");

  const at = (): string => deps.now().toISOString();
  /** Its record's notes, as the round goes. */
  const said = (note: string): void => {
    updateRecord(dir, (r) => { r.notes.push(note); });
  };
  /**
   * `unconfirmed` marks the one hand-over step 8 answered with neither `acted` nor `closed` (its read limits alone), so
   * not `acted`; `lost` a claim no longer the runner's whose token is gone (`claimLost` the one whose renewal said so,
   * written into the published run's record). `acted` (every `handed-over` end's but `unconfirmed`'s) and `closed`
   * (the `closed` end's), which `end` works out, are kept in the entry where `true`, so a stop before the round's
   * record is written leaves them on disk (SMD-5327 PR 2c-3a review pass 3).
   */
  type EndOpts = { labelKept: boolean; pushed?: "yes" | "no" | "maybe"; again?: true; step7End?: true; step8End?: true; unconfirmed?: true; lost?: true; claimLost?: { why: string; closed?: true; note: string } };
  /**
   * End the round: its entry first, with the time, the words, the outcome and what came of the push in one write, then
   * its own record's outcome (as run.ts `run`'s `end`), its step left where the round was.
   */
  const end = (kind: RoundPushEnd["kind"], outcome: Outcome, note: string, o: EndOpts): RoundPushEnd => {
    const when = at();
    const acted = outcome === "handed-over" && kind !== "closed" && o.unconfirmed !== true;
    const closed = kind === "closed";
    endRoundEntry(published.dir, n, own.run, when, note, { outcome, ...(o.pushed ? { pushed: o.pushed } : {}), ...(o.again ? { again: true } : {}), ...(o.step7End ? { step7End: true } : {}), ...(o.step8End ? { step8End: true } : {}), ...(acted ? { acted: true } : {}), ...(closed ? { closed: true } : {}), ...(o.claimLost ? { claimLost: o.claimLost } : {}) });
    updateRecord(dir, (r) => {
      r.outcome = outcome;
      r.endedAt = when;
      r.notes.push(note);
    });
    return { kind, outcome, labelKept: o.labelKept, pushed: o.pushed ?? null, acted, closed, claimLost: o.lost === true || o.claimLost !== undefined, note };
  };
  const uncounted = "the round ends before its push, its label kept, for a later round, counted toward no cap";

  // 1. Step 8, tried again while its reads throw (the maintainer's call, 2026-12-29, "3 tries, 30 s then 90 s").
  const check = deps.step8 ?? preRoundPushCheck;
  const work: RoundWork = { claimId: published.claimId, branch: published.branch, pr: published.pr, startHead, bot: input.bot, since: own.startedAt };
  const step8 = await tried<RoundPrecheckAnswer>(deps.sleep, async () => {
    try {
      return { done: await check({ briefed: input.briefed, labels: input.labels, own: work }, deps.precheck) };
    } catch (e) {
      return { again: errOf(e) };
    }
  });
  if ("failed" in step8) return end("step8End", "env-failure", `step 8's reads failed (${failedWords(step8.failed)}): ${uncounted}`, { labelKept: true, step8End: true });
  const answer = step8.done;
  if (!answer.ok) {
    const reason = trunc(answer.reason, 600);
    if ("again" in answer && answer.again === true) return end("again", "env-failure", `step 8: ${reason}: the round ends before its push, its label kept, for a round on the newer feedback, counted toward no cap`, { labelKept: true, again: true });
    if ("closed" in answer && answer.closed === true) return end("closed", "handed-over", `step 8: ${reason}: the round ends before its push, handed over, the ticket left as it is`, { labelKept: true });
    // Someone's act, or (neither `acted` nor `closed`: precheck.ts `readLimit`) a limit or a read of the runner's
    // alone, which a first run's publish hands back as a work failure (live.ts): said as it is, not as an act.
    if ("acted" in answer && answer.acted === true) return end("handed-over", "handed-over", `step 8: ${reason}: the round ends before its push, handed over`, { labelKept: false });
    return end("handed-over", "handed-over", `step 8 couldn't confirm the ticket as the round left it, a limit or a read of the runner's, nobody's act (${reason}): the round ends before its push, handed over for a person, as a first run's publish hands back the same answer`, { labelKept: false, unconfirmed: true });
  }
  said("step 8 found nothing to stop the push");

  // 2. The PR's feedback read again, once, after step 8 and before the renewal (SMD-5327 PR 2c-3b; "Decided by the
  //    maintainer", 2026-12-22, items 3 and 7; 2026-12-29, items 2, 5 and 6; 2026-12-30), tried again while unread as
  //    step 8 is, then its checks in turn on that one answer.
  const cfg = deps.precheck.cfg;
  // No read token is mended by no try: the round ends at once, as it would after them (review pass 1).
  if (!deps.precheck.githubToken) return end("step8End", "env-failure", `the PR's feedback couldn't be read again (no read token: rework needs github.token, which no try mends): ${uncounted}`, { labelKept: true, step8End: true });
  const fbRead = await tried<PrFeedback>(deps.sleep, async () => {
    const r = await readFeedback(deps.precheck.fetch, cfg, deps.precheck.githubToken, published.pr).catch((e: unknown) => ({ unread: errOf(e) }));
    return "unread" in r ? { again: r.unread } : { done: r };
  });
  if ("failed" in fbRead) return end("step8End", "env-failure", `the PR's feedback couldn't be read again (${failedWords(fbRead.failed)}): ${uncounted}`, { labelKept: true, step8End: true });
  const fb = fbRead.done;
  // An answer of another PR, or one whose window can't be placed, is no read to act on, and a try again reads the same.
  const unread = (why: string): RoundPushEnd => end("step8End", "env-failure", `the PR's feedback read again: ${why}: ${uncounted}`, { labelKept: true, step8End: true });
  if (fb.number !== published.pr) return unread(`the read answered PR ${shownText(fb.number, 20)} for PR ${published.pr}`);
  // (a) Merged or closed since step 8 read it: someone's act, handed over as step 8 hands it.
  if (!fb.open) return end("handed-over", "handed-over", `the PR's feedback read again: ${prEndedReason(published.pr, fb.state === "MERGED" ? "merged" : "closed")}: the round ends before its push, handed over`, { labelKept: false });
  // (b), (c) Closed or reopened since the add, or approved by the maintainer since it, each placed after the add for
  // certain: the round ends short, no push (2026-12-30, item 1, "Ends short, counted"), whatever else below is in doubt
  // (review pass 2, the maintainer's call of 2026-12-30, "Clear act wins"): a read incomplete, another act's time it
  // can't place, no maintainer login, a window's start or feedback not the round's, an item's time in doubt. A close or
  // reopen needs no login; with none no approval is looked for, so only a close or reopen can be certain. An approval
  // among the reviews an incomplete read holds is as certain as any.
  const login = cfg.maintainerGithubLogin;
  const bots = [...new Set([...(input.bot !== null ? [input.bot] : []), ...(cfg.githubAppSlug ? [botLogin(cfg.githubAppSlug)] : [])])];
  const acts = actsSinceAdd(fb, login, bots, input.labels.reworkAt);
  if (acts.reasons.length) return end("short", "work-failure", `the PR's feedback read again: ${trunc(acts.reasons.join("; "), 400)}: the round ends short, nothing pushed`, { labelKept: false });
  // With no certain act, each doubt ends the round marked `step8End`, uncounted. A read incomplete first: its reviews
  // are the oldest the read takes, so an approval past them is unseen (review pass 1). The PR's state above, and its
  // latest closes and reopens, an incomplete read still holds whole.
  if (!fb.complete) return unread("its PR holds more feedback than the read takes, so neither an approval since agent-rework's add nor the feedback the round took can be read whole");
  if (acts.unplaceable !== null) return unread(acts.unplaceable);
  // (d) The feedback the round took, compared with the window read again; feedback made after the add is outside the
  // window, no round's yet (2026-12-30, item 2, "Ignore it"). What the push is handed must be what the round started
  // with: its record keeps their digest (round-run.ts `roundTakenDigest`; review pass 1).
  if (login === null) return unread("the config names no maintainerGithubLogin, so no feedback can be told the maintainer's");
  const since = windowStartOf(input.round.since);
  if (since === null) return unread(`the window's start ${shownText(input.round.since, 40)} isn't a time`);
  if (round?.taken !== roundTakenDigest(input.round)) return unread("the feedback the push was handed, or its window's start or end, isn't what the round started with (its record's digest of them differs), so the round's answers can't be held to it");
  // The window's end the round started with must be the add the window is read up to here (SMD-5327 PR 2d): the round's
  // entry keeps it as the next round's start, so a push reading up to another add would leave a gap or an overlap.
  if (windowStartOf(input.round.windowEnd) !== input.labels.reworkAt) return unread(`the window's end ${shownText(input.round.windowEnd, 40)} the round started with isn't agent-rework's add the push reads up to (${Number.isFinite(input.labels.reworkAt) ? new Date(input.labels.reworkAt).toISOString() : "a time that can't be read"})`);
  const diff = takenFeedbackChanged(fb, input.round.items, login, bots, since, input.labels.reworkAt);
  if ("unplaceable" in diff) return unread(diff.unplaceable);
  if (diff.changed > 0 || diff.untaken > 0) return end("step8End", "env-failure", `the PR's feedback read again: ${diff.changed > 0 ? `${diff.changed} of the ${input.round.items.length} piece(s) the round took edited or withdrawn` : ""}${diff.changed > 0 && diff.untaken > 0 ? ", and " : ""}${diff.untaken > 0 ? `${diff.untaken} piece(s) in its window the round didn't take (restored)` : ""} since agent-rework's add, so the label no longer vouches for what the round answered: ${uncounted}`, { labelKept: true, step8End: true });
  said("the PR's feedback read again: still open, neither approved by the maintainer nor closed or reopened, and nothing changed since agent-rework's add");

  // 3. The claim's renewal, with the published run's token and its stored lease (a week while the PR is open).
  let stored: StoredToken;
  try {
    stored = readToken(claimsDir(input.runnerDir), published.claimId);
    if (stored.id !== published.claimId) throw new Error(`it holds claim ${shownText(stored.id, 40)}'s token`);
  } catch (e) {
    // A token gone can renew nothing and release nothing: the claim is no longer the runner's to hold, as step 0 reads
    // a published run whose token is gone, and settles it taken at its next tick (`RoundPushEnd.claimLost`). One that
    // can't be read may mend: an environment end, uncounted.
    if (tokenState(claimsDir(input.runnerDir), published.claimId) === "none") return end("handed-over", "handed-over", "the runner's token for the published run's claim is gone, so the claim can't be renewed: the round ends before its push, handed over", { labelKept: false, lost: true });
    return end("step8End", "env-failure", `the published run's claim's token couldn't be read (${errOf(e)}): ${uncounted}`, { labelKept: true, step8End: true });
  }
  // Past the lease's end as the published run's record last knew it (never known: its start and a day; claims.ts
  // `lapseBound`, as step 0 reads it), the claim may have lapsed, and a renewal that revived it may not say so (its
  // answer lost on an earlier try, which alone named the claims made meanwhile): a renewal that says nothing of a lapse
  // is followed by a list of the ticket's claims, as step 0 lists them (reconcile.ts; CLAUDE.md step 4), read by the
  // same rule (claims.ts `othersSinceLapse`): another made or renewed on the work since the bound is someone else's
  // work, so the round is handed over, and a list that can't be read is tried again as the renewal is (SMD-5327 PR
  // 2c-3a review pass 1). Within the bound no lapse was possible, a lost answer's try included, so nothing is listed:
  // a sibling piece's claim renewed meanwhile is no one's taking of this one (review pass 2).
  const bound = lapseBound(pub);
  const renewal = await tried<Exclude<ReturnType<typeof renewalOf>, { retry: string }>>(deps.sleep, async () => {
    const b = await deps.brain().catch((e: unknown) => ({ ok: false as const, detail: errOf(e) }));
    if (!b.ok) return { again: `the brain isn't ready (${trunc(b.detail)})` };
    const key = deps.precheck.brainKey;
    if (!key) return { again: "the runner has no brain key" };
    const reply = await renewClaim(deps.precheck.fetch, b.base, key, { id: published.claimId, token: stored.token, lease_seconds: stored.lease_seconds, branch: published.branch });
    const v = renewalOf(reply);
    if ("retry" in v) return { again: v.retry };
    if ("taken" in v || reply.kind !== "renewed" || reply.revived !== null || !mayHaveLapsed(bound, deps.now().getTime())) return { done: v };
    const listed = await listClaims(deps.precheck.fetch, b.base, key, input.briefed.identifier);
    if (!listed.ok) return { again: `the claim may have lapsed, and the ticket's claims couldn't be listed (${trunc(listed.detail)})` };
    return { done: othersSinceLapse(listed.claims, published.claimId, bound).length > 0 ? { held: false, taken: LAPSED_OTHERS } : v };
  });
  if ("failed" in renewal) return end("step8End", "env-failure", `the claim's renewal didn't land (${failedWords(renewal.failed)}): ${uncounted}`, { labelKept: true, step8End: true });
  const v = renewal.done;
  if ("taken" in v) {
    // Kept in the published run's record as step 0 keeps one (reconcile.ts `keepHeld`), so its read of the PR settles
    // the run taken, owing the release, the label and the comment itself (`RoundPushEnd.claimLost`: SMD-5328 writes
    // nothing for it); the claim is renewed no more. Written in the write that ends the round's entry (review pass 1).
    return end("handed-over", "handed-over", `the claim's renewal: ${v.taken}: the round ends before its push, handed over`, { labelKept: false, claimLost: { why: v.taken, ...(v.closed ? { closed: true as const } : {}), note: `rework round ${n}: ${v.taken}; its claim is renewed no more` } });
  }
  said(`the claim ${published.claimId} renewed for ${stored.lease_seconds} s before the push`);

  // 4. `main` read again just before the push (the maintainer's call, 2026-12-28, item 18): carried on, or the round
  //    ends, marked `step7End`. run()'s gate and suites are behind it, so no `merge` or `back` is taken here.
  const roundMain = typeof round?.main === "string" ? round.main : "";
  let mainNow: Awaited<ReturnType<typeof mainAtStep7>>;
  try {
    mainNow = await mainAtStep7({ bareRepo: input.bareRepo, head, roundMain, ...(pushable.step7Merge ? { merged: pushable.step7Merge.main } : {}), git: deps.git, deps: { github: { fetchMain: deps.github.fetchMain } } });
  } catch (e) {
    mainNow = { end: { outcome: "env-failure", note: `main couldn't be read again before the push: ${errOf(e)}` } };
  }
  if (mainNow.end !== null) return end("step7End", "env-failure", `just before the push: ${trunc(mainNow.end.note, 400)}; ${uncounted}`, { labelKept: true, step7End: true });
  if (mainNow.merge !== undefined || mainNow.back === true) return end("step7End", "env-failure", `just before the push, main changed since step 7's last read (${trunc(mainNow.note, 300)}): ${uncounted}`, { labelKept: true, step7End: true });
  said(`just before the push: ${mainNow.note}`);

  // 5. The head into the entry, its push not yet settled, and the round's record to its push's step: before git runs.
  writeRoundHead(published.dir, n, own.run, head);
  updateRecord(dir, (r) => { r.step = "publish"; });

  // 6. The push, leased on the head the round started from, read as the docs' "The push" says.
  const pushedWords = (how: string): string => `${how} ${head.slice(0, 12)} to ${published.branch}, PR #${published.pr}`;
  const why: string[] = [];
  // The words of a try sent and not known to have landed, the branch then read still at the head the round started
  // from (null while none was): a later try's lease finding the branch moved may be finding the round's own push,
  // landed late (review pass 1), and a later try never sent, or refused for good, leaves it to be read again (review
  // passes 2 and 3).
  let sent: string | null = null;
  // The push's outages (not sent, or never landing, past the tries; a push left unknown) are marked `step8End`, so
  // counted toward no cap unless the push landed (the maintainer's call, 2026-12-29, review pass 1, "Uncounted").
  const outage = "the round ends, its label kept, counted toward no cap unless its push landed";
  /**
   * Where the branch is, read after a try sent and not known to have landed (`detail`, its answer): the round's head
   * is a push that landed; unread, the push is left unknown; another commit, or none, is someone's push, the round's
   * maybe under it (review pass 1), each an end; still the head the round started from, null, the push not landed yet.
   */
  const settledByBranch = async (detail: string): Promise<RoundPushEnd | null> => {
    const now = await deps.github.branchHead(published.branch).catch((e: unknown) => ({ ok: false as const, detail: errOf(e) }));
    if (!now.ok) return end("env", "env-failure", `the push may have landed (${detail}), and where ${published.branch} is couldn't be read (${trunc(now.detail)}): its push left unknown for step 0 to settle from the PR, ${outage}`, { labelKept: true, pushed: "maybe", step8End: true });
    if (now.sha === head) return end("pushed", "published", `${pushedWords("the round pushed")}: the push answered ${detail}, and the branch is at the round's head`, { labelKept: false, pushed: "yes" });
    if (now.sha === startHead) return null;
    // Someone pushed, or deleted the branch, and the round's push may have landed under theirs: step 0 settles it from
    // the PR's commits, as for a branch unread (review pass 1).
    return end("handed-over", "handed-over", `the push answered ${detail}, and ${published.branch} is ${now.sha === null ? "gone" : `at ${now.sha.slice(0, 12)}`}, neither the round's head nor the one it started from: someone pushed, whether the round's push landed under theirs left for step 0 to settle from the PR, handed over`, { labelKept: false, pushed: "maybe" });
  };
  /**
   * An end that would leave the push `no` (`refused`, its words; `no` and `rest`, the words after them for a push that
   * didn't land and for one that may have, or did). After a try sent and not known to have landed (`sent`), where the
   * branch is is read first, as that push may have landed since, the refusal perhaps its doing (GitHub's lock on the
   * ref it holds): at the round's head, the push landed, the end `pushed`, or a hand-over kept one with `pushed` yes;
   * elsewhere, gone or unread, `maybe`, the end's kind kept, for step 0 to settle from the PR; still at the head the
   * round started from, `no` (SMD-5327 PR 2c-3a review pass 3). With no try sent, `no` unread.
   */
  const unlessLanded = async (kind: RoundPushEnd["kind"], outcome: Outcome, refused: string, no: string, rest: string, o: EndOpts): Promise<RoundPushEnd> => {
    if (sent === null) return end(kind, outcome, `${refused}: ${no}`, { ...o, pushed: "no" });
    const earlier = `an earlier try not known to have landed (${trunc(sent, 160)})`;
    const now = await deps.github.branchHead(published.branch).catch((e: unknown) => ({ ok: false as const, detail: errOf(e) }));
    if (now.ok && now.sha === startHead) return end(kind, outcome, `${refused}, after ${earlier}, ${published.branch} still at ${startHead.slice(0, 12)}: ${no}`, { ...o, pushed: "no" });
    if (now.ok && now.sha === head) {
      if (outcome === "handed-over") return end(kind, outcome, `${refused}, after ${earlier}, and the branch is at the round's head, so the round's push landed: ${rest}`, { ...o, pushed: "yes" });
      return end("pushed", "published", `${pushedWords("the round pushed")}: ${earlier} landed, the branch at the round's head, though a later try ended so: ${refused}`, { labelKept: false, pushed: "yes" });
    }
    const where = now.ok ? `${published.branch} is ${now.sha === null ? "gone" : `at ${now.sha.slice(0, 12)}`}` : `where ${published.branch} is couldn't be read (${trunc(now.detail)})`;
    return end(kind, outcome, `${refused}, after ${earlier}, and ${where}: whether the round's push landed is left for step 0 to settle from the PR; ${rest}`, { ...o, pushed: "maybe" });
  };
  for (let k = 0; ; k++) {
    if (k > 0) await deps.sleep(waitBefore(k));
    const tries = k + 1;
    let res: Awaited<ReturnType<RoundPushDeps["github"]["pushRound"]>> | { ok: false; detail: string; threw: true };
    try {
      res = await deps.github.pushRound({ branch: published.branch, commit: head, expect: startHead });
    } catch (e) {
      res = { ok: false, detail: `the push threw: ${errOf(e)}`, threw: true };
    }
    if (res.ok) return end("pushed", "published", pushedWords("the round pushed"), { labelKept: false, pushed: "yes" });
    const detail = trunc(res.detail, 400);
    if ("workflow" in res && res.workflow === true) return unlessLanded("step7End", "env-failure", `GitHub refused the push for a workflow, as main changed one since step 7 (${detail})`, "the round ends, nothing pushed, its label kept, for a later round on that main, counted toward no cap", "the round ends, its label kept, for a later round on that main, counted toward no cap unless its push landed", { labelKept: true, step7End: true });
    if ("unsent" in res && res.unsent === true) {
      if ("final" in res && res.final === true) return unlessLanded("short", "work-failure", `the push was refused before it was sent, for good (${detail})`, "the round ends short, nothing pushed", "the round ends short", { labelKept: false });
      why.push(detail);
      if (tries < ROUND_TRIES) continue;
      if (sent === null) return end("env", "env-failure", `the push couldn't be sent (${failedWords(why)}): nothing pushed, ${outage}`, { labelKept: true, pushed: "no", step8End: true });
      // An earlier try was sent and may have landed since: where the branch is now settles it, as after a try sent,
      // never `no` unread (review pass 2).
      const late = await settledByBranch(sent);
      if (late !== null) return late;
      return end("env", "env-failure", `the push didn't land, and the tries after couldn't be sent (${failedWords(why)}): the branch still at ${startHead.slice(0, 12)}, nothing pushed, ${outage}`, { labelKept: true, pushed: "no", step8End: true });
    }
    if ("overwritten" in res && res.overwritten === true) return end("handed-over", "handed-over", `${pushedWords("the round pushed")}, but as a forced update that overwrote the branch (${detail}): handed over, as only a person can sort out what was overwritten`, { labelKept: false, pushed: "yes" });
    if ("final" in res && res.final === true) {
      const stale = "stale" in res && res.stale === true;
      // A stale lease after a try sent and not known to have landed may be finding that try's push, landed late (review
      // pass 1): `unlessLanded` reads where the branch is, as for any refusal after such a try (review pass 3).
      const words = stale ? `the push's lease found ${published.branch} moved or gone since the round read it` : "GitHub refused the push";
      return unlessLanded("handed-over", "handed-over", `${words} (${detail})`, "the round ends, nothing pushed, the other push kept, handed over", "handed over", { labelKept: false });
    }
    // Sent, and not known to have landed (a passing failure, or a push that threw): where the branch is now settles it.
    const settled = await settledByBranch(detail);
    if (settled !== null) return settled;
    sent = detail;
    why.push(detail);
    if (tries < ROUND_TRIES) continue;
    // The last try's read came right after it, and its push may land after that read: no later try's lease would see
    // it, so it is left `maybe`, for step 0's read of the PR at its next tick, never `no` on that read (review pass 3).
    return end("env", "env-failure", `the push didn't land as read right after each try (${failedWords(why)}): the branch then still at ${startHead.slice(0, 12)}, the last try's push perhaps landing later, so its push left unknown for step 0 to settle from the PR, ${outage}`, { labelKept: true, pushed: "maybe", step8End: true });
  }
}
