/**
 * run-events.ts — what happens to a run, as a list, and the states a run can be in (SMD-5374, stage 2 of SMD-5373;
 * docs/agent-runner.md, "A run's states and events").
 *
 * A run's state was worked out by step 0 alone, from its record's fields (reconcile.ts `classify`). The maintainer
 * decided (2026-12-15) that a run gets a log of events, a machine that folds it, and a stored state that is the fold.
 * This module is the part of that with no package in it:
 *   - `RUN_EVENTS`, every event by its name, who makes it (the runner, by an act of its own; or a tick, by something
 *     it read) and the fields it carries. A field is a number, a yes or no, an id the runner or the brain made, or one
 *     or several of a written list of words: no event has a field for free text (`eventProblem`);
 *   - `RUN_STATES`, every state by its name, and the kind step 0 reads a record in that state as today;
 *   - `RunState`, a run's state in the runner's own shape: the state's name and the few fields step 0 acts on;
 *   - `impliedEvents`, the events a record's fields imply, made up for the comparison with `classify` while nothing
 *     writes a log (stage 3 writes the events as they happen);
 *   - `besideClassify`, that comparison for one record, with the fold handed in: step 0 makes it of every record it
 *     reads and says a difference in the tick's log, and `live-run.ts --states` lists it for every run on disk
 *     (PR 2);
 *   - `IMPOSSIBLE_RECORDS`, the combinations of the fields `classify` reads that no run can reach, each with why.
 *
 * The machine itself is run-machine.ts, which imports XState and so is loaded through install.ts `loadPackaged` alone.
 * Nothing here is written anywhere, and nothing acts on a state made here.
 */

import { OUTCOMES, SESSION_UNENDED, STEPS, isRound, type Outcome, type OwedStep, type RunRecord, type Step } from "./record.ts";
import type { Kind } from "./reconcile.ts";

/** The kinds of step a run can owe (record.ts `OwedStep`). */
export const OWED_KINDS = ["release", "comment", "label", "move", "capture", "publish", "branch"] as const satisfies readonly OwedStep["kind"][];
export type OwedKind = (typeof OWED_KINDS)[number];
// The list is the record's own, whole: a kind added to `OwedStep` and not here fails the typecheck. `CLAIM_ENDS`
// and `PR_ENDS` below each have such a line too. Without it a value added to either fails the typecheck all the
// same, where `impliedEvents` uses the list: the line says so at the list. From SMD-5374 PR 2 on, a list that lags
// matters at every tick: a record with a value the machine doesn't take is refused by the fold, and step 0 says so
// each time it reads it.
void (null as unknown as OwedStep["kind"] satisfies OwedKind);

/** How a claim ended, as a record says it (`claimEnd`). */
export const CLAIM_ENDS = ["released", "ended", "gone", "lost"] as const satisfies readonly NonNullable<RunRecord["claimEnd"]>[];
export type ClaimEnd = (typeof CLAIM_ENDS)[number];
void (null as unknown as NonNullable<RunRecord["claimEnd"]> satisfies ClaimEnd);

/** What is at a claim's token path (claims.ts `tokenState`). */
export const TOKEN_AT = ["file", "none", "odd"] as const;
export type TokenAt = (typeof TOKEN_AT)[number];

/** How a published run's PR ended for the runner (`prEnd.state`). */
export const PR_ENDS = ["merged", "closed", "handed", "taken"] as const satisfies readonly NonNullable<RunRecord["prEnd"]>["state"][];
export type PrEnd = (typeof PR_ENDS)[number];
void (null as unknown as NonNullable<RunRecord["prEnd"]>["state"] satisfies PrEnd);

/** The steps a run writes after its first, `prepare`, in order: the others of record.ts `STEPS` are written by no run. */
export const RUN_STEPS = ["work", "review", "gate", "publish"] as const satisfies readonly Step[];
export type RunStep = (typeof RUN_STEPS)[number];

const ROLES = ["worker", "review"] as const;

/** A field of an event: an id, a whole number from 0, a yes or no, one word of a list, or several of one. */
export type EventField = { name: string; optional?: true } & ({ is: "id" } | { is: "number" } | { is: "yes-no" } | { is: "one"; of: readonly string[] } | { is: "some"; of: readonly string[] });

/**
 * An event as the list gives it: its name, who makes it, what it says, where today's code makes the write or the read
 * it stands for, and its fields.
 */
export type RunEventSpec = { type: string; by: "runner" | "tick"; what: string; where: string; fields: readonly EventField[] };

/**
 * Every event of a run. `by` is `runner` for an act of the runner's own and `tick` for what a tick read of the
 * world. A runner's event is a change to the record today, but for the token's delete, which is a file's, and a
 * renewal, which may change nothing the record keeps. A settle's outcome and the steps written ahead with it are one
 * event, as they are one write, since between the two the run would be in a state no record was in. Other writes are
 * several events: a hand-back begun after run()'s outcome owes its steps in one write and is an event a step; the
 * publish's first write is the PR and its link's comment.
 */
export const RUN_EVENTS = [
  { type: "started", by: "runner", what: "the run's record was made, at its first step, `prepare`", where: "run.ts `run` (record.ts `startRecord`)", fields: [] },
  { type: "round-started", by: "runner", what: "a rework round's own record was made", where: "run.ts `run`, in the record's first write (record.ts `startRecord`)", fields: [{ name: "n", is: "number" }] },
  { type: "claim-recorded", by: "runner", what: "the record names the claim the run works under, just after it is made; the claim's token was written before it", where: "run.ts `run`", fields: [{ name: "claim", is: "id" }] },
  { type: "stepped", by: "runner", what: "the run reached a later step: for a first run the next one, each in turn, and `publish` only after a gate that passed; a round's record takes any later step", where: "run.ts `run`; for the step publish, live.ts `liveRunInner` and `settleEnd`, which writes it with the outcome in one write, and for a round's, round-push.ts `roundPush`, before its push", fields: [{ name: "to", is: "one", of: RUN_STEPS }] },
  { type: "session-began", by: "runner", what: "a session's entry was written, just before the session starts", where: "run.ts `run`", fields: [{ name: "role", is: "one", of: ROLES }] },
  { type: "session-ended", by: "runner", what: "a session ended, its turns and cost put in its entry", where: "run.ts `run`", fields: [{ name: "role", is: "one", of: ROLES }] },
  { type: "gate-read", by: "runner", what: "the gate's verdict on the run's commit", where: "run.ts `run` and `ontoMain`", fields: [{ name: "pass", is: "yes-no" }] },
  { type: "branch-pushed", by: "runner", what: "the run's branch reached GitHub, or may have, with no PR from it confirmed", where: "live.ts `liveRunInner`; reconcile.ts `retryPublish`", fields: [{ name: "landed", is: "one", of: ["yes", "maybe"] }] },
  { type: "publish-stopped", by: "runner", what: "a try of the publish stopped short of its PR, and the publish stays owed", where: "live.ts `liveRunInner`; reconcile.ts `retryPublish`", fields: [{ name: "at", is: "one", of: ["precheck", "renew", "push", "pr", "error"] }] },
  { type: "pr-opened", by: "runner", what: "the record names the run's draft PR: the publish opened it, or step 0 found the App's PR from the run's branch on GitHub", where: "publish.ts `publish`, or live.ts `liveRunInner` when that write failed; reconcile.ts `adopt` and `retryPublish`", fields: [{ name: "pr", is: "number" }] },
  { type: "settled", by: "runner", what: "the record got its outcome, with the steps written ahead in the same write, for a published run how its PR ended, and how its claim ended when the settle itself found that (`lost`: its token gone; `gone`: the brain with no such claim)", where: "run.ts `finish`; live.ts `settleEnd` and `liveRunInner`; round-push.ts `roundPush`; reconcile.ts `settle`, `settleRound`, `retryPublish` and `readAndSettle`", fields: [{ name: "outcome", is: "one", of: OUTCOMES }, { name: "owes", is: "some", of: OWED_KINDS }, { name: "pr", optional: true, is: "one", of: PR_ENDS }, { name: "claim", optional: true, is: "one", of: ["lost", "gone"] }] },
  { type: "step-owed", by: "runner", what: "a step was written as owed, apart from a settle", where: "live.ts `liveRunInner` (a hand-back begun after run()'s outcome, an owed publish, a PR's link and move); publish.ts `publish`; reconcile.ts `settle`, `adopt`, `oweMove`, `retryPublish` and `readAndSettle`", fields: [{ name: "kind", is: "one", of: OWED_KINDS }] },
  { type: "step-landed", by: "runner", what: "an owed step landed and came off the record; a release never does so, since `claim-ended` takes it off", where: "live.ts `doHandBack` and `liveRunInner`; publish.ts `publish`; reconcile.ts `retryOwed`, `retryPublish`, and `adopt` and `reconcile` for a publish done once its PR is recorded", fields: [{ name: "kind", is: "one", of: OWED_KINDS }] },
  { type: "step-dropped", by: "runner", what: "an owed step was taken off the record undone: the ticket, the claim or the PR as they stand no longer want it", where: "live.ts `doHandBack`; reconcile.ts `retryOwed` and `readAndSettle`", fields: [{ name: "kind", is: "one", of: OWED_KINDS }] },
  { type: "claim-ended", by: "runner", what: "the answer to an owed release: the record says how the run's claim ended (`claimEnd`), and the release comes off in the same write", where: "live.ts `doHandBack`; reconcile.ts `retryOwed`", fields: [{ name: "how", is: "one", of: CLAIM_ENDS }] },
  { type: "claim-lost", by: "runner", what: "a renewal said the claim is no longer the runner's, kept in the record (`claimLost`); the claim is renewed no more", where: "reconcile.ts `keepHeld` and `readAndSettle`; round-push.ts `roundPush`, a round's renewal before its push", fields: [{ name: "closed", is: "yes-no" }] },
  { type: "claim-renewed", by: "runner", what: "the claim was renewed, and the lease's new end kept when the brain gave it", where: "publish.ts `publish`; reconcile.ts `keepHeld` and `readAndSettle`; round-push.ts `roundPush`, before a round's push", fields: [] },
  { type: "token-deleted", by: "runner", what: "the runner deleted the claim's token: once the record said how the claim ended, or, for a run() that threw with its record unwritable (before its outcome or just after), after releasing the claim from memory", where: "live.ts `doHandBack`, `liveRunInner` and `settleRelease`; reconcile.ts `reconcile`, `retryOwed` and `readAndSettle`", fields: [] },
  { type: "ci-said", by: "runner", what: "CI's result on the head the runner last pushed was kept in the record, its comment owed", where: "reconcile.ts `readAndSettle`", fields: [{ name: "passed", is: "yes-no" }] },
  { type: "round-began", by: "runner", what: "a rework round's entry was added to its published run's record", where: "run.ts `run` (round-run.ts `addRoundEntry`)", fields: [{ name: "n", is: "number" }] },
  { type: "round-head-written", by: "runner", what: "the head a round would push was written to its entry, before the push", where: "round-push.ts `roundPush` (round-run.ts `writeRoundHead`), before any git runs for the push", fields: [{ name: "n", is: "number" }] },
  { type: "round-pushed", by: "runner", what: "what came of a round's push was written to its entry: by the round, or by step 0 from the PR", where: "round-push.ts `roundPush`, with its end in one write (round-run.ts `endRoundEntry`); reconcile.ts `settleRound` and `settleRoundPush`", fields: [{ name: "n", is: "number" }, { name: "landed", is: "one", of: ["yes", "maybe", "no"] }] },
  { type: "round-ended", by: "runner", what: "a round's entry in its published run's record ended", where: "run.ts `run`, at any end before step 8, and round-push.ts `roundPush`, at step 8 and the push (round-run.ts `endRoundEntry`); reconcile.ts `settleRound`", fields: [{ name: "n", is: "number" }] },
  { type: "token-seen", by: "tick", what: "what is at the claim's token path", where: "reconcile.ts `reconcile`, `retryPublish` and `readAndSettle` (claims.ts `tokenState`)", fields: [{ name: "at", is: "one", of: TOKEN_AT }] },
  { type: "pr-read", by: "tick", what: "the run's PR as GitHub has it, or that its branch has none, or that GitHub didn't answer", where: "reconcile.ts `adopt` and `readAndSettle`; report.ts for a kept report", fields: [{ name: "state", is: "one", of: ["open", "merged", "closed", "none", "unread"] }] },
  { type: "renewal-answered", by: "tick", what: "what the brain answered a renewal of the claim", where: "publish.ts `renewVerdict`; claims.ts `renewalOf`, for step 0 (reconcile.ts `keepHeld` and `readAndSettle`) and a round before its push (round-push.ts `roundPush`)", fields: [{ name: "answer", is: "one", of: ["held", "retry", "taken"] }] },
  { type: "ticket-read", by: "tick", what: "the ticket as Linear has it", where: "publish.ts `publish` (through the check before a publish, precheck.ts); round-push.ts `roundPush` (through step 8, precheck.ts `preRoundPushCheck`); reconcile.ts `readAndSettle`, `retryPublish`, `handBackWrite` and `retryOwed` (board.ts `ticketNow`)", fields: [{ name: "state", is: "one", of: ["open", "closed", "gone", "unread"] }] },
  { type: "bound-passed", by: "tick", what: "the clock, or a count, passed one of the runner's bounds", where: "reconcile.ts `retryPublish` (`PUBLISH_TRIES`, `PUBLISH_STALL_HOURS`), `readAndSettle` (the lease's end), `reportReadDue` and `settleRoundPush`", fields: [{ name: "bound", is: "one", of: ["publish-tries", "publish-stall", "lease", "report-read", "round-push"] }] },
] as const satisfies readonly RunEventSpec[];

/**
 * An event of a run, by its name and fields (`RUN_EVENTS` is the same list as data, and `eventProblem` reads a value
 * against it).
 */
export type RunEvent =
  | { type: "started" }
  | { type: "round-started"; n: number }
  | { type: "claim-recorded"; claim: string }
  | { type: "stepped"; to: RunStep }
  | { type: "session-began"; role: (typeof ROLES)[number] }
  | { type: "session-ended"; role: (typeof ROLES)[number] }
  | { type: "gate-read"; pass: boolean }
  | { type: "branch-pushed"; landed: "yes" | "maybe" }
  | { type: "publish-stopped"; at: "precheck" | "renew" | "push" | "pr" | "error" }
  | { type: "pr-opened"; pr: number }
  | { type: "settled"; outcome: Outcome; owes: OwedKind[]; pr?: PrEnd; claim?: "lost" | "gone" }
  | { type: "step-owed"; kind: OwedKind }
  | { type: "step-landed"; kind: OwedKind }
  | { type: "step-dropped"; kind: OwedKind }
  | { type: "claim-ended"; how: ClaimEnd }
  | { type: "claim-lost"; closed: boolean }
  | { type: "claim-renewed" }
  | { type: "token-deleted" }
  | { type: "ci-said"; passed: boolean }
  | { type: "round-began"; n: number }
  | { type: "round-head-written"; n: number }
  | { type: "round-pushed"; n: number; landed: "yes" | "maybe" | "no" }
  | { type: "round-ended"; n: number }
  | { type: "token-seen"; at: TokenAt }
  | { type: "pr-read"; state: "open" | "merged" | "closed" | "none" | "unread" }
  | { type: "renewal-answered"; answer: "held" | "retry" | "taken" }
  | { type: "ticket-read"; state: "open" | "closed" | "gone" | "unread" }
  | { type: "bound-passed"; bound: "publish-tries" | "publish-stall" | "lease" | "report-read" | "round-push" };
// The two lists name the same events: one in the type and not in the data, or the other way, fails the typecheck.
void (null as unknown as RunEvent["type"] satisfies (typeof RUN_EVENTS)[number]["type"]);
void (null as unknown as (typeof RUN_EVENTS)[number]["type"] satisfies RunEvent["type"]);

/**
 * An id as an event carries one, the brain's for a claim: at most 64 of letters, digits, `.`, `_` and `-`, so nothing
 * with a space in it. A pattern can't tell a made id from words run together with hyphens: what keeps a model's text
 * out is that the runner puts only the brain's own id there.
 */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Why a value is no event of the list, or null when it is one: a name the list has, each of its fields there and of its
 * kind, and no field of its own beside them. So no event has a field for free text, and a value given one is no
 * event. That holds of a value read from JSON: a field that is inherited, or isn't enumerable, is not looked for.
 */
export function eventProblem(e: unknown): string | null {
  if (typeof e !== "object" || e === null || Array.isArray(e)) return "it is no object";
  const type = (e as { type?: unknown }).type;
  const spec: RunEventSpec | undefined = RUN_EVENTS.find((s) => s.type === type);
  if (spec === undefined) return `${typeof type === "string" ? JSON.stringify(type.slice(0, 40)) : "its type"} names no event of the list`;
  const value = e as Record<string, unknown>;
  for (const f of spec.fields) {
    const v = value[f.name];
    if (v === undefined) {
      if (!f.optional) return `${spec.type} lacks its field ${f.name}`;
      continue;
    }
    const good = f.is === "id" ? typeof v === "string" && ID.test(v)
      : f.is === "number" ? typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      : f.is === "yes-no" ? typeof v === "boolean"
      : f.is === "one" ? typeof v === "string" && f.of.includes(v)
      : Array.isArray(v) && v.every((x) => typeof x === "string" && f.of.includes(x));
    if (!good) return `${spec.type}'s field ${f.name} is no ${f.is === "id" ? "id" : f.is === "number" ? "whole number from 0" : f.is === "yes-no" ? "yes or no" : f.is === "one" ? `one of ${f.of.join(", ")}` : `list from ${f.of.join(", ")}`}`;
  }
  const extra = Object.keys(value).find((k) => k !== "type" && !spec.fields.some((f) => f.name === k));
  return extra === undefined ? null : `${spec.type} carries a field the list doesn't give it (${JSON.stringify(extra.slice(0, 40))})`;
}

/**
 * Every state of a run. `reads` is the kind step 0 gives a record in that state today (reconcile.ts `classify`), or
 * null for the one state no record is in. Three pairs of states read as one kind each: `classify` can't tell a
 * published run with a rework round in course from one without, or a round still running from one that settled
 * owing, and it reads a round settled with nothing owed as it reads a first run so, `finished`.
 */
export const RUN_STATES = [
  { name: "new", reads: null, what: "before its first event: there is no record yet" },
  { name: "unclaimed", reads: "unclaimed", what: "its record names no claim: a run that stopped before its claim's id was written, or one made without a claim, which goes through its steps as far as the gate" },
  { name: "running", reads: "died", what: "claimed and in course, before its publish; step 0 runs under the lock and before any run, so a record it finds here is of a run that died" },
  { name: "released", reads: "released", what: "in course by its record, but its claim is no longer held: its token is gone" },
  { name: "publishing", reads: "publishing", what: "at its publish, with no PR recorded: its branch or its PR may be on GitHub" },
  { name: "published", reads: "published", what: "its draft PR is open, as last read" },
  { name: "reworking", reads: "published", what: "its draft PR is open and a rework round is in course on it" },
  { name: "stranded", reads: "stranded", what: "settled, its claim still held, with no PR and no release owed: its hand-back hadn't begun" },
  { name: "owed", reads: "owed", what: "settled and not stranded, with steps still owed" },
  { name: "finished", reads: "finished", what: "settled, with nothing owed" },
  { name: "round", reads: "round", what: "a rework round's own record, in course" },
  { name: "round-owed", reads: "round", what: "a rework round's own record, settled with steps still owed" },
  { name: "round-finished", reads: "finished", what: "a rework round's own record, settled with nothing owed" },
] as const satisfies readonly { name: string; reads: Kind | null; what: string }[];
export type RunStateName = (typeof RUN_STATES)[number]["name"];

/**
 * The states a run ends in: every other state has a way on to one of them. `finished` is not the end of every reading:
 * a finished record that names a claim and no PR, and never said how the claim ended, is `stranded` again once
 * something is seen at its token path, as `classify` reads it.
 */
export const FINISHED_STATES: readonly RunStateName[] = ["finished", "round-finished"];

/** The kind step 0 reads a state as (`RUN_STATES`), or null for `new`. */
export const kindOfState = (name: RunStateName): Kind | null => RUN_STATES.find((s) => s.name === name)?.reads ?? null;

/**
 * A run's state in the runner's own shape, never XState's snapshot: the state's name, the fields of the record
 * step 0 chooses by, and what was last seen at the claim's token path. `token` is `none` while no claim is recorded,
 * `file` from the claim's recording until a tick sees otherwise, and `none` once the runner deletes it; `rework` is
 * the round in course on a published run's PR, by its number.
 */
export type RunState = {
  name: RunStateName;
  step: Step;
  outcome: Outcome | null;
  claim: string | null;
  token: TokenAt;
  claimEnd: ClaimEnd | null;
  claimLost: boolean;
  pr: number | null;
  prEnd: PrEnd | null;
  owed: OwedKind[];
  gate: boolean | null;
  workerSession: boolean;
  rework: number | null;
};

/** What folding a list of events gives: the state, or the first event the state it met did not take. */
export type Projection = { ok: true; state: RunState } | { ok: false; at: number; event: string; in: RunStateName; why: string };

/**
 * The events a record's fields imply, in an order a run could have made them, with `token` what is at its claim's
 * token path. They are made up: a record doesn't say in what order its fields were written, so the events depend on
 * its fields alone, the ones `classify` reads and five more (its sessions, its gate's verdict, its rounds, a claim
 * recorded lost, and how its PR ended). They are for the comparison with `classify` alone, until the events are
 * written as they happen (stage 3). The record is one of the runner's shape, as step 0 tests it before it reads one
 * (reconcile.ts `reconcile`); even so, a list that isn't there is read as empty, where `classify` would throw.
 *
 * The order: the record's making and its claim; its steps in turn up to the one it reached, its sessions and its
 * gate's verdict at theirs; at its publish, a publish still owed, then its PR, the rounds on it and a claim recorded
 * lost; what else it owes with no outcome; then its outcome with what it owes, what is at the token path, and how its
 * claim ended. A record that says how its claim ended and owes no release is made up as one that owed a release
 * until its answer said so: most are, and one whose settle itself said the claim's end, owing no release, ends in the
 * same state. One that still owes its release had its claim's end written by the settle itself.
 *
 * The token is said after the outcome because the fold takes it to be there from the claim's recording. Said gone
 * before the outcome, it would make the run `released`, which settles owing nothing: a settled record with its token
 * gone that still owes steps, which `classify` reads `owed`, would be refused.
 */
export function impliedEvents(r: RunRecord, token: TokenAt): RunEvent[] {
  const events: RunEvent[] = [];
  const owed = (Array.isArray(r.owed) ? r.owed : []).map((o) => o?.kind);
  const settled = r.outcome !== null;
  // The claim's end was the settle's own word when its release is still owed beside it: an answered release comes off.
  const bySettle = settled && r.claimEnd !== undefined && owed.includes("release");
  if (isRound(r)) events.push({ type: "round-started", n: r.round?.n as number });
  else events.push({ type: "started" });
  if (r.claimId !== null) events.push({ type: "claim-recorded", claim: r.claimId });
  const at = STEPS.indexOf(r.step);
  const sessions = Array.isArray(r.sessions) ? r.sessions : [];
  const said = new Set<number>();
  const sessionsOf = (role: "worker" | "review"): void => {
    sessions.forEach((s, k) => {
      if (s?.role !== role || said.has(k)) return;
      said.add(k);
      events.push({ type: "session-began", role });
      if (s.ended !== SESSION_UNENDED) events.push({ type: "session-ended", role });
    });
  };
  let gateSaid = false;
  // A step before `prepare`, or after `publish`, is written by no run: named as it stands, it is refused.
  for (const step of at < STEPS.indexOf("prepare") || at > STEPS.indexOf("publish") ? [r.step] : STEPS.slice(STEPS.indexOf("prepare") + 1, at + 1)) {
    events.push({ type: "stepped", to: step as RunStep });
    if (step === "work") sessionsOf("worker");
    if (step === "review") sessionsOf("review");
    if (step === "gate" && r.gate !== null && r.gate !== undefined) {
      gateSaid = true;
      events.push({ type: "gate-read", pass: r.gate.pass });
    }
  }
  // A session or a verdict whose step the record never reached is said all the same, where no state takes it.
  sessionsOf("worker");
  sessionsOf("review");
  if (!gateSaid && r.gate !== null && r.gate !== undefined) events.push({ type: "gate-read", pass: r.gate.pass });
  if (!settled) for (const kind of owed) if (kind === "publish") events.push({ type: "step-owed", kind });
  if (r.pr !== null) events.push({ type: "pr-opened", pr: r.pr });
  // Each round once, by its number, from the list's last entry for it, as every reader takes them (record.ts
  // `readRounds`), its number whole and from 1 (SMD-5327 PR 2b review pass 12). Any other entry is left out here, while
  // `readRounds` then reads none of the rounds, so the fold and the readers differ only on a record no runner wrote.
  const rounds = new Map<number, NonNullable<RunRecord["rounds"]>[number]>();
  for (const x of Array.isArray(r.rounds) ? r.rounds : []) if (typeof x === "object" && x !== null && Number.isSafeInteger(x.n) && x.n >= 1) rounds.set(x.n, x);
  for (const x of [...rounds.values()].sort((a, b) => a.n - b.n)) {
    events.push({ type: "round-began", n: x.n });
    if (typeof x.pushedHead === "string" && x.pushedHead !== "") events.push({ type: "round-head-written", n: x.n });
    if (x.pushed !== undefined) events.push({ type: "round-pushed", n: x.n, landed: x.pushed });
    if (x.endedAt !== undefined) events.push({ type: "round-ended", n: x.n });
  }
  if (r.claimLost !== undefined) events.push({ type: "claim-lost", closed: r.claimLost?.closed === true });
  if (!settled) for (const kind of owed) if (kind !== "publish") events.push({ type: "step-owed", kind });
  if (settled) {
    const release: OwedKind[] = r.claimEnd !== undefined && !bySettle ? ["release"] : [];
    events.push({ type: "settled", outcome: r.outcome as Outcome, owes: [...release, ...owed], ...(r.prEnd === undefined ? {} : { pr: r.prEnd?.state }), ...(bySettle ? { claim: r.claimEnd as "lost" | "gone" } : {}) });
  }
  if (r.claimId !== null || token !== "none") events.push({ type: "token-seen", at: token });
  if (r.claimEnd !== undefined && !bySettle) events.push({ type: "claim-ended", how: r.claimEnd });
  return events;
}

/**
 * The fold (run-machine.ts `project`) as a file with no package takes it: handed in by whoever loaded the machine
 * (install.ts `loadPackaged`), never imported.
 */
export type Fold = (events: readonly RunEvent[]) => Projection;

/**
 * How many events a record may imply and still be folded. A run's record implies a few dozen, and one with every
 * rework round the limits allow a few hundred. The fold's cost grows faster than the count (a record made with
 * 100,000 owed steps took ten seconds, review pass 1), and a finished record is folded at every tick, so a record
 * past this is said and not folded.
 */
export const FOLD_MAX_EVENTS = 2000;

/** A thrown value's words for one line: its message's first line, cut at `n`. Never throws, whatever was thrown: a value with no words of its own is said so. */
export function thrownWords(e: unknown, n: number): string {
  try {
    return String((e as Error)?.message ?? e).split("\n")[0].slice(0, n);
  } catch {
    return "a thrown value with no words of its own";
  }
}

/**
 * The machine's reading of one record beside step 0's (SMD-5374 PR 2): the record's implied events folded, and the
 * state they give held to `kind`, what `classify` made of the same record and the same `token`. `state` is the
 * state the fold gave, or null when it gave none. `differs` is null when that state reads as `kind`, and otherwise
 * says the difference in the fold's own words: the event a state didn't take, by its place and its name, the state
 * the run was in, and why; or the state that reads as another kind. A reason of `IMPOSSIBLE_RECORDS` is never
 * quoted: a record can be refused where no reason names it. A record that implies more than `FOLD_MAX_EVENTS`
 * events is not folded, and that is a difference too, as is a fold that throws. Never throws, whatever the record
 * holds and whatever the fold throws. Nothing acts on what this gives: step 0 says it in the tick's log, and
 * `live-run.ts --states` lists it.
 */
export function besideClassify(fold: Fold, r: RunRecord, token: TokenAt, kind: Kind): { state: RunStateName | null; differs: string | null } {
  try {
    const events = impliedEvents(r, token);
    if (events.length > FOLD_MAX_EVENTS) return { state: null, differs: `the run's machine isn't asked of its record, which step 0 reads ${kind}: the record implies ${events.length} events, and no more than ${FOLD_MAX_EVENTS} are folded` };
    const p = fold(events);
    if (!p.ok) return { state: null, differs: `the run's machine doesn't take its record, which step 0 reads ${kind}: of the ${events.length} event(s) the record implies, number ${p.at + 1} (${p.event}) came while the run was ${p.in}: ${p.why}` };
    const reads = kindOfState(p.state.name);
    return { state: p.state.name, differs: reads === kind ? null : `the run's machine reads its record otherwise: ${p.state.name}, ${reads === null ? "which is no kind of step 0's" : `which is step 0's ${reads}`}, where step 0 reads it ${kind}` };
  } catch (e) {
    return { state: null, differs: `the run's machine couldn't fold its record, which step 0 reads ${kind}: ${thrownWords(e, 200)}` };
  }
}

/** Whether a combination is one a reason names: the reason is of such a record, and its condition holds. */
export const isImpossible = (x: (typeof IMPOSSIBLE_RECORDS)[number], f: RecordFacts): boolean => (x.of === "any" || (x.of === "round") === f.round) && x.when(f);

/**
 * The fields `classify` reads, as the walk of their combinations sets them: each a yes or no but what is owed, the
 * token and the step.
 */
export type RecordFacts = { round: boolean; settled: boolean; owed: readonly OwedKind[]; claimed: boolean; token: TokenAt; claimEnded: boolean; pr: boolean; step: Step };

/**
 * The combinations of the fields `classify` reads that no run can reach. `classify` gives each a kind all the same;
 * the machine refuses the events it implies, and a reason here says why. `of` says whose record a reason is of: a
 * rework round's own, a first run's, or any. A combination that meets several is counted under the first. The reasons
 * are of the code as it stands: each names what writes, or never writes, the fields.
 */
export const IMPOSSIBLE_RECORDS: readonly { name: string; of: "any" | "round" | "first"; when: (f: RecordFacts) => boolean; why: string }[] = [
  { name: "a step no run writes", of: "any", when: (f) => !(["prepare", ...RUN_STEPS] as Step[]).includes(f.step), why: "A record is made at `prepare`, and a run writes `work`, `review`, `gate` and `publish` after it. `lock`, `gates`, `select` and `claim` come before the record is made, and nothing writes `end`." },
  { name: "a round with a claim, a token or a PR of its own", of: "round", when: (f) => f.claimed || f.pr || f.claimEnded || f.token !== "none", why: "A rework round's own record keeps its `claimId` and its `pr` null (record.ts `RoundOf`): the published run's record holds both, so step 0 reads no token path for it and nothing writes how a claim of its ended." },
  { name: "a round that owes a release or a publish", of: "round", when: (f) => f.owed.includes("release") || f.owed.includes("publish"), why: "A round releases nothing and opens no PR: the published run's record goes on holding the claim, and the PR is already open: run.ts `run` settles a round owing nothing (the design page, \"Responding to review\")." },
  { name: "no claim, and a token", of: "first", when: (f) => !f.claimed && f.token !== "none", why: "Step 0 reads the token path of the claim a record names: for a record that names none it reads no path, and gives `classify` `none`." },
  { name: "no claim, and at its publish", of: "first", when: (f) => !f.claimed && f.step === "publish", why: "A run whose record names no claim went through run() alone, which ends at the gate: one whose write of the claim's id failed, one of run.ts's own check, or a live run from before the id was kept in the record (2026-11-29). The publish is the live run's, started with the claim's id and its token." },
  { name: "no claim, and steps owed", of: "first", when: (f) => !f.claimed && f.owed.length > 0, why: "A record that names no claim is never handed back. The claim's id is written just after the record is made, by a write that throws if it fails (run.ts `run`), so a record without it is of a run that stopped there, or of one made without a claim; step 0 settles it `no-op` with nothing owed. Steps were first written as owed on 2026-12-01, two days after the claim's id was first kept in the record (`git log -S` on each write)." },
  { name: "no claim, and how a claim ended", of: "first", when: (f) => !f.claimed && f.claimEnded, why: "How a claim ended is written when an owed release is answered, or by a settle of a run at or past its publish; a record that names no claim owes no release and never reaches its publish." },
  { name: "a PR before the publish", of: "first", when: (f) => f.pr && f.step !== "publish", why: "The PR's number is written with the step `publish`, in one write (publish.ts `publish`), or by step 0 on a record already at it (reconcile.ts `adopt`), and no run writes a later step." },
  { name: "how a claim ended beside its release still owed, with no PR", of: "first", when: (f) => f.settled && f.claimed && f.claimEnded && f.owed.includes("release") && !f.pr, why: "A release comes off the record in the write that says how the claim ended. Only a settle of a published run writes the claim's end and still owes the release: one that finds the token gone when the PR has merged or closed, been handed to a person, or lost its claim or its ticket (reconcile.ts `readAndSettle`). Such a record names its PR. The release is answered after, from what the brain lists of the ticket's claims." },
  { name: "a settled run that owes its publish", of: "first", when: (f) => f.settled && f.owed.includes("publish"), why: "A publish is owed only while the run may still be published. Each settle of such a run takes it off in the same write (reconcile.ts `retryPublish`), and step 0 takes it off a record that names its PR before it reads the record's kind." },
  { name: "a release owed with no outcome", of: "first", when: (f) => !f.settled && f.owed.includes("release"), why: "A release is owed by a settle or a hand-back, and each is written with the run's outcome or after it. For a day (2026-12-01 to 12-02) a pass not asked to publish kept no outcome and owed what of its hand-back hadn't landed; step 0 has settled each such record at every tick since." },
  { name: "how a claim ended, with no outcome", of: "first", when: (f) => !f.settled && f.claimEnded, why: "`claimEnd` is written when an owed release is answered, or by a settle that finds the token gone or the brain with no such claim, and each comes with the run's outcome or after it. A run with no outcome whose claim is no longer held is one whose token is gone." },
  { name: "a publish owed before the step `publish`", of: "first", when: (f) => !f.settled && f.owed.includes("publish") && f.step !== "publish", why: "The publish is written as owed by a try of it that stopped short, and the step `publish` is written before the first try." },
  { name: "steps other than its publish owed with no outcome and no PR", of: "first", when: (f) => !f.settled && !f.pr && f.owed.some((k) => k !== "publish"), why: "Before its PR is recorded a run with no outcome owes nothing but its publish: every other step is owed by a settle, a hand-back, or an open PR, whose link's comment is written with its number (publish.ts `publish`, live.ts `liveRunInner`). Two older writes left such a record: for a day (2026-12-01 to 12-02) a pass not asked to publish kept no outcome and owed what of its hand-back hadn't landed, and until 2026-12-03 the live run could owe the link with no number, when publish.ts's own write failed. Step 0 still guards for the second (reconcile.ts `adopt`), and has settled or published each such record since." },
  { name: "an open PR that owes a branch's deletion or a capture", of: "first", when: (f) => !f.settled && f.pr && f.owed.some((k) => k === "branch" || k === "capture"), why: "An open PR owes its link's comment, its move to In Progress, CI's comment and label, and a publish its record hasn't yet taken off. A branch's deletion is owed by the settle of a PR that merged or closed (reconcile.ts `readAndSettle`), and nothing writes a capture." },
];
