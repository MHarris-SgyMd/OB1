/**
 * limits.ts — a run's limits and the runner's option parser, apart from the entry script (SMD-4091 PR 2). report.ts
 * needs both, and took them from live-run.ts. Once a module that live-run.ts loads comes to import report.ts (live.ts
 * and reconcile.ts do, to keep a run's report beside its record), that import is a cycle: report.ts computes
 * RUN_MAX_MIN from RUN_LIMITS as it loads, before live-run.ts has got as far as defining it, and `bun live-run.ts`
 * and `bun tick.ts` stop at their start ("Cannot access 'RUN_LIMITS' before initialization"). This module imports
 * neither report.ts nor live-run.ts, so both can load it. live-run.ts hands its three exports on under their old
 * names (`RUN_LIMITS`, `runLimitsOf`, and the parser as `parseArgs`).
 */

import { DEFAULT_LIMITS, SESSION_MIN_USD, type Limits } from "./gates.ts";
import type { RunLimits } from "./run.ts";
import { SUITES_MS } from "./suites.ts";

/**
 * The per-run limits (docs, "Limits"), by default: the worker's $10 over both its runs, the review's $3 over both its
 * reads, the $1 the resume and the review's second read each need, the prepare phase's 5 minutes (the clone and the
 * installs), the container suites' 5 minutes after the gate (SMD-4998), and the session time caps (about an hour a run,
 * split worker/review/resume; the review's 15 minutes cover both its reads, the second needing 5 of them). The two
 * budgets are config.json's to set (`runLimitsOf`, SMD-4963).
 */
export const RUN_LIMITS: Readonly<RunLimits> = Object.freeze({
  workerBudgetUsd: DEFAULT_LIMITS.workerUsd, reviewBudgetUsd: DEFAULT_LIMITS.reviewUsd, resumeMinUsd: SESSION_MIN_USD, secondReviewMinUsd: SESSION_MIN_USD, prepareMs: 5 * 60_000, suitesMs: SUITES_MS,
  workerMs: 30 * 60_000, reviewMs: 15 * 60_000, resumeMs: 15 * 60_000, secondReviewMinMs: 5 * 60_000,
  maxTurns: 200,
});

/** A run's limits under the config's: its two budgets from `l`, the rest RUN_LIMITS'. */
export const runLimitsOf = (l: Limits): RunLimits => ({ ...RUN_LIMITS, workerBudgetUsd: l.workerUsd, reviewBudgetUsd: l.reviewUsd });

/** `--name value` or `--name=value`; a flag takes none; anything not in `known` is refused. */
export function parseOptions(argv: string[], known: Record<string, "value" | "flag">): Record<string, string | true> | { error: string } {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const eq = tok.indexOf("=");
    const name = eq > 0 ? tok.slice(0, eq) : tok;
    const kind = Object.hasOwn(known, name) ? known[name] : undefined;
    if (!kind) return { error: `unknown option ${tok}; known: ${Object.keys(known).join(" ")}` };
    if (kind === "flag") {
      if (eq > 0) return { error: `${name} takes no value` };
      out[name] = true;
      continue;
    }
    const value = eq > 0 ? tok.slice(eq + 1) : argv[++i];
    if (value === undefined || value.startsWith("--")) return { error: `${name} needs a value` };
    out[name] = value;
  }
  return out;
}
