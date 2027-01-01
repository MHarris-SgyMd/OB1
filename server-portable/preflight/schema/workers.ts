/**
 * preflight/schema/workers.ts — the workers' heartbeats, sleep, the tasks and the slot relay (SMD-4720): rows of
 * preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order over one
 * connection inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet
 * reported warns with the error, and each later one is skipped as not reached.
 */

import { MIGRATION_EXIT } from "../../../db/config.mjs";
import { leaseRelease } from "../../../db/lease.ts";
import { restartCommand, startRefusalRemedy } from "../../../db/pass-remedies.mjs";
import { RESTART_OVERDUE_S, type ReembedBackoff, type ReembedThoughtWait, SLEEP_STALLED_JOIN, TASK_OK, type WorkerHeartbeat, ago, budgetWords, freshBeat, handFollowersOf, heartbeatState, heldWords, limitByWords, reembedKeyModel, reembedRunner, retagKeyUnfit, secondsSince, shellWord, sleepBeatOf, switchNow, taskStates } from "../../brain-info.ts";
import { parseReembedKey, parseRetagKey, REEMBED_KEY_PREFIX, reembedKey, retagHoldWays, retagKey } from "../../../db/pass-keys.mjs";
import { relayKeyProblem } from "../../slots.ts";
import { extractionKey } from "../../entities.ts";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";
import type { Out as EmbeddingOut } from "./embedding.ts";
import { allWaitWords, providerWaitWords, reembedDownRemedy } from "./shared.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["workers", "sleep", "tasks", "slot relay"];

/**
 * What mends a follower db/supervise.ts holds (SMD-3214), null for a row it
 * did not end: the cause first — "start it again" is wrong for a pass the
 * coordinator runs again on its own (SMD-3476) — then when it tries again,
 * and the recreate a fix in deploy/.env needs. Long past its try with
 * nothing stamped, the supervisor is taken for gone.
 */
function heldFix(h: WorkerHeartbeat, name: string): string | null {
  const r = h.restart;
  if (!r) return null;
  // A migration seen: run again at once, the new process waiting at its start, unstamped, as
  // long as the migration runs (SMD-3379 PR 1c-1); long past the overdue mark, a supervisor gone.
  if (r.code === MIGRATION_EXIT && r.inS === 0) {
    const recreateIt = restartCommand(h.worker, h.job);
    return `${name} is restarting after a migration: its supervisor ran it again at once, and the new process stamps once its start has read — it waits there while migrate.ts holds ob1:migrate, the database does not answer, or its passes' start checks run${h.ageS >= RESTART_OVERDUE_S ? `. This long, a migrate.ts may hang holding the lock — a second run names its holder — or the coordinator may be gone — ${recreateIt}` : ""}.`;
  }
  const remedy = h.refused ? startRefusalRemedy(h.refused, h.worker) : r.code === 2 ? "a refusal — its log says which" : `it exited ${r.code} — its log says why`;
  const recreate = restartCommand(h.worker, h.job);
  if (r.inS === null) return `${name} is held by its supervisor, never started: ${remedy}. That is deploy/.env's to mend, so recreate it then — ${recreate}.`;
  const left = r.inS - h.ageS;
  if (left > -RESTART_OVERDUE_S) return `${name} is held: ${remedy}. Its supervisor runs it again on its own ${left > 0 ? `in ${ago(left)}` : "now"}, then every 15 min at most while it keeps ending, so a fix outside deploy/.env (a model pulled, the migrations applied) is met at a try; one in deploy/.env needs the coordinator recreated — ${recreate}.`;
  return `${name}'s supervisor was due to run it again ${ago(-left)} ago, and nothing has stamped since: if the coordinator is gone, start it — ${recreate}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${h.key}'.`;
}

/** The rows to check for passes waiting on their provider: re-embed's is the embedding endpoint, the others' chat (SMD-2679 PR 4b). */
const providerRows = (passes: readonly string[]) =>
  [passes.some((p) => p !== "reembed") ? "the model provider rows here (--deep probes chat)" : null, passes.includes("reembed") ? "the embedding provider row here (--deep calls it)" : null].filter((r) => r !== null).join(" and ");

/**
 * The sleep scheduler's back-off from waiting out outages that made a thought
 * a suspect, in words (heartbeat:sleep's `reembedBackoff`, SMD-4254 review
 * pass 2, db/sleep.ts's ThoughtWaitBackoff): the time left until such an
 * outage is waited out again, said by the row's state (review pass 3) —
 * "this period" only of a live row whose period was set down at once by it,
 * else the next period that meets one; past its end, a try is due; and the
 * back-off a try's limit begins.
 */
const reembedBackoffWords = (h: Pick<WorkerHeartbeat, "at" | "ageS" | "running">, b: ReembedBackoff): string => {
  const left = Math.max(0, Math.ceil(-secondsSince(h, b.until)));
  return left > 0
    ? `backing off: a try's wait on an outage that made a thought a suspect ended at a limit, so ${h.running && b.skipped ? `this period met such an outage and set re-embed down at once, as a period that meets one in the next ${left} s will` : `a period that meets such an outage in the next ${left} s sets re-embed down at once`}, its suspects moved behind the pool; the first one met after that is waited out once more, and if that wait ends at a limit too re-embed backs off ${b.nextS} s`
    : `backing off has run out: the next period that meets an outage that made a thought a suspect waits it out once more, and if that wait ends at a limit too re-embed backs off ${b.nextS} s`;
};

/**
 * What mends the cause that set the sleep scheduler's subject sweep down for a
 * period (heartbeat:sleep's `holds`, SMD-3306 PR 6b-2): its start refusal's
 * remedy — the judge model's and the chat endpoint's in the sweep's own words,
 * not extraction's (review pass 1, walkthrough) — and the scheduler's for an
 * end of its own, whose cause its log names.
 */
const subjectsDownRemedy = (kind: string): string =>
  kind === "failed" ? "it ended by itself — the provider refusing a question, a grant refused, the pool's name blanked, the database lost past its start, its naming or pooling broken off, another judge model's trip, or a throw — and its log gives the reason"
  : kind === "model" ? "the judge model is not served: pull the model its log names, or set OB1_JUDGE_MODEL to one the provider serves"
  : kind === "provider" ? "the provider refused the judge model's one-token call: check the chat endpoint's key and base URL (OB1_CHAT_API_KEY and OB1_CHAT_BASE_URL, else OB1_LLM_API_KEY and OB1_LLM_BASE_URL), and the account's credit where it answered 402"
  : startRefusalRemedy(kind);

/**
 * What mends the cause that set the sleep scheduler's re-tag down for a period (heartbeat:sleep's `holds`, SMD-2298 PR
 * 4b-4): its start refusal's remedy in the metadata model's and the chat endpoint's words, and the scheduler's for an end
 * of its own, whose cause its log names.
 */
const retagDownRemedy = (kind: string): string =>
  kind === "failed" ? "it ended by itself — the provider refusing the request itself (three thoughts refused in a row, its shape check's note refused too), a grant refused, the database lost past its start, or a throw — and its log gives the reason"
  // The model's, the scheduler's: another model names another key, so the recreated scheduler holds re-tag (key) — not
  // a --switch-key under the shell's model, which the follower's remedy names (review pass 2, walkthrough).
  : kind === "model" ? "pull the model its log names (OB1_METADATA_MODEL), or set OB1_METADATA_MODEL to one the provider serves and recreate api and the coordinator (up -d api coordinator) — the model names the re-tag key, so the scheduler then holds re-tag (key) while ob1_config.retag_key records the old one, and the sleep row says the ways out"
  // A re-tag follower's remedy otherwise (review pass 1: a remedy of its own had left the model's key words out).
  : startRefusalRemedy(kind, "retag");

/** The coordinator started again, as restartCommand words a pass's restart (db/pass-remedies.mjs's coordinatorUp): recreated, with no deps. Exported for test-preflight's [1m] (SMD-4584), as RUNNER_UP is. */
export const COORDINATOR_UP = "podman compose -f deploy/compose.yaml up -d --no-deps --force-recreate coordinator, with the -f files and -p the stack was started with (docker compose alike)";

/**
 * The start the workers row names for a re-tag follower it does not retire (SMD-2298 PR 4a-2 review pass 5), in place of
 * restartCommand's: under the model of K, the key a follower here runs, named as a shell word where this configuration's
 * OB1_METADATA_MODEL is another. test-preflight's [1m] runs it through bash -n beside restartCommand's (SMD-4584).
 */
export const retagFollowerStart = (keyModel: string | null, metaModel: string): string =>
  `cd db && ${keyModel !== null && keyModel !== metaModel ? `OB1_METADATA_MODEL=${shellWord(keyModel)} ` : ""}bun retag.ts --url $DATABASE_URL --follow`;

/** The import runner started again: its profile's services, as deploy/README.md starts them (SMD-3476 PR 3b). */
export const RUNNER_UP = "podman compose -f deploy/compose.yaml --profile orchestration up -d orchestration-runner, with the -f files and -p the stack was started with (docker compose alike)";

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "facts"> & Pick<EmbeddingOut, "recorded">): Promise<void> {
  const { add, embDim, embModel, env, metaModel } = ctx;
  const { embUnfit, retagOffHere, retagOnHere, retagUnfitHere, retagVersion, retagWord, sleepTakesRetag, facts, recorded } = s;
  // The long-running workers' heartbeats (SMD-2261, db/pass-stamp.ts):
  // board-sync's trigger passes (SMD-3476) and the extraction and
  // consolidation followers stamp one after every pass. The sleep
  // scheduler's, at least every minute, its followers through it
  // (SMD-1794), is its own row below (SMD-2678). One older than three
  // of its own intervals is a stopped worker — board-sync was down four
  // days (2026-09-27 to 10-01) while the tier row (ledger.ts) passed. A fresh
  // one whose last pass
  // failed, or whose last block of answers passed SMD-2266's malformed
  // alarm, warns too: a follower says the alarm only on stderr. A worker
  // that never ran on this brain has no row and nothing is said.
  {
    const w = facts.workers;
    if (w === null) {
      if ("workers" in facts.unread) add("workers", "warn", `could not verify: ${facts.unread.workers.message}`, "The check reads ob1_config's heartbeat: rows.");
      else add("workers", "skip", "no ob1_config — migration 006 is not applied.");
    } else if (w.heartbeats.every((h) => h.worker === "sleep")) {
      add("workers", "skip", `no long-running worker has stamped a heartbeat on this brain${w.heartbeats.length ? " but the sleep scheduler (its own row, below)" : ""}${w.ignored ? ` (${w.ignored} heartbeat row(s) not of the shape, ignored)` : ""}.`);
    } else {
      const beats = w.heartbeats.filter((h) => h.worker !== "sleep");
      const wrong = beats.filter((h) => h.stale || h.ended || h.outcome === "failed" || h.malformed?.alarm);
      const detail = beats.map((h) => `${h.job ?? h.worker} ${heartbeatState(h)}`).join("; ") + (w.ignored ? `; ${w.ignored} heartbeat row(s) not of the shape, ignored` : "");
      if (wrong.length === 0) {
        add("workers", "ok", detail);
      } else {
        // The sleep scheduler running here refuses beside a claim follower:
        // one stopped for it is retired, not started again (review pass 3).
        const sleepBeat = sleepBeatOf(w.heartbeats);
        const sleepRuns = sleepBeat !== undefined && freshBeat(sleepBeat);
        // sleepTakes: a scheduler that takes re-embed — its row carries a key, and it runs, or started
        // again takes one under a name that fits (review passes 3 and 7; SMD-3486). sleepHere: one that
        // refuses beside a hand follower — that, or this version under a model name no row carries,
        // which takes none (SMD-3486 review passes 1 and 2).
        const unfitHere = embUnfit === "model";
        const sleepTakes = sleepBeat !== undefined && sleepBeat.reembedJob !== undefined && (sleepRuns || !unfitHere);
        const sleepHere = sleepBeat !== undefined && (sleepBeat.reembedJob !== undefined || unfitHere);
        const { METADATA_PROMPT_VERSION: retagPromptVersion } = await import("../../metadata.ts");
        const fixes = wrong.map((h) => {
          const name = h.job ?? h.worker;
          const key = h.key;
          const checkModel = h.malformed?.alarm ? ", once OB1_METADATA_MODEL, the endpoint and the prompt are checked (its last block passed the malformed alarm)" : "";
          // A re-embed follower is a hand run — no compose service runs one — so its fix is the row alone (review pass 3).
          // Under another key than the model's own — a backfill — the scheduler takes none of its work (SMD-2679 PR 4b).
          if ((h.stale || h.ended) && unfitHere && !sleepTakes && h.worker === "reembed") {
            // Under a model name no row carries, a follower started again under this configuration is refused, and a
            // scheduler here refuses beside one and runs no re-embed: the row retired, a one-shot run for the backlog —
            // under the follower's own key where it is a backfill this configuration may run, else the re-embed pass
            // row's to end (SMD-3486 review passes 2 and 3: "start it again" was refused).
            const why = sleepHere
              ? "the sleep scheduler here will not run beside a re-embed follower, nor runs re-embed under this stack's model name (the sleep row)"
              : "under this stack's model name a re-embed follower is refused, its heartbeat row being one no reader takes";
            // A key without the reembed: prefix is no pass of its own here: reembed.ts refuses that --job (SMD-1311).
            const ownPass = h.job?.startsWith(REEMBED_KEY_PREFIX) && h.job !== reembedKey(embModel, embDim) ? h.job : null;
            const target = ownPass === null ? null : parseReembedKey(ownPass);
            const elsewhere = target !== null && !(target.model === embModel && target.dim === embDim);
            // The note ahead of the command: after it, in parentheses, it was pasted with it, and bash refused it (SMD-4584).
            const oneShot = ownPass !== null && !elsewhere
              ? `, its own pass finished under its key — cd db && bun reembed.ts --url $DATABASE_URL --job ${shellWord(ownPass)}`
              : ` (the vector models row says when), cd db && bun reembed.ts --url $DATABASE_URL${elsewhere ? `; its pass under ${ownPass}, to another model or width, is the re-embed pass row's to end, if it has not` : ""}`;
            return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and ${why}: it was a reembed.ts --follow run by hand — retire the row — DELETE FROM ob1_config WHERE key = '${key}' — and re-embed with a one-shot run when there is work${oneShot}.`;
          }
          if ((h.stale || h.ended) && sleepHere && h.worker === "reembed") {
            const own = (sleepRuns && sleepBeat?.reembedJob) || reembedKey(embModel, embDim);
            // A backfill under this model and width: a one-shot run finishes it. Under another model or width,
            // reembed.ts refuses that --job, and the re-embed pass row says what does (review pass 1).
            const named = h.job && h.job !== own ? parseReembedKey(h.job) : null;
            const backfill = named === null ? "" : named.model === embModel && named.dim === embDim
              ? ` The scheduler runs ${own} alone, not ${h.job}: whatever that pass left, a one-shot run finishes — cd db && bun reembed.ts --url $DATABASE_URL --job ${h.job}.`
              : ` The scheduler runs ${own} alone, not ${h.job}, a pass to another model or width: the re-embed pass row says how it ends, if it has not.`;
            // When the scheduler takes re-embed, by the shared answer (review pass 5: "runs it here" while a switch kept it out).
            const ownRunner = reembedRunner(w.heartbeats, own, own, recorded.embedding_model, embModel);
            const when = ownRunner.by === "aside" && ownRunner.beat.aside?.reembed.kind === "model-switch" ? " once its model switch is settled (the sleep row)" : sleepRuns ? "" : " once it is started again (the sleep row)";
            return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and the sleep scheduler runs re-embed here instead${when}, which will not run beside a re-embed follower: it was a reembed.ts --follow run by hand — retire the row — DELETE FROM ob1_config WHERE key = '${key}' — rather than start it again.${backfill}`;
          }
          // A scheduler that runs re-tag — its row carries its key — will not run beside a re-tag follower (SMD-2298 PR
          // 4b-3): one stopped is a retag.ts --follow run by hand, retired, as a re-embed follower is, not started again.
          // Whether it takes re-tag: a running row's retagJob, a stopped one's start under this configuration — not
          // under --retag off or an unfit model name, where the follower is re-tag's runner (PR 4b-4).
          if ((h.stale || h.ended) && h.worker === "retag" && sleepBeat !== undefined && sleepTakesRetag(sleepBeat)) {
            const own = (sleepRuns && sleepBeat.retagJob) || retagKey(metaModel, retagVersion);
            const other = h.job !== undefined && h.job !== own ? ` The scheduler runs ${own} alone, not ${h.job}: the retag pass row says how ${h.job}'s pass goes on, if it has not ended.` : "";
            // Held (key), it refuses beside a follower all the same, but re-tags nothing until its key is settled (review
            // pass 5) — by the record, which a stopped one's start reads too (review pass 2 of PR 4b-4, walkthrough).
            const keyHeld = Boolean(recorded.retag_key) && recorded.retag_key !== own;
            return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and the sleep scheduler runs re-tag here instead${sleepRuns ? "" : " once it is started again"}${keyHeld ? `${sleepRuns ? "" : ","} once its key hold is settled` : ""}${keyHeld || !sleepRuns ? " (the sleep row)" : ""}, which will not run beside a re-tag follower: it was a retag.ts --follow run by hand — retire the row — DELETE FROM ob1_config WHERE key = '${key}' — rather than start it again.${other}`;
          }
          if ((h.stale || h.ended) && sleepRuns && (h.worker === "extract" || h.worker === "consolidate")) return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and the sleep scheduler runs here instead, which will not run beside a follower: the coordinator runs no follower beside it, so retire the row — DELETE FROM ob1_config WHERE key = '${key}' — rather than start it again.`;
          // A re-tag follower's row, by one rule (SMD-2298 PR 4a-2 review pass 5, a definitions pass over 97 cells, after
          // three passes patched the exceptions of the last). K is the key a follower runs here: ob1_config.retag_key,
          // else the one this configuration makes (S), which a first run records. A row under K is the one a start here
          // rewrites: its refusal's remedy — a refusal on the key under K itself stands no more, the key being K's — then
          // the start, under K's model where this configuration names another. A row under any other key no start here
          // rewrites, however it ended: retired, and the follower under K named, running or its start; where this
          // configuration makes the row's own key, --switch-key beside it. A row a supervisor holds keeps its
          // supervisor's words (none runs a re-tag follower: the sleep scheduler runs re-tag in its own process).
          if ((h.stale || h.ended) && h.worker === "retag" && !h.restart && h.job !== undefined) {
            const S = retagKey(metaModel, retagPromptVersion);
            const K = recorded.retag_key || S;
            const kParsed = parseRetagKey(K);
            const start = retagFollowerStart(kParsed?.model ?? null, metaModel);
            // K a key this tree's follower cannot run (another prompt version, hand-set): the retag pass row's words.
            // Nor one whose model name no row carries, which a follower is refused under (PR 4b-2; review pass 1 of PR 4b-4).
            const kRuns = kParsed !== null && kParsed.promptVersion === retagPromptVersion && retagKeyUnfit(kParsed.model, kParsed.promptVersion) === null;
            const state = h.ended ? `${h.outcome === "failed" ? "ended on a failure" : "stopped"} ${ago(h.ageS)} ago` : `has not stamped for ${ago(h.ageS)}`;
            // A running scheduler that took no re-tag at its start, which this configuration's recreate takes: then it
            // refuses beside a follower (review pass 2, walkthrough: a start was named, said nowhere to stop).
            const later = kRuns && sleepRuns && sleepBeat!.retagJob === undefined && retagOnHere
              ? " Once the coordinator is recreated under this configuration, the sleep scheduler takes re-tag and will not run beside a re-tag follower: stop it then (the sleep row)." : "";
            if (h.job === K) {
              const kind = h.refused === "key" ? undefined : h.refused;
              const startIt = kRuns ? `start it again — ${start}` : `the retag pass row says how ${K}'s pass goes on`;
              if (h.ended && h.outcome === "failed" && kind) return `${name} ended ${ago(h.ageS)} ago on its start's refusal (${kind}): ${startRefusalRemedy(kind, "retag")} — its log says more. Then ${startIt}${kind === "lookup" ? "" : "; started before that, it refuses again"}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.${later}`;
              return `${name} ${state}${h.ended && h.outcome === "failed" ? " — its log says why" : ""}: ${startIt}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.${later}`;
            }
            const keyRuns = w.heartbeats.some((x) => x.worker === "retag" && x.job === K && freshBeat(x));
            const which = recorded.retag_key ? `ob1_config.retag_key, ${K}` : `${K}, the key this configuration makes and a first run records`;
            const next = keyRuns ? `the follower under ${K} runs the pass` : kRuns ? `start the follower under ${K} — ${start}` : `the retag pass row says how ${K}'s pass goes on`;
            const meant = recorded.retag_key && h.job === S ? ` Or, if ${h.job} is meant, cd db && bun retag.ts --url $DATABASE_URL --switch-key records it and re-tags the corpus under it (a --dry-run first says how many), then start it again.` : "";
            return `${name} ${state}, under another key than the one a follower here runs (${which}): no start here rewrites its row, so retire it — DELETE FROM ob1_config WHERE key = '${key}' — and ${next}.${meant}${keyRuns ? "" : later}`;
          }
          // Held by its supervisor, which runs it again on its own (SMD-3214).
          const held = heldFix(h, name);
          if (held !== null) return held;
          // Ended on its start's refusal, by its own word (SMD-3214): the
          // cause first, as the sleep row's is — started as it was, it
          // refuses again.
          if (h.ended && h.outcome === "failed" && h.refused) return `${name} ended ${ago(h.ageS)} ago on its start's refusal (${h.refused}): ${startRefusalRemedy(h.refused, h.worker)} — its log says more. Then start it again — ${restartCommand(h.worker, h.job)}${h.refused === "lookup" ? "" : "; started before that, it refuses again"}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.`;
          if (h.stale || h.ended) return `${name} ${h.ended ? `${h.outcome === "failed" ? "ended on a failure" : "stopped"} ${ago(h.ageS)} ago${h.outcome === "failed" ? " — its log says why" : ""}` : `has not stamped for ${ago(h.ageS)}`}: start it again${checkModel} — ${restartCommand(h.worker, h.job)}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.`;
          if (h.malformed?.alarm) return `${name}'s model answered ${h.malformed.bad} of ${h.malformed.answers} malformed: check OB1_METADATA_MODEL, the endpoint and the prompt (extract-entities.ts's alarm, SMD-2266). The row carries the block until the follower judges its next block (48 answers or more). A restart clears it, so fix the model first: restarted on a broken model, the alarm comes back only after 48 new answers.`;
          // Waiting mid-pass, by its own word: the provider stopped answering (SMD-2905).
          if (h.running && h.waitingMidPass?.length) return `${name} waits for the provider mid-pass — it stopped answering: check it, and the ${h.worker === "reembed" ? "embedding provider row here (--deep calls it)" : "model provider rows here (--deep probes chat)"}; the pass resumes on its own once it answers.`;
          // Held by Linear's rate limit, by its own word (SMD-4133): it waits on its own; the fix is the hour's sum.
          // A hold already past is said as past, as brain_info's words say it (review pass 1).
          if (h.limited) return `${name}'s last pass was rate-limited by Linear: ${secondsSince(h, h.limited.until) < 0 ? `it sends no request until ${h.limited.until} (${limitByWords(h.limited)}), then passes again on its own` : `its hold ended at ${h.limited.until} (${limitByWords(h.limited)}), and its next trigger passes`}. Linear allows one user 2,500 requests an hour, shared by every brain and tool under that user: if this recurs, raise OB1_BOARD_SYNC_INTERVAL here or on the others, or give each brain a Linear user of its own (deploy/README.md, "What a pass costs", has the sum).`;
          // A re-tag follower marks a pass failed for a worker stopped on the provider, or for its shape check's note
          // gone unanswered, the thoughts behind it recorded failed (SMD-2298 PR 4a-2 review pass 5: said as a worker
          // stopped, which none had); it carries on either way.
          if (h.worker === "retag") return `${name}'s last pass met the provider failing — a worker stopped on it after its pauses, or the shape check's note after three refused thoughts went unanswered, those thoughts recorded failed (the retag pass row says how they go back): check the provider; its log says which.`;
          return h.worker === "board-sync"
            ? `${name}'s last pass failed — errors in its report, or Linear or the database out of reach: its log says why.`
            : `${name}'s last pass stopped a worker on the provider still failing after its pauses: check the provider; its log says why.`;
        });
        add("workers", "warn", detail, fixes.join(" "));
      }
    }
  }

  // The sleep scheduler (SMD-1794; a coordinator's pass, SMD-2678, SMD-3476):
  // its heartbeat, its current or last period (the row's `slept`), and
  // what pauses it — a live write; a search does not (SMD-3315). A
  // scheduler that never ran says so and passes.
  {
    const w = facts.workers;
    const h = w?.heartbeats.find((b) => b.worker === "sleep");
    if (w === null) {
      if ("workers" in facts.unread) add("sleep", "warn", `could not verify: ${facts.unread.workers.message}`, "The check reads ob1_config's heartbeat:sleep row.");
      else add("sleep", "skip", "no ob1_config — migration 006 is not applied.");
    } else if (h === undefined) {
      add("sleep", "skip", "the sleep scheduler has not run on this brain — the coordinator runs it when deploy/.env's OB1_PASSES names sleep, as an alternative to workers (deploy/README.md, SMD-2678, SMD-3476).");
    } else {
      // Since 1c-3b a live write pauses the passes, and since 1c-4b ends no period (SMD-3379).
      const wakes = h.paused && !(h.stale || h.ended) ? "a live write pauses it; a search does not" : "a live write pauses its passes; a search does not";
      const s = h.slept;
      const span = (from: string, to: string) => ago(Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000));
      const since = (t: string) => ago(Math.max(0, secondsSince(h, t)));
      // Its passes waiting at their start for a provider that does not
      // answer, by its own word (SMD-2752), or mid-pass for one that
      // stopped answering (SMD-2905): working, but nothing runs.
      const waitingFor = !(h.stale || h.ended) && h.running && h.waiting?.length ? h.waiting : null;
      const waitingMid = !(h.stale || h.ended) && h.running && h.waitingMidPass?.length ? h.waitingMidPass : null;
      const waitWords = allWaitWords(waitingFor, waitingMid);
      // A last sleep that stopped on its budget, by its own word (SMD-2679):
      // its clock spent, or a pass's statement past statement_timeout.
      // The bound is the mark's own, the one it stopped at: a restarted
      // scheduler's may differ (review pass 1).
      const b = h.budget;
      // A statement stop's bound, and whether the setting now passes it
      // — raised past a bound in seconds, or set at all past the role's
      // or the database's own (0): then the next sleep tells. One rule
      // for the awake fix and the stopped one (review pass 2).
      const stmt = s?.to && s.budget === "statement" ? s : null;
      const stmtFixed = !!(stmt && b && stmt.limit !== undefined && (stmt.limit > 0 ? b.statementTimeoutS > stmt.limit : b.statementTimeoutS > 0));
      const stmtWhat = stmt?.limit ? `its statement_timeout (${stmt.limit} s)` : stmt?.limit === 0 ? "the role's or the database's own statement_timeout" : "its statement_timeout";
      // A scheduler from 2.0.0 holds a claim pass a statement passed its timeout until a restart, on its `holds`
      // (N9, SMD-3379 PR 1c-4b; re-embed's is its set-down, below): the setting to raise, then the restart.
      const stmtHeld = (h.holds ?? []).filter((x) => x.why === "statement" && x.pass !== "reembed").map((x) => x.pass);
      const heldTimeout = b ? (b.statementTimeoutS ? `${b.statementTimeoutS} s` : "the role's or the database's own") : null;
      const heldHow = b?.statementTimeoutS === 0 ? "set OB1_SLEEP_STATEMENT_TIMEOUT above theirs (a startup setting beats it), or raise theirs" : "raise OB1_SLEEP_STATEMENT_TIMEOUT";
      const stmtHow = stmt?.limit === 0 ? "set OB1_SLEEP_STATEMENT_TIMEOUT above theirs (a startup setting beats it), or raise theirs" : "raise OB1_SLEEP_STATEMENT_TIMEOUT";
      const onBudget = s?.to && s.budget
        ? `, stopped on its budget — ${s.budget === "clock" ? `its clock spent${s.limit ? ` (${s.limit} min)` : ""}` : `a pass's statement past statement_timeout${s.limit ? ` (${s.limit} s)` : s.limit === 0 ? " (the role's or the database's own)" : ""}`}`
        : "";
      // Working, paused or idle (SMD-3379 PR 1c-4b, draft 5's §4): a work
      // period in hand, one paused or waiting out the capture, or no
      // work. An older scheduler's row — resting after its clock — is
      // read in its own words (a rollback).
      const sleepWords = h.stale || h.ended
        ? s ? (s.to ? `its last period ended ${since(s.to)} ago, after ${span(s.from, s.to)}${onBudget}` : `its last period began ${since(s.from)} ago`) : "no period recorded"
        // Paused: heartbeatState says by what and for how long (SMD-3379 PR 1c).
        // Between periods, its work waits for the next (review pass 2: an ended period read as current).
        : h.paused
          ? s && !s.to
            ? `its passes waiting between thoughts, going on once the brain is quiet${waitingFor || waitingMid ? `, ${waitWords}` : ""} — the period began ${since(s.from)} ago`
            : `its work waiting, the next period beginning once the brain is quiet — ${s?.to ? `the last period ended ${since(s.to)} ago` : "no period yet"}`
        : h.running
          ? waitingFor || waitingMid
            ? `working, ${waitWords}${s ? ` — the period began ${since(s.from)} ago` : ""}`
            : `working, its passes running${s ? ` — for ${since(s.from)}` : ""}`
          : s && s.to
            ? h.resting
              ? `awake — the last sleep ended ${since(s.to)} ago, after ${span(s.from, s.to)}${onBudget || ", at its clock with nothing left to do"}; the next begins after a live call and the quiet`
              : `idle, no period running — the last ended ${since(s.to)} ago, after ${span(s.from, s.to)}${onBudget}`
            : "idle, no period running — none yet";
      const down = h.stale || h.ended;
      // Ended by a pass's start refusal, by its own word (SMD-2752): the kind is the cause.
      // A held row's own words say it, the supervisor's (SMD-3214).
      const refusedBy = h.ended && h.outcome === "failed" && h.refused && !h.restart ? h.refused : null;
      // A scheduler not running pauses for nothing: what would pause it is said as such.
      // The thoughts its stops hold back, by its own word (SMD-2694): one
      // gaining windows across them is on its way; one stalled gains
      // nothing at its stops, which consolidation joins past once
      // extraction holds nothing else. A scheduler not running says
      // only what it held at its last word, and warns of none: a hand
      // run may have finished them since (review pass 1).
      const held = h.held;
      const stuck = down ? [] : held?.thoughts.filter((t) => t.stalled >= SLEEP_STALLED_JOIN) ?? [];
      const heldDetail = held ? `; ${down ? "at its last word, " : ""}${held.total} thought(s) held back across its stops — ${held.thoughts.map(heldWords).join("; ")}${held.total > held.thoughts.length ? `; and ${held.total - held.thoughts.length} more` : ""}` : "";
      // With no clock, `stops` counts the passes a statement past its timeout holds (N9, PR 1c-4b); an older row's, its sleeps stopped on its budget.
      const budgetDetail = b ? `; budget: ${budgetWords(b)} — ${b.minutes ? `${b.stops} sleep(s) stopped on it` : `${b.stops} pass(es) held by a statement past its timeout`} since ${down ? "it last started" : "it started"}` : "";
      // Re-embed set aside or down by the scheduler, by its own word
      // (SMD-2679 PR 4b): the other passes run on. A set-down
      // speaks of one period, so an ended row's is its last word, its cause
      // to mend before the restart; a model switch stays until the record
      // matches. Its failed outcome may be another pass's too, which the
      // fix leaves to the log (review pass 2).
      const set = h.aside?.reembed;
      // The record put right since the row's word is read at the
      // scheduler's next poll in a period, its next period idle, or its
      // next period once started again (review pass 1: both ways out
      // were offered for a switch made);
      // the record as the brain holds it now, where it moved on again
      // (review pass 2), or removed (review pass 5), by the shared reader.
      // The model the switch is judged against: a running scheduler's
      // own; a stopped one's, this configuration's, which its restart
      // reads (review pass 7: the dead process's offered back).
      const cfgModel = set?.kind !== "model-switch" || down ? embModel
        : set.unprintable ? reembedKeyModel(h.reembedJob) ?? embModel
        : set.configured;
      // An unprintable switch's recorded is empty: its `holds` is never read.
      const sw = set?.kind === "model-switch" ? switchNow({ recorded: set.recorded, configured: cfgModel }, recorded.embedding_model) : null;
      const holds = sw?.holds ?? "";
      const madeWords = set?.kind === "model-switch" ? (!recorded.embedding_model ? "the record removed since" : `the switch to ${set.unprintable ? "this stack's model" : cfgModel} made since`) : "";
      const setDetail = !set ? ""
        : `; ${down ? "at its last word, " : ""}re-embed ${set.kind === "model-switch" && sw?.made ? `set aside${down ? "" : " at its word"}, ${madeWords}` : set.kind === "model-switch" && set.unprintable ? "set aside for a model switch — its model names hold characters preflight does not print; its log names them" : set.kind === "model-switch" ? `set aside — the brain records ${holds}, this stack is configured for ${cfgModel}` : set.kind === "statement" ? `held until a restart (statement)` : `set down for ${h.running && !down ? "this" : "its last"} period (${set.kind})`}`;
      const otherPass = h.outcome === "failed" ? " Another pass's failure, if any, its log says." : "";
      const setFix = !set ? null
        : set.kind === "model-switch" && set.unprintable && !sw?.made
          ? `Re-embed is set aside for a model switch: the scheduler's log names both models and the two ways out — --switch-model, or the recorded model back in deploy/.env with api and sleep recreated.${down ? "" : " The other passes run on meanwhile."}${otherPass}`
        : set.kind === "model-switch" && sw?.made
          ? `The brain records ${!recorded.embedding_model ? "no embedding model now, which is no switch" : `${set.unprintable ? "this stack's model" : cfgModel} now, as this stack is configured`}: the set-aside clears at the scheduler's ${down ? "next sleep once it is started again" : h.running ? "next poll" : "next sleep"}.`
        // The note after a comma, not in parentheses after the command, which bash refused pasted with it (SMD-4584).
        : set.kind === "model-switch"
          ? `Re-embed is set aside while the brain records ${holds} and this stack is configured for ${cfgModel}: to keep ${cfgModel}, cd db && OB1_EMBEDDING_MODEL=${shellWord(cfgModel)} bun reembed.ts --url $DATABASE_URL --switch-model, whose record a sleep reads again each poll; to keep ${holds}, set OB1_EMBEDDING_MODEL=${shellWord(holds)} (and OB1_EMBEDDING_DIM to its width) in deploy/.env and recreate api and sleep, which read it once.${down ? "" : " The other passes run on meanwhile."}${otherPass}`
          : down ? (set.kind === "outage" ? null : `Its last period ${set.kind === "statement" ? "held re-embed" : "set re-embed down"} (${set.kind}) — ${reembedDownRemedy(set.kind, true, b?.statementTimeoutS === 0)}; mend that before it starts again, or its first period ${set.kind === "statement" ? "holds it again" : "sets re-embed down again"}.`)
          : set.kind === "statement"
            ? `Re-embed is held until a restart — ${reembedDownRemedy(set.kind, false, b?.statementTimeoutS === 0)}; the other passes run on meanwhile.${otherPass}`
            // Its back-off from waiting out an outage that made a thought a suspect, while it has one (SMD-4254 review pass 2).
            : `Re-embed was set down for ${h.running ? "this" : "its last"} period — ${reembedDownRemedy(set.kind)}; the other passes run on, and ${set.kind === "outage" && h.reembedBackoff ? `the next period with work runs it again — ${reembedBackoffWords(h, h.reembedBackoff)}` : "the next period with work tries it again"}.${set.kind === "outage" ? "" : otherPass}`;
      // Under a model name that forms no key its row carries, the
      // scheduler keeps re-embed out, as its start said, and the row
      // says so: a row with no key, or a stopped one, whose restart takes
      // this configuration (SMD-3486, review pass 2). Not a warning:
      // nothing waits on it until a backlog does, which the vector models
      // and re-embed pass rows warn of. A width that forms none fails
      // the embedding config row, which skips this one (review pass 1).
      const unfitName = (h.reembedJob === undefined || down) && embUnfit === "model";
      const unfitDetail = unfitName ? `; ${h.reembedJob !== undefined ? "started again, " : ""}re-embed does not run in sleep — this stack's OB1_EMBEDDING_MODEL is no model name its row can carry (ASCII letters, digits and . _ : @ / + -, the name and its width at most 120 characters as <name>@<width>); any backlog is re-embedded by hand, as the vector models and re-embed pass rows say` : "";
      // Re-tag kept out of it, by this configuration (SMD-2298 PR 4b-4): OB1_SLEEP_RETAG=off, the opt-out, or a metadata
      // model's name no row carries — said, its row's own word where it runs on as it started.
      // A word neither on nor off is no opt-out: sleep.ts refuses it (2) and runs no pass at all (review pass 2,
      // walkthrough: it read as re-tag kept out, the sleep row ok).
      const retagBadWord = retagOffHere && retagWord !== "off" ? JSON.stringify(retagWord) : null;
      const retagOutWhy = retagOffHere ? "OB1_SLEEP_RETAG=off here, the opt-out" : retagUnfitHere !== null ? "this stack's OB1_METADATA_MODEL is no model name its row can carry (ASCII letters, digits and . _ : @ / + -, the name and the prompt version at most 120 characters as <name>@p<version>)" : null;
      // And a running scheduler that took no re-tag at its start, which this configuration takes once recreated: a
      // hand follower it would refuse beside is named below (review pass 2, walkthrough: said nowhere) — not in the
      // detail, which every row without the key would carry.
      const retagLaterTaken = !down && h.retagJob === undefined && retagOnHere;
      const retagDetail = retagBadWord !== null ? `; OB1_SLEEP_RETAG is ${retagBadWord} here, neither on nor off, which sleep.ts refuses (2) at its start, running no pass`
        : retagOutWhy === null ? ""
        : sleepTakesRetag(h) ? `; re-tag runs as it started, until the coordinator is recreated — ${retagOutWhy}, which keeps re-tag out of it then`
        : `; re-tag does not run in sleep — ${retagOutWhy}: a re-tag run by hand is its runner, as the retag pass row says`;
      // Re-embed's hold is said with its remedy below, where it is set aside or down (review pass 1).
      const detail = `${heartbeatState(h, set ? { leave: ["reembed"] } : {})}${refusedBy ? `, refused at a pass's start (${refusedBy})` : ""}; ${sleepWords}; ${down ? `when it runs, ${wakes}` : wakes}${budgetDetail}${heldDetail}${setDetail}${unfitDetail}${retagDetail}`;
      const fixes: string[] = [];
      // An ended row's set-down is mended first: the restart below starts it (review pass 2: the order read restart, then mend).
      // Not under a model name that keeps re-embed out once started again: nothing would set it down (review pass 3).
      if (down && set && set.kind !== "model-switch" && setFix !== null && !unfitName) fixes.push(setFix);
      // Followers running here keep a scheduler down: it refuses beside
      // them, so "start it again" alone would only refuse again (review pass 3).
      const followers = w.heartbeats.filter((b) => (b.worker === "extract" || b.worker === "consolidate") && !b.stale && !b.ended);
      // A re-embed follower run by hand keeps it down too: its fix is to stop that run (review pass 3).
      // Only beside a scheduler that runs re-embed — its row carries the key: v1.9.0's
      // does not refuse beside one, which may be the only worker (review pass 7) —
      // or one kept out of it by its model name, which still refuses beside one (SMD-3486 review pass 1).
      // And a re-tag follower run by hand, beside a scheduler that takes re-tag — a running row's key, a stopped one's
      // start under this configuration (sleepTakesRetag; SMD-2298 PR 4b-3, review pass 3: one refused it, and this read
      // "ended on a failure: start it again", which refuses again).
      const handFollowers = [
        ...(h.reembedJob !== undefined || unfitName ? handFollowersOf(w.heartbeats, "reembed") : []),
        ...(sleepTakesRetag(h) ? handFollowersOf(w.heartbeats, "retag") : []),
      ];
      const retagHands = handFollowers.filter((b) => b.worker === "retag").length;
      const retagHandsNow = retagLaterTaken ? handFollowersOf(w.heartbeats, "retag") : [];
      // One in the singular, as before; more in the plural (review pass 5).
      const handMany = handFollowers.length > 1;
      const handKind = retagHands === 0 ? "re-embed" : retagHands === handFollowers.length ? "re-tag" : "re-embed and re-tag";
      const handScript = retagHands === 0 ? "reembed.ts" : retagHands === handFollowers.length ? "retag.ts" : "reembed.ts and retag.ts";
      const handFix = handMany
        ? `${handKind.charAt(0).toUpperCase()}${handKind.slice(1)} followers run by hand run here (${handFollowers.map((b) => b.job ?? b.key).join(", ")}), and the scheduler will not run beside them: stop those ${handScript} --follow runs (Ctrl-C, or their containers) — each row ends as its run stops`
        : `A ${handKind} follower run by hand runs here (${handFollowers.map((b) => b.job ?? b.key).join(", ")}), and the scheduler will not run beside it: stop that ${handScript} --follow (Ctrl-C, or its container) — its row ends as it stops`;
      // The subject sweep's hold but a statement's, which stmtHeld says: the alarm's trip (judge), another pool
      // named (key), or set down for a period by its kind (SMD-3306 PR 6b-2) — each with a fix of its own below,
      // which says why it failed a period.
      const subjectsHold = h.holds?.find((x) => x.pass === "subjects" && x.why !== "statement");
      const subjectsJudgeHeld = subjectsHold?.why === "judge";
      const subjectsDown = subjectsHold !== undefined && subjectsHold.why !== "judge" && subjectsHold.why !== "key" ? subjectsHold.why : null;
      // Re-tag's hold, by the sweep's rule (SMD-2298 PR 4b-4): held for another key recorded, or set down for a period.
      const retagHold = h.holds?.find((x) => x.pass === "retag" && x.why !== "statement");
      const retagDown = retagHold !== undefined && retagHold.why !== "key" ? retagHold.why : null;
      // Whether re-tag is the scheduler's: a running row's own word, a stopped one's start. Its key: a running
      // scheduler's own, its row's word; a stopped one's start under this configuration (review pass 1: the api's
      // key, which a recreate of api alone moves).
      const retagLater = sleepTakesRetag(h);
      const oursKey = (!down && h.retagJob) || retagKey(metaModel, retagVersion);
      const named = recorded.retag_key || null;
      // Re-tag's hold by the record, as its fix below reads it (review pass 3: the sweep's tail read the row's holds
      // alone, and said the other passes run on beside "the scheduler holds re-tag").
      const retagHeldByRecord = retagLater && named !== null && named !== oursKey;
      // Another pass held beside the sweep, a start refusal the scheduler retries among them: not running on
      // meanwhile. Beside re-tag likewise — the sweep's tail counting re-tag's holds and re-tag's the sweep's (review
      // pass 1: excluded from both, the sweep's fix said the other passes ran on while re-tag was held) — and beside
      // both, the generic failure line's.
      const othersHeld = (h.holds?.some((x) => x.pass !== "subjects") ?? false) || retagHeldByRecord;
      const othersHeldRetag = h.holds?.some((x) => x.pass !== "retag") ?? false;
      const othersHeldLater = h.holds?.some((x) => x.pass !== "subjects" && x.pass !== "retag") ?? false;
      // Whether a line here said a failed pass's cause, so the judge hold's fix names another pass's failure
      // where none did (SMD-3306 PR 6b-1's review pass 6, cold read: a pass waiting on its provider took the
      // line, and the failure went unsaid): the generic cause's line or a statement hold's; nor where a line
      // ends in that sentence already, re-embed's (review pass 7, cold read: said twice).
      let causeSaid = false;
      // Not before a refusal of its own: the follower came after, and the cause is still to mend (review pass 4
      // of PR 4b-1).
      if (down && handFollowers.length && !followers.length && !refusedBy) {
        fixes.push(`${handFix} — then start the scheduler again — ${restartCommand("sleep", null)}.`);
      } else if (down && followers.length) {
        // Beside the workers' followers, named too: their fix alone would leave the scheduler refusing (review pass 4).
        if (handFollowers.length) fixes.push(`${handFix}.`);
        fixes.push(`Followers run here outside the scheduler (${followers.map((b) => b.job ?? b.worker).join(", ")}), and it will not run beside them — the coordinator never runs both, so they are a stack's from before SMD-3476 (podman compose -f deploy/compose.yaml up -d --remove-orphans, with the -f files and -p the stack was started with, removes its extract and consolidate) or run by hand (Ctrl-C). For sleep, stop them, delete their rows (DELETE FROM ob1_config WHERE key IN (${followers.map((b) => `'${b.key}'`).join(", ")})), then start it — ${restartCommand("sleep", null)}. For workers, name workers and not sleep in deploy/.env's OB1_PASSES, recreate the coordinator (up -d coordinator) and retire this row: DELETE FROM ob1_config WHERE key = '${h.key}'.`);
      } else if (h.restart) {
        fixes.push(heldFix(h, "sleep") as string);
      } else if (refusedBy) {
        // "Start it again" would only refuse again: the cause comes first (SMD-2752).
        // A hand follower stopped first, before the refusal's "then start it" (review pass 4: the order read start, then stop).
        if (handFollowers.length) fixes.push(`${handFix}, before the scheduler starts.`);
        fixes.push(`sleep ended ${ago(h.ageS)} ago on a pass's start refusal (${refusedBy}): ${startRefusalRemedy(refusedBy)} — its log names the pass and the cause. Then start it — ${restartCommand("sleep", null)}${refusedBy === "lookup" ? "" : "; started before that, it refuses again"}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${h.key}'.`);
      } else if (down) {
        // Its last sleep stopped on a statement past its timeout: started as it was, it stops there again (review pass 1).
        const again = stmt && !stmtFixed ? ` Its last sleep stopped when a pass's statement passed ${stmtWhat}: ${stmtHow} first, or it stops there again.`
          : stmtHeld.length ? ` It held ${stmtHeld.join(" and ")} when a statement passed its statement_timeout${heldTimeout ? ` (${heldTimeout})` : ""}: ${heldHow} first, or the same statement holds ${stmtHeld.length > 1 ? "them" : "it"} again.` : "";
        fixes.push(`sleep ${h.ended ? `${h.outcome === "failed" ? "ended on a failure" : "stopped"} ${ago(h.ageS)} ago${h.outcome === "failed" ? " — its log says why" : ""}` : `has not stamped for ${ago(h.ageS)}`}: start it again — ${restartCommand("sleep", null)}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${h.key}'.${again}`);
      } else if (waitingFor || waitingMid) {
        const cap = (t: string) => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
        // Re-embed's provider is the embedding endpoint (SMD-2679 PR 4b).
        // Re-embed's wait ends at the scheduler's next poll, set down for the period (review pass 1) — but one
        // mid-pass on an outage that made a thought a suspect is left running, within a bound a wait and a cap a
        // period, which the row carries (`reembedWait`, SMD-4254).
        // In seconds and the time left, not ago()'s minutes, which read 210 s as "4 min" (review pass 2); the
        // cap counts the period's isolation, the retries between the waits included, `earlierS` its part before
        // this wait; and once the period has isolated before, the log line that names a crashing thought.
        const leftWords = (w: ReembedThoughtWait) => {
          const waited = Math.max(0, Math.round(secondsSince(h, w.since)));
          const remains = Math.max(0, Math.min(w.boundS - waited, w.periodS - w.earlierS - waited));
          // The back-off its limit begins, which the row carries (review pass 3): none once a suspect of this
          // isolation was recorded failed alone; a try after an earlier back-off said so. The log hint only
          // while no suspect is failed: once one is, the crashing thought is found (review pass 4).
          return `re-embed is left waiting: an outage made the thought in hand a suspect — a thought's embedding may have crashed the provider — so the scheduler waits it out and, once it answers, retries the suspects one at a time; it sets re-embed down for the period, extraction going on, in ${remains} s and a poll at most — ${w.boundS} s from this wait's start (${waited} s ago), or ${w.periodS} s of isolation this period, its waits and the retries between them (${w.earlierS} s before this wait) — `
            + (w.backoffS > 0 ? `and then backs off ${w.backoffS} s, a period that meets such an outage meanwhile setting it down at once, its suspects moved behind the pool${h.reembedBackoff ? " (a try: an earlier back-off has run out)" : ""}` : "and does not back off: a suspect was recorded failed alone in this isolation")
            + (w.earlierS > 0 && w.backoffS > 0 ? `; a thought that crashes the provider at each retry is named in the scheduler's log: the same thought id "goes back to the pool unrecorded" at each outage` : "");
        };
        const reembedWords = (mid: boolean) => mid && h.reembedWait
          ? leftWords(h.reembedWait)
          : "re-embed is set down for the period at the scheduler's next poll, extraction going on, and the next period with work tries it again";
        const waitTail = (passes: readonly string[], one: string, many: string, after: string, mid = false) => {
          const others = passes.filter((p) => p !== "reembed").length;
          return [others ? (others > 1 ? many : one) : null,
            passes.includes("reembed") ? reembedWords(mid) : null]
            .filter((t) => t !== null).join("; ") + after;
        };
        if (waitingFor) fixes.push(`${cap(providerWaitWords(waitingFor))}: the provider does not answer ${waitingFor.every((p) => p === "reembed") ? "an embedding call" : "a one-token call"} — check it, and ${providerRows(waitingFor)}; ${waitTail(waitingFor, "the pass begins on its own once it answers", "the passes begin on their own once it answers", ".")}`);
        // Mid-pass, the cause is known where "its log says which" was all it had (SMD-2905).
        if (waitingMid) fixes.push(`${cap(providerWaitWords(waitingMid, true))}: the provider stopped answering — check it, and ${providerRows(waitingMid)}; ${waitTail(waitingMid, "the pass goes on by itself once it answers", "the passes go on by themselves once it answers", waitingMid.some((p) => p !== "reembed") ? ", the thoughts in hand back in the pool meanwhile." : ".", true)}`);
      } else if (stmt && !stmtFixed) {
        // Its cause is known where "its log says which" was all it had
        // (SMD-2679); and once the setting passes the bound it stopped
        // at, the next sleep tells (review passes 1 and 2).
        fixes.push(`Its last sleep stopped when a pass's statement passed ${stmtWhat}: its log names the pass and Postgres's words. A scan the brain has outgrown needs longer — ${stmtHow} in deploy/.env (--statement-timeout from a checkout), then ${restartCommand("sleep", null)}; until then each sleep tries again and stops there.`);
      } else if (h.outcome === "failed" && !stmtHeld.length && (setFix === null || set?.kind === "outage") && ((subjectsHold === undefined && retagHold === undefined) || othersHeldLater)) {
        // Not where the subject sweep's judge hold says why: its alarm ends its run failed, and neither cause
        // here is its (SMD-3306 PR 6b-1's review pass 4, the consumer's prototype: the hold's fix came after
        // them); but beside another pass's hold, a start refusal this line names, and the hold's fix names
        // another pass's failure else (review pass 5, cold read and the consumer's prototype: the hold outlasts
        // its sleep, so a later sleep's failure was another pass's, left unsaid, and beside extraction held the
        // hold's fix said the other passes ran on). Its key hold and its set-down alike (PR 6b-2).
        fixes.push("Its last pass failed — a pass refused at its start, which it retries on its own, or the provider kept failing after a worker's pauses: its log says which (SMD-1794).");
        causeSaid = true;
      }
      // A held claim pass's fix stands beside any other: a provider wait's said above does not mend it (review pass 2 of PR 1c-4b).
      // It says the failed pass's cause, and beside the subject sweep's judge hold not that the other passes
      // run on, the hold's fix saying the sweep is held (SMD-3306 PR 6b-1's review pass 7, cold read and claims
      // audit).
      if (!down && stmtHeld.length) {
        fixes.push(`${stmtHeld.join(" and ")} held until a restart: a statement passed its statement_timeout${heldTimeout ? ` (${heldTimeout})` : ""}, which its log names — a scan the brain has outgrown, most likely. ${heldHow} in deploy/.env (--statement-timeout from a checkout), then recreate the coordinator — ${restartCommand("sleep", null)}${subjectsHold ? "." : "; the other passes run on meanwhile."}`);
        causeSaid = true;
      }
      if (setFix !== null && !(down && set && set.kind !== "model-switch")) fixes.push(setFix);
      // Running, it refuses beside a hand re-embed follower at its next
      // poll and ends, every pass with it (review pass 1: all three rows
      // passed until then; pass 2: a poll, awake or asleep, not a sleep).
      if (!down && handFollowers.length) fixes.push(`${handFix}: at its next poll, idle or working, the scheduler refuses beside ${handMany ? "them" : "it"} and ends, every pass with it.`);
      // The subject sweep held by the garbage-judge alarm, by the scheduler's word (SMD-3306 PR 6b-1): a trip
      // holds its runs of the judge model the trip named until a hand run checks it (db/subject-sweep.ts's
      // judgeHeld). The hold is the window's, not the process's: an ended row's last word stands for it until
      // that run, which runs in the stack, the coordinator's one-off, with the stack's settings, network and
      // version (review pass 2, walkthrough: from a checkout it met the egress gate's default deny before it
      // lifted anything, its chat endpoint not the stack's, its pool key the checkout's version's), once the
      // coordinator is recreated after a change to deploy/.env, which `compose run` reads afresh where the
      // running coordinator keeps what it was made with (review pass 3, walkthrough: run before the recreate, the
      // lift took another model, or another pool, or the scheduler went on calling the endpoint that tripped it).
      // A sweep hold's fix ends so: the other passes running on, where they do, and another pass's failure named
      // where no line said a failed pass's cause (SMD-3306 PR 6b-1's review passes 5 to 7).
      const subjectsTail = (held = othersHeld): string => `${down || held || waitingFor || waitingMid ? "" : " The other passes run on meanwhile."}${causeSaid || (otherPass !== "" && fixes.some((x) => x.endsWith(otherPass))) ? "" : otherPass}`;
      if (subjectsJudgeHeld) {
        fixes.push(`The subject sweep is held: the garbage-judge alarm tripped on the judge model's answers, and holds the scheduler's runs of that model until it is checked. Check OB1_JUDGE_MODEL, the chat endpoint and OB1_SUBJECT_REASONING; a change to them in deploy/.env reaches the scheduler once the coordinator is recreated (up -d coordinator), so recreate it first — a new OB1_JUDGE_MODEL needs no lift, a trip holding the models it named alone, and a new OB1_SUBJECT_REASONING names another pool, whose switch is the key's. Once the model is right, a hand run lifts the hold, run in the stack as the recreated coordinator runs, its settings, network and version — podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects --judge-checked --limit 1, with the -f files and -p the stack was started with (docker compose alike) — or with the larger --limit the sweep's held line offers when answers naming nothing tripped it alone.${subjectsTail()}`);
      }
      // The subject sweep held for another pool named, by the scheduler's word (SMD-3306 PR 6b-2, the
      // maintainer's choice): it names a pool when none is and never switches one, which is a hand run's, in the
      // stack as the judge hold's lift is. The pools are its log's: the row carries neither.
      if (subjectsHold?.why === "key") {
        fixes.push(`The subject sweep is held: ob1_config names a subject pool that is neither of the scheduler's — the judge model's or the rules' — after a rule's, the question's or OB1_SUBJECT_REASONING's change since it was named, and the scheduler names a pool only when none is, never switching one; its log names the pools. Switch it by hand in the stack as the coordinator runs, recreated first after a change to deploy/.env (up -d coordinator) — podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects --switch-key --limit 1, with the -f files and -p the stack was started with (docker compose alike) — to the judge model's pool, the scheduler's runs taking the rest: it pools again every thought whose subject is not current under it, those keyed by no rule among them, and, with the reasoning on, those found with it off, which the same command with --dry-run in place of --limit 1 counts first; or to the rules' pool (--subjects rules --switch-key --limit 1), which the scheduler follows asking no model, for a judge model not yet measured on the question; or, where OB1_SUBJECT_REASONING alone tells them apart, set it back in deploy/.env and recreate the coordinator.${subjectsTail()}`);
      }
      // Set down for a period, by its word (SMD-3306 PR 6b-2): re-armed at each, as re-embed's set-down is; a
      // setting mended in deploy/.env reaches it once the coordinator is recreated (review pass 1, walkthrough).
      if (subjectsDown !== null) {
        fixes.push(`The subject sweep was set down for ${h.running && !down ? "this" : "its last"} period (${subjectsDown}) — ${subjectsDownRemedy(subjectsDown)}; ${down ? "mend that before the scheduler starts again, a setting in deploy/.env reaching it once the coordinator is recreated (up -d coordinator), or its next period sets the sweep down again" : "a setting mended in deploy/.env reaches the scheduler once the coordinator is recreated (up -d coordinator), and the next period with work tries the sweep again"}.${subjectsTail()}`);
      }
      // Re-tag held for another key recorded (SMD-2298 PR 4b-4): the scheduler records the key when none is and never
      // switches one; the ways out are its log's, defined once (db/pass-keys.mjs's retagHoldWays). Not on a stopped row
      // whose start runs no re-tag — OB1_SLEEP_RETAG=off, an unfit model name — which the detail says, as re-embed's
      // set-down is left out under such a name (review pass 1: a whole-corpus switch was offered for a scheduler that
      // would run none). Held by the record, as the scheduler reads it — a stopped row's start whatever its last word,
      // a running one's next read — and a hold its row still carries past a record put right, lifted (review pass 2,
      // walkthrough: a start after a hand --switch-key elsewhere held, said nowhere).
      const oursModel = parseRetagKey(oursKey)?.model ?? metaModel;
      if (retagHeldByRecord) {
        const lead = retagHold?.why === "key" ? "Re-tag is held" : down ? "Once started, the scheduler holds re-tag (key)" : "The scheduler holds re-tag (key) at its next read of the key — its next idle poll, or at once where re-tag runs";
        fixes.push(`${lead}: ob1_config.retag_key records ${named}, and ${down ? "this configuration" : "the scheduler"} tags under ${oursKey} — the scheduler records the key when none is, and never switches one. ${retagHoldWays(named, oursModel, retagVersion, shellWord)}${subjectsTail(othersHeldRetag)}`);
      } else if (retagLater && retagHold?.why === "key") {
        // In a period re-tag is held, the key is read again at the next idle poll (review pass 2: "its next poll").
        fixes.push(`Re-tag is held (key) by the row's last word, but ob1_config.retag_key ${named === null ? "records no key now" : `records ${oursKey}, ${down ? "this configuration's" : "the scheduler's"}`}: the scheduler lifts the hold ${down ? "at its next poll once it is started again" : h.running ? "at its next idle poll, once this period ends" : "at its next poll"}, and re-tags in the next period with work.${subjectsTail(othersHeldRetag)}`);
      }
      // Set down for a period, by its word (PR 4b-4), as the sweep's is: re-armed at each.
      if (retagDown !== null && retagLater) {
        fixes.push(`Re-tag was set down for ${h.running && !down ? "this" : "its last"} period (${retagDown}) — ${retagDownRemedy(retagDown)}; ${down ? "mend that before the scheduler starts again, a setting in deploy/.env reaching it once the coordinator is recreated (up -d coordinator), or its next period sets re-tag down again" : "a setting mended in deploy/.env reaches the scheduler once the coordinator is recreated (up -d coordinator), and the next period with work tries re-tag again"}.${subjectsTail(othersHeldRetag)}`);
      }
      if (stuck.length) {
        const one = stuck.length === 1;
        // Every window kept, the stops land past the last: the decider's call or the write (review pass 1).
        // Each its own reason: every window kept puts the stops past the last (review pass 2).
        const why = (t: (typeof stuck)[number]) => (t.windows !== null && t.kept === t.windows ? "its windows all kept, the stops landing past the last — in the decider's call or the write" : "a window of it outlasting the runs between pauses, or the minute a paused period gives a call in hand");
        // The remedy as an operator runs it (review pass 4): stopped in
        // a period, the scheduler finishes the window in hand first, up
        // to its 120 s grace, and may leave the lease; and a checkout
        // reaches the stack's Postgres only through host-ports.
        // A lease the stopped scheduler left comes back as the claim workers
        // say (SMD-5782, db/lease.ts's leaseRelease): the release_stale_leases
        // tool under extraction's key — the one the scheduler extracts under,
        // db/sleep.ts's — include_live before the lease lapses, and the SQL
        // call for a database connection alone.
        const it = one ? "it" : "them";
        fixes.push(`${one ? `${stuck[0].id}: ${SLEEP_STALLED_JOIN} or more long hard stops in a row have taken it` : `${stuck.length} thoughts: ${SLEEP_STALLED_JOIN} or more long hard stops in a row have taken each`} with no window gained — ${one ? why(stuck[0]) : stuck.map((t) => `${t.id}, ${why(t)}`).join("; ")}. Consolidation joins past ${it} once extraction holds nothing else, a newer thought judged meanwhile missing its pair with ${one ? "it" : "one"}, and the first run between pauses long enough finishes ${it}${b && b.minutes ? ` — a sleep stops at its clock (${b.minutes} min), so raise OB1_SLEEP_BUDGET, or 0 for none, for a window longer than that` : ""}. Sooner, finish ${it} by hand: stop the scheduler, which returns its passes' leases (podman compose -f deploy/compose.yaml stop coordinator, with the -f files and -p the stack was started with, which stops its other passes too — stopped in a period, paused or not, it finishes the window in hand first, up to its 120 s grace); run extraction from a checkout that reaches the database — deploy/compose.host-ports.yaml publishes it — as (cd db && bun extract-entities.ts --url <the database's URL>), which no live call pauses and whose --status lists ${it} (db/README.md, "Long thoughts resume"), a lease still held returning within its --ttl, and a dead holder's rows sooner: ${leaseRelease(extractionKey(metaModel))}; then start it again: ${restartCommand("sleep", null)}.`);
      }
      if (retagLaterTaken && retagHandsNow.length) {
        fixes.push(`A re-tag follower run by hand runs here (${retagHandsNow.map((b) => b.job ?? b.key).join(", ")}): once the coordinator is recreated under this configuration, the scheduler takes re-tag and will not run beside ${retagHandsNow.length > 1 ? "them" : "it"} — stop that retag.ts --follow (Ctrl-C, or its container) before the recreate, and the scheduler re-tags from then.`);
      }
      if (retagBadWord !== null) {
        fixes.unshift(`OB1_SLEEP_RETAG is ${retagBadWord} in this configuration, neither on nor off: the coordinator hands it to sleep.ts as --retag, which refuses it (2) at its start and runs no pass at all — set it to on or off in deploy/.env, or remove it, ${down ? "before the scheduler starts again" : "before the coordinator is next recreated"}.`);
      }
      add("sleep", fixes.length ? "warn" : "ok", detail, fixes.length ? fixes.join(" ") : undefined);
    }
  }

  // The status surface (SMD-3476 PR 3, docs/brain-coordinator.md row 13):
  // each task in one word, by brain-info.ts's taskStates — what
  // task_status answers and brain_info carries, so the three agree. The
  // workers and sleep rows above say what to do for a pass; this row
  // adds the coordinator's own word — a pass it started that has
  // written no heartbeat (missing), a coordinator gone quiet.
  {
    const w = facts.workers;
    if (w === null) {
      add("tasks", "skip", "the heartbeat rows were not read — the workers row says why.");
    } else {
      const { tasks, ignored } = taskStates(w);
      const tail = ignored ? `; ${ignored} heartbeat row(s) not of the shape, ignored` : "";
      if (tasks.length === 0) {
        add("tasks", "skip", `no task has stamped a heartbeat on this brain${tail}.`);
      } else {
        const detail = tasks.map((t) => `${t.job ?? t.task} ${t.state}`).join(", ") + tail;
        // The import runner stopped is its profile's stop, an operator's (compose stop, or an up without
        // --profile orchestration): said, not warned on. One that died, or lost the database, goes stale (review pass 1).
        const wrong = tasks.filter((t) => !(TASK_OK as readonly string[]).includes(t.state) && !(t.task === "orchestration-runner" && t.state === "stopped"));
        const fixes = wrong.map((t) => {
          const name = t.job ?? t.task;
          // As the workers row's: a coordinator or runner taken away on purpose leaves a row only its retirement clears (review pass 1).
          const retire = `Retired on purpose: DELETE FROM ob1_config WHERE key = '${t.key}'.`;
          if (t.task === "coordinator") {
            return t.state === "stale"
              ? `The coordinator has not stamped for ${ago(t.ageS ?? 0)}: it stopped, or cannot reach the database — start it again: ${COORDINATOR_UP}. ${retire}`
              : `The coordinator stopped: start it again — ${COORDINATOR_UP}. ${retire}`;
          }
          // The import runner is the orchestration profile's own service, which no coordinator runs (SMD-3476 PR 3b).
          if (t.task === "orchestration-runner") {
            return `The import runner has not stamped for ${ago(t.ageS ?? 0)}: it stopped without ending its row, or cannot reach the database — start it again: ${RUNNER_UP}. ${retire}`;
          }
          if (t.state === "missing") return `${name}: ${t.words} — the coordinator's log says why (compose logs coordinator).`;
          return `${name}: ${t.words} — the ${t.task === "sleep" ? "sleep" : "workers"} row says what to do.`;
        });
        add("tasks", wrong.length ? "warn" : "ok", detail, wrong.length ? fixes.join(" ") : undefined);
      }
    }
  }

  // The api's way to the host's slot broker (SMD-3379 PR 3b-2): with OB1_SLOT_RELAY_KEY, its model calls ask the
  // broker through the coordinator, whose row says whether it listens for them and whether the broker answers.
  // Read at the api's start, when its own socket is not yet open: the row's count of api sockets is not judged.
  {
    const key = env.OB1_SLOT_RELAY_KEY?.trim();
    const keyProblem = key ? relayKeyProblem(key) : null;
    const w = facts.workers;
    const c = w?.coordinator;
    const r = c?.relay;
    const guide = `deploy/README.md, "The slot broker for the brains on one host"`;
    if (!key) {
      add("slot relay", "skip", r
        ? `off for the api: OB1_SLOT_RELAY_KEY is unset, so its model calls keep its own shares (OB1_BACKGROUND_SLOTS), while the coordinator asks the host's broker for its passes' — set the key in deploy/.env and recreate the api and the coordinator for the api's to join (${guide})`
        : "off: OB1_SLOT_RELAY_KEY is unset, so the api's model calls keep its own shares (OB1_BACKGROUND_SLOTS)");
    } else if (keyProblem !== null) {
      add("slot relay", "warn", `${keyProblem}, so the coordinator does not listen for the api, whose calls keep its own shares`, `Mint a key (openssl rand -hex 32), set it as OB1_SLOT_RELAY_KEY in deploy/.env, and recreate the api and the coordinator (up -d api coordinator).`);
    } else if (w === null) {
      add("slot relay", "skip", "the heartbeat rows were not read — the workers row says why; the coordinator's row says whether it listens for the api.");
    } else if (c === undefined || c.stale || c.ended) {
      add("slot relay", "warn", `OB1_SLOT_RELAY_KEY is set, and ${c === undefined ? "no coordinator has stamped a row on this brain" : c.ended ? "the coordinator stopped" : `the coordinator has not stamped for ${ago(c.ageS)}`} — the api's model calls take its own shares until one listens`, `Start it: ${COORDINATOR_UP}. It listens for the api once OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY name the host's broker beside the key.`);
    } else if (r === undefined || r.sockets === undefined) {
      add("slot relay", "warn", `OB1_SLOT_RELAY_KEY is set, but the coordinator does not listen for the api — ${r === undefined ? "it names no broker (OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY), or" : "it relays its passes' calls alone:"} it was made before the key was set, or its port was taken — so the api's model calls keep its own shares`, `Set OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY beside OB1_SLOT_RELAY_KEY in deploy/.env (${guide}), then recreate the coordinator: ${COORDINATOR_UP}. Its log says why it does not listen (compose logs coordinator, the lines beginning "coordinator:").`);
    } else if (r.broker === "down") {
      add("slot relay", "warn", `the coordinator listens for the api, but the host's broker has not answered it for ${ago(r.for_s + c.ageS)} by its last stamp — the api's and the passes' model calls take their own shares meanwhile, each counted at the broker once it is back`, `The coordinator's "slot relay:" lines say why (compose logs coordinator): a refused key (OB1_SLOT_BROKER_KEY against the registry's hash), or the broker down (bun --no-env-file deploy/federated/federated.ts check, then up).`);
    } else {
      // The coordinator's row alone: a key the coordinator holds otherwise (one of the two recreated) is the api's log's to say (review pass 1).
      add("slot relay", "ok", `the coordinator listens for the api, and its broker has answered for ${ago(r.for_s + c.ageS)} by its last stamp — the api's log says once it is through ("background slots: this process asks the host's slot broker") or refused (401, the two keys differing: recreate both)`);
    }
  }
}
