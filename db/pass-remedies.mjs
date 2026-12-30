/**
 * pass-remedies.mjs — what an operator is told to run when a long-running
 * pass stops: the command that starts a worker again, and what mends the
 * start refusal that ended one.
 *
 * Preflight's workers and sleep rows print them, and the sleep scheduler
 * prints the remedy for a start refusal.
 * Moved out of config.mjs (SMD-4745), which imports none of it back.
 * pass-remedies.mjs imports three of pass-keys.mjs's names, to read a job's key.
 * The server's image (server-portable/Dockerfile) copies it, for preflight and
 * the sleep scheduler.
 */
import { DECIDE_KEY_TAIL_SQL, poolModelFor, REEMBED_KEY_PREFIX } from "./pass-keys.mjs";

/**
 * The coordinator recreated with `pass` named, as restartCommand gives it: the
 * parenthesis left open for what follows. Recreated, not `up -d` alone, which
 * leaves a running coordinator — and its passes — as they are; with no deps,
 * as the follower's own restart was, so the migrator is not run again.
 */
function coordinatorUp(pass) {
  return `podman compose -f deploy/compose.yaml up -d --no-deps --force-recreate coordinator, with ${pass} in deploy/.env's OB1_PASSES and the -f files and -p the stack was started with (docker compose alike`;
}

/**
 * The command that starts a long-running worker again, as preflight's workers
 * row names it when the worker's heartbeat goes stale (SMD-2261,
 * db/pass-stamp.ts). Built from the worker and its job alone — a heartbeat
 * key's bounded alphabet — never from a command line, which can carry a URL
 * with its password. In a stack the coordinator runs board-sync, the claim
 * workers and the sleep scheduler, the passes deploy/.env's OB1_PASSES names
 * (db/coordinator.ts, SMD-3476), and a recreate starts each again, whether
 * it ran or not; a checkout's command follows for a follower run by hand,
 * the one that can carry a custom --job. Consolidation takes no --job: its
 * key follows the judge model or, in decide mode, the decider and its
 * writer, so the job is named in a sentence after the command. Every command
 * here pastes as it is: it ends at a comma, a semicolon or a full stop, or at
 * the text's end, and holds no note in parentheses, which bash refuses
 * (SMD-4584; test-preflight's [1m] runs each through bash -n).
 */
export function restartCommand(worker, job) {
  if (worker === "sleep") return `${coordinatorUp("sleep")}; its settings are OB1_SLEEP_CAPTURE, OB1_SLEEP_ABORT_AFTER, OB1_SLEEP_REEMBED_SHARE, OB1_SLEEP_MAX_WAIT, OB1_SLEEP_RESCAN, OB1_SLEEP_POLL, OB1_SLEEP_WORKERS, OB1_SLEEP_STATEMENT_TIMEOUT, OB1_SLEEP_WORK_MEM and OB1_SLEEP_MAINTENANCE_WORK_MEM there); from a checkout, cd db && bun sleep.ts --url $DATABASE_URL --follow, with each as its flag`;
  // The parenthesis closed before the checkout's commands, as the others close it: closed after the last, it ended that
  // command, and bash refused the paste (SMD-4584).
  if (worker === "board-sync") return `${coordinatorUp("board-sync")}); from a checkout, cd db && OB1_PASSES=board-sync bun coordinator.ts, or one pass: bun sync-linear.ts --url $DATABASE_URL`;
  // Named beside sleep, workers is left out (planPasses): the advice says so.
  const service = `${coordinatorUp("workers and not sleep")}); from a checkout, `;
  // No compose service runs a re-embed follower: the sleep scheduler does (SMD-2679 PR 4b).
  // The model's own key is what a follower without --job takes, and pinning it
  // would be refused once the model is switched (review pass 1); a backfill
  // key is given as it was, unless it has no reembed: prefix: reembed.ts refuses
  // that one (SMD-1311), so the follower starts under the model's own key.
  if (worker === "reembed") return `cd db && bun reembed.ts --url $DATABASE_URL --follow${job && job.startsWith(REEMBED_KEY_PREFIX) && poolModelFor(job) === null ? ` --job ${job}` : ""}`;
  // No compose service runs a re-tag follower (SMD-2298 PR 4a-2): its key follows OB1_METADATA_MODEL and the prompt
  // version, so the job is named in a sentence after the command, never pinned (a writing run under another recipe is
  // refused). In parentheses after it, the note was pasted with it, and bash refused it (SMD-4584); so was extract's.
  if (worker === "retag") return `cd db && bun retag.ts --url $DATABASE_URL --follow${job ? `. Its job, ${job}, follows OB1_METADATA_MODEL and the prompt version` : ""}`;
  if (worker === "extract") return `${service}cd db && bun extract-entities.ts --url $DATABASE_URL --follow${job ? ` --job ${job}. Drop --job when OB1_METADATA_MODEL or the prompt version has changed since` : ""}`;
  // A decide-mode job names a decider and a writer: started without OB1_CONSOLIDATE_DECIDER the follower runs judge
  // mode, under another key (SMD-4446 PR 2b-2, review pass 5: the words gave the judge's knobs for every job).
  const follows = job && new RegExp(DECIDE_KEY_TAIL_SQL).test(job)
    ? "follows OB1_CONSOLIDATE_DECIDER and its writer, OB1_JUDGE_MODEL, else OB1_METADATA_MODEL: without the decider's knob it runs judge mode, under another key"
    : "follows OB1_JUDGE_MODEL, else OB1_METADATA_MODEL";
  return `${service}cd db && bun consolidate.ts --url $DATABASE_URL --follow${job ? `. Its job, ${job}, ${follows}` : ""}`;
}

/**
 * What mends the start refusal that ended the sleep scheduler, or that
 * db/supervise.ts's guard holds a coordinator's pass on (SMD-3214), by its kind
 * (db/worker-bootstrap.ts's StartRefusal), "" for one not of the list. The
 * scheduler's own line adds it where a pass's words mislead — the key's name
 * a --switch-key sleep.ts does not take, a revoked key's no way back — and
 * preflight's `sleep` row gives it for every kind, where "start it again"
 * would only refuse again (SMD-2752). `worker`, the follower's, where a
 * kind's remedy is another for it: a re-embed follower's model and provider
 * are the embedding endpoint's (SMD-2679), and a re-tag follower's key and
 * model are retag.ts's to switch (SMD-2298).
 */
export function startRefusalRemedy(kind, worker) {
  if (worker === "reembed" && kind === "model") return "pull the embedding model its log names (OB1_EMBEDDING_MODEL), or set OB1_EMBEDDING_MODEL to one the provider serves — the model ob1_config records, since a follower never switches it";
  // A re-tag follower's key and model are OB1_METADATA_MODEL's and the tree's tag prompt version, retag.ts's to switch:
  // not the extraction key's words, which the switch below gave it (SMD-2298 PR 4a-2 review pass 1).
  if (worker === "retag" && kind === "key") return "the re-tag key is retag.ts's to switch: cd db && bun retag.ts --url $DATABASE_URL --switch-key records the key this server's OB1_METADATA_MODEL and tag prompt version make, and re-tags the corpus under it (a --dry-run first says how many); or, where only the model differs, set OB1_METADATA_MODEL back to the recorded key's model";
  if (worker === "retag" && kind === "model") return "pull the model its log names (OB1_METADATA_MODEL), or set OB1_METADATA_MODEL to one the provider serves — the model names the re-tag key, so another one there is the key's switch too (cd db && bun retag.ts --url $DATABASE_URL --switch-key)";
  if (worker === "reembed" && kind === "provider") return "the provider refused the embedding request: check the embedding endpoint's key and base URL (OB1_LLM_API_KEY and OB1_LLM_BASE_URL), the account's credit where it answered 402, and, where its log names a field the request sends (dimensions), OB1_EMBEDDING_DIMENSIONS or OB1_EMBEDDING_MODEL";
  switch (kind) {
    // The subject sweep's beside the extraction pass's: the sleep row carries the kind alone (SMD-3306 PR 6b-1's review
    // pass 1), its switch run in the stack (review pass 2, walkthrough: from a checkout, the egress gate's default
    // deny), after up -d coordinator for a change to deploy/.env (review pass 3, walkthrough: compose run reads
    // deploy/.env afresh, a running coordinator keeps its own).
    case "key": return "the extraction key is extract-entities.ts's to switch (bun db/extract-entities.ts --switch-key, deploy/README.md's \"Changing the model\"), or, where only the model differs and not the prompt version, set OB1_METADATA_MODEL back to the recorded key's model; a subject pool another run named is the sweep's to switch, which pools again, in the stack (podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects --switch-key --limit 1, with the -f files and -p the stack was started with, docker compose alike, after up -d coordinator for a change to deploy/.env; the scheduler's runs take the rest), or set OB1_SUBJECT_REASONING back to the named pool's in deploy/.env and recreate the coordinator (up -d coordinator) — the log names which";
    case "identity": return "an unset OB1_WORKER_KEY needs a key minted (cd server-portable && bun keygen.ts --name workers --scope capture): its line in MCP_ACCESS_KEYS, the raw key in OB1_WORKER_KEY, then recreate the coordinator (up -d coordinator); OB1_WORKER_KEY set without MCP_ACCESS_KEYS needs both, as the server has them; a revoked or unlisted worker key, or a service's (forward, run or coordinate scope), needs a new one (cd server-portable && bun keygen.ts --name <worker> --scope capture): its hash in MCP_ACCESS_KEYS, the raw key in OB1_WORKER_KEY, then recreate the coordinator (up -d coordinator)";
    case "model": return "pull the model its log names, or set OB1_JUDGE_MODEL or OB1_EXTRACT_ESCALATE_MODEL to one the provider serves — OB1_METADATA_MODEL names the extraction key, so another one there is the key's switch too (bun db/extract-entities.ts --switch-key)";
    case "provider": return "the provider refused the chat request: check the chat endpoint's key and base URL (OB1_CHAT_API_KEY and OB1_CHAT_BASE_URL, else OB1_LLM_API_KEY and OB1_LLM_BASE_URL), and the account's credit where it answered 402";
    case "tables": return "apply the migrations as the tables' owner (cd db && bun migrate.ts --url <the owner's url>); or, the subject sweep's, grant the roles its log names what it names — its own the door's and the pool's grants, and before the first pool is named each capturing role the claims' (cd db && bun migrate.ts --url <the owner's url> --grant <role> --groups …)";
    case "egress": return "the egress policy refuses every call the pass would make (OB1_EGRESS_* in deploy/.env; this preflight's egress rows say why)";
    case "lookup": return "the worker key's lookup did not name the key, and the egress policy admits that actor alone: its log says why the lookup failed (too many connections, a lock)";
    case "usage": return "a setting its log names is not one the service takes — decimal digits, in its range (the coordinator's guard, board-sync's interval or findings cap) — so set it in deploy/.env, then recreate the coordinator (up -d coordinator); or a pass refused the options the scheduler gave it, which no setting mends: report that, with the log";
    case "linear-key": return "LINEAR_API_KEY is not set: create a personal API key at https://linear.app/settings/api (read-only use), set it in deploy/.env, then recreate the coordinator (up -d coordinator)";
    case "model-switch": return "OB1_EMBEDDING_MODEL names a model other than the one ob1_config records, and a re-embed follower never switches it: set OB1_EMBEDDING_MODEL back to the recorded model, or switch by hand (OB1_EMBEDDING_MODEL=<model> bun db/reembed.ts --url … --switch-model) and start the follower configured for the new one";
    case "board": return "OB1_LINEAR_INITIATIVE (unset: \"Open Brain\") must name exactly one Linear initiative, with between 1 and 50 projects — its log says which it found; set it in deploy/.env, then recreate the coordinator (up -d coordinator)";
    default: return "";
  }
}
