/**
 * run-machine-graph.ts — the run's machine walked as a graph, with `xstate/graph` (SMD-5374; run-machine.ts).
 *
 * The self-check asks of the walk that every state of the machine is reached from its start, that each but the
 * finished ones has a way on to a finished one, and that no state it reaches is one the list of impossible records
 * names. It also makes the design page's table of transitions from it: for each state and event, the states the event
 * can lead to.
 *
 * The machine keeps a few fields beside its state, and what a run owes has no bound, so the walk tells states apart
 * only as far as the machine's own conditions do (`nodeKey`): the state's name; the step; whether the gate passed;
 * whether a claim is recorded, whether something is at its token path, whether the record says how it ended, and
 * whether a PR is recorded; whether a release or a publish is owed, and how many other steps, counted to two; and the
 * rework round in course. Two states alike in all of these take the same events, to states alike in them, but for
 * two things: taking an owed step off asks for a step of that very kind, so the self-check compares that among states
 * that owe the same steps; and a count past two is kept as two.
 *
 * Only the self-check loads this file (run-machine-check.ts), through install.ts `loadPackaged`: no tick walks the
 * graph. It imports a package, so the consistency checker's check 66 lists it.
 */

import { getAdjacencyMap } from "xstate/graph";
import type { RunEvent, RunState, RunStateName } from "./run-events.ts";
import { runMachine, stateOf, type RunSnapshot } from "./run-machine.ts";

/**
 * A walk of the machine: each state it met, by its key and name, with the one such state the walk stood in; and each
 * event a state took, with where it led, by key and as the very state the event gave, which may be another of that key
 * than the one the walk stood in.
 */
export type RunGraph = { nodes: { key: string; name: RunStateName; state: RunState }[]; edges: { from: string; event: RunEvent; to: string; gave: RunState }[] };

/** What tells two states of the walk apart: no more than the machine's conditions read. */
export function nodeKey(snapshot: RunSnapshot): string {
  const s = stateOf(snapshot);
  const others = s.owed.filter((k) => k !== "release" && k !== "publish").length;
  return JSON.stringify([s.name, s.step, s.gate === true, s.claim !== null, s.token !== "none", s.claimEnd !== null, s.pr !== null, s.owed.includes("release"), s.owed.includes("publish"), Math.min(others, 2), s.rework]);
}

/**
 * The machine walked from its start with the events given, each tried in every state met. An event a state doesn't
 * take is no edge. `limit` bounds the events tried: a walk that reaches it throws, as XState's does, rather than give a
 * part of the graph for the whole.
 */
export function walkRunMachine(events: readonly RunEvent[], limit = 1_000_000): RunGraph {
  const map = getAdjacencyMap(runMachine, { events: [...events], serializeState: (s) => nodeKey(s as RunSnapshot), limit });
  const nodes: RunGraph["nodes"] = [];
  const edges: RunGraph["edges"] = [];
  for (const [key, node] of Object.entries(map)) {
    const from = node.state as RunSnapshot;
    nodes.push({ key, name: stateOf(from).name, state: stateOf(from) });
    for (const t of Object.values(node.transitions) as { event: RunEvent; state: RunSnapshot }[]) {
      if (from.can(t.event)) edges.push({ from: key, event: t.event, to: nodeKey(t.state), gave: stateOf(t.state) });
    }
  }
  return { nodes, edges };
}
