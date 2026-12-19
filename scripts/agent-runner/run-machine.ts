/**
 * run-machine.ts — a run's machine, in XState 5, and the fold of a run's events through it (SMD-5374, stage 2 of
 * SMD-5373; docs/agent-runner.md, "A run's states and events").
 *
 * The machine says which states a run can be in and, for each, the events it takes and where they lead. It is used as
 * a pure function: `transition(machine, snapshot, event)` gives the next snapshot and runs nothing. No actor is made
 * and no timer set. `project` gives the state in the runner's own shape (run-events.ts `RunState`), never XState's
 * snapshot, so nothing kept later depends on XState's. `take` and `stateOf` work on snapshots, for the walk and the
 * self-check alone.
 *
 * A run's course is five states the events drive: `unclaimed`, in course (`claimed`), `publishing`, `published` and
 * `settled`, with a rework round's own record in a sixth (`round`). Three of them split by what the record holds
 * besides, re-read after each event that can change it (`judge`):
 *   - in course: `running` while the claim is held, else `released`;
 *   - settled: `stranded` while the claim is held with no release owed and no PR, else `owed` while a step is, else
 *     `finished`;
 *   - a settled round: `round-owed` while a step is, else `round-finished`.
 * Beside these, a run is `new` before its first event, and a published run is `reworking` from a rework round's
 * beginning to its end.
 * A claim is held while the record names it, something is at its token path, and the record doesn't say how it ended.
 * An event a state doesn't take is refused, and `project` says which and where. The conditions hold what the code
 * holds of a record's fields: the steps in turn, a publish only after a passed gate, a PR only at the publish, what
 * each state can owe, a release coming off when the claim's end is said. They don't hold everything a run does: a
 * list of events the machine takes is not thereby one a run could make.
 *
 * This file imports a package, so it is one of the files the consistency checker's check 66 lists: it is loaded
 * through install.ts `loadPackaged` alone, never imported by a file the list doesn't name, and it is no command. Its
 * self-check is run-machine-check.ts.
 */

import { assign, initialTransition, setup, transition, type SnapshotFrom } from "xstate";
import { STEPS } from "./record.ts";
import { eventProblem, type OwedKind, type Projection, type RunEvent, type RunState, type RunStateName } from "./run-events.ts";

/**
 * What the machine keeps beside its state: `RunState` without the name. Its conditions read the step, the gate's
 * verdict, the claim, the token, how the claim ended, the PR, what is owed and the round in course. The outcome, how
 * the PR ended, a claim recorded lost and the worker's session are kept for step 0, and no condition reads them.
 */
type Kept = Omit<RunState, "name">;

const START: Kept = { step: "prepare", outcome: null, claim: null, token: "none", claimEnd: null, claimLost: false, pr: null, prEnd: null, owed: [], gate: null, workerSession: false, rework: null };

/** A list of owed kinds with one of `kind` taken off, the first. */
const without = (owed: readonly OwedKind[], kind: OwedKind): OwedKind[] => {
  const at = owed.indexOf(kind);
  return at < 0 ? [...owed] : [...owed.slice(0, at), ...owed.slice(at + 1)];
};

/**
 * Whether the claim is held, by the runner's own side of it, as `classify` reads it: the record names it, something
 * was last seen at its token path, and the record doesn't say how it ended. A renewal that said the claim is lost
 * (`claimLost`) changes nothing here: no condition reads that, and the run's state moves when a settle says so.
 */
const held = (c: Kept): boolean => c.claim !== null && c.token !== "none" && c.claimEnd === null;

/** A settle owes its release once at most. */
const oneRelease = (owes: readonly OwedKind[]): boolean => owes.filter((k) => k === "release").length <= 1;

export const runMachine = setup({
  types: { context: {} as Kept, events: {} as RunEvent },
  guards: {
    held: ({ context }) => held(context),
    /** Settled with its claim held, no PR and no release owed: its hand-back hadn't begun. */
    handBackNotBegun: ({ context }) => held(context) && context.pr === null && !context.owed.includes("release"),
    owesSomething: ({ context }) => context.owed.length > 0,
    claimRecorded: ({ context }) => context.claim !== null,
    claimEndSaid: ({ context }) => context.claimEnd !== null,
    atGate: ({ context }) => context.step === "gate",
    /**
     * The publish comes only for a commit that passed its gate (live.ts: a run with no outcome and something to
     * publish). The verdict is read at the gate alone, so a run with one that passed is at its gate.
     */
    toPublish: ({ context, event }) => event.type === "stepped" && event.to === "publish" && context.gate === true,
    /**
     * The step after the one the run is at, short of `publish`: run() writes each in turn. A run made without a claim
     * goes through run() alone, which ends at the gate, so it takes a step by this alone.
     */
    toNextStep: ({ context, event }) => event.type === "stepped" && event.to !== "publish" && STEPS.indexOf(event.to) === STEPS.indexOf(context.step) + 1,
    /** The claim's id is written just after the record is made, before any later step. */
    atItsFirstStep: ({ context }) => context.step === "prepare",
    /** A round's steps have no writer yet (SMD-5327): any later step, its push's among them. */
    toLaterStepOfRound: ({ context, event }) => event.type === "stepped" && STEPS.indexOf(event.to) > STEPS.indexOf(context.step),
    /** A session's entry is written at its own step or after: the worker's from `work`, the review's from `review`. */
    sessionAtItsStep: ({ context, event }) => (event.type === "session-began" || event.type === "session-ended") && STEPS.indexOf(context.step) >= STEPS.indexOf(event.role === "worker" ? "work" : "review"),
    /**
     * A record that names no claim settles with nothing owed, and so does a run in course whose claim is no longer
     * held. Only a PR's end is settled `published`.
     */
    settlesOwingNothing: ({ event }) => event.type === "settled" && event.outcome !== "published" && event.owes.length === 0 && event.pr === undefined && event.claim === undefined,
    /**
     * A run in course settles owing no publish, and says nothing of a PR's end or of its claim's: its outcome alone
     * (run.ts), or with its hand-back.
     */
    settlesInCourse: ({ event }) => event.type === "settled" && event.outcome !== "published" && !event.owes.includes("publish") && oneRelease(event.owes) && event.pr === undefined && event.claim === undefined,
    /**
     * A run at its publish settles owing no publish and saying nothing of a PR's end. One that says its claim is lost
     * (its token gone) owes no release: there is nothing to release with.
     */
    settlesAtItsPublish: ({ event }) => event.type === "settled" && event.outcome !== "published" && !event.owes.includes("publish") && oneRelease(event.owes) && event.pr === undefined && (event.claim === undefined || (event.claim === "lost" && !event.owes.includes("release"))),
    /**
     * A published run's settle may say its claim is lost and still owe the release: the brain's record of the claim
     * answers it after.
     */
    settlesWithItsPr: ({ event }) => event.type === "settled" && !event.owes.includes("publish") && oneRelease(event.owes),
    /** A round settles owing neither a release nor a publish: it has no claim and no PR of its own. */
    settlesARound: ({ event }) => event.type === "settled" && !event.owes.includes("publish") && !event.owes.includes("release") && event.pr === undefined && event.claim === undefined,
    owesItsPublish: ({ event }) => event.type === "step-owed" && event.kind === "publish",
    /** What an open PR can owe: its link's comment and CI's, the move to In Progress, CI's label. */
    owesForAnOpenPr: ({ event }) => event.type === "step-owed" && (event.kind === "comment" || event.kind === "move" || event.kind === "label"),
    /**
     * After its outcome a run owes no publish. It owes a release once at most, and none once the record says how the
     * claim ended.
     */
    owesAfterSettling: ({ context, event }) => event.type === "step-owed" && event.kind !== "publish" && (event.kind !== "release" || (context.claimEnd === null && !context.owed.includes("release"))),
    owesForARound: ({ event }) => event.type === "step-owed" && event.kind !== "publish" && event.kind !== "release",
    /** An owed step of this kind is there to come off; a release comes off by `claim-ended` alone. */
    takesOffAnOwedStep: ({ context, event }) => (event.type === "step-landed" || event.type === "step-dropped") && event.kind !== "release" && context.owed.includes(event.kind),
    /**
     * A hand-back begins with its release: the writes that owe one after a settle put the release first (live.ts
     * `handBackAhead`, reconcile.ts `handBackSteps`).
     */
    beginsItsHandBack: ({ event }) => event.type === "step-owed" && event.kind === "release",
    /**
     * A round that died after its published run settled has its push written a `maybe` (reconcile.ts `settleRound`);
     * nothing settles a push on a settled record.
     */
    aPushLeftUnknown: ({ context, event }) => event.type === "round-pushed" && event.landed === "maybe" && context.pr !== null,
    /**
     * How a claim ended is said, apart from a settle, by the write that takes its owed release off. Only a record that
     * names a claim owes one.
     */
    owesItsRelease: ({ context }) => context.owed.includes("release"),
    ofTheRoundInCourse: ({ context, event }) => (event.type === "round-head-written" || event.type === "round-ended") && event.n === context.rework,
  },
  actions: {
    recordClaim: assign(({ event }) => (event.type === "claim-recorded" ? { claim: event.claim, token: "file" as const } : {})),
    step: assign(({ event }) => (event.type === "stepped" ? { step: event.to } : {})),
    noteSession: assign(({ context, event }) => (event.type === "session-began" ? { workerSession: context.workerSession || event.role === "worker" } : {})),
    readGate: assign(({ event }) => (event.type === "gate-read" ? { gate: event.pass } : {})),
    recordPr: assign(({ event }) => (event.type === "pr-opened" ? { pr: event.pr } : {})),
    /**
     * The outcome, how the PR ended, how the claim ended when the settle says, and what the settle owes after what was
     * owed before; an owed publish comes off.
     */
    settle: assign(({ context, event }) => (event.type === "settled" ? { outcome: event.outcome, prEnd: event.pr ?? null, claimEnd: event.claim ?? context.claimEnd, owed: [...context.owed.filter((k) => k !== "publish"), ...event.owes] } : {})),
    owe: assign(({ context, event }) => (event.type === "step-owed" ? { owed: [...context.owed, event.kind] } : {})),
    takeOff: assign(({ context, event }) => (event.type === "step-landed" || event.type === "step-dropped" ? { owed: without(context.owed, event.kind) } : {})),
    endClaim: assign(({ context, event }) => (event.type === "claim-ended" ? { claimEnd: event.how, owed: without(context.owed, "release") } : {})),
    loseClaim: assign({ claimLost: true }),
    seeToken: assign(({ event }) => (event.type === "token-seen" ? { token: event.at } : {})),
    deleteToken: assign({ token: "none" as const }),
    beginRound: assign(({ event }) => (event.type === "round-began" ? { rework: event.n } : {})),
    endRound: assign({ rework: null }),
    /**
     * Nothing: the event is taken and the state stays as it is. A transition with neither a target nor an action is
     * one XState reads as not taken (`can`), so an event that only happened carries this.
     */
    noted: () => {},
  },
}).createMachine({
  id: "run",
  context: START,
  initial: "new",
  states: {
    new: {
      on: {
        started: { target: "unclaimed" },
        "round-started": { target: "round" },
      },
    },
    unclaimed: {
      on: {
        "claim-recorded": { guard: "atItsFirstStep", target: "claimed", actions: "recordClaim" },
        // A run made without a claim (run() can be given none: its self-check's runs, and every live run before the
        // claim's id was kept in the record) goes on through its steps, and settles with nothing owed.
        stepped: { guard: "toNextStep", actions: "step" },
        "session-began": { guard: "sessionAtItsStep", actions: "noteSession" },
        "session-ended": { guard: "sessionAtItsStep", actions: "noted" },
        "gate-read": { guard: "atGate", actions: "readGate" },
        settled: { guard: "settlesOwingNothing", target: "settled", actions: "settle" },
      },
    },
    claimed: {
      initial: "judge",
      on: {
        "token-seen": { target: ".judge", actions: "seeToken" },
      },
      states: {
        judge: { always: [{ guard: "held", target: "running" }, { target: "released" }] },
        running: {
          on: {
            settled: { guard: "settlesInCourse", target: "#run.settled", actions: "settle" },
            stepped: [
              { guard: "toPublish", target: "#run.publishing", actions: "step" },
              { guard: "toNextStep", actions: "step" },
            ],
            "session-began": { guard: "sessionAtItsStep", actions: "noteSession" },
            "session-ended": { guard: "sessionAtItsStep", actions: "noted" },
            "gate-read": { guard: "atGate", actions: "readGate" },
            // A run() that threw with its record unwritable is released from memory, and its token deleted (live.ts).
            "token-deleted": { target: "judge", actions: "deleteToken" },
          },
        },
        released: {
          on: {
            // Step 0 settles it with nothing owed: how it ended can't be told, so nothing is handed back.
            settled: { guard: "settlesOwingNothing", target: "#run.settled", actions: "settle" },
          },
        },
      },
    },
    publishing: {
      on: {
        "step-owed": { guard: "owesItsPublish", actions: "owe" },
        "branch-pushed": { actions: "noted" },
        "publish-stopped": { actions: "noted" },
        "pr-opened": { target: "published", actions: "recordPr" },
        "claim-renewed": { actions: "noted" },
        "claim-lost": { actions: "loseClaim" },
        "token-seen": { actions: "seeToken" },
        "pr-read": { actions: "noted" },
        "renewal-answered": { actions: "noted" },
        "ticket-read": { actions: "noted" },
        "bound-passed": { actions: "noted" },
        settled: { guard: "settlesAtItsPublish", target: "settled", actions: "settle" },
      },
    },
    published: {
      initial: "open",
      on: {
        "step-owed": { guard: "owesForAnOpenPr", actions: "owe" },
        "step-landed": { guard: "takesOffAnOwedStep", actions: "takeOff" },
        "step-dropped": { guard: "takesOffAnOwedStep", actions: "takeOff" },
        "claim-renewed": { actions: "noted" },
        "claim-lost": { actions: "loseClaim" },
        "ci-said": { actions: "noted" },
        "token-seen": { actions: "seeToken" },
        "pr-read": { actions: "noted" },
        "renewal-answered": { actions: "noted" },
        "ticket-read": { actions: "noted" },
        "bound-passed": { actions: "noted" },
        "round-began": { target: ".reworking", actions: "beginRound" },
        "round-pushed": { actions: "noted" },
        settled: { guard: "settlesWithItsPr", target: "settled", actions: "settle" },
      },
      states: {
        open: {},
        reworking: {
          on: {
            "round-head-written": { guard: "ofTheRoundInCourse", actions: "noted" },
            "round-ended": { guard: "ofTheRoundInCourse", target: "open", actions: "endRound" },
          },
        },
      },
    },
    settled: {
      initial: "judge",
      on: {
        "token-seen": { guard: "claimRecorded", target: ".judge", actions: "seeToken" },
        "token-deleted": { guard: "claimEndSaid", target: ".judge", actions: "deleteToken" },
        "round-ended": { guard: "ofTheRoundInCourse", actions: "endRound" },
        // A round that died is settled by step 0 after its published run was: its push is written a `maybe` then.
        "round-pushed": { guard: "aPushLeftUnknown", actions: "noted" },
      },
      states: {
        judge: { always: [{ guard: "handBackNotBegun", target: "stranded" }, { guard: "owesSomething", target: "owed" }, { target: "finished" }] },
        stranded: {
          on: {
            "step-owed": { guard: "beginsItsHandBack", target: "judge", actions: "owe" },
            // A run() that threw after its outcome was written, its record then unwritable, is released from memory
            // and its token deleted (live.ts), as one that threw before its outcome is.
            "token-deleted": { target: "judge", actions: "deleteToken" },
          },
        },
        owed: {
          on: {
            "step-owed": { guard: "owesAfterSettling", target: "judge", actions: "owe" },
            "step-landed": { guard: "takesOffAnOwedStep", target: "judge", actions: "takeOff" },
            "step-dropped": { guard: "takesOffAnOwedStep", target: "judge", actions: "takeOff" },
            "claim-ended": { guard: "owesItsRelease", target: "judge", actions: "endClaim" },
            "pr-read": { actions: "noted" },
            "ticket-read": { actions: "noted" },
            "bound-passed": { actions: "noted" },
          },
        },
        finished: {
          on: {
            // The run's kept report is made again while GitHub's word of its PR is due (reconcile.ts `reportReadDue`).
            "pr-read": { actions: "noted" },
            "bound-passed": { actions: "noted" },
          },
        },
      },
    },
    round: {
      initial: "running",
      states: {
        running: {
          on: {
            stepped: { guard: "toLaterStepOfRound", actions: "step" },
            "session-began": { guard: "sessionAtItsStep", actions: "noteSession" },
            "session-ended": { guard: "sessionAtItsStep", actions: "noted" },
            "gate-read": { guard: "atGate", actions: "readGate" },
            "step-owed": { guard: "owesForARound", actions: "owe" },
            settled: { guard: "settlesARound", target: "settled", actions: "settle" },
          },
        },
        settled: {
          initial: "judge",
          states: {
            judge: { always: [{ guard: "owesSomething", target: "owed" }, { target: "finished" }] },
            owed: {
              on: {
                "step-owed": { guard: "owesForARound", target: "judge", actions: "owe" },
                "step-landed": { guard: "takesOffAnOwedStep", target: "judge", actions: "takeOff" },
                "step-dropped": { guard: "takesOffAnOwedStep", target: "judge", actions: "takeOff" },
              },
            },
            finished: {},
          },
        },
      },
    },
  },
});

export type RunSnapshot = SnapshotFrom<typeof runMachine>;

/**
 * Each state the machine rests in, by XState's value for it written as JSON, and its name in the runner's list
 * (run-events.ts `RUN_STATES`).
 */
export const STATE_NAMES: Readonly<Record<string, RunStateName>> = {
  '"new"': "new",
  '"unclaimed"': "unclaimed",
  '{"claimed":"running"}': "running",
  '{"claimed":"released"}': "released",
  '"publishing"': "publishing",
  '{"published":"open"}': "published",
  '{"published":"reworking"}': "reworking",
  '{"settled":"stranded"}': "stranded",
  '{"settled":"owed"}': "owed",
  '{"settled":"finished"}': "finished",
  '{"round":"running"}': "round",
  '{"round":{"settled":"owed"}}': "round-owed",
  '{"round":{"settled":"finished"}}': "round-finished",
};

/**
 * A snapshot as the runner's own state, in a new object each time, its list of owed steps a copy: a caller that
 * changes what it was given changes nothing here. Throws on a value the list of names lacks, which the self-check
 * holds can't be.
 */
export function stateOf(snapshot: RunSnapshot): RunState {
  const name = STATE_NAMES[JSON.stringify(snapshot.value)];
  if (name === undefined) throw new Error(`the machine rests in a state with no name: ${JSON.stringify(snapshot.value)}`);
  const c = snapshot.context;
  return { name, step: c.step, outcome: c.outcome, claim: c.claim, token: c.token, claimEnd: c.claimEnd, claimLost: c.claimLost, pr: c.pr, prEnd: c.prEnd, owed: [...c.owed], gate: c.gate, workerSession: c.workerSession, rework: c.rework };
}

/** A state node of the machine, as far as this file reads one. */
type Node = { key: string; states: Record<string, Node>; always?: readonly unknown[] };

/**
 * Every state the machine can rest in, read from the machine itself, each as XState's value for it written as JSON
 * (`STATE_NAMES`' keys): a state with no state inside it, but for the ones a run only passes through (`judge`, which
 * leaves at once by a transition no event drives).
 */
export function restingStates(node: Node = runMachine.root as unknown as Node, path: readonly string[] = []): string[] {
  const inside = Object.values(node.states);
  if (inside.length === 0) return node.always?.length ? [] : [JSON.stringify(path.reduceRight<unknown>((inner, key) => (inner === null ? key : { [key]: inner }), null))];
  return inside.flatMap((n) => restingStates(n, [...path, n.key]));
}

/** The machine before any event. */
export const startSnapshot = (): RunSnapshot => initialTransition(runMachine)[0];

/**
 * One event taken from a snapshot: the next snapshot, or null when the state it is in doesn't take the event. Runs
 * nothing.
 */
export function take(snapshot: RunSnapshot, event: RunEvent): RunSnapshot | null {
  return snapshot.can(event) ? transition(runMachine, snapshot, event)[0] : null;
}

/**
 * The fold: a run's events, in order, to the run's state. Each is read against `RUN_EVENTS` first (run-events.ts
 * `eventProblem`), so a value that is no event, or carries a field that list doesn't give it, is refused as one no
 * state takes is: by its place among the events, its name, the state the run was in, and why. Pure: the same events
 * give the same state.
 */
export function project(events: readonly unknown[]): Projection {
  let snapshot = startSnapshot();
  for (let at = 0; at < events.length; at++) {
    const e = events[at];
    const problem = eventProblem(e);
    const name = typeof (e as { type?: unknown })?.type === "string" ? ((e as { type: string }).type).slice(0, 40) : "no event";
    if (problem !== null) return { ok: false, at, event: name, in: stateOf(snapshot).name, why: problem };
    const next = take(snapshot, e as RunEvent);
    if (next === null) return { ok: false, at, event: name, in: stateOf(snapshot).name, why: `a run that is ${stateOf(snapshot).name} doesn't take it` };
    snapshot = next;
  }
  return { ok: true, state: stateOf(snapshot) };
}
