// brain-info.ts — what this brain is, in one record (SMD-2041).
//
// The facts existed before this file, on three surfaces none of which answered
// at runtime: preflight read the schema version, the ledger and pgvector once,
// at container start; thought_stats counts thoughts; GET /health said `ok`.
// Never read anywhere: the commit the image was built from, Postgres's version,
// the database's size, the audit-row count, the tier, the HNSW parameters. One
// record now carries them, read by one function under two surfaces — the
// `brain_info` MCP tool (agents) and a keyed GET /health (probes, deploy/smoke.sh)
// — and preflight's `vector extension`, `migration ledger` and `schema version`
// rows read the same `readDatabaseFacts`, so the gate and the tool cannot
// disagree about what the database holds.
//
// The read's shape: ONE transaction on one connection; the catalog facts in one
// statement; each read that a role or a lock can refuse in a savepoint of its
// own; the timeouts set once, never raised above what the role already has; and
// the facts written into a progress record as they arrive, so a caller's
// deadline keeps what was read and names the rest. (A transaction per read,
// each with its own budget, added past one deadline and lost every fact at it.)
//
// No imports but three leaves that import nothing: priority-kinds.ts (142's
// finding kinds) and is-record.ts (the plain-object guard), SMD-3671 PR 2, and
// sqlstate.ts (an error's SQLSTATE), SMD-4733. The SQL client is taken
// structurally rather than from "bun", so a suite can hand it a fake.

import { FINDING_KINDS, isFindingKind, type FindingKind } from "./priority-kinds.ts";
import { isRecord } from "./is-record.ts";
import { sqlState } from "./sqlstate.ts";

/** A tagged-template SQL client — Bun's `SQL`, structurally. */
export type SqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>;

/** A transaction: statements, and a savepoint that rolls back alone when its body raises. */
export type SqlTx = SqlTag & { savepoint<T>(fn: (sp: SqlTag) => Promise<T>): Promise<T> };

/** A client that can open a transaction — Bun's `SQL`, or the pool the SQL store holds. */
export type SqlClient = SqlTag & { begin<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> };

/**
 * How long one statement may run, and wait for a lock, before it is recorded
 * as unread (review pass 1: a migration holding ACCESS EXCLUSIVE on
 * thought_audit left count(*) waiting, and a keyed /health probe got no reply).
 * Local to the read's transaction (set_config's `true`), and a ceiling: a role
 * or database already stricter keeps its own. The defaults are preflight's
 * and the tool's; the health body passes tighter ones, so its reads fit its
 * deadline (the REST core's keyed /health, rest/app.ts).
 */
export const READ_STATEMENT_TIMEOUT_MS = 5_000;
export const READ_LOCK_TIMEOUT_MS = 1_000;

/** The tables whose row counts the record carries. */
export const COUNTED_TABLES = ["thoughts", "thought_audit", "thought_chunks", "ob1_entities"] as const;
export type CountedTable = (typeof COUNTED_TABLES)[number];

/**
 * The tables the read asks after: the counted ones, the config, the ledger, where consolidation's findings stand
 * (SMD-2680), what became of those posted to the board (SMD-2682), and each setting's and queue's table since. The
 * catalog statement takes this list as one bound value, joined by commas, and asks after each name in it — whether it
 * resolves, and where it stands anywhere (SMD-4674) — so a table added here is asked after with no edit to the
 * statement. Each name is a bare, lower-case table name, which holds no comma. Exported for test-server's row that
 * holds the statement's bound list to this one, each name once.
 */
export const KNOWN_TABLES = ["ob1_config", "schema_migrations", ...COUNTED_TABLES, "supersession_proposals", "thought_facets", "board_findings_posted", "priority_weight_settings", "work_claim_cap_settings", "subject_repo_settings", "priority_findings", "settled_parts"] as const;
type KnownTable = (typeof KNOWN_TABLES)[number];

export interface HnswIndex {
  index: string;
  table: string;
  /** pgvector's build parameters; its defaults (16, 64) when the index was built WITH none. */
  m: number;
  efConstruction: number;
}

/**
 * Why a fact is missing. `refused`: the role may not read it (42501).
 * `timeout`: a statement or lock timeout fired (57014, 55P03). `deadline`: the
 * caller's deadline came first and the read never ran. `invisible`: the table
 * exists but does not resolve for this role — not on its search_path, or no
 * USAGE on its schema. `error`: anything else.
 */
export type UnreadReason = "refused" | "timeout" | "deadline" | "invisible" | "error";
export interface Unread {
  reason: UnreadReason;
  message: string;
  /**
   * The SQLSTATE of the error that failed the read, where it carried one (SMD-4446 PR 3a-3, review pass 5): `timeout`
   * folds a lock's (55P03) and a statement's (57014), and a row that answers each differently reads which it was
   * here, never in the message, whose words a server's lc_messages translates. A read that was not tried, behind a
   * lock refused to an earlier read of a table it reads, carries that lock's (55P03) and has no error of its own. A
   * read still pending when the transaction failed carries none, whatever that error carried.
   */
  sqlstate?: string;
}

/**
 * What the database says about itself. A field is null for one of two reasons,
 * told apart by `unread`: the thing is absent (no pgvector, no schema_version
 * recorded, no such table anywhere — no entry), or the read did not answer (an
 * entry naming the field, the reason and the message).
 */
export interface DatabaseFacts {
  /** `server_version`, e.g. "16.4 (Debian 16.4-1.pgdg120+2)". */
  postgres: string;
  /** The installed pgvector and the schema it lives in; null when not installed. */
  pgvector: { version: string; schema: string } | null;
  /** ob1_config.schema_version (044, SMD-1804); null when none is recorded. */
  schemaVersion: string | null;
  /** The embedding contract the brain records (006); null fields when unrecorded. */
  embedding: { model: string | null; dim: number | null };
  /**
   * The migration ledger. `present` is whether a schema_migrations exists —
   * resolved for this role or not (pg_class, not the search path) — and
   * `names` every recorded name, or null when it could not be read (`unread`
   * says why: a refusal, a timeout, or a ledger this role does not resolve).
   */
  ledger: { present: boolean; names: string[] | null };
  /** The highest three-digit prefix the ledger records; null when it records none or was not read. */
  highestMigration: number | null;
  /** Row counts; null when the read was asked for none (`stats: false`). */
  counts: Record<CountedTable, number | null> | null;
  /** pg_database_size(current_database()), in bytes; null when not read. */
  databaseBytes: number | null;
  /**
   * Thoughts with no vector (`embedding IS NULL`) — saved while the provider
   * did not answer, refused by the egress gate, or imported bare — which the
   * servers' vector mender embeds (SMD-2889). Null when not read (`stats: false`, or
   * `unread` says why).
   */
  vectorless: number | null;
  /**
   * The board-sync watermark (SMD-2261): the newest Linear `updatedAt` any
   * thought reflects — max metadata.linear_updated_at, which sync-linear.ts
   * writes — as an ISO instant in UTC. Null when no thought carries a usable one
   * (malformed and future values are passed over, see BOARD_SYNC_SQL), when
   * not read (`unread` names it) or not asked (`stats: false`). A high-water
   * mark: the newest board move the brain reflects, not proof it reflects every
   * move before it. It moves when the board does, so a quiet board leaves it old
   * on a current brain, and it says nothing of whether the sync is alive. It is
   * a thought's metadata — a write key can set it to any instant up to an hour
   * past the database's clock, and a later one counts once the clock reaches
   * it — not a fact the database keeps.
   */
  boardSync: string | null;
  /**
   * The long-running workers' heartbeats (SMD-2261, db/pass-stamp.ts): one per
   * `heartbeat:` row of ob1_config, judged against the database's clock.
   * `ignored` counts rows whose key or value is not a heartbeat's shape — named,
   * not printed. Null when ob1_config was not read (`unread` names it) or is
   * absent. A worker that never ran on this brain has no row. `coordinator` is
   * the coordinator's own row (SMD-3476 PR 3), absent while it has none.
   */
  workers: { heartbeats: WorkerHeartbeat[]; ignored: number; coordinator?: CoordinatorBeat; runner?: RunnerBeat } | null;
  /**
   * The supersession-proposal queue (029, SMD-2680): what consolidation found
   * that waits on a reviewer. `pending` and `stale` by status; the oldest
   * pending row's verdict's age in seconds, by the database's clock (null when
   * none is pending) — since it was judged, which a pass re-judging a stale
   * row restarts, not since a reviewer first could see the pair; and how many
   * pending rows pair two tickets the board does not link (see the comment
   * above PROPOSALS_SQL; its own read, `proposals.boardPairs` in `unread` when
   * it did not answer, and null without an entry before 079). Null when the
   * table is absent or not read (`unread` names it). Not a stats read:
   * preflight's proposals row reads it.
   */
  proposals: ProposalQueue | null;
  /**
   * The settled parts' queue (151, SMD-4446 PR 3a-3): the parts a decide-mode pass recorded that no reviewer has
   * decided. `pending` and `stale` by status, as stored, and the oldest pending part's age in seconds since it was
   * judged, by the database's clock (null when none is pending, or no pending part was judged at a finite time). A
   * pending part whose text has moved since it was judged counts as pending here: which parts wait for the pass, and
   * for what, is consolidate.ts --status's count and preflight's lineage row's, which compare the texts. Null when
   * the table is absent (no `unread` entry: before 151, or a table gone from a brain past it, which preflight's row
   * tells apart by the ledger, settledPartsCheck) or not read (`unread` names it). Not a stats read: preflight's
   * settled parts row reads it.
   */
  settledParts: SettledPartsQueue | null;
  /**
   * The judged relations standing (084, SMD-2680): `relation` facets with no
   * valid_until and origin judged — a work thread's edges (120, SMD-3306)
   * are not the judge's, and not counted here — by word, and how many pair
   * two tickets the board does not link, as `proposals` counts them; since
   * 102 the pairs judged distinct
   * (SMD-3117) beside them, counted apart — not a relation a reader acts
   * on, and never a board pair. Nothing waits on them, so no row warns.
   * Null when not read or not asked (`stats: false`); zero on a brain without
   * 084, which holds none.
   */
  relations: StandingRelations | null;
  /**
   * The work threads' census (SMD-3306 PR 7a-2c; threadCensus, below): the
   * threads, the thoughts in them, the edges standing and wanted, and the
   * keys whose standing edges are not the ones their thread wants — unlinked
   * (a key a thought holds: a thread the upgrade has not linked, a gap a
   * delete left, a raw write's) or orphaned (a key none holds that still carries edges).
   * Bounded and exact (the maintainer's call, 2026-11-08): the first
   * THREAD_CENSUS_BOUND standing subjects and thread edges in key order, a key
   * the bound cuts left out; `complete` false says it stopped there, and
   * db/threads.ts --status reads them all. It names no key: a phrase key is
   * the judge model's words, and the record carries none. Null before 120
   * (no entry: no thread edge stands, so every thread would read unlinked),
   * or not read (`unread` names it). Not a stats read: preflight's threads
   * row reads it.
   */
  threads: ThreadsFact | null;
  /**
   * The operator's priority weights (132, SMD-4193 PR 2), which every read
   * takes as its defaults over the built-in ones: `standing` the setting, its
   * weights, when and by which key, and `refused` what is wrong with it (every
   * priority read fails while it stands), or null when none stands and the
   * built-in weights are the defaults. Null when the table is absent (no
   * `unread` entry: before 132, the built-in weights alone) or not read
   * (`unread` names it). Not a stats read.
   */
  priorityWeights: { standing: PriorityWeightSetting | null } | null;
  /**
   * The operator's per-holder cap on live work claims (SMD-3606 PR 1b, migration 140): `cap` the effective cap,
   * `source` built-in or operator, `setAt`/`setBy` who set a standing one, and `refused` what is wrong with a stored
   * cap (every new claim fails while it stands), from work_claim_cap_setting(). Null when the table is absent (no
   * `unread` entry: before 140, the built-in 50) or not read (`unread` names it). Not a stats read.
   */
  workClaimCap: WorkClaimCapSetting | null;
  /**
   * The operator's repository for the brain's pr: and version: subject keys (SMD-3887, migration 153): `repo` the one
   * standing, or null (keys stay unscoped), who set it and when, `refused` what is wrong with a stored value (no bare
   * key can be written while it stands), from subject_repo_setting(), and `links` whether migration 155's GitHub-link
   * rule is applied. Null when the table is absent (no `unread` entry: before 153) or not read (`unread` names it).
   * Not a stats read.
   */
  subjectRepo: SubjectRepoSetting | null;
  /**
   * The priority review's findings (SMD-3671 PR 2, migration 142): how many are pending, the oldest pending one's age
   * in seconds since it was found (null when none is pending), the pending by kind, and how many an operator decided in
   * the last 30 days. Null when the table is absent (no `unread` entry: before 142) or not read (`unread` names it). Not
   * a stats read: preflight's priority findings row reads it.
   */
  priorityFindings: PriorityFindingsFact | null;
  /**
   * What became of the findings db/board-findings.ts posted to the board
   * (087, SMD-2682): each (ticket pair, word) this brain posted, as accepted,
   * rejected, withdrawn, open or unanswered (see findingOutcome), and the
   * rows another poster's marker settled (`found`), apart. The acceptance
   * rate SMD-2682 is done on is accepted over accepted, rejected and
   * unanswered. Null when the table is absent (no `unread` entry: before 087),
   * not read (`unread` names it) or not asked (`stats: false`).
   */
  findings: BoardFindings | null;
  /** Every HNSW index on a table on this connection's search_path. */
  hnsw: HnswIndex[];
  /** Field → why its read did not answer. Empty when every read answered. */
  unread: Record<string, Unread>;
}

/** One long-running worker's heartbeat as the record carries it (SMD-2261). */
export interface WorkerHeartbeat {
  /** The ob1_config row's key — what retiring the worker deletes. */
  key: string;
  worker: "board-sync" | "extract" | "consolidate" | "sleep" | "reembed" | "retag";
  /** The claim job it works (extract:qwen2.5:7b@p2, reembed:qwen3-embedding:4b@1024, retag:qwen2.5:7b@p1, or a custom --job as given); null for board-sync. */
  job: string | null;
  /** When it last stamped, a UTC instant, and how long ago by the database's clock. */
  at: string;
  ageS: number;
  /** The longest the worker lets pass between two stamps. */
  everyS: number;
  /** Older than three of its own intervals: the worker has stopped, or cannot reach the database. */
  stale: boolean;
  /** A pass was under way at the last stamp. */
  running: boolean;
  /** How the last pass ended; null before the first ends. */
  outcome: "ok" | "failed" | "stopped" | null;
  /** The worker's process has ended — stopped, or failed on a refusal or a thrown pass — so its row speaks for nothing running. */
  ended: boolean;
  /** The last judged block's answers and malformed ones, and whether they passed SMD-2266's alarm (extraction only). */
  malformed: { answers: number; bad: number; alarm: boolean } | null;
  /**
   * The sleep scheduler's current or last sleep: its start and, once over,
   * its end, UTC instants (SMD-2678), and `budget` when it stopped on its
   * budget — its clock spent, or a pass's statement past statement_timeout
   * (SMD-2679); absent for the other workers, and for a sleep row with none
   * or not of the shape.
   */
  slept?: { from: string; to: string | null; budget?: BudgetStop; limit?: number };
  /** The sleep scheduler's passes waiting at their start for a provider that does not answer (SMD-2752); absent while none is, and for the other workers. */
  waiting?: SleepPass[];
  /**
   * The passes waiting mid-pass for a provider that stopped answering
   * (SMD-2905): the sleep scheduler's by name, a follower its own; absent
   * while none is, and for board-sync.
   */
  waitingMidPass?: SleepPass[];
  /**
   * By pass, when that pass's provider last answered a probe and refused nothing: at a start, or as a wait ended
   * (SMD-5704). The coordinator's outage notice reads it, by whether it changed, to know a pass that waited is
   * back (db/outage-notice.ts); left off when not of the shape.
   */
  answered?: Partial<Record<SleepPass, string>>;
  /**
   * The sleep scheduler's re-embed left waiting mid-pass on an outage that made a thought a suspect (SMD-4254): the
   * wait's start, the period's isolation before it, and the bound and cap past which it is set down. On a live sleep
   * row naming re-embed in `waitingMidPass` alone; absent otherwise, and when not of the shape.
   */
  reembedWait?: ReembedThoughtWait;
  /**
   * The sleep scheduler's back-off from leaving re-embed waiting on such outages (SMD-4254 review pass 2). On a live
   * sleep row alone, while it backs off or has since its last reset; absent otherwise, and when not of the shape.
   */
  reembedBackoff?: ReembedBackoff;
  /**
   * The worker's model calls by pass since its process began, `-` for calls of no pass (SMD-3379 PR 2b-2a): by
   * class, how many failed, their own time, and their asks for a slot by how each ended — a slot taken, run without one (the
   * semaphore failed open), stopped — how many waited at all, their time in all and the longest. No telemetry runs in a worker, so its
   * stamp carries them. Absent from a row with none, or not of the shape, and from an earlier worker's.
   */
  models?: Record<string, { calls: { live: number; background: number }; failed: number; callMs: number; slotWaits: { held: number; open: number; stopped: number; waited: number; totalMs: number; maxMs: number } }>;
  /**
   * The start refusal that ended the row, one of db/worker-bootstrap.ts's
   * START_REFUSALS: the sleep scheduler's at a pass's start (SMD-2752), or
   * db/supervise.ts's guard holding any compose follower (SMD-3214). Absent
   * otherwise.
   */
  refused?: SleepRefusal;
  /**
   * db/supervise.ts's word on an ended row (SMD-3214): it runs the follower
   * again on its own `inS` seconds after the row's stamp — null: not until
   * the service is recreated, its guard refusing the environment — the
   * follower having exited `code`, the `tries`th end in a row. Absent from a
   * row no supervisor ended.
   */
  restart?: { inS: number | null; code: number; tries: number };
  /**
   * The thoughts extraction holds back across the sleep scheduler's stops (a wake's, a paused sleep's abort) —
   * pending or in flight with a hard stop counted on them (migration 093,
   * SMD-2694): how many, and up to three, the most stalled first, each with
   * its stops, the latest of them in a row that gained no window, its
   * windows kept of how many, and the scheduler's own cuts of it, which are
   * not stops (migration 101, SMD-3060; absent from an earlier scheduler's
   * row). Absent while none is, and for the other workers.
   */
  held?: SleepHeld;
  /**
   * The sleep scheduler's budget in force — the clock a sleep runs for at
   * most (0: none) and each pass's session settings — and the sleeps it has
   * stopped on it since its process began (SMD-2679). Absent for the other
   * workers, and for an earlier scheduler's row.
   */
  budget?: SleepBudget;
  /** The sleep scheduler waiting for a live call before its next sleep, its last stopped on its budget (SMD-2679); absent otherwise. */
  resting?: true;
  /**
   * The sleep scheduler's re-embed pass set aside or down (SMD-2679 PR 4b),
   * while the other passes run on: aside on a model switch it
   * will not make — the embedding model the brain records unlike the stack's,
   * re-read at each sleep's start and each poll while aside, so a record put
   * right clears it — or down
   * for this sleep on anything else that ended it: refused (a key, credit,
   * the model not served, the egress policy, a refusal mid-pass), a
   * statement past its timeout, its provider not answering. Absent while
   * re-embed runs, and for the other workers.
   */
  aside?: SleepAside;
  /**
   * The sleep scheduler paused by a live call (SMD-3379 PR 1c): its gate
   * closed since `since`, on the database's clock, its passes waiting
   * between thoughts. Only on a live row — db/supervise.ts strips it from an
   * ended one. Absent otherwise, and for the other workers.
   */
  paused?: { since: string };
  /**
   * The sleep scheduler's passes held out of its work until each re-arms by
   * its own rule (SMD-3379 PR 1c): the pass, why (SleepHoldWhy), and when it
   * re-arms on the database's clock, null for an event rather than a time (a
   * statement past its timeout, a model switch, the next period). Kept on an
   * ended row, said there as its last word while it reads stopped or stale;
   * a restarted process's first stamp writes its own. Absent while none is,
   * and for the other workers.
   */
  holds?: SleepHold[];
  /** The sleep scheduler's own re-embed key (`reembed:<model>@<dim>`), on its row only; absent on a row from a scheduler that runs no re-embed — v1.9.0's — or whose width or model name forms no key a row carries (SMD-2679 PR 4b-2, SMD-3486). */
  reembedJob?: string;
  /**
   * The sleep scheduler's own re-tag key (`retag:<model>@p<version>`), on its
   * row only (SMD-2298 PR 4b-2; written since PR 4b-3, where it runs re-tag);
   * absent on a row from a scheduler that runs no re-tag — one before 4b-3, or
   * under --retag off — or whose metadata model's name forms no key a row
   * carries (retagKeyUnfit).
   */
  retagJob?: string;
  /**
   * board-sync held by Linear's rate limit (SMD-4133): no pass, so no request,
   * until `until` (a UTC instant), by the reset time Linear sent (`linear`) or
   * a backoff when it sent none (`backoff`). On a live board-sync row alone;
   * absent while not held, and for the other workers.
   */
  limited?: BoardLimited;
}

/** Why board-sync's hold ends when it does: the reset time Linear sent, or a backoff when it sent none. */
export const BOARD_LIMIT_BY = ["linear", "backoff"] as const;
/** board-sync's hold on Linear's rate limit (WorkerHeartbeat.limited), as db/sync-linear.ts writes it. */
export type BoardLimited = { until: string; by: (typeof BOARD_LIMIT_BY)[number] };

/** What set the scheduler's re-embed pass down for a sleep (WorkerHeartbeat.aside), beside a model switch, which sets it aside. */
export const REEMBED_DOWN = ["provider", "model", "egress", "tables", "usage", "statement", "outage", "failed"] as const;
/** The sleep scheduler's re-embed pass set aside or down (WorkerHeartbeat.aside). */
export type ReembedDown = (typeof REEMBED_DOWN)[number];
/** `unprintable`: names outside a model name's alphabet, left out (recorded and configured empty) — the kind kept, so a set-aside is not hidden (review pass 6). */
export type SleepAside = { reembed: { kind: "model-switch"; recorded: string; configured: string; unprintable?: true } | { kind: ReembedDown } };
/**
 * The sleep scheduler's re-embed left waiting mid-pass on an outage that made a thought a suspect (WorkerHeartbeat's
 * reembedWait, SMD-4254), as db/sleep.ts writes it: `since`, the wait's start (a UTC instant on the database's clock,
 * as the row's other times are: review pass 2); `earlierS`, the period's isolation as the wait began — earlier
 * isolations, and this one's waits and the retries between them before this wait; `boundS`, how long one is left
 * waiting from its start, and `periodS`, how long the period's isolation may run — past either the scheduler sets
 * re-embed down for the period. The time left: min(boundS − waited, periodS − earlierS − waited). A live write's pause
 * counts toward neither (review pass 3): `since` is moved past it. `backoffS`, the back-off a set-down at either limit
 * begins (review pass 3), 0 when a suspect of the isolation was recorded failed alone, which begins none.
 */
export type ReembedThoughtWait = { since: string; earlierS: number; boundS: number; periodS: number; backoffS: number };
/**
 * The sleep scheduler's back-off from leaving re-embed waiting on such outages (WorkerHeartbeat's reembedBackoff,
 * SMD-4254 review pass 2), by time, as db/sleep.ts's ThoughtWaitBackoff writes it: `until`, when
 * it ends — such an outage met before it sets re-embed down at once, the first met after it is waited out once more
 * (a UTC instant on the database's clock; past, a try is due); `nextS`, the back-off the next try that ends at a limit
 * begins; `skipped`, whether the period in hand set re-embed down at once so.
 */
export type ReembedBackoff = { until: string; nextS: number; skipped: boolean };

/**
 * Who runs re-embed under a key, read from the heartbeat rows and the record
 * (SMD-2679 PR 4b-2, review pass 4): the one answer preflight's `re-embed
 * pass`, `vector models`, `workers` and `sleep` rows read — each derived it by
 * a rule of its own, and three review passes found them disagreeing.
 * `follower`: a fresh `reembed.ts --follow` on the key, run by hand.
 * `scheduler`: the fresh sleep scheduler on its own key — the one its row
 * carries (`reembedJob`); a row without one is a scheduler that runs no
 * re-embed (v1.9.0's; review pass 6) — with the record agreeing — set down
 * for a sleep (`down`), or a switch made since its word (`clears`: cleared
 * at its next poll asleep, or its next sleep awake — the next sleep with work
 * takes the key up; review pass 5); `conflicts`, the fresh hand followers it
 * refuses beside at its next poll, ending.
 * `aside`: the scheduler fresh, a model switch keeping re-embed out — set
 * aside by its word, or a record unlike its model, which its next sleep
 * sets aside.
 * `stopped`: its row stale or ended, from a scheduler that ran re-embed —
 * it takes this configuration's key (`ownKey`, `ownModel`) up once started,
 * the restart reading the configuration, not its old row (review pass 6).
 * `nobody`: none of these — and a row whose set-aside names another model
 * than the one it runs (only a forged row could), or a scheduler whose model
 * name its row cannot carry (outside the alphabet), read as one that runs no
 * re-embed.
 */
export type ReembedRunner =
  | { by: "follower"; beat: WorkerHeartbeat }
  | { by: "scheduler"; beat: WorkerHeartbeat; down: ReembedDown | null; clears: "poll" | "sleep" | null; conflicts: WorkerHeartbeat[] }
  | { by: "aside"; beat: WorkerHeartbeat }
  | { by: "stopped"; beat: WorkerHeartbeat }
  | { by: "nobody" };
/** A heartbeat row neither stale nor ended. */
export const freshBeat = (b: WorkerHeartbeat): boolean => !b.stale && !b.ended;
/**
 * A model name's alphabet, as a character class: every pattern here that
 * reads a model name, a claim key or a heartbeat key is built from it, and
 * sleep.ts's, so what the scheduler writes and what its readers take are one
 * rule (SMD-3486). No space, quote or shell character: preflight prints these
 * inside commands to paste.
 */
export const NAME_CHARS = "[A-Za-z0-9._:@/+-]";
/**
 * A model name or claim key as a shell word: as it is in a model name's
 * alphabet, else single-quoted, so text read from the database prints as one
 * argument and nothing more in a command to paste — preflight's and the
 * scheduler's own log line alike (review passes 6 and 7).
 */
export const shellWord = (m: string): string => (SHELL_PLAIN.test(m) ? m : `'${m.replace(/'/g, `'\\''`)}'`);
const SHELL_PLAIN = new RegExp(`^${NAME_CHARS}+$`);
/** The model a model's own re-embed key names (`reembed:<model>@<dim>`), or null. */
export const reembedKeyModel = (key: string | undefined): string | null => (key === undefined ? null : REEMBED_OWN_KEY.exec(key)?.[1] ?? null);
/** A model's own re-embed key, `reembed:<model>@<dim>`, nothing after: the model and the width. */
const REEMBED_OWN_KEY = new RegExp(`^reembed:(${NAME_CHARS}{1,200})@([1-9][0-9]{0,8})$`);
/**
 * Why a model and width form no re-embed key the heartbeat rows carry — the
 * width, or the model's name — or null where they do. The sleep scheduler
 * runs re-embed only under a key its row carries, so every reader credits
 * what it runs: a name outside the alphabet ran, and was read as no re-embed
 * at all (SMD-3486). A hand follower's row under that key,
 * `heartbeat:reembed:<model>@<dim>`, is the shorter bound — `<model>@<dim>`
 * at most 120 characters — so the scheduler sees, and refuses beside, any
 * follower of the key it runs (review pass 1: 116 to 200 went unseen).
 */
export function reembedKeyUnfit(model: string, dim: number): "width" | "model" | null {
  if (!(Number.isSafeInteger(dim) && dim > 0 && dim < 1e9)) return "width";
  return REEMBED_OWN_KEY.test(`reembed:${model}@${dim}`) && HEARTBEAT_KEY.test(`heartbeat:reembed:${model}@${dim}`) ? null : "model";
}
/** A metadata model's own re-tag key, `retag:<model>@p<version>`, nothing after: the model and the tag prompt's version. */
const RETAG_OWN_KEY = new RegExp(`^retag:(${NAME_CHARS}{1,200})@p(0|[1-9][0-9]{0,8})$`);
/**
 * Why a metadata model and the tag prompt's version form no re-tag key the
 * heartbeat rows carry — the version, or the model's name — or null where
 * they do: reembedKeyUnfit's rule for re-tag (SMD-2298 PR 4b-2). A hand
 * follower's row, `heartbeat:retag:<model>@p<version>`, is the shorter
 * bound — `<model>@p<version>` at most 120 characters — so the scheduler,
 * which runs re-tag since PR 4b-3, sees and refuses beside any follower of the
 * key it runs. The version is the code's own whole number
 * (METADATA_PROMPT_VERSION), never configured.
 */
export function retagKeyUnfit(model: string, promptVersion: number): "version" | "model" | null {
  if (!(Number.isSafeInteger(promptVersion) && promptVersion >= 0 && promptVersion < 1e9)) return "version";
  return RETAG_OWN_KEY.test(`retag:${model}@p${promptVersion}`) && HEARTBEAT_KEY.test(`heartbeat:retag:${model}@p${promptVersion}`) ? null : "model";
}
/** The sleep scheduler's own row, if it has one, fresh or not. */
export const sleepBeatOf = (beats: readonly WorkerHeartbeat[]): WorkerHeartbeat | undefined => beats.find((b) => b.worker === "sleep");
/** The fresh hand followers of a pass the scheduler runs, re-embed or re-tag (SMD-2298 PR 4b-2): it refuses beside any of them — re-tag's where it runs re-tag (PR 4b-3), its row carrying retagJob. */
export const handFollowersOf = (beats: readonly WorkerHeartbeat[], worker: "reembed" | "retag"): WorkerHeartbeat[] => beats.filter((b) => b.worker === worker && freshBeat(b));
/**
 * A model switch the scheduler set aside, against the record as it stands:
 * made since its word — the record its model, or none, which the scheduler
 * reads as no switch (sleep.ts's `switched`; review pass 5) — and the model
 * the brain holds now, where it is not.
 */
export function switchNow(set: { recorded: string; configured: string }, recorded: string | undefined): { made: boolean; holds: string } {
  const now = recorded === "" ? undefined : recorded;
  return { made: now === undefined || now === set.configured, holds: now ?? set.recorded };
}
export function reembedRunner(beats: readonly WorkerHeartbeat[] | null | undefined, key: string, ownKey: string, recorded: string | undefined, ownModel: string): ReembedRunner {
  if (!beats) return { by: "nobody" };
  const follower = beats.find((b) => b.worker === "reembed" && b.job === key && freshBeat(b));
  if (follower) return { by: "follower", beat: follower };
  const sleep = sleepBeatOf(beats);
  // No re-embed key on its row: a scheduler that runs no re-embed (review pass 6).
  if (sleep === undefined || sleep.reembedJob === undefined) return { by: "nobody" };
  // An empty record is none, as the scheduler reads it (sleep.ts's `switched`; review pass 6).
  if (recorded === "") recorded = undefined;
  // Fresh, its own key and model by its row — a checkout's preflight may be
  // configured otherwise (review pass 5); stopped, this configuration's, which
  // its restart reads (review pass 6).
  const own = freshBeat(sleep) ? REEMBED_OWN_KEY.exec(sleep.reembedJob) : null;
  // Stopped, under a configuration whose key no row carries: started again, it runs no re-embed (SMD-3486).
  if (!own && !REEMBED_OWN_KEY.test(ownKey)) return { by: "nobody" };
  const schedKey = own ? sleep.reembedJob : ownKey;
  const schedModel = own ? own[1] : ownModel;
  if (key !== schedKey) return { by: "nobody" };
  const recordDiffers = recorded !== undefined && recorded !== schedModel;
  if (!freshBeat(sleep)) return recordDiffers ? { by: "nobody" } : { by: "stopped", beat: sleep };
  const set = sleep.aside?.reembed;
  if (set?.kind === "model-switch") {
    // Only a forged row names another model than the one it runs; names outside the alphabet are judged by the record alone (review pass 7).
    if (!set.unprintable && set.configured !== schedModel) return { by: "nobody" };
    // Made since its word — the record its model, or none — it clears.
    return recordDiffers ? { by: "aside", beat: sleep } : { by: "scheduler", beat: sleep, down: null, clears: sleep.running ? "poll" : "sleep", conflicts: handFollowersOf(beats, "reembed") };
  }
  if (recordDiffers) return { by: "aside", beat: sleep };
  return { by: "scheduler", beat: sleep, down: set ? set.kind : null, clears: null, conflicts: handFollowersOf(beats, "reembed") };
}

/** Why a sleep stopped on its budget: its clock spent, or a pass's statement cancelled past statement_timeout (SMD-2679). */
export const BUDGET_STOPS = ["clock", "statement"] as const;
export type BudgetStop = (typeof BUDGET_STOPS)[number];
/** The sleep scheduler's budget (WorkerHeartbeat.budget): minutes and seconds 0 for none, the memory in MB. */
export type SleepBudget = { minutes: number; statementTimeoutS: number; workMemMb: number; maintenanceWorkMemMb: number; stops: number };

/**
 * A budget in words, the scheduler's and preflight's: "statement_timeout 300 s,
 * work_mem 4 MB, maintenance_work_mem 64 MB" — led by "a 60 min clock, " on a
 * row a scheduler before 2.0.0 wrote, its clock set (SMD-3379 PR 1c-4b).
 */
export function budgetWords(b: SleepBudget): string {
  return `${b.minutes ? `a ${b.minutes} min clock, ` : ""}statement_timeout ${b.statementTimeoutS ? `${b.statementTimeoutS} s` : "the role's or the database's own"}, work_mem ${b.workMemMb} MB, maintenance_work_mem ${b.maintenanceWorkMemMb} MB`;
}

/**
 * A model name as the row carries one: at most 200 characters of a model
 * name's own alphabet — preflight prints it inside commands to paste, so no
 * space, quote or shell character (review pass 5: `$(…)` reached one).
 */
const modelName = (m: unknown): m is string => typeof m === "string" && MODEL_NAME.test(m);
const MODEL_NAME = new RegExp(`^${NAME_CHARS}{1,200}$`);

/** The scheduler's passes set aside (WorkerHeartbeat.aside), left off when not of the shape. */
function parseAside(a: unknown): SleepAside | undefined {
  const r = a !== null && typeof a === "object" ? (a as { reembed?: unknown }).reembed : undefined;
  if (r === null || typeof r !== "object") return undefined;
  const { kind, recorded, configured } = r as Record<string, unknown>;
  if (kind === "model-switch") {
    if (modelName(recorded) && modelName(configured)) return recorded !== configured ? { reembed: { kind, recorded, configured } } : undefined;
    // Names a provider allows but this alphabet does not — a space, say: the set-aside said without them (review pass 6: hidden).
    const plain = (m: unknown) => typeof m === "string" && m.length > 0 && m.length <= 200 && !/[\u0000-\u001f\u007f]/.test(m);
    return plain(recorded) && plain(configured) && recorded !== configured ? { reembed: { kind, recorded: "", configured: "", unprintable: true } } : undefined;
  }
  return (REEMBED_DOWN as readonly unknown[]).includes(kind) ? { reembed: { kind: kind as ReembedDown } } : undefined;
}

/** A `budget` value as db/sleep.ts writes it, or undefined: counts, each within its flag's bound. */
function parseBudget(b: unknown): SleepBudget | undefined {
  if (b === null || typeof b !== "object") return undefined;
  const { minutes, statementTimeoutS, workMemMb, maintenanceWorkMemMb, stops } = b as Record<string, unknown>;
  if (!count(minutes, 10_080) || !count(statementTimeoutS, 86_400) || !count(workMemMb, 2_097_151) || (workMemMb as number) < 1
      || !count(maintenanceWorkMemMb, 2_097_151) || (maintenanceWorkMemMb as number) < 1 || !count(stops)) return undefined;
  return { minutes, statementTimeoutS, workMemMb, maintenanceWorkMemMb, stops } as SleepBudget;
}

/** A thought the sleep scheduler's stops hold back (WorkerHeartbeat.held). */
export type HeldThought = { id: string; stops: number; stalled: number; kept: number; windows: number | null; cuts?: number };
export type SleepHeld = { total: number; thoughts: HeldThought[] };

/**
 * The long hard stops in a row with no window saved between, and none since,
 * after which the sleep scheduler lets consolidation join past a thought
 * extraction still holds (db/sleep.ts, SMD-2694): a window that outlasts
 * every sleep, or stops landing past its last. Here, as preflight's `sleep`
 * row names such a thought by the same number.
 */
export const SLEEP_STALLED_JOIN = 3;
/** The most held thoughts the scheduler's row names. */
export const SLEEP_HELD_NAMED = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A held thought in words, the scheduler's and preflight's: "<id>, 7 of 24
 * window(s) kept over 3 stop(s), the last 2 with none gained", and ", and 41
 * cut(s) of the scheduler's own" where it set extraction aside from the
 * thought (SMD-3060) — no ";", which joins the thoughts.
 */
export function heldWords(t: HeldThought): string {
  const kept = t.kept ? `${t.kept}${t.windows ? ` of ${t.windows}` : ""} window(s) kept` : "no window kept";
  return `${t.id}, ${kept} over ${t.stops} stop(s)${t.stalled ? `, the last ${t.stalled} with none gained` : ""}${t.cuts ? `, and ${t.cuts} cut(s) of the scheduler's own` : ""}`;
}

/** A `held` value as db/sleep.ts writes it, or undefined: every thought of the shape, at most SLEEP_HELD_NAMED and no more than the total. */
function parseHeld(h: unknown): SleepHeld | undefined {
  if (h === null || typeof h !== "object") return undefined;
  const { total, thoughts } = h as { total?: unknown; thoughts?: unknown };
  if (!count(total) || (total as number) < 1 || !Array.isArray(thoughts) || thoughts.length < 1 || thoughts.length > Math.min(SLEEP_HELD_NAMED, total as number)) return undefined;
  const out: HeldThought[] = [];
  for (const t of thoughts as Record<string, unknown>[]) {
    if (t === null || typeof t !== "object" || typeof t.id !== "string" || !UUID.test(t.id)) return undefined;
    if (!count(t.stops) || (t.stops as number) < 1 || !count(t.stalled, t.stops as number) || !count(t.kept)) return undefined;
    if (!(t.windows === null || (count(t.windows) && (t.windows as number) > 1 && (t.kept as number) <= (t.windows as number)))) return undefined;
    // Absent from a scheduler before SMD-3060's.
    if (t.cuts !== undefined && !count(t.cuts)) return undefined;
    out.push({ id: t.id, stops: t.stops as number, stalled: t.stalled as number, kept: t.kept as number, windows: t.windows as number | null, ...(t.cuts === undefined ? {} : { cuts: t.cuts as number }) });
  }
  return { total: total as number, thoughts: out };
}

/**
 * db/worker-bootstrap.ts's START_REFUSALS, which a row's `refused` must be
 * one of — the sleep scheduler's (SMD-2752), and since SMD-3214 any
 * follower's: a claim worker's or board-sync's at its start, or
 * db/supervise.ts's guard: kept here, as server-portable reads no db/
 * module, and held equal to it by test-live [38].
 */
export const SLEEP_REFUSALS = ["usage", "egress", "tables", "model", "provider", "identity", "key", "lookup", "linear-key", "board", "model-switch"] as const;
export type SleepRefusal = (typeof SLEEP_REFUSALS)[number];
/**
 * Why the sleep scheduler holds a pass (WorkerHeartbeat.holds, SMD-3379 PR
 * 1c): re-embed's set-downs — `model` and `provider` among them, the start
 * refusals it retries with `lookup` — and re-embed's model switch; and the
 * subject sweep's: `judge`, a garbage-judge alarm's trip holding the judge
 * model it names until a hand run checks it (db/subject-sweep.ts's
 * judgeHeld, SMD-3306 PR 6b-1), `key`, another subject pool named, which
 * the scheduler never switches, and its set-downs by its start refusal's
 * kind, `identity` among them (SMD-3306 PR 6b-2).
 */
export const SLEEP_HOLD_WHY = [...REEMBED_DOWN, "lookup", "model-switch", "judge", "key", "identity"] as const;
export type SleepHoldWhy = (typeof SLEEP_HOLD_WHY)[number];
/**
 * The passes the sleep scheduler runs, as its `holds` and its waiting name
 * them: the subject sweep the fourth, beside consolidation (SMD-3306 PR 6b-2;
 * read since PR 6b-1, as SMD-3379 PR 1c-2's readers were before it), and the
 * re-tag pass, read for a re-tag follower's own `waitingMidPass` ahead of the
 * scheduler's (SMD-2298 PR 4a-2; the scheduler runs it since PR 4b-3).
 */
export const SLEEP_PASSES = ["reembed", "extract", "consolidate", "subjects", "retag"] as const;
/** A pass the sleep scheduler runs (SLEEP_PASSES). */
export type SleepPass = (typeof SLEEP_PASSES)[number];
/** A pass the sleep scheduler holds (WorkerHeartbeat.holds). */
export type SleepHold = { pass: SleepPass; why: SleepHoldWhy; until: string | null };

/** A `holds` value as db/sleep.ts writes it, or undefined: one to SLEEP_PASSES.length passes, each once, each of the shape. */
function parseHolds(h: unknown): SleepHold[] | undefined {
  if (!Array.isArray(h) || h.length < 1 || h.length > SLEEP_PASSES.length) return undefined;
  const out: SleepHold[] = [];
  for (const x of h as Record<string, unknown>[]) {
    if (x === null || typeof x !== "object") return undefined;
    if (!(SLEEP_PASSES as readonly unknown[]).includes(x.pass) || out.some((o) => o.pass === x.pass)) return undefined;
    if (!(SLEEP_HOLD_WHY as readonly unknown[]).includes(x.why)) return undefined;
    if (!(x.until === null || (typeof x.until === "string" && UTC_INSTANT.test(x.until)))) return undefined;
    out.push({ pass: x.pass as SleepHold["pass"], why: x.why as SleepHoldWhy, until: x.until as string | null });
  }
  return out;
}

/**
 * A held pass in words: "extract (provider, re-arms in 4 min)", the re-arm by
 * the row's own clock; "(model-switch)" for an event's, and for a row no
 * longer live (`live` false), whose process re-arms nothing. A re-arm past
 * its time while paused waits for the gate (review pass 1).
 */
export function holdWords(hold: SleepHold, h: Pick<WorkerHeartbeat, "at" | "ageS" | "paused">, live = true): string {
  if (hold.until === null || !live) return `${hold.pass} (${hold.why})`;
  const left = -secondsSince(h, hold.until);
  return `${hold.pass} (${hold.why}, ${left > 0 ? `re-arms in ${ago(left)}` : h.paused ? "re-arms once the brain is quiet" : "re-arming now"})`;
}

/** A heartbeat older than this many of its own intervals is stale. */
export const STALE_AFTER_INTERVALS = 3;

/**
 * The coordinator's own row (db/coordinator.ts, SMD-3476 PR 3): what it runs
 * and each child's state, stamped on each change and every `every_s`. Its
 * times are seconds from its own stamp — `for_s` in the state, `in_s` to a
 * waiting child's next try — so only the database's clock is read, as a pass
 * stamp's is.
 */
export const COORDINATOR_KEY = "heartbeat:coordinator";
/** The children a coordinator runs, by the name its row and their heartbeats share. */
export const COORDINATED = ["board-sync", "extract", "consolidate", "sleep"] as const;
export type Coordinated = (typeof COORDINATED)[number];
/** The passes OB1_PASSES takes, as the row names those asked for. */
export const COORDINATOR_PASSES = ["sleep", "workers", "board-sync"] as const;
/** A child as the coordinator's row says it: its heartbeat's key (none when its configuration names none), its state, and how long it has been in it. */
export type ChildMark = { key?: string; for_s: number } & (
  | { state: "starting" | "running" | "stopped" }
  | { state: "waiting"; in_s: number; code: number; tries: number }
  | { state: "held"; refused: "identity" | "usage" }
);
/** The value db/coordinator.ts writes under COORDINATOR_KEY. */
export type CoordinatorValue = {
  v: 1;
  /**
   * The process that stamps the row: one coordinator's alone while it is
   * live. Another — a second started beside it, a one-off `compose run` —
   * writes nothing until the row is ended or stale (db/coordinator.ts).
   * Not read: the record carries no id.
   */
  id: string;
  /**
   * The host it runs on: a container restarted after a hard stop (a reboot)
   * keeps its hostname, so its next process takes over its own row at once.
   * Not read either.
   */
  host: string;
  every_s: number;
  /** The passes OB1_PASSES asks for, those of COORDINATOR_PASSES alone, in its order. */
  passes: (typeof COORDINATOR_PASSES)[number][];
  children: Partial<Record<Coordinated, ChildMark>>;
  /**
   * Its relay to the host's slot broker (SMD-3379 PR 3b), where it runs one: whether the broker answers, for how long
   * (seconds back from the stamp), and the api's sockets to it — absent where it does not listen (no
   * OB1_SLOT_RELAY_KEY), so the api's calls keep their own shares.
   */
  relay?: RelayMark;
  /** The coordinator has stopped. */
  ended?: true;
};
/** The coordinator's relay as its row says it. */
export type RelayMark = { broker: "up" | "down"; for_s: number; sockets?: number };
/** The coordinator's row as the record carries it: its value, read in full, and its stamp judged against the database's clock. */
export type CoordinatorBeat = Omit<CoordinatorValue, "v" | "id" | "host" | "every_s" | "ended"> & { at: string; ageS: number; everyS: number; stale: boolean; ended: boolean };

const MARK_STATES = ["starting", "running", "stopped", "waiting", "held"] as const;
/** A state's age past which it is not one a stamp writes: ten years. */
const MAX_FOR_S = 315_360_000;

/** One child's mark, or null when not of the shape: a key it names must be a heartbeat key of its own worker. */
function parseMark(name: Coordinated, m: unknown): ChildMark | null {
  if (m === null || typeof m !== "object") return null;
  const r = m as Record<string, unknown>;
  if (!(MARK_STATES as readonly unknown[]).includes(r.state) || !count(r.for_s, MAX_FOR_S)) return null;
  if (r.key !== undefined && !(typeof r.key === "string" && HEARTBEAT_KEY.exec(r.key)?.[1] === name)) return null;
  const base = { ...(r.key === undefined ? {} : { key: r.key as string }), for_s: r.for_s as number };
  if (r.state === "waiting") {
    return count(r.in_s, 86_400) && count(r.code, 255) && count(r.tries) ? { ...base, state: "waiting", in_s: r.in_s as number, code: r.code as number, tries: r.tries as number } : null;
  }
  if (r.state === "held") return r.refused === "identity" || r.refused === "usage" ? { ...base, state: "held", refused: r.refused } : null;
  return { ...base, state: r.state as "starting" | "running" | "stopped" };
}

/** The coordinator's row, or null when it is not of the shape — read in full, as a pass stamp is, since any role of the worker group can write it. */
export function parseCoordinator(r: { value: unknown; at: unknown; age_s: unknown }): CoordinatorBeat | null {
  let v: Record<string, unknown> | null = null;
  try { v = typeof r.value === "string" ? JSON.parse(r.value) : null; } catch { v = null; }
  const ageS = typeof r.age_s === "number" ? r.age_s : Number(r.age_s);
  if (v === null || typeof v !== "object" || v.v !== 1 || !count(v.every_s, 2_147_483) || (v.every_s as number) < 1) return null;
  if (!(v.ended === undefined || v.ended === true) || typeof r.at !== "string" || !UTC_INSTANT.test(r.at) || !Number.isFinite(ageS) || ageS <= -FUTURE_SLACK_S) return null;
  const p = v.passes;
  if (!Array.isArray(p) || new Set(p).size !== p.length || !p.every((x) => (COORDINATOR_PASSES as readonly unknown[]).includes(x))) return null;
  const c = v.children;
  if (!isRecord(c)) return null;
  const children: Partial<Record<Coordinated, ChildMark>> = {};
  for (const [name, m] of Object.entries(c)) {
    if (!(COORDINATED as readonly string[]).includes(name)) return null;
    const mark = parseMark(name as Coordinated, m);
    if (mark === null) return null;
    children[name as Coordinated] = mark;
  }
  const everyS = v.every_s as number;
  let relay: RelayMark | undefined;
  if (v.relay !== undefined) {
    const m = v.relay as Record<string, unknown> | null;
    if (m === null || typeof m !== "object" || (m.broker !== "up" && m.broker !== "down") || !count(m.for_s, MAX_FOR_S) || !(m.sockets === undefined || count(m.sockets, 1024))) return null;
    relay = { broker: m.broker, for_s: m.for_s as number, ...(m.sockets === undefined ? {} : { sockets: m.sockets as number }) };
  }
  return {
    passes: p as CoordinatorValue["passes"],
    children,
    ...(relay ? { relay } : {}),
    at: r.at,
    ageS: Math.max(0, Math.round(ageS)),
    everyS,
    stale: ageS > STALE_AFTER_INTERVALS * everyS,
    ended: v.ended === true,
  };
}

/**
 * The import runner's row (deploy/orchestration/runner.ts, SMD-3476 PR 3b):
 * the `orchestration` profile's service, which runs a pipeline when n8n asks
 * and so keeps no clock of passes. It says it is up — stamped every
 * `every_s` — what it holds, what runs now, and how its last run ended, that
 * run's age in seconds from the stamp as the coordinator's times are.
 */
export const RUNNER_KEY = "heartbeat:orchestration-runner";
/** A pipeline's name: the rule the runner's allowlist holds its names to (runner.ts) and its row's are read by. */
export const PIPELINE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** Where a run stopped short (runner.ts's Stage). */
export const RUNNER_STAGES = ["emitter", "one-source", "ingest", "reembed"] as const;
/** The ingester's counts a run's report carries (runner.ts's TALLY_KEYS). */
export const RUNNER_COUNTS = ["inserted", "updated", "patched", "unchanged", "skipped", "held", "stale"] as const;
/** The last run that ended: its pipeline, whether it succeeded or where it stopped (none: the runner failed on it), what it emitted and counted, and its age from the stamp. */
export type RunnerLast = {
  pipeline: string;
  ok: boolean;
  stage?: (typeof RUNNER_STAGES)[number];
  emitted: number;
  counts?: Partial<Record<(typeof RUNNER_COUNTS)[number], number>>;
  for_s: number;
};
/** The value runner.ts writes under RUNNER_KEY. */
export type RunnerValue = {
  v: 1;
  every_s: number;
  /** The pipelines its allowlist holds. */
  pipelines: number;
  /** The pipelines running now, each once. */
  running: string[];
  last?: RunnerLast;
  /** The runner has stopped. */
  ended?: true;
};
/** The runner's row as the record carries it: its value read in full, the last run's age as of the read, and its stamp judged against the database's clock. */
export type RunnerBeat = Omit<RunnerValue, "v" | "every_s" | "ended" | "last"> & {
  last?: Omit<RunnerLast, "for_s"> & { endedS: number };
  /** The row named a last run not of the shape, left off: a run happened that cannot be said (review pass 2). */
  lastUnread?: true;
  at: string;
  ageS: number;
  everyS: number;
  stale: boolean;
  ended: boolean;
};

/** The runner's row, or null when it is not of the shape; a `last` not of the shape is left off, the row still saying whether the runner is up. */
export function parseRunner(r: { value: unknown; at: unknown; age_s: unknown }): RunnerBeat | null {
  let v: Record<string, unknown> | null = null;
  try { v = typeof r.value === "string" ? JSON.parse(r.value) : null; } catch { v = null; }
  const ageS = typeof r.age_s === "number" ? r.age_s : Number(r.age_s);
  if (v === null || typeof v !== "object" || v.v !== 1 || !count(v.every_s, 2_147_483) || (v.every_s as number) < 1 || !count(v.pipelines, 1000)) return null;
  if (!(v.ended === undefined || v.ended === true) || typeof r.at !== "string" || !UTC_INSTANT.test(r.at) || !Number.isFinite(ageS) || ageS <= -FUTURE_SLACK_S) return null;
  const running = v.running;
  if (!Array.isArray(running) || running.length > 1000 || new Set(running).size !== running.length || !running.every((n) => typeof n === "string" && PIPELINE_NAME.test(n))) return null;
  const l = v.last as Record<string, unknown> | undefined;
  const c = l !== null && typeof l === "object" ? (l.counts as Record<string, unknown> | undefined) : undefined;
  const countsOk = c === undefined || (isRecord(c) && Object.entries(c).every(([k, n]) => (RUNNER_COUNTS as readonly string[]).includes(k) && count(n)));
  const last = l !== null && typeof l === "object" && typeof l.pipeline === "string" && PIPELINE_NAME.test(l.pipeline) && typeof l.ok === "boolean"
      && (l.stage === undefined || (RUNNER_STAGES as readonly unknown[]).includes(l.stage)) && count(l.emitted) && count(l.for_s, MAX_FOR_S) && countsOk
    ? {
      pipeline: l.pipeline, ok: l.ok, emitted: l.emitted as number, endedS: (l.for_s as number) + Math.max(0, Math.round(ageS)),
      ...(l.stage === undefined ? {} : { stage: l.stage as RunnerLast["stage"] }),
      ...(c === undefined ? {} : { counts: c as RunnerLast["counts"] }),
    }
    : undefined;
  const everyS = v.every_s as number;
  return {
    pipelines: v.pipelines as number,
    running: running as string[],
    ...(last ? { last } : {}),
    ...(v.last !== undefined && !last ? { lastUnread: true as const } : {}),
    at: r.at,
    ageS: Math.max(0, Math.round(ageS)),
    everyS,
    stale: ageS > STALE_AFTER_INTERVALS * everyS,
    ended: v.ended === true,
  };
}

/** Whether a heartbeat row under this key is one the readers take: a follower writing another is seen by no one (SMD-3486 review pass 2). */
export const heartbeatKeyCarried = (key: string): boolean => HEARTBEAT_KEY.test(key);
const HEARTBEAT_KEY = new RegExp(`^heartbeat:(board-sync|extract|consolidate|sleep|reembed|retag)(?::(${NAME_CHARS}{1,120}))?$`);
// As long as a key's suffix with the worker's prefix on it, so every key
// stampKey writes is one the reader takes (review pass 2: 121–128 were not).
const JOB_TOKEN = new RegExp(`^${NAME_CHARS}{1,132}$`);
/** A heartbeat stamped this far past the reader's now() is not one: a stamp's now() can trail the read's by its own transaction, never by a minute. */
const FUTURE_SLACK_S = 60;
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const count = (n: unknown, max = Number.MAX_SAFE_INTEGER): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max;

/** A pass's name on a stamp's `models`: a pass's or `-` (none), at most 40 characters of lower case and hyphens. */
const MODELS_PASS = /^(?:-|[a-z][a-z-]{0,39})$/;

/** A stamp's `models` (SMD-3379 PR 2b-2a), or undefined where any of it is not of the shape: at most 16 passes. */
function parseModels(m: unknown): WorkerHeartbeat["models"] {
  if (!isRecord(m)) return undefined;
  const entries = Object.entries(m as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 16) return undefined;
  const out: NonNullable<WorkerHeartbeat["models"]> = {};
  for (const [pass, t] of entries) {
    if (!MODELS_PASS.test(pass) || t === null || typeof t !== "object") return undefined;
    const { calls, failed, callMs, slotWaits } = t as Record<string, Record<string, unknown> | unknown>;
    const c = calls as Record<string, unknown> | null;
    const w = slotWaits as Record<string, unknown> | null;
    if (c === null || typeof c !== "object" || w === null || typeof w !== "object") return undefined;
    if (![c.live, c.background, failed, callMs, w.held, w.open, w.stopped, w.waited, w.totalMs, w.maxMs].every((n) => count(n))) return undefined;
    // The figures as one process writes them: no more waits than asks, no longer wait than all of them (review pass 2),
    // no more failures than calls (pass 3).
    if ((failed as number) > (c.live as number) + (c.background as number) || (w.waited as number) > (w.held as number) + (w.open as number) + (w.stopped as number) || (w.maxMs as number) > (w.totalMs as number)) return undefined;
    out[pass] = {
      calls: { live: c.live as number, background: c.background as number },
      failed: failed as number,
      callMs: callMs as number,
      slotWaits: { held: w.held as number, open: w.open as number, stopped: w.stopped as number, waited: w.waited as number, totalMs: w.totalMs as number, maxMs: w.maxMs as number },
    };
  }
  return out;
}

/**
 * The heartbeat rows as the record carries them. The record is rendered
 * unguarded (render.ts's AS_RECORD), and any role with the worker group can
 * write ob1_config, so a row counts only in full: a key naming a known worker
 * (board-sync without a job, the claim workers with one, of a bounded token
 * alphabet), a value of the version db/pass-stamp.ts writes, numbers that are
 * counts, the enums as written, the database's own instant, and the sleep
 * scheduler's held thought ids, each held to a uuid (parseHeld; read-scoped
 * as brain_info is, as list_thought_ids is). Anything else is counted in
 * `ignored`, and its text goes nowhere.
 */
export function parseHeartbeats(rows: { key: unknown; value: unknown; at: unknown; age_s: unknown; total?: unknown }[]): { heartbeats: WorkerHeartbeat[]; ignored: number; coordinator?: CoordinatorBeat; runner?: RunnerBeat } {
  const heartbeats: WorkerHeartbeat[] = [];
  // Rows past the read's bound are counted, not carried (review pass 1).
  let ignored = Math.max(0, Number(rows[0]?.total ?? rows.length) - rows.length) || 0;
  let coordinator: CoordinatorBeat | undefined;
  let runner: RunnerBeat | undefined;
  for (const r of rows) {
    // The coordinator's own row, of its own shape (SMD-3476 PR 3).
    if (r.key === COORDINATOR_KEY) {
      const c = parseCoordinator(r);
      if (c === null) ignored++;
      else coordinator = c;
      continue;
    }
    // The import runner's, of its own shape (SMD-3476 PR 3b).
    if (r.key === RUNNER_KEY) {
      const b = parseRunner(r);
      if (b === null) ignored++;
      else runner = b;
      continue;
    }
    const k = typeof r.key === "string" ? HEARTBEAT_KEY.exec(r.key) : null;
    const worker = k?.[1] as WorkerHeartbeat["worker"] | undefined;
    const suffix = k?.[2];
    let v: Record<string, unknown> | null = null;
    try { v = typeof r.value === "string" ? JSON.parse(r.value) : null; } catch { v = null; }
    const ageS = typeof r.age_s === "number" ? r.age_s : Number(r.age_s);
    // A block not of the shape is left off, not a reason to refuse the row: the
    // heartbeat still says whether the worker is alive. Any role of the worker
    // group can write the row, so a block of the right JSON types but
    // bad > answers must not hide a live follower (review pass 3).
    const m = v?.malformed as Record<string, unknown> | undefined;
    const malformed = m !== null && typeof m === "object" && count(m.answers) && count(m.bad, m.answers as number) && typeof m.alarm === "boolean"
      ? { answers: m.answers as number, bad: m.bad as number, alarm: m.alarm }
      : null;
    // The job the worker works is the value's; its key must be the one
    // db/pass-stamp.ts's stampKey derives from it (a custom --job prefixed).
    const job = v?.job === undefined ? (suffix === undefined ? null : `${worker}:${suffix}`) : v.job;
    const jobOk = worker === "board-sync" || worker === "sleep"
      ? suffix === undefined && v?.job === undefined
      : suffix !== undefined && typeof job === "string" && JOB_TOKEN.test(job) && r.key === `heartbeat:${job.startsWith(`${worker}:`) ? job : `${worker}:${job}`}`;
    const ok = worker !== undefined && jobOk
      && v !== null && typeof v === "object" && v.v === 1
      && count(v.every_s, 2_147_483) && (v.every_s as number) >= 1
      && typeof v.running === "boolean"
      && (v.outcome === null || v.outcome === "ok" || v.outcome === "failed" || v.outcome === "stopped")
      && (v.ended === undefined || v.ended === true)
      && typeof r.at === "string" && UTC_INSTANT.test(r.at) && Number.isFinite(ageS) && ageS > -FUTURE_SLACK_S;
    if (!ok) {
      ignored++;
      continue;
    }
    const everyS = v!.every_s as number;
    // The scheduler's mark of its sleep (SMD-2678): left off when not of the
    // shape, as a malformed block is — the row still says whether it is alive.
    const s = worker === "sleep" ? (v!.slept as Record<string, unknown> | undefined) : undefined;
    // Its budget word (SMD-2679) only on a sleep that is over, of the list, and left off otherwise.
    const stoppedOn = s !== null && typeof s === "object" && typeof s.to === "string" && (BUDGET_STOPS as readonly unknown[]).includes(s.budget) ? (s.budget as BudgetStop) : undefined;
    // The bound it stopped at, with the word only: the clock's minutes, statement_timeout's seconds.
    const limit = stoppedOn && count(s!.limit, stoppedOn === "clock" ? 10_080 : 86_400) ? (s!.limit as number) : undefined;
    const slept = s !== null && typeof s === "object" && typeof s.from === "string" && UTC_INSTANT.test(s.from) && (s.to === null || (typeof s.to === "string" && UTC_INSTANT.test(s.to)))
      ? { from: s.from, to: s.to as string | null, ...(stoppedOn ? { budget: stoppedOn } : {}), ...(limit !== undefined ? { limit } : {}) }
      : undefined;
    // Its waiting passes and its refusal (SMD-2752), each left off when not
    // of the shape: the passes by name, each once; the refusal of the list.
    const w = worker === "sleep" ? v!.waiting : undefined;
    const waiting = Array.isArray(w) && w.length > 0 && new Set(w).size === w.length && w.every((p) => (SLEEP_PASSES as readonly unknown[]).includes(p))
      ? (w as SleepPass[])
      : undefined;
    // Its passes waiting mid-pass (SMD-2905), left off when not of the shape:
    // the scheduler's by name, each once — re-embed among them since it runs
    // it (SMD-2679 PR 4b), the subject sweep since SMD-3306 PR 6b-1; a
    // follower's its own name alone — the re-tag follower's since SMD-2298 PR
    // 4a-2, its name among the passes ahead of the scheduler's pass (PR 4b).
    const mid = worker === "sleep" || worker === "extract" || worker === "consolidate" || worker === "reembed" || worker === "retag" ? v!.waitingMidPass : undefined;
    const waitingMidPass = Array.isArray(mid) && mid.length > 0 && new Set(mid).size === mid.length
        && mid.every((p) => (SLEEP_PASSES as readonly unknown[]).includes(p)) && (worker === "sleep" || (mid.length === 1 && mid[0] === worker))
      ? (mid as SleepPass[])
      : undefined;
    const refused = typeof v!.refused === "string" && (SLEEP_REFUSALS as readonly string[]).includes(v!.refused) ? (v!.refused as SleepRefusal) : undefined;
    // When each pass's provider last answered a probe and refused nothing (SMD-5704): a pass by name, a time of the
    // stamp's shape; anything else leaves the block off.
    const ans = v!.answered as Record<string, unknown> | undefined;
    const answered = ans !== null && typeof ans === "object" && !Array.isArray(ans) && Object.keys(ans).length > 0
        && Object.entries(ans).every(([p, t]) => (SLEEP_PASSES as readonly string[]).includes(p) && typeof t === "string" && UTC_INSTANT.test(t))
      ? (ans as Partial<Record<SleepPass, string>>)
      : undefined;
    // Its model calls by pass (SMD-3379 PR 2b-2a), left off whole when any part is not of the shape.
    const models = parseModels(v!.models);
    // The supervisor's next try (SMD-3214), on an ended row alone and left off when not of the shape.
    const re = v!.ended === true ? (v!.restart as Record<string, unknown> | undefined) : undefined;
    const restart = re !== null && typeof re === "object" && (re.in_s === null || count(re.in_s, 86_400)) && count(re.code, 255) && count(re.tries)
      ? { inS: re.in_s as number | null, code: re.code as number, tries: re.tries as number }
      : undefined;
    // The thoughts its wakes hold back (SMD-2694), left off when not of the shape.
    const held = worker === "sleep" ? parseHeld(v!.held) : undefined;
    // Its budget and the sleeps stopped on it (SMD-2679), left off when not of the shape.
    const budget = worker === "sleep" ? parseBudget(v!.budget) : undefined;
    // Its passes set aside (SMD-2679 PR 4b), left off when not of the shape.
    const aside = worker === "sleep" ? parseAside(v!.aside) : undefined;
    // A row still live: its passes may be paused or resting, which an ended or stale one speaks for no longer (review pass 2 of SMD-2679).
    const live = v!.ended !== true && v!.outcome !== "stopped" && !(ageS > STALE_AFTER_INTERVALS * everyS);
    // Paused by a live call, on a live row alone, and its held passes, kept on an ended one (SMD-3379 PR 1c); each left off when not of the shape.
    const p = worker === "sleep" && live ? (v!.paused as Record<string, unknown> | undefined) : undefined;
    const paused = p !== null && typeof p === "object" && typeof p.since === "string" && UTC_INSTANT.test(p.since) ? { since: p.since } : undefined;
    // Re-embed left waiting on an outage that made a thought a suspect (SMD-4254): the sleep's, on a live row naming
    // re-embed mid-pass alone, left off when not of the shape.
    const rw = worker === "sleep" && live && waitingMidPass?.includes("reembed") ? (v!.reembedWait as Record<string, unknown> | undefined) : undefined;
    const reembedWait = rw !== null && typeof rw === "object" && typeof rw.since === "string" && UTC_INSTANT.test(rw.since)
        && count(rw.earlierS, 86_400) && count(rw.boundS, 86_400) && (rw.boundS as number) > 0 && count(rw.periodS, 86_400) && (rw.periodS as number) > 0 && count(rw.backoffS)
      ? { since: rw.since, earlierS: rw.earlierS as number, boundS: rw.boundS as number, periodS: rw.periodS as number, backoffS: rw.backoffS as number }
      : undefined;
    // Re-embed's back-off from such waits (SMD-4254 review pass 2): the sleep's, on a live row alone, left off when not of the shape.
    const rb = worker === "sleep" && live ? (v!.reembedBackoff as Record<string, unknown> | undefined) : undefined;
    const reembedBackoff = rb !== null && typeof rb === "object" && typeof rb.until === "string" && UTC_INSTANT.test(rb.until) && count(rb.nextS) && (rb.nextS as number) > 0 && typeof rb.skipped === "boolean"
      ? { until: rb.until, nextS: rb.nextS as number, skipped: rb.skipped }
      : undefined;
    const holds = worker === "sleep" ? parseHolds(v!.holds) : undefined;
    // board-sync's hold on Linear's rate limit (SMD-4133), on a live row alone and left off when not of the shape.
    const lim = worker === "board-sync" && live ? (v!.limited as Record<string, unknown> | undefined) : undefined;
    const limited = lim !== null && typeof lim === "object" && typeof lim.until === "string" && UTC_INSTANT.test(lim.until) && (BOARD_LIMIT_BY as readonly unknown[]).includes(lim.by)
      ? { until: lim.until, by: lim.by as BoardLimited["by"] }
      : undefined;
    // Its own re-embed key (SMD-2679 PR 4b-2), a model's own key or left off.
    const reembedJob = worker === "sleep" && typeof v!.reembedJob === "string" && REEMBED_OWN_KEY.test(v!.reembedJob) ? v!.reembedJob : undefined;
    // Its own re-tag key (SMD-2298 PR 4b-2), a metadata model's own key or left off.
    const retagJob = worker === "sleep" && typeof v!.retagJob === "string" && RETAG_OWN_KEY.test(v!.retagJob) ? v!.retagJob : undefined;
    heartbeats.push({
      key: r.key as string,
      worker: worker!,
      job: job as string | null,
      at: r.at as string,
      ageS: Math.max(0, Math.round(ageS)),
      everyS,
      stale: ageS > STALE_AFTER_INTERVALS * everyS,
      running: v!.running as boolean,
      outcome: v!.outcome as WorkerHeartbeat["outcome"],
      ended: v!.ended === true || v!.outcome === "stopped",
      malformed,
      ...(slept ? { slept } : {}),
      ...(waiting ? { waiting } : {}),
      ...(waitingMidPass ? { waitingMidPass } : {}),
      ...(answered ? { answered } : {}),
      ...(reembedWait ? { reembedWait } : {}),
      ...(reembedBackoff ? { reembedBackoff } : {}),
      ...(refused ? { refused } : {}),
      ...(models ? { models } : {}),
      ...(restart ? { restart } : {}),
      ...(held ? { held } : {}),
      ...(budget ? { budget } : {}),
      ...(aside ? { aside } : {}),
      ...(reembedJob ? { reembedJob } : {}),
      ...(retagJob ? { retagJob } : {}),
      ...(paused ? { paused } : {}),
      ...(holds ? { holds } : {}),
      ...(limited ? { limited } : {}),
      // Only on a live row: a scheduler killed while it waited leaves it, and speaks for nothing (review pass 2).
      ...(worker === "sleep" && v!.resting === true && live ? { resting: true as const } : {}),
    });
  }
  return { heartbeats, ignored, ...(coordinator ? { coordinator } : {}), ...(runner ? { runner } : {}) };
}

/** The heartbeat rows as parseHeartbeats reads them: brain_info's read alone, which the status surface takes (task_status, SMD-3476 PR 3). */
export async function readHeartbeats(sql: SqlTag): Promise<ReturnType<typeof parseHeartbeats>> {
  return parseHeartbeats(await HEARTBEAT_SQL(sql));
}

/** The heartbeat rows, at most fifty — one per worker and job, so a brain holds a handful. */
const HEARTBEAT_SQL = (sql: SqlTag) => sql`
  SELECT key, value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
         extract(epoch FROM now() - updated_at)::float8 AS age_s, count(*) OVER () AS total
    FROM ob1_config WHERE key LIKE 'heartbeat:%' ORDER BY key LIMIT 50`;

export interface ReadOptions {
  /** Read the row counts and the database's size too — brain_info does; preflight, which uses neither, does not. Default true. */
  stats?: boolean;
  /** Ceilings on each statement's run and lock wait, in ms; READ_STATEMENT_TIMEOUT_MS and READ_LOCK_TIMEOUT_MS when unset. */
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
}

/**
 * A read in flight, observable by its caller: the catalog facts once they are
 * in, every guarded read still `pending`, and `abandoned` set by a caller whose
 * deadline has come — the read then starts nothing more, and `snapshotFacts`
 * names what it did not reach as `deadline`.
 */
export interface ReadProgress {
  facts: DatabaseFacts | null;
  pending: Set<string>;
  abandoned: boolean;
}

export const newProgress = (): ReadProgress => ({ facts: null, pending: new Set(), abandoned: false });

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0] || "no message";

/** A failed read's entry: its reason by its SQLSTATE, its message's first line, and the SQLSTATE where the error carries one. */
export function unreadOf(e: unknown): Unread {
  const sqlstate = sqlState(e) || undefined;
  const reason: UnreadReason = sqlstate === "42501" ? "refused" : sqlstate === "57014" || sqlstate === "55P03" ? "timeout" : "error";
  return { reason, message: message(e), ...(sqlstate ? { sqlstate } : {}) };
}

/** pgvector's HNSW `reloptions` (`m=24,ef_construction=100`) — its defaults where unset. */
export function parseHnswOptions(opts: string | null | undefined): { m: number; efConstruction: number } {
  const get = (k: string) => {
    const v = new RegExp(`(?:^|,)${k}=(\\d+)(?:,|$)`).exec(opts ?? "")?.[1];
    return v === undefined ? undefined : Number(v);
  };
  return { m: get("m") ?? 16, efConstruction: get("ef_construction") ?? 64 };
}

// One literal statement per table: an identifier cannot be a bound parameter.
const COUNT_SQL: Record<CountedTable, (sql: SqlTag) => Promise<{ n: number }[]>> = {
  thoughts: (sql) => sql`SELECT count(*)::float8 AS n FROM thoughts`,
  thought_audit: (sql) => sql`SELECT count(*)::float8 AS n FROM thought_audit`,
  thought_chunks: (sql) => sql`SELECT count(*)::float8 AS n FROM thought_chunks`,
  ob1_entities: (sql) => sql`SELECT count(*)::float8 AS n FROM ob1_entities`,
};

/**
 * The board-sync watermark's read. Only a full ISO instant with its offset
 * counts, and only one Postgres reads as a timestamp: a malformed value, a bare
 * date or a word timestamptz accepts ('infinity', 'now') is passed over rather
 * than failing the read or winning the max — the value is a thought's
 * metadata, and the record carries it unguarded (render.ts's AS_RECORD).
 *
 * So is an instant more than an hour past the database's clock. Linear's
 * updatedAt is never in the future, and any write key can set the key: a
 * far-future value would otherwise win the max for good, and one past 9999 in
 * UTC would render a shape boardSyncValue refuses, leaving the field unread
 * for good (review pass 1). The cost is a host clock more than an hour slow,
 * whose watermark lags a fresh move until the clock catches up.
 *
 * The cast sits in an inner CASE, after the validity test, because AND does
 * not order its operands. The pattern is spelled with [0-9], not \d: a Bun
 * template drops the backslash. `metadata ? key` is the GIN index 001 builds.
 *
 * The rule is watermarkMaxSql's, below, over `v`: a tag takes only its own
 * literal, so the text is spelled out here, and test-server holds the two
 * equal. graph-centrality's coverage reads its last_sync by the same builder
 * (SMD-2654), so the two surfaces name one watermark.
 */
export const BOARD_SYNC_SQL = (sql: SqlTag) => sql`
  SELECT to_char(max(CASE WHEN v ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'
                           AND pg_input_is_valid(v, 'timestamptz')
                          THEN CASE WHEN v::timestamptz <= now() + interval '1 hour' THEN v::timestamptz END END) AT TIME ZONE 'UTC',
                 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS w
    FROM (SELECT metadata->>'linear_updated_at' AS v FROM thoughts WHERE metadata ? 'linear_updated_at') s`;

/**
 * BOARD_SYNC_SQL's rule as SQL text, for a read that runs text (SMD-2654):
 * the newest usable instant among a text column's values, in UTC to the
 * millisecond (`…mmmZ`, boardSyncValue's shape), or NULL when none is usable.
 * Usable is the comment above BOARD_SYNC_SQL's: the full ISO pattern,
 * pg_input_is_valid in an inner CASE before the cast, at most an hour past
 * the database's clock. The max is over instants, not the stored text, so
 * two offsets order by the moment they name. `column` is a plain identifier
 * of the caller's query, never input; anything else is refused.
 */
export function watermarkMaxSql(column: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(column)) throw new Error(`watermarkMaxSql: ${JSON.stringify(column)} is not a plain column name`);
  const v = column;
  return `to_char(max(CASE WHEN ${v} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'`
    + ` AND pg_input_is_valid(${v}, 'timestamptz')`
    + ` THEN CASE WHEN ${v}::timestamptz <= now() + interval '1 hour' THEN ${v}::timestamptz END END) AT TIME ZONE 'UTC',`
    + ` 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

/** The watermark as the record carries it: the read's instant, or null when no thought has a usable one. Anything else is a read that did not answer. */
export function boardSyncValue(w: unknown): string | null {
  if (w == null) return null;
  if (typeof w !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(w)) throw new Error(`the board-sync watermark read answered ${typeof w === "string" ? "a value not shaped as an ISO instant" : typeof w}`);
  return w;
}

/** The proposal queue as the record carries it (SMD-2680). */
export interface ProposalQueue {
  pending: number;
  stale: number;
  oldestPendingS: number | null;
  /** Board pairs (the comment above PROPOSALS_SQL): 0 when there is nothing to count; null before 079, when its own read did not answer (`unread` names it), or when this field was not read. */
  boardPairs: number | null;
}

/** The settled parts' queue as the record carries it (SMD-4446 PR 3a-3): counts and a number of seconds, no word of a part. */
export interface SettledPartsQueue {
  pending: number;
  stale: number;
  oldestPendingS: number | null;
}

/** The standing judged relations as the record carries them (SMD-2680). */
export interface StandingRelations {
  related: number;
  evolves: number;
  duplicate: number;
  /** Pairs judged distinct (102, SMD-3117): near neighbours the judge called unrelated, kept apart. Not in the relations' total or the board pairs. */
  distinct: number;
  /** Board pairs (the comment above PROPOSALS_SQL): 0 when there is nothing to count; null before 079, when its own read did not answer (`unread` names it), or when this field was not read. */
  boardPairs: number | null;
}

// A board pair, in the two board-count reads below: the two thoughts are
// filed under two different tickets — coalesce(metadata->>'ticket',
// metadata->>'issue'), the identity node_state and 079 read, so a Linear
// section row (`ticket`) counts as its ticket's — and the board relates them
// in no way, now: 079's consolidation_tickets_linked (child_of, parent_of
// since 169, blocks, blocked_by, relates_to) says no, and no active Linear
// duplicate_of joins them either way. 079 leaves
// duplicate_of out on purpose, for the judge — a duplicate pair stays a
// candidate — but a pair Linear marks duplicate is linked as far as a reader
// of this count is concerned (review pass 2). A link made after a verdict does
// not move its row (a text move makes one stale, 063, or a request, 175), so the link is
// read here, not assumed. Before 079 the count is not taken (null): the rule
// it applies is not there.
//
// The board pairs are reads of their own, after the rest (review pass 2):
// 079's predicate is 0.1–0.2 ms a call where it looks a link up (079's note)
// and more on a ticket many links point at; measured, one statement passed the
// health cap at about 45k pending rows — and a timeout then takes the board
// count alone, not the queue beside it.

/** The queue: the pending and stale rows. */
const PROPOSALS_SQL = (sql: SqlTag) => sql`
  SELECT count(*) FILTER (WHERE p.status = 'pending')::int AS pending,
         count(*) FILTER (WHERE p.status = 'stale')::int AS stale,
         extract(epoch FROM now() - min(p.judged_at) FILTER (WHERE p.status = 'pending'))::float8 AS oldest_s
    FROM supersession_proposals p
   WHERE p.status IN ('pending', 'stale')`;

/**
 * The settled parts' queue (SMD-4446 PR 3a-3): the pending and the stale rows of 151's table, as the proposals' read
 * counts its own. The decided ones are history and are not counted. The WHERE changes no count, each being FILTERed
 * by its status: it is there so that the listing's index (settled_parts_listing_idx, which leads with the status)
 * can keep the read to the undecided rows once decided ones stand beside them. That bounds nothing yet: while no
 * surface decides a part, every part a decide-mode pass records is undecided, and the read counts them all on every
 * keyed /health, brain_info and preflight start. Measured on PostgreSQL 16 over 30,000 parts (review pass 3: the
 * index was said to serve the read, with nothing measured). With 2,000 of them undecided the read goes through the
 * index: 1,527 buffers before a vacuum, the undecided rows standing on every page of the heap, and 28 after one,
 * the index alone. With all 30,000 undecided it reads the whole heap, 2,834 buffers, with the index or without,
 * and the index's 328 once the table is vacuumed. It walks every undecided part either way. The proposals' read
 * above has the same shape. SMD-4634 bounds both.
 *
 * Review pass 5: the two states are not one heap. The first was read on 1,500 pages. The measurement made the second
 * by setting the 28,000 decided rows pending, each a new row version, and the heap was 2,834 pages by then: its two
 * figures are that grown heap's. The same 30,000 rows stood on the 1,500 pages before that update.
 *
 * The age is taken over the pending parts judged at a finite time (review pass 7). Nothing holds judged_at finite:
 * record_settled_part takes no time, but a row written by hand can carry '-infinity' or 'infinity', and 151's
 * trigger refuses the UPDATE that would mend it. Taken over every pending part, the age failed the whole statement
 * for one such part: PostgreSQL 16 refuses to subtract an infinite time (22008), so both counts went unread with
 * it; 17 answers an infinite age, which the value refuses as no number. Such a part is still counted, and where no
 * pending part's time is finite the age is null, which the row says as "at an unknown time". The proposals' read
 * above subtracts the same way and is not changed here.
 */
const SETTLED_PARTS_SQL = (sql: SqlTag) => sql`
  SELECT count(*) FILTER (WHERE s.status = 'pending')::int AS pending,
         count(*) FILTER (WHERE s.status = 'stale')::int AS stale,
         extract(epoch FROM now() - min(s.judged_at) FILTER (WHERE s.status = 'pending' AND isfinite(s.judged_at)))::float8 AS oldest_s
    FROM settled_parts s
   WHERE s.status IN ('pending', 'stale')`;

/**
 * The priority review's findings (SMD-3671 PR 2): the pending by kind, the oldest pending one's age, and the decided in
 * 30 days — the rows it counts alone: decided findings stay as history, so the table grows while these do not. Read
 * once, grouped by kind.
 */
const PRIORITY_FINDINGS_SQL = (sql: SqlTag) => sql`
  SELECT COALESCE(sum(g.n), 0)::int AS pending,
         extract(epoch FROM now() - min(g.oldest))::float8 AS oldest_s,
         COALESCE(jsonb_object_agg(g.kind, g.n) FILTER (WHERE g.n > 0), '{}'::jsonb) AS by_kind,
         COALESCE(sum(g.decided), 0)::int AS decided_30d
    FROM (SELECT f.kind, count(*) FILTER (WHERE f.status = 'pending')::int AS n, min(f.found_at) FILTER (WHERE f.status = 'pending') AS oldest,
                 count(*) FILTER (WHERE f.decided_at >= now() - interval '30 days')::int AS decided
            FROM priority_findings f
           WHERE f.status = 'pending' OR f.decided_at >= now() - interval '30 days'
           GROUP BY f.kind) g`;

/** The pending rows that pair two tickets the board does not link. */
const PROPOSALS_BOARD_SQL = (sql: SqlTag) => sql`
  SELECT count(*) FILTER (WHERE x.ka <> x.kb
                            AND NOT consolidation_tickets_linked(x.am, x.bm)
                            AND NOT EXISTS (SELECT 1 FROM thought_facets d JOIN thoughts dh ON dh.id = d.thought_id
                                             WHERE d.kind = 'link' AND d.valid_until IS NULL AND d.payload->>'system' = 'linear' AND d.payload->>'relation' = 'duplicate_of'
                                               AND (coalesce(dh.metadata->>'ticket', dh.metadata->>'issue'), d.payload->>'target') IN ((x.ka, x.kb), (x.kb, x.ka))))::int AS n
    FROM (SELECT o.metadata AS am, n.metadata AS bm,
                 coalesce(o.metadata->>'ticket', o.metadata->>'issue') AS ka, coalesce(n.metadata->>'ticket', n.metadata->>'issue') AS kb
            FROM supersession_proposals p
            JOIN thoughts o ON o.id = p.older_id
            JOIN thoughts n ON n.id = p.newer_id
           WHERE p.status = 'pending') x`;

// ── The work threads' census (SMD-3306 PR 7a-2c) ────────────────────────────
//
// Whether each thread's standing edges (migration 120) are the ones its thoughts want, edge by edge, as thread_relink
// reads them — one definition for db/threads.ts --status, brain_info and preflight's threads row.
//
// A thread is the thoughts holding one standing subject key (111), in created_at order, ties by id; it wants an
// `evolves` edge of origin `thread` from each member to the one before it. A count alone would pass a thread linked
// wrong with the right number of edges, so the census compares the edges themselves. A key whose standing edges differ
// from its thread's is unlinked: a thread the upgrade has not linked yet, a gap a delete left, or a raw writer's change
// (120's NOT HERE). A key no thought holds that still carries edges is orphaned.
//
// The maintainer's decision (2026-11-08): brain_info and preflight read it bounded and exact. The standing subjects are
// walked in key order through 111's key index, at most `bound` rows; a key the bound cuts is left out, so every key
// read is read whole. The thread edges are walked the same way through 120's key index, at most `bound` rows; a key
// their bound cuts is left out too, and every key from the first cut on, of either walk. So what is read is exact, and
// `complete` says whether it was all: past the bound it is the keys before the first cut alone. A brain the upgrade
// left unlinked shows in any thread among the keys read; a gap a delete left shows only within them —
// db/threads.ts --status reads with no bound.

/** How many standing subjects, and how many thread edges, a bounded census reads at most. */
export const THREAD_CENSUS_BOUND = 10_000;
/** A census with no bound (db/threads.ts --status): a LIMIT no table reaches. */
export const UNBOUNDED = Number.MAX_SAFE_INTEGER;
/** How many differing keys the census names, in key order. */
export const THREAD_CENSUS_NAMED = 10;
/** The owner's run that links the threads, as the Threads row and preflight's threads row name it. */
const THREADS_LINK = "cd db && bun threads.ts --url <the owner's connection string>";

/**
 * The census as read: the threads (keys held by two thoughts or more) and the thoughts in them (a place in each thread:
 * a thought with a set of subjects, 130, counts in each of its threads); the edges standing and the edges a whole
 * linking leaves (each thread's thoughts less one); the keys whose edges differ (`unlinked`, a key a thought holds;
 * `orphaned`, one none holds) and the first of them, in key order; how many subject keys were read (an orphaned key
 * before the cut is read too, and counted in `orphaned` and `standing` alone); and whether the census read every
 * standing subject and thread edge (`complete`), or stopped at the bound.
 */
export type ThreadCensus = {
  threads: number; thoughts: number; standing: number; whole: number;
  unlinked: number; orphaned: number; first: string[];
  keys: number; complete: boolean;
};

const n = (v: unknown, field: string): number => {
  const x = typeof v === "string" ? Number(v) : v;
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 0) throw new Error(`the thread census answered a ${field} that is not a count`);
  return x;
};

/** The census's row → ThreadCensus; throws on a row not of its shape. */
export function threadCensusValue(r: Record<string, unknown> | undefined): ThreadCensus {
  if (!r) throw new Error("the thread census answered no row");
  const first = Array.isArray(r.first) ? r.first.filter((k): k is string => typeof k === "string") : [];
  const c = {
    threads: n(r.threads, "thread count"), thoughts: n(r.thoughts, "thought count"), standing: n(r.standing, "edge count"), whole: n(r.whole, "wanted edge count"),
    unlinked: n(r.unlinked, "unlinked count"), orphaned: n(r.orphaned, "orphaned count"), first,
    keys: n(r.keys, "key count"), complete: r.complete === true,
  };
  // Each thread wants one edge fewer than its thoughts, so the edges wanted are the thoughts less the threads — unless
  // the join to thoughts lost members: a thoughts table earlier on this role's search_path than the brain's. Said as
  // an error, never every thread unlinked (review pass 3).
  if (c.whole !== c.thoughts - c.threads)
    throw new Error(`the thread census found ${c.whole} edge(s) wanted for ${c.threads} thread(s) of ${c.thoughts} thought(s): its join to thoughts lost members — a thoughts table earlier on this role's search_path than the brain's?`);
  return c;
}

/**
 * Reads the census, at most `bound` standing subjects and `bound` thread edges (UNBOUNDED: all). One statement. Throws
 * what Postgres throws, and when its join to thoughts lost members (threadCensusValue). A brain before 120 has no
 * thread edges and reads every thread unlinked, so a caller asks only where 120 stands.
 */
export async function threadCensus(sql: SqlTag, bound: number = THREAD_CENSUS_BOUND): Promise<ThreadCensus> {
  const rows = await sql`
    WITH s_all AS (
      SELECT payload->>'key' AS key, thought_id
        FROM thought_facets WHERE kind = 'subject' AND valid_until IS NULL
       ORDER BY payload->>'key' LIMIT ${bound}::bigint + 1
    ), s_cut AS (
      SELECT key FROM s_all ORDER BY key OFFSET ${bound}::bigint LIMIT 1
    ), e_all AS (
      SELECT payload->>'key' AS key, thought_id AS newer, (payload->>'target')::uuid AS older
        FROM thought_facets
       WHERE kind = 'relation' AND valid_until IS NULL AND payload ? 'key'
       -- No condition on the subjects' cut here (review pass 1): a value from another CTE is no index condition, so
       -- it filtered every edge the walk met and the LIMIT never stopped it — 4.3M rows at 5M thoughts. Unfiltered,
       -- the walk stops at bound + 1, and LEAST below takes the subjects' cut wherever it comes first, the same keys.
       ORDER BY payload->>'key' LIMIT ${bound}::bigint + 1
    ), e_cut AS (
      SELECT key FROM e_all ORDER BY key OFFSET ${bound}::bigint LIMIT 1
    ), upto AS (
      -- The first cut, of the subjects' walk or the edges': every key before it is read whole on both sides.
      SELECT LEAST((SELECT key FROM s_cut), (SELECT key FROM e_cut)) AS key
    ), s AS (
      SELECT s_all.* FROM s_all, upto WHERE upto.key IS NULL OR s_all.key < upto.key
    ), k AS (
      SELECT key, count(*)::int AS n FROM s GROUP BY key
    ), want AS (
      SELECT w.key, w.newer, w.older FROM (
        SELECT s.key, s.thought_id AS newer, lag(s.thought_id) OVER (PARTITION BY s.key ORDER BY t.created_at, t.id) AS older
          FROM s JOIN thoughts t ON t.id = s.thought_id) w
       WHERE w.older IS NOT NULL
    ), have AS (
      SELECT e_all.key, e_all.newer, e_all.older FROM e_all, upto WHERE upto.key IS NULL OR e_all.key < upto.key
    ), differ AS (
      SELECT key FROM (SELECT key, newer, older FROM want EXCEPT SELECT key, newer, older FROM have) missing
      UNION
      SELECT key FROM (SELECT key, newer, older FROM have EXCEPT SELECT key, newer, older FROM want) stray
    )
    SELECT (SELECT count(*) FROM k WHERE n >= 2)::int AS threads,
           (SELECT coalesce(sum(n), 0) FROM k WHERE n >= 2)::int AS thoughts,
           (SELECT count(*) FROM have)::int AS standing,
           (SELECT count(*) FROM want)::int AS whole,
           (SELECT count(*) FROM differ d WHERE EXISTS (SELECT 1 FROM k WHERE k.key = d.key))::int AS unlinked,
           (SELECT count(*) FROM differ d WHERE NOT EXISTS (SELECT 1 FROM k WHERE k.key = d.key))::int AS orphaned,
           (SELECT array_agg(key ORDER BY key) FROM (SELECT key FROM differ ORDER BY key LIMIT ${THREAD_CENSUS_NAMED}::int) f) AS first,
           (SELECT count(*) FROM k)::int AS keys,
           (SELECT key IS NULL FROM upto) AS complete`;
  return threadCensusValue(rows[0]);
}

/** The standing relations by word, and the pairs judged distinct (102) beside them. */
const RELATIONS_SQL = (sql: SqlTag) => sql`
  SELECT count(*) FILTER (WHERE f.payload->>'relation' = 'related')::int AS related,
         count(*) FILTER (WHERE f.payload->>'relation' = 'evolves')::int AS evolves,
         count(*) FILTER (WHERE f.payload->>'relation' = 'duplicate')::int AS duplicate,
         count(*) FILTER (WHERE f.payload->>'relation' = 'distinct')::int AS "distinct"
    FROM thought_facets f
   -- The judge's alone: a work thread's edges (origin thread, 120) are the subjects' (SMD-3306).
   WHERE f.kind = 'relation' AND f.valid_until IS NULL AND f.payload->>'origin' = 'judged'`;

/**
 * The standing relations that pair two tickets the board does not link. The
 * target is cast only on a relation row, whose target 084's trigger checked is
 * a thought's id — a link facet's target is an identity such as SMD-12. A
 * standing relation's target exists: 084 closes a relation when its target is
 * deleted. A distinct (102) is no board pair: two tickets judged apart are
 * nothing to link (SMD-3117).
 */
const RELATIONS_BOARD_SQL = (sql: SqlTag) => sql`
  SELECT count(*) FILTER (WHERE x.ka <> x.kb
                            AND NOT consolidation_tickets_linked(x.am, x.bm)
                            AND NOT EXISTS (SELECT 1 FROM thought_facets d JOIN thoughts dh ON dh.id = d.thought_id
                                             WHERE d.kind = 'link' AND d.valid_until IS NULL AND d.payload->>'system' = 'linear' AND d.payload->>'relation' = 'duplicate_of'
                                               AND (coalesce(dh.metadata->>'ticket', dh.metadata->>'issue'), d.payload->>'target') IN ((x.ka, x.kb), (x.kb, x.ka))))::int AS n
    FROM (SELECT h.metadata AS am, t.metadata AS bm,
                 coalesce(h.metadata->>'ticket', h.metadata->>'issue') AS ka, coalesce(t.metadata->>'ticket', t.metadata->>'issue') AS kb
            FROM thought_facets f
            JOIN thoughts h ON h.id = f.thought_id
            JOIN thoughts t ON t.id = CASE WHEN f.kind = 'relation' THEN (f.payload->>'target')::uuid END
           WHERE f.kind = 'relation' AND f.valid_until IS NULL AND f.payload->>'origin' = 'judged'
             AND f.payload->>'relation' IS DISTINCT FROM 'distinct') x`;

/**
 * What a refusal names: `permission denied for table X` or `for function X`,
 * as Postgres words it (a table unqualified), or null for another message.
 * The table row and preflight's remedy name what was refused (review pass 2).
 */
export function deniedObject(message: string): { kind: "table" | "function"; name: string } | null {
  const m = /permission denied for (table|function) (\w+)/i.exec(message);
  return m ? { kind: m[1].toLowerCase() as "table" | "function", name: m[2] } : null;
}

/** A count the record may carry: a safe integer at least 0, or a read that did not answer. */
function countOf(field: string, n: unknown): number {
  const v = typeof n === "string" ? Number(n) : n;
  if (!count(v)) throw new Error(`the ${field} read answered ${typeof n === "number" || typeof n === "string" ? "a value that is not a count" : typeof n}`);
  return v;
}

/**
 * A review queue as the record carries it: its two counts, and a whole number of seconds for the oldest pending row.
 * One body for the proposals' queue and the settled parts' (SMD-4446 PR 3a-3, review pass 3: the second was the first
 * statement for statement, and the reason below had been corrected in the copy alone).
 *
 * The age is held at 0 where it is negative, which needs no clock fault. The read's now() is when its own transaction
 * began, and judged_at when the row's write began: a row whose write began after the read's transaction and committed
 * before this statement ran is seen, with a negative age.
 */
function queueValue(field: string, row: { pending?: unknown; stale?: unknown; oldest_s?: unknown } | undefined): { pending: number; stale: number; oldestPendingS: number | null } {
  if (!row) throw new Error(`the ${field} read answered no row`);
  const pending = countOf(field, row.pending);
  const age = row.oldest_s == null ? null : Number(row.oldest_s);
  if (age !== null && !Number.isFinite(age)) throw new Error(`the ${field} read answered an age that is not a number`);
  return { pending, stale: countOf(field, row.stale), oldestPendingS: pending === 0 || age === null ? null : Math.max(0, Math.round(age)) };
}

/** The proposals' queue as the record carries it. The board pairs are their own read's (boardPairsValue), filled in after. */
export function proposalsValue(row: Parameters<typeof queueValue>[1]): ProposalQueue {
  return { ...queueValue("proposals", row), boardPairs: null };
}

/** The settled parts' queue as the record carries it (SMD-4446 PR 3a-3). */
export function settledPartsValue(row: Parameters<typeof queueValue>[1]): SettledPartsQueue {
  return queueValue("settled parts", row);
}

/** `byKind.other`: pending findings of kinds this server does not know (a brain migrated ahead), so the counts sum to `pending`. */
export type PriorityFindingsFact = { pending: number; oldestPendingS: number | null; byKind: Record<FindingKind, number> & { other: number }; decided30d: number };
/**
 * The priority review's findings as the record carries them (SMD-3671 PR 2): counts, the pending by kind, and a whole
 * number of seconds for the oldest pending one, held at 0 where it is negative, as queueValue holds a queue's: a
 * finding whose scan began after this read's transaction and committed before its statement ran is seen so (review
 * pass 3 of SMD-4446 PR 3a-3: this gave a clock moved back as the reason).
 */
export function priorityFindingsValue(row: { pending?: unknown; oldest_s?: unknown; by_kind?: unknown; decided_30d?: unknown } | undefined): PriorityFindingsFact {
  if (!row) throw new Error("the priority findings read answered no row");
  const pending = countOf("priority findings", row.pending);
  const age = row.oldest_s == null ? null : Number(row.oldest_s);
  if (age !== null && !Number.isFinite(age)) throw new Error("the priority findings read answered an age that is not a number");
  const by = isRecord(row.by_kind) ? row.by_kind : null;
  if (!by) throw new Error("the priority findings read answered no counts by kind");
  // Each of 142's kinds, none pending a 0; any other kind's count summed into `other`.
  const known = Object.fromEntries(FINDING_KINDS.map((k) => [k, countOf("priority findings", by[k] ?? 0)])) as Record<FindingKind, number>;
  const other = Object.entries(by).filter(([k]) => !isFindingKind(k)).reduce((n, [, v]) => n + countOf("priority findings", v), 0);
  return {
    pending, oldestPendingS: pending === 0 || age === null ? null : Math.max(0, Math.round(age)),
    byKind: { ...known, other },
    decided30d: countOf("priority findings", row.decided_30d),
  };
}

/**
 * A preflight row that advises and never fails: ok, a warning with its remedy,
 * or a skip. The rows read off one of brain_info's facts (threadsRow,
 * priorityFindingsRow, settledPartsRow) and telemetry's are this shape (SMD-5391).
 */
export type AdvisoryRow = { status: "ok" | "warn" | "skip"; detail: string; fix?: string };

/**
 * A preflight row for a fact its read did not get (`unread`): a warning with the remedy for its reason — the grant the
 * read needs when refused, the search path when its table is out of the role's sight, a wait when a lock or the cap
 * stopped it or the whole read's deadline came first, else the tables it reads. One shape for the rows read off these facts (threadsRow, priorityFindingsRow, settledPartsRow).
 */
export function unreadRow(u: Unread, fixes: { refused: string; timeout: string; reads: string }): { status: "warn"; detail: string; fix: string } {
  return {
    status: "warn", detail: `could not verify: ${u.message}`,
    fix: u.reason === "refused" ? fixes.refused
      : u.reason === "invisible" ? "Put that schema on the server role's search_path (ALTER ROLE … SET search_path), or GRANT USAGE on it."
      : u.reason === "timeout" ? fixes.timeout
      : u.reason === "deadline" ? "The whole read's time ran out before this read was reached: run again once the slower reads before it have finished."
      : `The check reads ${fixes.reads}; the message says why it failed.`,
  };
}

/** The priority group's grant, as preflight's priority row and the priority findings row name it: one remedy. */
export const PRIORITY_GRANT_FIX = "Grant the priority group (SMD-3663): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups priority (db/README.md, Grants for a capturing role).";

/**
 * The priority findings, in one wording for brain_info's row and preflight's (SMD-3671 PR 2): ok with the pending by
 * kind and the oldest's age, and the decided in 30 days; a skip before 142; a warning when the read was refused or did
 * not answer — a queue, not a fault, so pending findings never warn. A function of the fact alone, as threadsRow is.
 */
export function priorityFindingsRow(f: PriorityFindingsFact | null, u: Unread | undefined): AdvisoryRow {
  if (f === null) {
    if (!u) return { status: "skip", detail: "not checked — priority_findings does not exist (migration 142 not applied)" };
    return unreadRow(u, { refused: PRIORITY_GRANT_FIX, timeout: "A migration or a long transaction may hold priority_findings; run preflight again once it has finished.", reads: "priority_findings" });
  }
  const decided = f.decided30d ? `; ${f.decided30d} decided in the last 30 days` : "";
  if (f.pending === 0) return { status: "ok", detail: `none pending${decided}` };
  const kinds = [...FINDING_KINDS.filter((k) => f.byKind[k] > 0).map((k) => `${f.byKind[k]} ${k}`),
    ...(f.byKind.other > 0 ? [`${f.byKind.other} of kinds this server does not know`] : [])].join(", ");
  const oldest = f.oldestPendingS === null ? "at an unknown time" : `${ago(f.oldestPendingS)} ago`;
  return { status: "ok", detail: `${f.pending} pending (${kinds}), the oldest found ${oldest}${decided} — an operator key reviews them: list_priority_findings, then review_priority_finding for each` };
}

/** The server group's grant on the parts' store, as the settled parts row names it (settledPartsRow, below). */
const PARTS_GRANT_FIX = "Grant the server's role SELECT on settled_parts — the server group's row (SMD-4446, migration 151): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,server (db/README.md, Grants for a capturing role).";

/** What a timeout of the settled parts' read is answered with (settledPartsRow, below): a lock where the error was a lock's, or else both things it can be. */
const PARTS_LOCKED = "A migration or a long transaction holds a lock on settled_parts: run preflight again once it has finished.";
const PARTS_CAPPED = "The count outran the statement cap: it reads every undecided part. Count them with no cap of this read's: cd db && bun consolidate.ts --url <the owner's connection string> --status. If the role's or the database's own statement_timeout is shorter than the count, that is the cap.";
const PARTS_OR_LOCKED = "Or the read waited on a lock for as long: a migration or a long transaction holds settled_parts, and preflight run again once it has finished reads it.";
/**
 * The settled parts' queue, in one wording for brain_info's row and preflight's (SMD-4446 PR 3a-3): ok with the pending,
 * the oldest's age and the stale, and where each part is shown; a skip where the record holds no table; a warning when
 * the read was refused or did not answer. A queue, not a fault, so a pending or a stale part never warns. A function
 * of the fact alone, as priorityFindingsRow is: preflight's row asks the ledger before it takes this skip
 * (settledPartsCheck), and fails or warns instead where 151 is recorded or the ledger was not read.
 *
 * A read that timed out is answered by what stopped it where its error says which: a lock's timeout with the wait for
 * the migration or the long transaction that holds it, and any other timeout with both things it can be, the statement
 * cap, which the count outran, and a wait on a lock as long. Review pass 3: one paragraph
 * answered both, and its one step for the cap was to apply the listing's migration "where the ledger stops short",
 * which is nowhere on a stack brain, whose migrator runs before preflight. The count can be read with no cap of
 * this read's, and the row says how. A timeout's remedies name no migration by number.
 *
 * Review pass 4: a lock is the whole answer only where Postgres says a lock stopped the read. A statement timeout
 * was answered with the cap alone, and a wait on a lock ends as one wherever the role's or the database's own
 * statement_timeout is no longer than this read's second for a lock: the row then told the operator to count a
 * table that a migration held. Every timeout that names no lock gets both answers now, a statement's among them.
 *
 * Review pass 5: which it was is read from the SQLSTATE the entry keeps (55P03 is a lock's). It was read from the
 * message's English words, and a server whose lc_messages is another language says a lock's timeout in other words:
 * the row then led with the cap. An entry with no SQLSTATE gets both answers.
 */
export function settledPartsRow(f: SettledPartsQueue | null, u: Unread | undefined): AdvisoryRow {
  if (f === null) {
    if (!u) return { status: "skip", detail: "not checked — settled_parts does not exist (migration 151 not applied)" };
    const timeout = u.sqlstate === "55P03" ? PARTS_LOCKED : `${PARTS_CAPPED} ${PARTS_OR_LOCKED}`;
    return unreadRow(u, { refused: PARTS_GRANT_FIX, timeout, reads: "settled_parts" });
  }
  if (f.pending === 0 && f.stale === 0) return { status: "ok", detail: "none pending" };
  const LIST = "cd db && bun consolidate.ts --url $DATABASE_URL --parts";
  // Stale alone: the default listing is the pending one's, so the row names the status that shows them.
  if (f.pending === 0) return { status: "ok", detail: `none pending; ${f.stale} stale — the list_settled_parts tool with status stale, or ${LIST} stale, shows each` };
  const oldest = f.oldestPendingS === null ? "at an unknown time" : `${ago(f.oldestPendingS)} ago`;
  return { status: "ok", detail: `${f.pending} pending, the oldest judged ${oldest}${f.stale ? `; ${f.stale} stale` : ""} — the list_settled_parts tool, or ${LIST}, shows each with its two quotes${f.stale ? " (status stale, or --parts stale, for the stale ones)" : ""}` };
}

/**
 * What the migrator's re-run does not mend: a parts' table that was renamed (SMD-4446 PR 3a-3, review pass 4). Run on
 * PostgreSQL 16, the re-run made a new, empty settled_parts with its primary key alone: the three indexes 151 and the
 * listing's file make stayed on the renamed table, whose names they keep, the run exited 0, and a part's write then
 * raised 42P10. The row then has an empty table to count, and reads ok.
 *
 * Review pass 5: the sentence leads the remedy. It stood after the re-run's, so an operator who ran the remedy's first
 * sentence had made that table before reading this one. No row finds a parts' table that stands without its indexes,
 * which is what a re-run reached another way leaves: SMD-4805.
 *
 * Review pass 6: and a table moved to another schema (ALTER TABLE … SET SCHEMA, or a restore that lands it there),
 * which the sentence did not name: no table stands under another name then, so its reader took the re-run. Run on
 * PostgreSQL 16, index names being a schema's own, that re-run made a whole public.settled_parts with its key and its
 * three indexes, empty, and exited 0; this row and brain_info's then read "none pending"; the parts stayed in the
 * other schema; and the move back was refused (42P07: the re-run's table holds the name in public). The sentence
 * names the schema and the move back beside the rename.
 *
 * SMD-4446 PR 3c-1's review pass 6: the sentence counts no index. It said "the three indexes 151 and the listing's
 * file make", true of the cut that wrote it and one short at this one, whose migration makes a fourth; counted, it
 * is short again at the next file that makes one. (The runs above are of their own cuts: three indexes then.)
 */
const PARTS_RENAMED = "First look for the table under another name, and in another schema. If it still stands, put it back and run nothing more (ALTER TABLE <that name> RENAME TO settled_parts, or ALTER TABLE <that schema>.settled_parts SET SCHEMA public): a re-run beside a renamed table makes a new, empty settled_parts, the indexes 151 and the files after it make keep their names on the old table, so the new one is made without them, and every part's write then fails; a re-run beside a table in another schema makes a whole one in public, empty, over which this row reads ok while the parts stay where they are, and the move back is then refused. If it stands under no name and in no schema:";

/**
 * Preflight's settled parts row, every state of it decided here (SMD-4446 PR 3a-3, review pass 5). Three things are
 * asked: whether settled_parts stands in public, by preflight's own question to the catalog, put after it read the
 * ledger; whether the ledger records 151; and the record's read of the queue.
 *
 * - The question failed: a warning with its message, as the validity and the subject repository rows answer theirs.
 * - No table, and the ledger records 151 (dropped by hand, lost in a restore, renamed, moved to another schema): a
 *   failure. Where the ledger
 *   could not be read, a warning that says so. Else the skip: 151 is not applied, whatever another schema holds
 *   under the name.
 * - The table stands: the record's row (settledPartsRow), the queue or why its read did not answer. A record that
 *   saw no table at all, beside a catalog that now shows one, is a table made between the two reads, as a migration
 *   committing makes it: a warning to run again, where the row said "migration 151 not applied" of a table it had
 *   just seen.
 *
 * Passes 3 and 4 wrote these arms into preflight's block one at a time, and the fifth review found five more things
 * in that branch, wrong or held by no row. They are one function so that test-server asks every cell of it;
 * preflight's own rows hold that it is called with what preflight read. brain_info's row decides none of this: with
 * no table it says so and names this row (settledPartsLine). One state the two still say differently: public's table
 * gone and a table of the name in another schema. This row fails or skips by the ledger. The record, by its rule for
 * every table it knows, calls the name not resolved for this role where that schema is off the role's path, and
 * brain_info's row says that; where it is on the path the record reads that other table, its counts or, where its
 * shape differs, "not read" (review pass 6: this said the first of every such table; SMD-4806 has both).
 */
export function settledPartsCheck(c: {
  /** Whether settled_parts stands in public, or the message of the question that failed. */
  stands: boolean | { error: string };
  /** Whether the ledger records 151: true, false (read and it does not, or no ledger stands), or why the ledger was not read. */
  recorded: boolean | { unread: string };
  queue: SettledPartsQueue | null;
  unread: Unread | undefined;
  /** Preflight's by-the-ledger remedy for 151 (its ledgerRemedy): the re-run, the apply, or both where the ledger was not read. */
  remedy: string;
  /**
   * The decision's forms (SMD-4446 PR 3b-2), where this run could ask the catalog: whether the part decisions' file's
   * seven-argument review_settled_part stands in public, which is the form this server calls; how many functions of
   * that name stand there; whether the ledger records that file; and the remedy, which names it. Absent where the
   * question was not asked or failed: the row is then the queue's alone, as it was.
   */
  decision?: { current: boolean; forms: number; recorded: boolean | { unread: string }; remedy: string };
}): { status: "ok" | "warn" | "skip" | "fail"; detail: string; fix?: string } {
  if (typeof c.stands !== "boolean") return { status: "warn", detail: `could not verify: ${c.stands.error}`, fix: "The check asks the catalog whether settled_parts stands in public; the message says why it failed." };
  if (!c.stands) {
    const FAULTS = "every read and write of a settled part faults";
    const fix = `${PARTS_RENAMED} ${c.remedy}`;
    if (c.recorded === true) return { status: "fail", detail: `migration 151's settled_parts missing though the ledger records 151; ${FAULTS}`, fix };
    if (c.recorded !== false) return { status: "warn", detail: `settled_parts missing, and ${c.recorded.unread}, so whether migration 151 is recorded is unknown; if it is, ${FAULTS}`, fix };
    return settledPartsRow(null, undefined);
  }
  if (c.queue === null && !c.unread) {
    return { status: "warn", detail: "could not verify: settled_parts was made between this run's two reads (the brain's facts found no table, the catalog then one), as a migration committing makes it",
      fix: "Run preflight again once the migrator has finished." };
  }
  const row = settledPartsRow(c.queue, c.unread);
  // The decision, said on a row that is otherwise the queue's: a row that already warns keeps its own cause.
  const d = c.decision;
  if (!d || row.status !== "ok") return row;
  // The form this server calls is away. On a brain from before its file nothing is wrong that this row can say:
  // the migrator applies it, and until then review_settled_part's own fault names the file.
  if (!d.current) {
    if (d.recorded === true) return { status: "fail", detail: `${row.detail}; ${PART_DECISION_MISSING}`, fix: d.remedy };
    // The ledger stands and could not be read: whether it records the file is unknown, as for 151's table above
    // (review pass 1: this read as "not recorded", and the row said ok).
    return d.recorded === false ? row : { status: "warn", detail: `${row.detail}; the seven-argument review_settled_part is missing, and ${d.recorded.unread}, so whether its migration is recorded is unknown; if it is, every review_settled_part faults`, fix: d.remedy };
  }
  // 151 applied again by hand over the part decisions' file (preflight's own remedy for 067 asks for it, and names
  // the file to apply after): its six-argument form stands beside the seven-argument one. Measured for that file: a
  // call of six arguments or fewer is refused as not unique, and one of seven is made.
  return d.forms > 1 ? { status: "warn", detail: `${row.detail}; ${PART_DECISION_BESIDE}`, fix: d.remedy } : row;
}
/** The settled parts row's words where the form of the decision this server calls is missing though the ledger records its file. */
export const PART_DECISION_MISSING = "the seven-argument review_settled_part is missing though the ledger records its migration: every review_settled_part faults";
/** …and where an older form stands beside it. */
export const PART_DECISION_BESIDE = "an older review_settled_part stands beside the seven-argument one (151 re-applied by hand over the file that changed its arguments): a decision called with six arguments or fewer, as SQL by hand calls it, is refused as not unique, while this server's, which passes seven, is made";

/** The standing relations as the record carries them. */
export function relationsValue(row: { related?: unknown; evolves?: unknown; duplicate?: unknown; distinct?: unknown } | undefined): StandingRelations {
  if (!row) throw new Error("the relations read answered no row");
  return { related: countOf("relations", row.related), evolves: countOf("relations", row.evolves), duplicate: countOf("relations", row.duplicate), distinct: countOf("relations", row.distinct), boardPairs: null };
}

/** A board-pair read's answer: a count, or a read that did not answer. */
export function boardPairsValue(field: string, row: { n?: unknown } | undefined): number {
  return countOf(field, row?.n);
}

// ── What became of a finding posted to the board (SMD-2682) ─────────────────
//
// db/board-findings.ts posts a consolidation finding between two tickets the
// board does not link as one Linear comment, and records each (ticket pair,
// word) in board_findings_posted (087, SMD-2681). Whether those comments were
// worth a maintainer's attention is read from what the brain already holds,
// never asked of Linear:
//
//   * the board linked the pair since — an active Linear link either way,
//     079's set (child_of, parent_of since 169, blocks, blocked_by,
//     relates_to) or duplicate_of, the rule the finding was posted under,
//     read now. A pair is posted only unlinked as the brain knows it; a link
//     Linear made without moving either ticket's updatedAt reaches the brain
//     at board-sync's next --full pass, after the post, and counts as an
//     answer then — the brain cannot tell it from one made after the comment;
//   * an outdates finding's proposals (029) were accepted or rejected, or
//     when the pass first settled them since the judge last asserted them
//     (091's record, kept across 067's reopen);
//   * a relation finding's facet (084) still stands, re-judged or not, at
//     the same word, or when the judge stopped saying it.
//
// db/board-findings.ts --report prints the same rows one by one, from this
// read and findingOutcome, so the CLI and brain_info cannot disagree.

/** An open finding posted longer ago than this is unanswered: the tracker's "a month" (SMD-2682). */
export const UNANSWERED_AFTER_DAYS = 30;

/** One posted (pair, word) as the read answers it. */
export interface FindingRow {
  a: string;
  b: string;
  word: "outdates" | "related" | "evolves" | "duplicate";
  /** The ticket the comment is on. */
  postedOn: string;
  origin: "posted" | "found";
  /** When it was recorded, a UTC instant. */
  postedAt: string;
  /** Seconds since, by the database's clock. */
  ageS: number;
  /** While a link between the pair is active: seconds from posting to the first link made since, closed ones included (0 when none was made since); null when none is active. */
  linkedS: number | null;
  /**
   * An outdates finding's proposals among those it named and still present, by
   * state — accepted; rejected by a person; settled by the pass (067); reopened,
   * stale again after a settle since the judge last asserted it (091); stale,
   * waiting on its re-judge; pending — and when the first acceptance and the
   * last rejection were made; null for a relation.
   */
  proposals: { accepted: number; rejected: number; settled: number; reopened: number; stale: number; pending: number; acceptedS: number | null; rejectedS: number | null } | null;
  /**
   * A relation finding: whether a relation of its word, or of one it covers, still stands where a facet it named
   * stood; null for outdates.
   */
  stands: boolean | null;
  /**
   * Seconds from posting to when the judge took the finding back: for
   * outdates, when the pass had settled every proposal it named that is still
   * present, each by its first settle since the judge last asserted it (091's
   * record — a reopen by a text move does not clear it, a re-judge finding the
   * conflict again does); for a relation no longer standing, the close of the
   * last relation of its word there. Null when not taken back, or when no time
   * is left (every proposal gone, or the relation's facets gone with a thought).
   * Negative when the pass settled it between the finding being chosen and its
   * comment being posted.
   */
  withdrawnS: number | null;
}

export type FindingOutcome = "accepted" | "rejected" | "withdrawn" | "open" | "unanswered";

/** What became of one posted finding, how it was answered, and how long after posting. */
export interface FindingVerdict {
  outcome: FindingOutcome;
  /** accepted or rejected through a proposal's review, or accepted by a link on the board; null otherwise. */
  how: "proposal" | "linked" | null;
  answeredS: number | null;
}

/** What became of the findings this brain posted, as the record carries them. */
export interface BoardFindings {
  /** (pair, word) rows this brain posted, and the comments they were posted in. */
  posted: number;
  comments: number;
  /** Rows a marker already on the board settled (another poster's): not this brain's, and not in the rest. */
  found: number;
  accepted: number;
  rejected: number;
  withdrawn: number;
  open: number;
  unanswered: number;
  /** The window past which an open finding is unanswered. */
  windowDays: number;
  /** The median seconds from posting to an acceptance or a rejection; null when none was answered. */
  medianAnswerS: number | null;
}

/** Every recorded (pair, word), newest first, with what the brain holds of its answer. */
export const FINDING_OUTCOMES_SQL = (sql: SqlTag) => sql`
  SELECT b.ticket_a, b.ticket_b, b.word, b.posted_on, b.origin, b.posted_at,
         extract(epoch FROM now() - b.posted_at)::float8 AS age_s,
         CASE WHEN l.linked_now THEN extract(epoch FROM coalesce(l.first_after, b.posted_at) - b.posted_at)::float8 END AS linked_s,
         p.accepted, p.rejected, p.settled, p.reopened, p.stale, p.pending,
         extract(epoch FROM p.accepted_at - b.posted_at)::float8 AS accepted_s,
         extract(epoch FROM p.rejected_at - b.posted_at)::float8 AS rejected_s,
         extract(epoch FROM coalesce(p.withdrawn_at, r.gone_at) - b.posted_at)::float8 AS withdrawn_s,
         r.stands
    FROM board_findings_posted b
    -- The link's target probes 053's target index; its holder is the other
    -- ticket's row. Linked is an active link now; answered is when the first
    -- link since the post was made, closed ones included — a ticket head that
    -- moves closes its links and the new head records them afresh (053), which
    -- is no later answer. A link brought in after the post that Linear made
    -- before it (board-sync's --full pass) cannot be told apart: it counts.
    LEFT JOIN LATERAL (
      SELECT bool_or(f.valid_until IS NULL) AS linked_now,
             min(f.created_at) FILTER (WHERE f.created_at >= b.posted_at) AS first_after
        FROM thought_facets f
        JOIN thoughts h ON h.id = f.thought_id
       WHERE f.kind = 'link' AND f.payload->>'system' = 'linear'
         AND f.payload->>'relation' IN ('child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to', 'duplicate_of')
         AND f.payload->>'target' IN (b.ticket_a, b.ticket_b)
         AND coalesce(h.metadata->>'ticket', h.metadata->>'issue') = CASE WHEN f.payload->>'target' = b.ticket_a THEN b.ticket_b ELSE b.ticket_a END) l ON true
    -- A rejection whose note carries 067's marker is the pass's own settle (a
    -- re-judge found no conflict, or the two tickets linked), not a person's
    -- no: counted apart (review pass 2). The literal is PASS_SETTLED_PREFIX
    -- (consolidate.ts), which this file may not import; test-board-findings
    -- holds the two equal.
    -- Taken back is when the pass had settled every proposal still present
    -- since the judge last asserted it — each by its first settle in 091's
    -- record, which 067's reopen on a later text move keeps and a re-judge
    -- finding the conflict again (063: the judge saying it again, after which
    -- the comment on the board is its verdict once more) empties (SMD-2913,
    -- review passes 1 and 2). The poster posts pending rows only, so a settle
    -- in the record came after the finding was chosen — one made before its
    -- comment was posted counts, at 0. A stale row the pass settled since is
    -- reopened: taken back, so it neither waits nor holds off a person's
    -- rejection; stale is one that waits on its re-judge (review pass 2).
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE s.state = 'accepted')::int AS accepted,
             count(*) FILTER (WHERE s.state = 'rejected')::int AS rejected,
             count(*) FILTER (WHERE s.state = 'settled')::int AS settled,
             count(*) FILTER (WHERE s.state = 'stale' AND s.settled_since IS NOT NULL)::int AS reopened,
             count(*) FILTER (WHERE s.state = 'stale' AND s.settled_since IS NULL)::int AS stale,
             count(*) FILTER (WHERE s.state = 'pending')::int AS pending,
             min(s.reviewed_at) FILTER (WHERE s.state = 'accepted') AS accepted_at,
             max(s.reviewed_at) FILTER (WHERE s.state = 'rejected') AS rejected_at,
             CASE WHEN bool_and(s.settled_since IS NOT NULL) THEN max(s.settled_since) END AS withdrawn_at
        FROM (SELECT x.reviewed_at,
                     CASE WHEN x.status = 'rejected' AND x.review_note LIKE 'settled by the pass:%' THEN 'settled' ELSE x.status END AS state,
                     (SELECT min(t) FROM unnest(x.pass_settled_at) AS t) AS settled_since
                FROM supersession_proposals x
               WHERE b.word = 'outdates' AND x.id = ANY (b.finding_ids)) s) p ON b.word = 'outdates'
    -- A re-judge closes a relation and writes its successor on the same pair
    -- of thoughts (084's one active relation per pair), so the named facet's
    -- pair is where its word is looked for: standing now, or when the last
    -- relation of that word there was closed.
    -- Driven from the ids by primary key, the word tested inside: on a small
    -- thought_facets the planner otherwise scanned it once per posted row,
    -- outdates rows included (review pass 1).
    LEFT JOIN LATERAL (
      -- A close whose target is gone is 084's trigger answering a delete, not
      -- the judge: no time, as when the holder's delete cascades (review pass 3).
      SELECT bool_or(n.valid_until IS NULL) IS TRUE AS stands,
             max(n.valid_until) FILTER (WHERE EXISTS (SELECT 1 FROM thoughts g WHERE g.id = (n.payload->>'target')::uuid)) AS gone_at
        FROM unnest(b.finding_ids) AS x(id)
        JOIN thought_facets o ON o.id = x.id AND o.kind = 'relation'
        -- The judge's word on the pair, not a work thread's evolves there (origin thread, 120, SMD-3306). A posted
        -- word stands while one it covers does (board-findings.ts's COVERS: related and evolves each other, a
        -- duplicate a related): the board's ask stands, though decide version 5 folds an evolves into related and
        -- a duplicate may follow, or a judge moved between two words that ask one link (SMD-3306 PR 7b's review
        -- passes 2 and 3, run-it).
        JOIN thought_facets n ON n.thought_id = o.thought_id AND n.kind = 'relation' AND n.payload->>'target' = o.payload->>'target'
                             AND n.payload->>'origin' = 'judged'
       WHERE b.word <> 'outdates' AND (n.payload->>'relation' = b.word
              OR (b.word, n.payload->>'relation') IN (('related', 'evolves'), ('evolves', 'related'), ('duplicate', 'related')))) r ON b.word <> 'outdates'
   ORDER BY b.posted_at DESC, b.ticket_a, b.ticket_b, b.word`;

const FINDING_WORD_NAMES = ["outdates", "related", "evolves", "duplicate"] as const;

/** A number of seconds the read answered, or null; anything else is a read that did not answer. */
function secondsOf(field: string, v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`the ${field} read answered a duration that is not a number`);
  return n;
}

/** The read's rows as the record reads them. */
export function findingRows(rows: readonly Record<string, unknown>[]): FindingRow[] {
  return rows.map((r) => {
    const word = String(r.word);
    const origin = String(r.origin);
    if (!(FINDING_WORD_NAMES as readonly string[]).includes(word) || (origin !== "posted" && origin !== "found")) throw new Error("the findings read answered a row not of 087's shape");
    const at = r.posted_at instanceof Date ? r.posted_at : new Date(String(r.posted_at));
    if (Number.isNaN(at.getTime())) throw new Error("the findings read answered a posted_at that is not an instant");
    const linked = secondsOf("findings", r.linked_s);
    return {
      a: String(r.ticket_a),
      b: String(r.ticket_b),
      word: word as FindingRow["word"],
      postedOn: String(r.posted_on),
      origin,
      postedAt: at.toISOString(),
      ageS: Math.max(0, secondsOf("findings", r.age_s) ?? 0),
      linkedS: linked === null ? null : Math.max(0, linked),
      proposals: word === "outdates"
        ? {
            accepted: countOf("findings", r.accepted ?? 0), rejected: countOf("findings", r.rejected ?? 0),
            settled: countOf("findings", r.settled ?? 0), reopened: countOf("findings", r.reopened ?? 0),
            stale: countOf("findings", r.stale ?? 0), pending: countOf("findings", r.pending ?? 0),
            acceptedS: secondsOf("findings", r.accepted_s), rejectedS: secondsOf("findings", r.rejected_s),
          }
        : null,
      stands: word === "outdates" ? null : r.stands === true,
      withdrawnS: word !== "outdates" && r.stands === true ? null : secondsOf("findings", r.withdrawn_s),
    };
  });
}

/**
 * What became of one posted finding, first match wins:
 *
 *   outdates   accepted   a proposal it named was accepted
 *              rejected   none is pending or waiting on a re-judge and a
 *                         person rejected one — a link on the board since
 *                         does not undo that no; a proposal the pass took
 *                         back and a text move reopened does not wait
 *              accepted   the board links the pair
 *              withdrawn  the pass settled every proposal it named that is
 *                         still present (067's marker: its re-judge found no
 *                         conflict), each since the judge last asserted it,
 *                         within the window — stale since by a text move or
 *                         not; after it, unanswered
 *              open       a proposal is still pending, or stale and not
 *                         settled since it was last asserted (063, 067)
 *              withdrawn  the rest: every proposal it named is gone (or 091's
 *                         record was bypassed and a settle left no time)
 *   relation   accepted   the board links the pair
 *              open       a relation of its word, or of one it covers
 *                         (related and evolves each other, a duplicate a
 *                         related), still stands
 *              withdrawn  the judge stopped saying it within the window
 *              unanswered …or after it: the board had the window and left it
 *
 * An open finding posted more than `days` ago is unanswered — the window runs
 * from the post, the tracker's "a month of posted findings", so a finding the
 * judge asserts again late in it leaves the board less time, and past it reads
 * unanswered at once (review pass 2). The board has no
 * "no" for a relation: left unlinked past the window is how it says one, and
 * a judge that changes its mind afterwards does not take that back (review
 * pass 1: a withdrawal after the window left the rate's denominator). A
 * proposal or a relation deleted with its thought leaves no time behind it:
 * the comment is still on the board, so withdrawn within the window,
 * unanswered past it.
 *
 * What the judge last asserted decides (SMD-2913). A text move reopening a
 * settle (067: stale, reviewed_at cleared) is the brain asking again, not the
 * judge saying it again: 091 keeps the settle, so a finding the pass took back
 * on its fifth day stays withdrawn through the reopen and a second settle. A
 * re-judge that finds the conflict again (pending, judged_at moved) or a
 * relation said again is the judge asserting it once more — the comment on the
 * board is its verdict again, so it reads open, then unanswered, and is counted
 * (review pass 1: ranking every take-back ahead of that left it out of the
 * rate). A settle 067 reopened before 091 left no time behind; that finding
 * reads by its state now, which can only understate the rate. A rejection whose
 * note a person wrote beginning with 067's marker (by hand, in SQL:
 * consolidate.ts --reject refuses it) reads as the pass's, as 067 itself reads
 * it.
 */
export function findingOutcome(r: FindingRow, days = UNANSWERED_AFTER_DAYS): FindingVerdict {
  const open = (): FindingVerdict => ({ outcome: r.ageS > days * 86_400 ? "unanswered" : "open", how: null, answeredS: null });
  const linked: FindingVerdict | null = r.linkedS === null ? null : { outcome: "accepted", how: "linked", answeredS: r.linkedS };
  // Taken back by the judge: within the window it was never the board's to
  // answer; after it, the board had its time. Gone with its thought, no time
  // is left: the comment is still on the board, so its age decides (review
  // pass 2: deleting the newer thought read withdrawn at any age, the older
  // by its close).
  const withdrawn = (atS: number | null): FindingVerdict => ({ outcome: (atS ?? r.ageS) > days * 86_400 ? "unanswered" : "withdrawn", how: null, answeredS: null });
  const p = r.proposals;
  if (p) {
    if (p.accepted > 0) return { outcome: "accepted", how: "proposal", answeredS: p.acceptedS === null ? null : Math.max(0, p.acceptedS) };
    if (p.pending === 0 && p.stale === 0 && p.rejected > 0) return { outcome: "rejected", how: "proposal", answeredS: p.rejectedS === null ? null : Math.max(0, p.rejectedS) };
    if (linked) return linked;
    // Every proposal present was taken back since it was last asserted, a
    // text move having reopened some or none (091 keeps the settle).
    if (r.withdrawnS !== null) return withdrawn(r.withdrawnS);
    if (p.pending + p.stale > 0) return open();
    return withdrawn(null);
  }
  if (linked) return linked;
  if (r.stands) return open();
  return withdrawn(r.withdrawnS);
}

/** The rows as the record carries them: this brain's by outcome, the found apart. */
export function findingsValue(rows: readonly FindingRow[], days = UNANSWERED_AFTER_DAYS): BoardFindings {
  const out: BoardFindings = { posted: 0, comments: 0, found: 0, accepted: 0, rejected: 0, withdrawn: 0, open: 0, unanswered: 0, windowDays: days, medianAnswerS: null };
  const comments = new Set<string>();
  const answered: number[] = [];
  for (const r of rows) {
    if (r.origin === "found") { out.found++; continue; }
    out.posted++;
    // One comment is one transaction: its rows share the pair and posted_at (postedToday's count).
    comments.add(`${r.a}\u0000${r.b}\u0000${r.postedAt}`);
    const v = findingOutcome(r, days);
    out[v.outcome]++;
    if (v.answeredS !== null && (v.outcome === "accepted" || v.outcome === "rejected")) answered.push(v.answeredS);
  }
  out.comments = comments.size;
  if (answered.length) {
    answered.sort((x, y) => x - y);
    const m = answered.length >> 1;
    out.medianAnswerS = Math.round(answered.length % 2 ? answered[m] : (answered[m - 1] + answered[m]) / 2);
  }
  return out;
}

/** The acceptance rate's terms: accepted over accepted, rejected and unanswered — an unanswered finding counts against it; withdrawn and open are left out. */
export function acceptance(f: BoardFindings): { accepted: number; counted: number } {
  return { accepted: f.accepted, counted: f.accepted + f.rejected + f.unanswered };
}

/**
 * Read the database's facts over a direct connection — the SQL store's pool, or
 * preflight's own client — in one transaction. Raises only when the transaction
 * or its catalog statement fails (the connection itself); every guarded read
 * that does not answer is recorded in `unread` while the rest go on. Pass a
 * `progress` to observe the read, and to abandon it at a deadline.
 */
export async function readDatabaseFacts(client: SqlClient, opts: ReadOptions = {}, progress: ReadProgress = newProgress()): Promise<DatabaseFacts> {
  const stats = opts.stats ?? true;
  const st = opts.statementTimeoutMs ?? READ_STATEMENT_TIMEOUT_MS;
  const lt = opts.lockTimeoutMs ?? READ_LOCK_TIMEOUT_MS;
  return client.begin(async (tx) => {
    // Ceilings, not settings: 0 (no limit) or a looser value is lowered to the
    // read's, a stricter one kept. pg_settings.setting is in ms for both.
    await tx`
      SELECT set_config('statement_timeout', (CASE WHEN s.st = 0 OR s.st > ${st}::int THEN ${st}::int ELSE s.st END)::text, true),
             set_config('lock_timeout', (CASE WHEN s.lt = 0 OR s.lt > ${lt}::int THEN ${lt}::int ELSE s.lt END)::text, true)
        FROM (SELECT (SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout') AS st,
                     (SELECT setting::int FROM pg_settings WHERE name = 'lock_timeout') AS lt) s`;

    // The catalog in one statement: every relation here is readable by any
    // role, and to_regclass and pg_class take no lock a migration holds. A
    // table is resolved (to_regclass: this role's search path and USAGE) or
    // merely present somewhere (pg_class) — the two apart, so a table this
    // role cannot see is never called absent (review pass 2: preflight then
    // offered to record the ledger over the schema, pending migrations unrun).
    // The tables it asks after are KNOWN_TABLES, bound as one value (SMD-4674):
    // `known` is the only list, and both answers below read it, so a name added
    // to the constant is asked after with no edit here. (Two lists typed into
    // the statement were held to the constant by a row reading its text, which
    // a name commented out, moved or widened passed.)
    const [cat] = await tx`
      WITH known AS (SELECT k.name FROM unnest(string_to_array(${KNOWN_TABLES.join(",")}::text, ',')) AS k(name))
      SELECT current_setting('server_version') AS postgres,
             (SELECT e.extversion::text FROM pg_extension e WHERE e.extname = 'vector') AS vec_version,
             (SELECT n.nspname::text FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector') AS vec_schema,
             -- Schema-qualified: regclass's text drops the schema of a table the
             -- path reaches, and the schema is the point of the message.
             (SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE c.oid = to_regclass('schema_migrations')) AS ledger_resolves_to,
             -- 079's pair rule, which the findings' board pairs apply (SMD-2680).
             to_regprocedure('consolidation_tickets_linked(jsonb, jsonb)') IS NOT NULL AS tickets_linked,
             -- 120's re-link (SMD-3306 PR 7a-2c): where it stands, thread edges do; before it every thread would read
             -- unlinked. In thought_facets' own schema, as (text, boolean): the census reads that table, so a 120
             -- elsewhere is not this one's (review pass 3). In any schema only where thought_facets does not resolve,
             -- so a role whose search_path misses the brain's schema is told so by the read's own entry, never that 120
             -- is not applied (review pass 2).
             EXISTS (SELECT 1 FROM pg_proc p
                      WHERE p.proname = 'thread_relink' AND p.proargtypes = '25 16'::oidvector -- (text, boolean): the built-in types' fixed OIDs
                        AND (to_regclass('thought_facets') IS NULL
                             OR p.pronamespace = (SELECT c.relnamespace FROM pg_class c WHERE c.oid = to_regclass('thought_facets'))))
               AS thread_relink,
             -- Each known table, whether it resolves for this role.
             (SELECT COALESCE(jsonb_object_agg(k.name, CASE k.name
                       -- Daemonic Brain's ledger resolves only if the table the path
                       -- reaches carries migrate.ts's sha256 column: another tool's
                       -- schema_migrations on the path is not it (review pass 4).
                       WHEN 'schema_migrations' THEN EXISTS (SELECT 1 FROM pg_attribute a
                                                              WHERE a.attrelid = to_regclass(k.name) AND a.attname = 'sha256' AND NOT a.attisdropped)
                       ELSE to_regclass(k.name) IS NOT NULL END), '{}'::jsonb)
                FROM known k) AS resolved,
             (SELECT COALESCE(jsonb_object_agg(relname, schemas), '{}'::jsonb) FROM (
                SELECT c.relname::text AS relname, string_agg(n.nspname::text, ', ' ORDER BY n.nspname) AS schemas
                  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind IN ('r', 'p')
                   -- Compared as name, so pg_class's index on relname stays usable.
                   AND c.relname IN (SELECT k.name::name FROM known k)
                   -- Another tool's schema_migrations (Supabase's auth and
                   -- supabase_migrations, Rails, dbmate) is not this ledger:
                   -- only one carrying migrate.ts's sha256 column counts
                   -- (review pass 3).
                   AND (c.relname <> 'schema_migrations' OR EXISTS (
                         SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sha256' AND NOT a.attisdropped))
                 GROUP BY c.relname) x) AS anywhere,
             (SELECT COALESCE(jsonb_agg(jsonb_build_object('index', c.relname, 'table', t.relname, 'opts', array_to_string(c.reloptions, ',')) ORDER BY t.relname, c.relname), '[]'::jsonb)
                FROM pg_index i
                JOIN pg_class c ON c.oid = i.indexrelid
                JOIN pg_class t ON t.oid = i.indrelid
                JOIN pg_am a ON a.oid = c.relam
               WHERE a.amname = 'hnsw' AND pg_table_is_visible(t.oid)) AS hnsw`;
    const resolved = cat.resolved as Record<KnownTable, boolean>;
    const anywhere = cat.anywhere as Record<string, string>;

    const facts: DatabaseFacts = {
      postgres: String(cat.postgres),
      pgvector: cat.vec_version == null ? null : { version: String(cat.vec_version), schema: String(cat.vec_schema) },
      schemaVersion: null,
      embedding: { model: null, dim: null },
      ledger: { present: resolved.schema_migrations || "schema_migrations" in anywhere, names: [] },
      highestMigration: null,
      counts: stats ? Object.fromEntries(COUNTED_TABLES.map((t) => [t, null])) as Record<CountedTable, number | null> : null,
      databaseBytes: null,
      vectorless: null,
      boardSync: null,
      workers: null,
      proposals: null,
      settledParts: null,
      relations: null,
      threads: null,
      priorityWeights: null,
      workClaimCap: null,
      subjectRepo: null,
      priorityFindings: null,
      findings: null,
      hnsw: (cat.hnsw as { index: string; table: string; opts: string | null }[]).map((h) => ({ index: h.index, table: h.table, ...parseHnswOptions(h.opts) })),
      unread: {},
    };
    progress.facts = facts;

    // The guarded reads, in order. Each names the table it needs; a table that
    // does not resolve is not queried — absent, or `invisible` when pg_class
    // has it where this role cannot reach.
    // `clear` takes a value back when the savepoint fails after the read wrote
    // it (its RELEASE, say), so a fact is never both read and unread (review pass 4).
    // `joins` names the other tables a read touches (SMD-2680), so a lock
    // already refused on one of them is not waited on again below.
    type Guarded = { field: string; table?: KnownTable; joins?: KnownTable[]; read: (sp: SqlTag) => Promise<void>; clear: () => void };
    const guarded: Guarded[] = [
      {
        field: "ob1_config",
        table: "ob1_config",
        read: async (sp) => {
          const rows = await sp`SELECT key, value FROM ob1_config WHERE key IN ('schema_version', 'embedding_model', 'embedding_dim')`;
          const config = Object.fromEntries(rows.map((r: { key: string; value: string }) => [r.key, r.value])) as Record<string, string>;
          const dim = config.embedding_dim === undefined ? null : Number(config.embedding_dim);
          facts.schemaVersion = config.schema_version ?? null;
          facts.embedding = { model: config.embedding_model ?? null, dim: dim === null || Number.isNaN(dim) ? null : dim };
        },
        clear: () => { facts.schemaVersion = null; facts.embedding = { model: null, dim: null }; },
      },
      // Not a stats read: preflight's workers row reads it (SMD-2261).
      {
        field: "workers",
        table: "ob1_config",
        read: async (sp) => { facts.workers = parseHeartbeats(await HEARTBEAT_SQL(sp)); },
        clear: () => { facts.workers = null; },
      },
      {
        field: "ledger",
        table: "schema_migrations",
        read: async (sp) => {
          const names = (await sp`SELECT name FROM schema_migrations`).map((r: { name: string }) => String(r.name));
          const numbers = names.map((n) => Number(n.slice(0, 3))).filter((n) => !Number.isNaN(n));
          facts.ledger.names = names;
          facts.highestMigration = numbers.length ? Math.max(...numbers) : null;
        },
        clear: () => { facts.ledger.names = null; facts.highestMigration = null; },
      },
      ...(stats
        ? [
            ...COUNTED_TABLES.map((t): Guarded => ({ field: `counts.${t}`, table: t, read: async (sp) => { facts.counts![t] = Number((await COUNT_SQL[t](sp))[0].n); }, clear: () => { facts.counts![t] = null; } })),
            // 100's partial index alone, as listVectorless's page is (SMD-3056): an index-only scan of the rows that wait.
            { field: "vectorless", table: "thoughts" as const, read: async (sp: SqlTag) => { facts.vectorless = Number((await sp`SELECT count(*)::float8 AS n FROM thoughts WHERE embedding IS NULL`)[0].n); }, clear: () => { facts.vectorless = null; } },
            { field: "databaseBytes", read: async (sp: SqlTag) => { facts.databaseBytes = Number((await sp`SELECT pg_database_size(current_database())::float8 AS n`)[0].n); }, clear: () => { facts.databaseBytes = null; } },
            { field: "boardSync", table: "thoughts" as const, read: async (sp: SqlTag) => { facts.boardSync = boardSyncValue((await BOARD_SYNC_SQL(sp))[0]?.w); }, clear: () => { facts.boardSync = null; } },
            { field: "relations", table: "thought_facets" as const, read: async (sp: SqlTag) => { facts.relations = relationsValue((await RELATIONS_SQL(sp))[0]); }, clear: () => { facts.relations = null; } },
          ]
        : []),
      // Not a stats read: preflight's proposals row reads it (SMD-2680).
      {
        field: "proposals",
        table: "supersession_proposals",
        read: async (sp) => { facts.proposals = proposalsValue((await PROPOSALS_SQL(sp))[0]); },
        clear: () => { facts.proposals = null; },
      },
      // The settled parts' queue (SMD-4446 PR 3a-3, migration 151): the pending and the stale, as stored. Not a stats
      // read: preflight's settled parts row reads it.
      {
        field: "settledParts",
        table: "settled_parts",
        read: async (sp) => { facts.settledParts = settledPartsValue((await SETTLED_PARTS_SQL(sp))[0]); },
        clear: () => { facts.settledParts = null; },
      },
      // The operator's priority weights (SMD-4193 PR 2): one row at most, read by 132's function, which says what is
      // wrong with a stored setting without raising.
      {
        field: "priorityWeights",
        table: "priority_weight_settings",
        read: async (sp) => { facts.priorityWeights = { standing: weightSettingValue((await sp`SELECT priority_weight_setting() AS s`)[0]?.s) }; },
        clear: () => { facts.priorityWeights = null; },
      },
      // The operator's per-holder claim cap (SMD-3606 PR 1b, migration 140): read by 140's function, which gives the
      // effective cap and what is wrong with a stored one without raising.
      {
        field: "workClaimCap",
        table: "work_claim_cap_settings",
        read: async (sp) => { facts.workClaimCap = capSettingValue((await sp`SELECT work_claim_cap_setting() AS s`)[0]?.s); },
        clear: () => { facts.workClaimCap = null; },
      },
      // The operator's subject-key repository (SMD-3887, migration 153): read by 153's function, which says what is
      // wrong with a stored value without raising, beside whether 155's link rule is applied.
      {
        field: "subjectRepo",
        table: "subject_repo_settings",
        read: async (sp) => {
          const [r] = await sp`SELECT subject_repo_setting() AS s, to_regprocedure('ob1_subject_linked_key(text, text)') IS NOT NULL AS l`;
          facts.subjectRepo = subjectRepoValue(r?.s, r?.l === true);
        },
        clear: () => { facts.subjectRepo = null; },
      },
      // The priority review's findings (SMD-3671 PR 2, migration 142): the pending and the decided in 30 days alone, as
      // decided ones stay as history. Not a stats read: preflight's priority findings row reads it.
      {
        field: "priorityFindings",
        table: "priority_findings",
        read: async (sp) => { facts.priorityFindings = priorityFindingsValue((await PRIORITY_FINDINGS_SQL(sp))[0]); },
        clear: () => { facts.priorityFindings = null; },
      },
      // Not a stats read either: preflight's threads row reads it (SMD-3306 PR 7a-2c). Bounded: two index walks of at
      // most THREAD_CENSUS_BOUND rows each, and the thoughts they name.
      ...(cat.thread_relink === true
        ? [{ field: "threads", table: "thought_facets" as const, joins: ["thoughts" as const],
             read: async (sp: SqlTag) => { facts.threads = threadsFact(await threadCensus(sp)); },
             clear: () => { facts.threads = null; } }]
        : []),
      // The board pairs last, each its own read, and only where 079's rule is
      // there to apply (null, no entry, before it): the costly reads, so a
      // timeout or a deadline takes them alone — the queue's first, the one a
      // reviewer acts on (review pass 3). Each fills in its field's count once
      // that field was read; on a stats read, after a refused lock on thoughts
      // neither is sent.
      ...(cat.tickets_linked === true
        ? [
            { field: "proposals.boardPairs", table: "supersession_proposals" as const, joins: ["thoughts" as const, "thought_facets" as const],
              read: async (sp: SqlTag) => {
                if (!facts.proposals) return;
                // Nothing pending pairs nothing: not sent, so a refusal of 079's predicate cannot speak for an empty queue (review pass 4).
                facts.proposals.boardPairs = facts.proposals.pending === 0 ? 0 : boardPairsValue("the queue's board pairs", (await PROPOSALS_BOARD_SQL(sp))[0]);
              },
              clear: () => { if (facts.proposals) facts.proposals.boardPairs = null; } },
            ...(stats
              ? [{ field: "relations.boardPairs", table: "thought_facets" as const, joins: ["thoughts" as const],
                   read: async (sp: SqlTag) => {
                     if (!facts.relations) return;
                     const r = facts.relations;
                     r.boardPairs = r.related + r.evolves + r.duplicate === 0 ? 0 : boardPairsValue("relations' board pairs", (await RELATIONS_BOARD_SQL(sp))[0]);
                   },
                   clear: () => { if (facts.relations) facts.relations.boardPairs = null; } }]
              : []),
          ]
        : []),
      // What became of the findings posted (SMD-2682): a handful of rows a
      // day at most (the poster's cap), each a few index probes — after the
      // queue and its board counts, so a lock on a table it joins is waited
      // on by the queue's own read alone, and a slow answer here never stands
      // in front of the queue (review pass 1).
      ...(stats
        ? [{ field: "findings", table: "board_findings_posted" as const, joins: ["thoughts" as const, "thought_facets" as const, "supersession_proposals" as const],
             read: async (sp: SqlTag) => { facts.findings = findingsValue(findingRows(await FINDING_OUTCOMES_SQL(sp))); }, clear: () => { facts.findings = null; } }]
        : []),
    ];
    // A table that does not resolve is settled here, before any read: absent
    // everywhere (null, no entry) or `invisible` — so only a read that will run
    // is pending, and a deadline never names an absent table (review pass 3).
    const toRun: Guarded[] = [];
    for (const g of guarded) {
      if (g.table && !resolved[g.table]) {
        // A ledger the path does reach, but through another tool's table of the
        // same name, is shadowed — a path-order fix, not a grant (review pass 5).
        const shadow = g.table === "schema_migrations" && cat.ledger_resolves_to != null ? String(cat.ledger_resolves_to) : null;
        if (g.table in anywhere) {
          facts.unread[g.field] = {
            reason: "invisible",
            message: shadow
              ? `${g.table} exists (schema ${anywhere[g.table]}) but this role's search_path reaches ${shadow} first, which is not the ledger (no sha256 column)`
              : `${g.table} exists (schema ${anywhere[g.table]}) but does not resolve for this role — not on its search_path, or no USAGE on that schema`,
          };
        }
        if (g.field === "ledger") facts.ledger.names = g.table in anywhere ? null : [];
      } else {
        toRun.push(g);
        progress.pending.add(g.field);
      }
    }

    // A table whose lock a read of it alone was refused (55P03): a later read
    // that touches it is not tried, so a migration holding one table costs
    // one lock wait, not one per read (SMD-2680). Only a single-table read
    // says which table it was; a join's refusal names none.
    const lockRefused = new Set<KnownTable>();
    for (const g of toRun) {
      if (progress.abandoned) break; // snapshotFacts named what is still pending
      const refused = [g.table, ...(g.joins ?? [])].find((t): t is KnownTable => t !== undefined && lockRefused.has(t));
      if (refused) {
        progress.pending.delete(g.field);
        // A lock's, by construction: it carries the state the read it follows was refused with (review pass 6: it carried none).
        facts.unread[g.field] = { reason: "timeout", message: `not tried — a lock on ${refused} (the table or one of its indexes) was refused to an earlier read here (lock timeout)`, sqlstate: "55P03" };
        continue;
      }
      try {
        // The field leaves `pending` in the same synchronous step that writes
        // it, before the savepoint's RELEASE round trip: a deadline between
        // the two would otherwise name a written fact `deadline` (review pass 3).
        await tx.savepoint(async (sp) => {
          // A deadline during the SAVEPOINT round trip: start no statement
          // (review pass 4: the abandoned read ran one more count).
          if (progress.abandoned) return;
          await g.read(sp);
          progress.pending.delete(g.field);
        });
      } catch (e) {
        progress.pending.delete(g.field);
        g.clear();
        const entry = unreadOf(e);
        facts.unread[g.field] = entry;
        if (g.table && !g.joins?.length && entry.sqlstate === "55P03") lockRefused.add(g.table);
      }
    }
    settleBoardPairs(facts);
    return facts;
  });
}

/**
 * A board count that has nothing to count reads 0, and one whose field was not
 * read reads nothing: neither keeps an `unread` entry, whatever left it
 * unread — a lock refused earlier, the deadline (review pass 5). Run on a
 * finished read and on a snapshot.
 */
function settleBoardPairs(facts: DatabaseFacts): void {
  const settle = (field: string, parent: { boardPairs: number | null } | null, total: number | undefined) => {
    if (!(field in facts.unread)) return;
    if (parent === null) delete facts.unread[field];
    else if (total === 0) { delete facts.unread[field]; parent.boardPairs = 0; }
  };
  settle("proposals.boardPairs", facts.proposals, facts.proposals?.pending);
  settle("relations.boardPairs", facts.relations, facts.relations ? facts.relations.related + facts.relations.evolves + facts.relations.duplicate : undefined);
}

/** Every read the progress still has pending, named with the reason it was not reached. */
function markPending(progress: ReadProgress, unread: Unread): void {
  if (!progress.facts) return;
  for (const field of progress.pending) {
    progress.facts.unread[field] = unread;
    if (field === "ledger") progress.facts.ledger.names = null;
  }
  progress.pending.clear();
}

/**
 * The facts a read has reached, as its caller finds them at a deadline or a
 * failure — a copy, since the read may still be finishing its last statement.
 * The rest are named with `unread`'s reason. Null when the catalog statement
 * has not answered: nothing is known about the database.
 */
export function snapshotFacts(progress: ReadProgress, unread: Unread = { reason: "deadline", message: "not read before the deadline" }): DatabaseFacts | null {
  progress.abandoned = true;
  markPending(progress, unread);
  if (!progress.facts) return null;
  const snapshot = structuredClone(progress.facts);
  settleBoardPairs(snapshot);
  return snapshot;
}

/** What the server process knows about itself — no database needed. */
export interface ServerFacts {
  /** BRAIN_VERSION (server-portable/version.ts). */
  version: string;
  /** The migration range releases.json records for that version, or null. */
  releaseRange: readonly [number, number] | null;
  /** The highest migration file in the tree the server was built from. */
  latestMigration: number;
  /** The commit the image was built from (OB1_GIT_SHA), or "unknown". */
  commit: string;
  store: string;
  /** OB1_TIER, or null for a plain brain. */
  tier: string | null;
  /** The embedding model and width the server is configured with. */
  embedding: { model: string; dim: number };
  /**
   * The embedding provider as this server last saw it (SMD-2890): unknown,
   * answering, or unreachable since a time — a brain serving degraded — with
   * the re-probe interval while a local one does not answer (null for none).
   * Absent from a server older than this field.
   */
  provider?: ProviderFact;
}

/**
 * The database's facts as the record carries them: the ledger as whether it is
 * there and readable, not every name it records — preflight's remedies need
 * the names, the record's readers need the highest (review pass 1).
 */
export type DatabaseSummary = Omit<DatabaseFacts, "ledger"> & {
  ledger: { present: boolean; readable: boolean };
  /** Each task's state from the heartbeat rows, by taskStates — what task_status answers (SMD-3476 PR 3); absent when the rows were not read. */
  tasks?: TaskStatus[];
};

/*
 * The record as a client reads it (SMD-4780). The MCP server's brain_info and the operator GUI's status page render
 * the record the REST core sends, and the core can be older than its client: after an upgrade of one and not the
 * other, the record lacks every fact added since the core was built. BrainInfo is the record this tree's core sends,
 * every fact present; BrainRecord is what its clients read, the floor release's keys present and every later key
 * optional. So a row that reads a later fact unguarded is a type error (the fact possibly undefined), not a throw
 * over an older core's record (`undefined is not an object`), which the status page's 500 and brain_info's fault
 * were for both facts v2.3.0 added, each found by a review. A fact added to DatabaseFacts or to BrainInfo is later
 * than the floor by construction: it is optional here with no edit, and its row reads it behind carriesFact.
 *
 * The floor is v2.2.0, the release the rows' guards were written for (it was the last release then; v2.3.0 added
 * settledParts and subjectRepo, and v2.4.0 and v2.5.0 no key). Its keys are the record's at that release's server
 * commit (releases.json's `server`), the database's as the summary has them. A record from a core before the floor
 * can throw: the rows of the facts v2.1.0 and v2.2.0 added read them unguarded, as v2.2.0's own table does. Raising
 * the floor drops the cores below it. RECORD_FLOOR and both lists change together, and the facts the new floor's
 * record holds become required, so their guards must go: carriesFact takes a later key alone, and refuses a floor
 * key (TS2345). test-server's [13a] changes with them, since its row and its @ts-expect-error lines name the two
 * facts v2.3.0 added.
 */

/** The release whose record is the least a client of this tree renders (see above). */
export const RECORD_FLOOR = "2.2.0";
/** The brain's own keys of the floor release's record, the database's apart. `provider` was optional there already. */
export const RECORD_FLOOR_KEYS = ["version", "releaseRange", "latestMigration", "commit", "store", "tier", "embedding", "provider", "unreleased", "ledgerStatus"] as const satisfies readonly Exclude<keyof BrainInfo, "database">[];
/** The database's keys of the floor release's record: DatabaseFacts' at that release, `ledger` as the summary has it, and `tasks`. */
export const RECORD_FLOOR_DATABASE_KEYS = ["postgres", "pgvector", "schemaVersion", "embedding", "ledger", "highestMigration", "counts", "databaseBytes", "vectorless", "boardSync", "workers", "proposals",
  "relations", "threads", "priorityWeights", "workClaimCap", "priorityFindings", "findings", "hnsw", "unread", "tasks"] as const satisfies readonly (keyof DatabaseSummary)[];
type FloorKey = (typeof RECORD_FLOOR_KEYS)[number];
type FloorDatabaseKey = (typeof RECORD_FLOOR_DATABASE_KEYS)[number];
/** A database fact added since the floor release. */
export type LaterDatabaseKey = Exclude<keyof DatabaseSummary, FloorDatabaseKey>;

/** The database's facts as a client reads them: the floor release's present, every later one possibly absent. */
export type DatabaseRecord = Pick<DatabaseSummary, FloorDatabaseKey> & Partial<Pick<DatabaseSummary, LaterDatabaseKey>>;
/** The brain's record as a client reads it: the floor release's keys present, every later one possibly absent. */
export type BrainRecord = Pick<BrainInfo, FloorKey> & Partial<Omit<BrainInfo, FloorKey | "database">> & { database: DatabaseRecord | { error: string } };

/**
 * Whether the record carries a fact added since the floor release: a core older than the fact sends none, and its
 * row is left out, as the Provider row is. Not read as its null, whose words say what the database holds (no table, a
 * migration not applied), which an older core's record does not say.
 */
export const carriesFact = <K extends LaterDatabaseKey>(db: DatabaseRecord, key: K): db is DatabaseRecord & Pick<DatabaseSummary, K> => db[key] !== undefined;

export type LedgerStatus = "current" | "behind" | "ahead" | null;

/**
 * The operator's priority weights (132, SMD-4193 PR 2): overrides by name over the built-in weights, which every read
 * takes as its defaults. `setAt` and `setBy` say when and by which operator key; `refused`, what is wrong with a stored
 * setting in effective_priority's words (every ranked priority read fails while it stands), else null.
 */
export type PriorityWeightSetting = { weights: Record<string, unknown>; setAt: string | null; setBy: string | null; refused: string | null };
/**
 * priority_weight_setting()'s jsonb → the record's setting; null when none stands. Its weights are kept as stored,
 * whatever they hold: a refused setting (a null, a string, past a range) is the one this row exists to say (review
 * pass 1: a read refusing it left the row unread while every ranked priority read failed). No setting at all throws.
 */
export function weightSettingValue(r: unknown): PriorityWeightSetting | null {
  if (r === null || r === undefined) return null;
  const o = isRecord(r) ? r : null;
  const w = o && isRecord(o.weights) ? o.weights : null;
  if (!o || !w) throw new Error("the priority weights read answered no setting");
  const at = typeof o.set_at === "string" && !Number.isNaN(Date.parse(o.set_at)) ? new Date(o.set_at).toISOString() : null;
  return { weights: w, setAt: at, setBy: typeof o.set_by === "string" ? o.set_by : null, refused: typeof o.refused === "string" ? o.refused : null };
}

/**
 * The operator's per-holder cap on live work claims (SMD-3606 PR 1b, migration 140): the effective cap, whether it is
 * built in or the operator's, who set a standing one, and `refused` what is wrong with a stored cap (every new claim
 * fails while it stands), else null.
 */
export type WorkClaimCapSetting = { cap: number; source: "builtin" | "operator"; setAt: string | null; setBy: string | null; refused: string | null };
/**
 * work_claim_cap_setting()'s jsonb → the record's setting. It always gives a cap (the built-in 50 when none stands), so
 * no cap at all throws, as the weights read does. A refused stored cap is the one this row exists to say.
 */
export function capSettingValue(r: unknown): WorkClaimCapSetting | null {
  if (r === null || r === undefined) return null;
  const o = isRecord(r) ? r : null;
  if (!o || typeof o.cap !== "number") throw new Error("the work-claim cap read answered no setting");
  const at = typeof o.set_at === "string" && !Number.isNaN(Date.parse(o.set_at)) ? new Date(o.set_at).toISOString() : null;
  return { cap: o.cap, source: o.source === "operator" ? "operator" : "builtin", setAt: at, setBy: typeof o.set_by === "string" ? o.set_by : null, refused: typeof o.refused === "string" ? o.refused : null };
}

/**
 * The operator's repository for the brain's pr: and version: subject keys (SMD-3887, migration 153): the one standing,
 * or null when none is (keys stay unscoped), who set it and when, `refused` what is wrong with a stored value, and
 * `links` whether migration 155's GitHub-link rule is applied (a pr: key a link names going to that repository).
 */
export type SubjectRepoSetting = { repo: string | null; setAt: string | null; setBy: string | null; refused: string | null; links: boolean };
/** subject_repo_setting()'s jsonb → the record's setting, `links` as the caller read it. An answer whose `source` is neither none nor operator throws: a reply this server cannot read is a fault. */
export function subjectRepoValue(r: unknown, links = true): SubjectRepoSetting | null {
  if (r === null || r === undefined) return null;
  const o = isRecord(r) ? r : null;
  if (!o || (o.source !== "none" && o.source !== "operator")) throw new Error("the subject-key repository read answered no setting");
  if (o.source === "none") return { repo: null, setAt: null, setBy: null, refused: null, links };
  const at = typeof o.set_at === "string" && !Number.isNaN(Date.parse(o.set_at)) ? new Date(o.set_at).toISOString() : null;
  return { repo: typeof o.repo === "string" ? o.repo : null, setAt: at, setBy: typeof o.set_by === "string" ? o.set_by : null, refused: typeof o.refused === "string" ? o.refused : null, links };
}

/** The threads' census as the record carries it: its counts, and no key (see DatabaseFacts.threads). */
export type ThreadsFact = Omit<ThreadCensus, "first">;
/** A census → the record's fact: the keys it named left out. */
export const threadsFact = ({ first: _named, ...counts }: ThreadCensus): ThreadsFact => counts;

export interface BrainInfo extends ServerFacts {
  /**
   * The migrations this server's tree carries past its release's range —
   * [first, last] — or null when the tree ends at the range (a release image)
   * or no range is recorded. Between cuts every build of main reports the last
   * cut's version; this says what it adds (review pass 4).
   */
  unreleased: readonly [number, number] | null;
  /** The database's facts, or why none could be had. */
  database: DatabaseSummary | { error: string };
  /**
   * The ledger's highest migration against the server's tree: `current` when
   * equal, `behind` when the brain has not applied the tree's last migration,
   * `ahead` when a newer tree migrated it; null when the ledger gave no number.
   */
  ledgerStatus: LedgerStatus;
}

/** The ledger's highest migration judged against the tree's last — one rule for the record and preflight's row. */
export function ledgerStatus(highest: number | null, latest: number): LedgerStatus {
  return highest === null ? null : highest === latest ? "current" : highest < latest ? "behind" : "ahead";
}

/**
 * The one read under the tool and the health body. Never raises, and answers
 * by `deadlineMs` whatever the database does: the facts read by then, each
 * read not yet answered named `deadline`; a database whose catalog has not
 * answered by then — unreachable, say — is `database.error`.
 */
export async function brainInfo(
  server: ServerFacts,
  readDatabase: (progress: ReadProgress) => Promise<DatabaseFacts>,
  deadlineMs: number,
): Promise<BrainInfo> {
  const progress = newProgress();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let facts: DatabaseFacts | null;
  let failure = "";
  try {
    facts = await Promise.race([
      readDatabase(progress),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), deadlineMs); }),
    ]);
    if (facts === null) {
      facts = snapshotFacts(progress);
      if (!facts) failure = `the database gave no answer within ${deadlineMs} ms`;
    }
  } catch (e) {
    // A failure after the catalog answered (the connection dropped mid-read, a
    // COMMIT refused) keeps what was read, the rest named with the error
    // (review pass 3: it threw every fact away).
    failure = message(e);
    facts = snapshotFacts(progress, { reason: "error", message: failure });
    // Every read answered and the transaction then failed (its COMMIT, the
    // connection dropping): nothing was pending to carry the error, so it is
    // named on its own rather than lost (review pass 4).
    if (facts && !Object.values(facts.unread).some((u) => u.message === failure)) facts.unread.transaction = unreadOf(e);
  } finally {
    clearTimeout(timer);
  }
  const unreleased = server.releaseRange && server.latestMigration > server.releaseRange[1]
    ? [server.releaseRange[1] + 1, server.latestMigration] as const
    : null;
  if (!facts) return { ...server, unreleased, database: { error: failure }, ledgerStatus: null };
  const { ledger, ...rest } = facts;
  const database: DatabaseSummary = {
    ...rest,
    ledger: { present: ledger.present, readable: ledger.present && ledger.names !== null },
    ...(rest.workers === null ? {} : { tasks: taskStates(rest.workers).tasks }),
  };
  return { ...server, unreleased, database, ledgerStatus: ledgerStatus(facts.highestMigration, server.latestMigration) };
}

/*
 * The status surface — each of the brain's tasks in one word, from the
 * heartbeat rows (SMD-3476 PR 3, docs/brain-coordinator.md row 13): what the
 * task_status operation answers with, and what brain_info's record and
 * preflight's tasks row read too, so the three never disagree on a task's state.
 *
 * The input is parseHeartbeats' read of the `heartbeat:` rows: each pass's
 * own row and the coordinator's (db/coordinator.ts). A coordinator that is
 * live — stamped within three of its intervals, not ended — speaks for the
 * children it runs: a child its guard holds is refused, one waiting for its
 * next try restarting, one stopped with it stopped. A child it says runs is
 * read from the child's own row, when that row was stamped since the child's
 * start; one older is the run before's, so the child is starting within
 * START_GRACE_S of its start and missing after. Every other row — one no live
 * coordinator runs, a follower run by hand — is read alone, by the words
 * heartbeatState gives it.
 */

/** A task's state: the one word a reader acts on. */
export const TASK_STATES = ["running", "idle", "starting", "restarting", "refused", "failed", "stale", "stopped", "missing"] as const;
export type TaskState = (typeof TASK_STATES)[number];
/** The states that need nothing done: preflight's tasks row passes on these alone. */
export const TASK_OK = ["running", "idle", "starting"] as const satisfies readonly TaskState[];

/** How long a child the coordinator started may go without a stamp of its own before it is missing: each pass stamps as it starts, so two of the shortest intervals. */
export const START_GRACE_S = 120;
/**
 * The slack in "stamped since its start": the run's seconds add two rounded
 * figures (the mark's `for_s`, the coordinator row's age) and the child's
 * row's age is rounded on its own, so a first stamp within a second of the
 * start can read a second older than the run. A row of the run before is
 * older by a restart's wait, a minute at least (db/supervise.ts's RESTART_MS).
 */
const SINCE_START_SLACK_S = 5;

/** One task as the status surface says it. */
export type TaskStatus = {
  /** The coordinator, or the worker a heartbeat row names. */
  task: "coordinator" | "orchestration-runner" | WorkerHeartbeat["worker"];
  /** The claim job a claim worker works; null for the coordinator, board-sync and the scheduler. */
  job: string | null;
  /** Its heartbeat row's key; null for a child the coordinator runs whose configuration names none. */
  key: string | null;
  state: TaskState;
  /** The coordinator runs it. */
  coordinated: boolean;
  /** The state in a reader's words: heartbeatState's for a row read alone. */
  words: string;
  /** Its row's stamp and age by the database's clock; null for a task with no row. */
  at: string | null;
  ageS: number | null;
};

export type TaskStatusResult = {
  tasks: TaskStatus[];
  /** Heartbeat rows not of the shape, counted and not carried (brain-info.ts's parse). */
  ignored: number;
};

/** A row read alone: its state by heartbeatState's own order — a supervisor's next try, an end, staleness, a pass under way. */
export function beatState(h: WorkerHeartbeat): TaskState {
  if (h.restart) {
    if (h.restart.inS === null) return "refused";
    const left = h.restart.inS - h.ageS;
    if (left > 0) return "restarting";
    // Past its next try, by the rule preflight's held fix reads the row by (review pass 2): a follower's start
    // stamps nothing until its first pass, so it is starting until RESTART_OVERDUE_S, then taken for gone.
    return -left > RESTART_OVERDUE_S ? "stale" : "starting";
  }
  if (h.ended) return h.outcome === "failed" ? (h.refused ? "refused" : "failed") : "stopped";
  if (h.stale) return "stale";
  // Paused by a live call: work in hand, waiting for the brain to go quiet (SMD-3379 PR 1c).
  return h.running || h.paused ? "running" : "idle";
}

/** The claim job a heartbeat key names: none for board-sync's and the scheduler's. */
function jobOfKey(key: string, worker: Coordinated): string | null {
  return worker === "board-sync" || worker === "sleep" ? null : key.slice("heartbeat:".length);
}

/** A coordinated child: its mark read with its own row, as the header says. */
function childStatus(name: Coordinated, mark: ChildMark, beat: WorkerHeartbeat | undefined, c: CoordinatorBeat): TaskStatus {
  const key = mark.key ?? null;
  const base = { task: name, job: beat?.job ?? (key === null ? null : jobOfKey(key, name)), key, coordinated: true, at: beat?.at ?? null, ageS: beat?.ageS ?? null };
  if (mark.state === "held") {
    return { ...base, state: "refused", words: `held by its coordinator: refused at its start (${mark.refused}) — deploy/.env's to mend, then up -d coordinator` };
  }
  if (mark.state === "waiting") {
    const left = mark.in_s - c.ageS;
    return { ...base, state: "restarting", words: `exited ${mark.code}, ${mark.tries} end(s) in a row — its coordinator runs it again ${left > 0 ? `in ${ago(left)}` : "now"}` };
  }
  if (mark.state === "stopped") return { ...base, state: "stopped", words: "stopped with its coordinator" };
  // Starting or running: the seconds since its start, as of the read.
  const ranS = mark.for_s + c.ageS;
  if (beat !== undefined && beat.ageS <= ranS + SINCE_START_SLACK_S) return { ...base, state: beatState(beat), words: heartbeatState(beat) };
  const before = beat === undefined ? "" : `; its row is the run before's, ${heartbeatState(beat)}`;
  return ranS < START_GRACE_S
    ? { ...base, state: "starting", words: `started by its coordinator ${ago(ranS)} ago, no stamp of its own yet${before}` }
    : { ...base, state: "missing", words: `started by its coordinator ${ago(ranS)} ago, and it has written no heartbeat since${key === null ? " — its configuration names no row" : ""}${before}` };
}

/**
 * The import runner, read from its own row: stopped, stale, running the
 * pipelines it names, or idle between runs, with what it holds and how its
 * last run ended — a run that stopped short is the run's report to n8n, not
 * the runner's state, so it is said, not a state of its own.
 */
function runnerStatus(r: RunnerBeat): TaskStatus {
  const state: TaskState = r.ended ? "stopped" : r.stale ? "stale" : r.running.length ? "running" : "idle";
  const now = r.ended ? "stopped" : r.stale ? "stale" : r.running.length ? `running ${r.running.join(", ")}` : "idle";
  const l = r.last;
  const counts = l?.counts ? Object.entries(l.counts).filter(([, n]) => (n ?? 0) > 0).map(([k, n]) => `${k} ${n}`).join(", ") : "";
  const last = l === undefined
    ? r.lastUnread ? "its last run not of the shape, so not said" : "no run since it started"
    : `its last run, ${l.pipeline}, ${l.ok ? "succeeded" : l.stage ? `stopped at its ${l.stage}` : "failed in the runner"} ${ago(l.endedS)} ago (emitted ${l.emitted}${counts ? `; ${counts}` : ""})`;
  return {
    task: "orchestration-runner", job: null, key: RUNNER_KEY, coordinated: false, at: r.at, ageS: r.ageS, state,
    words: `${now} — ${r.pipelines} pipeline(s) held; ${last} (last stamped ${ago(r.ageS)} ago, every ${r.everyS} s)`,
  };
}

/** Each task's state, from the parsed heartbeat rows: the coordinator first, then the children it runs in its order, then every other row by key. Pure. */
export function taskStates(workers: { heartbeats: readonly WorkerHeartbeat[]; ignored: number; coordinator?: CoordinatorBeat; runner?: RunnerBeat }): TaskStatusResult {
  const tasks: TaskStatus[] = [];
  const c = workers.coordinator;
  const claimed = new Set<string>();
  if (c !== undefined) {
    const live = !c.stale && !c.ended;
    const runs = Object.keys(c.children);
    const when = `last stamped ${ago(c.ageS)} ago, every ${c.everyS} s`;
    // Its relay (SMD-3379 PR 3b): the broker's state, and the api's sockets where it listens for them.
    const r = c.relay;
    const whose = [runs.length ? "the passes'" : "", r?.sockets === undefined ? "" : `the api's (${r.sockets} socket${r.sockets === 1 ? "" : "s"})`].filter(Boolean).join(" and ") || "no one's";
    const relayed = r === undefined ? ""
      : `; relays ${whose} model-call slots to the host's broker, which has ${r.broker === "up" ? "" : "not "}answered for ${ago(r.for_s + c.ageS)}`;
    const what = (runs.length ? `runs ${runs.join(", ")}` : "runs no pass") + relayed;
    tasks.push({
      task: "coordinator", job: null, key: COORDINATOR_KEY, coordinated: false, at: c.at, ageS: c.ageS,
      state: c.ended ? "stopped" : c.stale ? "stale" : "running",
      words: `${c.ended ? "stopped" : c.stale ? "stale" : what} (${c.passes.length ? `OB1_PASSES asks for ${c.passes.join(", ")}` : "OB1_PASSES asks for none"}; ${when})`,
    });
    for (const [name, mark] of Object.entries(c.children) as [Coordinated, ChildMark][]) {
      const beat = mark.key === undefined ? undefined : workers.heartbeats.find((h) => h.key === mark.key);
      if (mark.key !== undefined) claimed.add(mark.key);
      // A coordinator that stopped or went quiet speaks for nothing: its children's rows are read alone, still its.
      if (live) tasks.push(childStatus(name, mark, beat, c));
      else if (beat !== undefined) tasks.push({ task: name, job: beat.job, key: beat.key, coordinated: true, at: beat.at, ageS: beat.ageS, state: beatState(beat), words: heartbeatState(beat) });
    }
  }
  for (const h of [...workers.heartbeats].sort((a, b) => a.key.localeCompare(b.key))) {
    if (claimed.has(h.key)) continue;
    tasks.push({ task: h.worker, job: h.job, key: h.key, coordinated: false, at: h.at, ageS: h.ageS, state: beatState(h), words: heartbeatState(h) });
  }
  // The import runner last: no coordinator runs it (SMD-3476 PR 3b).
  if (workers.runner !== undefined) tasks.push(runnerStatus(workers.runner));
  return { tasks, ignored: workers.ignored };
}

/** A migration number as the ledger and the files spell it — 052. */
export const pad3 = (n: number) => String(n).padStart(3, "0");

/** Bytes as the largest whole unit that keeps one decimal — 45.2 MB. */
export function formatBytes(n: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return u === 0 ? `${v} B` : `${v.toFixed(1)} ${units[u]}`;
}

/** An unread fact as the table says it. */
const unreadWords = (u: Unread): string =>
  u.reason === "refused" ? "not readable by this role"
    : u.reason === "timeout" ? "not read in time"
    : u.reason === "deadline" ? "not read before the deadline"
    : u.reason === "invisible" ? "not resolved for this role"
    : "not read";

/** A duration as an operator reads it: seconds, minutes, hours, then days. */
export function ago(s: number): string {
  return s < 90 ? `${Math.round(s)} s` : s < 90 * 60 ? `${Math.round(s / 60)} min` : s < 48 * 3600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
}

/** The seconds from `t`, an instant on the database's clock, to now, by a heartbeat's own: its age, and its stamp less `t` — negative for a time still to come. */
export function secondsSince(h: Pick<WorkerHeartbeat, "at" | "ageS">, t: string): number {
  return h.ageS + (Date.parse(h.at) - Date.parse(t)) / 1000;
}

/**
 * How long past its supervisor's next try a row may stay unstamped before
 * the supervisor is taken for gone: db/supervise.ts's longest wait, 15 min —
 * a follower's start stamps nothing until its first pass, and may wait out
 * the provider first (SMD-3214).
 */
export const RESTART_OVERDUE_S = 900;
/** db/config.mjs's MIGRATION_EXIT, the sleep scheduler's exit on a migration seen (SMD-3379 PR 1c-1): this file takes no imports. */
export const MIGRATION_EXIT = 75;

/**
 * db/supervise.ts's word on an ended row, as a reader acts on it (SMD-3214):
 * held until a recreate, the next try's time, or that try begun and not yet
 * stamped. Null for a row no supervisor ended.
 */
export function restartWords(h: WorkerHeartbeat): string | null {
  const r = h.restart;
  if (!r) return null;
  // A migration seen: run again at once, and the new process waits at its start, unstamped, while the
  // migration runs — however long that is (SMD-3379 PR 1c-1).
  if (r.code === MIGRATION_EXIT && r.inS === 0) return `restarting after a migration — its supervisor ran it again ${ago(h.ageS)} ago, and the new process stamps once its start has read — it waits there while migrate.ts holds ob1:migrate, the database does not answer, or its passes' start checks run`;
  const why = h.refused ? `refused (${h.refused})` : `exited ${r.code}`;
  if (r.inS === null) return `held: ${why} — its supervisor runs it again only once the service is recreated`;
  const left = r.inS - h.ageS;
  return left > 0
    ? `held: ${why}, ${r.tries} end(s) in a row — its supervisor runs it again in ${ago(left)}`
    : `held: ${why}, ${r.tries} end(s) in a row — its supervisor ran it again ${ago(-left)} ago, and it has not stamped since`;
}

/**
 * One heartbeat's state in a few words: what a reader acts on first. `leave`:
 * held passes another part of the reader says in words of its own (preflight's
 * re-embed set-aside, with its remedy).
 */
export function heartbeatState(h: WorkerHeartbeat, opts: { leave?: readonly SleepHold["pass"][] } = {}): string {
  const alarm = h.malformed?.alarm ? `; ${h.malformed.bad} of its last ${h.malformed.answers} answers malformed` : "";
  const when = `last stamped ${ago(h.ageS)} ago, every ${h.everyS} s${alarm}`;
  // The sleep scheduler's held passes, beside the state, never instead of it;
  // an ended or stale row's are its last word, re-armed by nothing (SMD-3379
  // PR 1c). "Held out", apart from the restart's "held" and the thoughts held back (review pass 1).
  const shown = h.holds?.filter((x) => !opts.leave?.includes(x.pass)) ?? [];
  const holds = (live: boolean) => shown.length ? `; ${live ? "" : "at its last word, "}held out: ${shown.map((x) => holdWords(x, h, live)).join(", ")}` : "";
  // Ended, and run again on its own by db/supervise.ts (SMD-3214): not stopped. Its holds said too (review pass 2).
  const held = restartWords(h);
  if (held !== null) return `${held}${holds(false)} (${when})`;
  // A worker that said it ended is stopped, fresh or not (review pass 1: it
  // read "alive"); one that ended on a failure says so (review pass 2), and a
  // follower's start refusal by its kind (SMD-3214) — the sleep scheduler's
  // row says its own in preflight's words, "at a pass's start".
  if (h.ended) return `${h.outcome === "failed" ? `ended on a failure${h.refused && h.worker !== "sleep" ? `, refused at its start (${h.refused})` : ""}` : "stopped"}${holds(false)} (${when})`;
  if (h.stale) return `stale${holds(false)} (${when}${h.outcome === "failed" ? ", its last pass failed" : ""})`;
  // Running says so, and a failed last pass still shows: a follower against a
  // down provider spends most of each pass in its pauses (review pass 3).
  // A pass the sleep scheduler started that waits at its start for the
  // provider runs nothing: said so, not "running a pass" (SMD-2752 PR 3); nor
  // does one waiting mid-pass for a provider that stopped answering (SMD-2905).
  const at = h.waiting?.length ? (h.waitingMidPass?.length ? ", at a pass's start and mid-pass" : " at a pass's start") : h.waitingMidPass?.length ? " mid-pass" : null;
  // Paused by a live call is the state, before running or waiting — its
  // passes run nothing meanwhile — for how long by the row's own clock, a
  // provider wait going on beside it (SMD-3379 PR 1c; draft 5's §3 and §4,
  // review passes 1 and 2).
  const state = h.paused ? `paused by a live call for ${ago(Math.max(0, secondsSince(h, h.paused.since)))}${at === null ? "" : `, waiting for the provider${at}`}`
    : h.running ? (at === null ? "running a pass" : `waiting for the provider${at}`) : "alive";
  return `${state}${h.limited ? `, ${limitWords(h, h.limited)}` : h.outcome === "failed" ? ", its last pass failed" : ""}${holds(true)} (${when})`;
}

/** Whose word ends board-sync's hold: Linear's reset time, or the backoff. */
export const limitByWords = (l: BoardLimited): string => (l.by === "linear" ? "the reset time Linear sent" : "a backoff: Linear sent no reset time");

/**
 * board-sync's hold on Linear's rate limit in words (SMD-4133): until when,
 * by whose word, and — by the row's own clock — how long that is from now,
 * or that it has passed and the next trigger passes.
 */
export function limitWords(h: Pick<WorkerHeartbeat, "at" | "ageS">, l: BoardLimited): string {
  const left = -secondsSince(h, l.until);
  const by = limitByWords(l);
  return left > 0
    ? `its last pass rate-limited by Linear: no pass, and no request, until ${l.until} (in ${ago(left)}; ${by})`
    : `its last pass rate-limited by Linear until ${l.until} (${by}), which has passed: the next trigger passes`;
}

/** The Workers row: each heartbeat's state, none, or why it was not read. */
function workersLine(db: DatabaseRecord): string {
  if (db.workers === null) return "workers" in db.unread ? `? (ob1_config ${unreadWords(db.unread.workers)})` : "no ob1_config";
  // The status surface's words (taskStates): each row's heartbeatState, and the coordinator's own word on its children.
  const { tasks, ignored } = taskStates(db.workers);
  const tail = ignored ? ` (${ignored} heartbeat row(s) not of the shape, ignored)` : "";
  if (tasks.length === 0) return `none stamped — no long-running worker has run here${tail}`;
  return tasks.map((t) => `${t.job ?? t.task} ${t.words}`).join("; ") + tail;
}

/**
 * The Model calls row (SMD-3379 PR 2b-2a): each worker's calls by pass since its process began, their own time
 * on average and how many failed, and their asks for a slot — how many, their time in all and the longest, how many
 * waited, ran without a slot or were stopped. Null where no worker's stamp carries any.
 */
function modelCallsLine(db: DatabaseRecord): string | null {
  return modelCallsWords(db.workers?.heartbeats ?? []);
}

/** A time in milliseconds as the row says it: whole milliseconds under a second, else seconds to a tenth (review pass 1: "0.0 s" lost an embedding's time). */
function duration(ms: number): string {
  // Compared once rounded, so 999.6 ms reads "1.0 s", not "1000 ms" (review pass 3).
  return Math.round(ms) < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** The Model calls row's words for these heartbeats, null where none carries a call or a wait. */
export function modelCallsWords(beats: readonly WorkerHeartbeat[]): string | null {
  const parts: string[] = [];
  for (const h of beats) {
    if (!h.models) continue;
    for (const [pass, t] of Object.entries(h.models)) {
      const n = t.calls.live + t.calls.background;
      const asks = t.slotWaits.held + t.slotWaits.open + t.slotWaits.stopped;
      if (n === 0 && asks === 0) continue;
      const classes = [t.calls.background ? `${t.calls.background} background` : "", t.calls.live ? `${t.calls.live} live` : ""].filter(Boolean).join(", ");
      // Failures said beside the time: a provider down answers fast (review pass 3).
      const each = n ? `, ${duration(t.callMs / n)} each${t.failed ? `, ${t.failed} failed` : ""}` : "";
      // Asks and waits apart: a slot taken at once is no wait (review pass 1); the times the asks', round trips and a
      // stalled database's bound included, said before the waits so they do not read as theirs (review pass 2).
      const waited = asks
        ? ` — ${asks} asked for a slot, ${duration(t.slotWaits.totalMs)} in all, the longest ${duration(t.slotWaits.maxMs)}; ${t.slotWaits.waited} waited${t.slotWaits.open ? `, ${t.slotWaits.open} ran without one` : ""}${t.slotWaits.stopped ? `, ${t.slotWaits.stopped} stopped` : ""}`
        : "";
      parts.push(`${h.job ?? h.worker}${pass === "-" ? "" : ` ${pass}`}: ${classes || "0"} call(s)${each}${waited}`);
    }
  }
  // Workers apart by "; " as the Workers row has them, a worker's waits after " — "; the tallies a process's since it
  // started, as its last stamp has them, an ended worker's included (review pass 1).
  return parts.length ? `since each worker started, as last stamped: ${parts.join("; ")}` : null;
}

/** "4 pair two tickets the board does not link", `?` when that read did not answer, or nothing. */
const boardTail = (n: number | null, unread: Unread | undefined) =>
  unread
    ? `; board pairs ? (${unread.reason === "refused" && deniedObject(unread.message)?.kind === "function" ? "079's predicate not executable by this role" : unreadWords(unread)})`
    : n ? `; ${n} pair two tickets the board does not link` : "";

/** The Proposals row: the queue, none, or why it was not read (SMD-2680). */
function proposalsLine(db: DatabaseRecord): string {
  const p = db.proposals;
  if (p === null) return "proposals" in db.unread ? `? (${deniedObject(db.unread.proposals.message)?.name ?? "supersession_proposals"} ${unreadWords(db.unread.proposals)})` : "no table — migration 029 is not applied";
  const stale = p.stale ? `; ${p.stale} stale` : "";
  if (p.pending === 0) return `none pending${stale}`;
  return `${p.pending} pending (the oldest judged ${p.oldestPendingS === null ? "?" : `${ago(p.oldestPendingS)} ago`}${boardTail(p.boardPairs, db.unread["proposals.boardPairs"])})${stale}`;
}

/**
 * The Settled parts row (SMD-4446 PR 3a-3): the queue, none, or why it was not read. With no table it says so, names
 * the migration that makes one, and points at preflight's row, where the ledger is asked whether that migration is
 * recorded (settledPartsCheck).
 *
 * Review pass 5: this row decides nothing about a table that is not there. Pass 4 had it say "though the ledger is at
 * migration …" from the ledger's highest number, which is what the record carries of the ledger, where preflight asks
 * the ledger for 151 by name. The two rows then disagreed wherever the ledger was not read (this one said "not
 * applied" as a fact) or records a later migration and not 151. One sentence that is true in each of those states
 * takes no fact of the ledger, so the row cannot say "not applied" under a Migrations row that says otherwise.
 */
export function settledPartsLine(db: Pick<DatabaseSummary, "settledParts" | "unread">): string {
  const f = db.settledParts;
  if (f === null) {
    const u = db.unread.settledParts;
    if (u) return `? (${deniedObject(u.message)?.name ?? "settled_parts"} ${unreadWords(u)})`;
    return "no table — migration 151 makes it; preflight's settled parts row asks the ledger whether that migration is recorded here, and says what to do if it is";
  }
  // Read, the words are preflight's row's (settledPartsRow): one wording.
  return settledPartsRow(f, undefined).detail;
}

/** The Priority findings row (SMD-3671 PR 2): the pending by kind and the oldest's age, none, or why not read. */
export function priorityFindingsLine(db: Pick<DatabaseSummary, "priorityFindings" | "unread">): string {
  const f = db.priorityFindings;
  if (f === null) {
    const u = db.unread.priorityFindings;
    return u ? `? (${deniedObject(u.message)?.name ?? "priority_findings"} ${unreadWords(u)})` : "no table — migration 142 is not applied";
  }
  // Read, the words are preflight's row's (priorityFindingsRow): one wording.
  return priorityFindingsRow(f, undefined).detail;
}

/** The Vectors row: how many thoughts wait for a vector, none, or why not read (SMD-2889). */
export function vectorsLine(db: Pick<DatabaseSummary, "vectorless" | "unread">): string {
  const n = db.vectorless;
  if (n === null) return "vectorless" in db.unread ? `? (thoughts ${unreadWords(db.unread.vectorless)})` : "no table";
  if (n === 0) return "every thought has one";
  return `${n.toLocaleString("en-US")} thought${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} for a vector — the servers' vector mender embeds ${n === 1 ? "it" : "them"} once the provider answers and the egress gate allows the call`;
}

/** The Relations row: the standing judged relations by word, none, or why they were not read (SMD-2680). */
function relationsLine(db: DatabaseRecord): string {
  const r = db.relations;
  if (r === null) return "relations" in db.unread ? `? (${deniedObject(db.unread.relations.message)?.name ?? "thought_facets"} ${unreadWords(db.unread.relations)})` : "no table — migration 042 is not applied";
  const n = r.related + r.evolves + r.duplicate;
  // 102 (SMD-3117): the pairs judged distinct, beside the relations and not in their count.
  const apart = r.distinct ? `; ${r.distinct} pair${r.distinct === 1 ? "" : "s"} judged distinct` : "";
  // A brain short of 084 holds none because it cannot yet, not because none was found.
  if (n === 0) return (db.highestMigration !== null && db.highestMigration < 84 ? "none — migration 084 is not applied" : "none standing") + apart;
  return `${n} standing (${r.related} related, ${r.evolves} evolves, ${r.duplicate} duplicate${boardTail(r.boardPairs, db.unread["relations.boardPairs"])})${apart}`;
}

/** The operator's priority weights (SMD-4193 PR 2): built in, the operator's, or the operator's refused (every ranked priority read fails). */
export function priorityWeightsLine(db: Pick<DatabaseSummary, "priorityWeights" | "unread">): string {
  const w = db.priorityWeights;
  if (w === null) {
    const u = db.unread.priorityWeights;
    return u ? `? (${deniedObject(u.message)?.name ?? "priority_weight_settings"} ${unreadWords(u)})` : "built in (no operator's setting before migration 132)";
  }
  if (w.standing === null) return "built in (no operator's setting)";
  const s = w.standing;
  // A number or a boolean as written; anything else a stored setting holds as its JSON, so a null or a string shows.
  // Each cut, and the name and the refusal, as the set reply cuts the name (review pass 2): a raw write is the case
  // this row exists for, and a raw write's values are unbounded. JSON escapes what a line cannot hold.
  const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const set = Object.entries(s.weights).slice(0, 20).map(([k, v]) => `${cut(JSON.stringify(k).slice(1, -1), 40)} ${typeof v === "number" || typeof v === "boolean" ? String(v) : cut(JSON.stringify(v) ?? "?", 40)}`).join(", ");
  const when = `set ${s.setAt ?? "?"}${s.setBy ? ` by ${cut(JSON.stringify(s.setBy).slice(1, -1), 80)}` : ""}`;
  return s.refused === null
    ? `the operator's: ${set}, the rest built in (${when})`
    : `the operator's, REFUSED, so every ranked priority read fails: ${set} (${when}): ${cut(s.refused, 300)}. An operator key sets them again, or clears them with {}, through set_priority_weights`;
}

/** The operator's per-holder claim cap (SMD-3606 PR 1b): built in, the operator's, or the operator's refused (every new claim fails). */
export function workClaimCapLine(db: Pick<DatabaseSummary, "workClaimCap" | "unread">): string {
  const c = db.workClaimCap;
  if (c === null) {
    const u = db.unread.workClaimCap;
    return u ? `? (${deniedObject(u.message)?.name ?? "work_claim_cap_settings"} ${unreadWords(u)})` : "built in (50) — migration 140 is not applied";
  }
  if (c.source === "builtin") return `built in (${c.cap})`;
  const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const when = `set ${c.setAt ?? "?"}${c.setBy ? ` by ${cut(JSON.stringify(c.setBy).slice(1, -1), 80)}` : ""}`;
  return c.refused === null
    ? `the operator's: ${c.cap} (${when})`
    : `the operator's, REFUSED, so every new claim fails: ${c.cap} (${when}): ${cut(c.refused, 300)}. An operator key sets it again, or clears it, through set_work_claim_cap`;
}

/** The operator's subject-key repository (SMD-3887): none (keys unscoped), the operator's (saying whether 155's link rule applies), or the operator's refused (no bare key can be written). */
export function subjectRepoLine(db: Pick<DatabaseSummary, "subjectRepo" | "unread">): string {
  const r = db.subjectRepo;
  if (r === null) {
    const u = db.unread.subjectRepo;
    return u ? `? (${deniedObject(u.message)?.name ?? "subject_repo_settings"} ${unreadWords(u)})` : "none — migration 153 is not applied, so pr: and version: keys stay unscoped";
  }
  if (r.repo === null) return "none: pr: and version: keys stay unscoped";
  const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const when = `set ${r.setAt ?? "?"}${r.setBy ? ` by ${cut(JSON.stringify(r.setBy).slice(1, -1), 80)}` : ""}`;
  const repo = cut(JSON.stringify(r.repo).slice(1, -1), 160);
  return r.refused === null
    ? `${repo} (${when}): a bare pr: or version: key is scoped to it${r.links ? ", and a pr: key whose GitHub link names another repository to that one" : " — migration 155 is not applied, so a GitHub link names no other repository"}`
    : `${repo}, REFUSED, so no bare pr: or version: key can be written (${when}): ${cut(r.refused, 300)}. An operator key sets it again, or clears it, through set_subject_repo${r.links ? "" : ", once migration 155 is applied (the operation refuses before it)"}`;
}

/**
 * The Threads row (SMD-3306 PR 7a-2c): the threads and whether every key read is linked, how far a bounded census read,
 * or why it was not read.
 */
export function threadsLine(db: Pick<DatabaseSummary, "threads" | "unread">): string {
  const t = db.threads;
  if (t === null) {
    const u = db.unread.threads;
    if (!u) return "not counted — migration 120 is not applied (it keeps the threads' edges)";
    // The join check's error says what it found, not a table's name guessed (review pass 4).
    if (/join to thoughts lost members/.test(u.message)) return "? (its join to thoughts lost members — a thoughts table earlier on the search_path?)";
    // The census joins thoughts too: a lock refused there names thoughts (review pass 3), as the Findings row does.
    return `? (${deniedObject(u.message)?.name ?? /^not tried — a lock on (\w+)/.exec(u.message)?.[1] ?? "thought_facets"} ${unreadWords(u)})`;
  }
  const num = (n: number) => n.toLocaleString("en-US");
  const status = `${THREADS_LINK} --status reads every key`;
  // Nothing read (review pass 1): the first key in key order alone passes the bound — said, never "linked".
  if (!t.complete && t.keys === 0 && t.unlinked === 0 && t.orphaned === 0)
    return `not counted — the first key in key order alone passes the census's bound (${num(THREAD_CENSUS_BOUND)} rows): ${status}`;
  // Past the bound with no thread among the keys read (each held by one thought): nothing said either way, so not
  // counted — never "each read linked" on a brain the upgrade left unlinked (review pass 4).
  if (!t.complete && t.keys > 0 && t.threads === 0 && t.unlinked === 0 && t.orphaned === 0)
    return `not counted — the first ${num(t.keys)} subject key${t.keys === 1 ? " read is" : "s read are each"} held by one thought, so no thread was read before the census's bound (${num(THREAD_CENSUS_BOUND)} rows): ${status}`;
  // No thread and nothing to do: none, as the Relations row says it (review pass 2).
  if (t.complete && t.threads === 0 && t.unlinked === 0 && t.orphaned === 0) return "none";
  // Past the bound the counts are of the keys read, and say so (review pass 1); no subject key before the cut, only
  // orphans, says that, not "0 among the first 0" (review pass 2). `thoughts` is 0 or at least 2: a thread holds two.
  const among = t.complete ? "" : ` among the first ${num(t.keys)} subject key${t.keys === 1 ? "" : "s"} read`;
  const head = !t.complete && t.keys === 0
    ? "no subject key before the census's cut"
    : `${num(t.threads)}${among} (${num(t.thoughts)} thoughts in them)`;
  const scope = t.complete ? "" : ` — the census stops at ${num(THREAD_CENSUS_BOUND)} rows: ${status}`;
  if (t.unlinked === 0 && t.orphaned === 0) return `${head}, ${t.complete ? "every one linked" : "each read linked"}${scope}`;
  const differ = [t.unlinked ? `${num(t.unlinked)} key${t.unlinked === 1 ? "" : "s"} whose edges differ from ${t.unlinked === 1 ? "its" : "their"} thread's` : "",
    t.orphaned ? `${num(t.orphaned)} key${t.orphaned === 1 ? "" : "s"} no thought holds still carrying edges` : ""].filter(Boolean).join(", ");
  // --status names the first ten (THREAD_CENSUS_NAMED), not every one (review pass 2).
  return `${head}; ${differ} — ${THREADS_LINK} links them (--status names the first ${THREAD_CENSUS_NAMED})${scope}`;
}

/**
 * Preflight's threads row (SMD-3306 PR 7a-2c), from the same census as the Threads row, so the two say one thing: its
 * status, detail and fix. Skipped before 120 (no fact, no unread entry); a warning, never a failure, on a key that
 * differs, and on a census that read no key (the first key in key order alone past the bound, review pass 1) or no
 * thread (each key read held by one thought, review pass 4); past the bound its counts are of the keys read, and it
 * says so. It names no key: db/threads.ts --status does. A function of the fact alone, so each branch is held without
 * a brain to stage it (review pass 1).
 */
export function threadsRow(t: ThreadsFact | null, u: Unread | undefined): AdvisoryRow {
  if (t === null) {
    if (!u) return { status: "skip", detail: "no thread_relink — migration 120 (SMD-3306) is not applied, so no thread's edges stand yet." };
    // The census reads thought_facets and thoughts.
    return unreadRow(u, {
      refused: "Grant the server's role SELECT on thought_facets and thoughts — the capture group's rows: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,server (db/README.md, Grants for a capturing role).",
      timeout: `A migration or a long transaction may hold thought_facets or thoughts: run preflight again once it has finished (--status would wait on it too). With nothing holding it, the census outran the statement cap: read it whole with ${THREADS_LINK} --status.`,
      reads: "thought_facets and thoughts",
    });
  }
  const readEvery = `Read every key: ${THREADS_LINK} --status, which counts the keys whose edges differ and names the first ${THREAD_CENSUS_NAMED}; ${THREADS_LINK} links them.`;
  // Nothing read: the first key in key order alone passes the bound — not a pass (review pass 1).
  if (!t.complete && t.keys === 0 && t.unlinked === 0 && t.orphaned === 0)
    return { status: "warn", detail: `could not verify: the first key in key order alone passes the census's bound (${THREAD_CENSUS_BOUND} rows), so no key was read`, fix: readEvery };
  // Past the bound with no thread among the keys read: not a pass (review pass 4).
  if (!t.complete && t.keys > 0 && t.threads === 0 && t.unlinked === 0 && t.orphaned === 0)
    return { status: "warn", detail: `could not verify: the first ${t.keys} subject key(s) read are each held by one thought, so no thread was read before the census's bound (${THREAD_CENSUS_BOUND} rows)`, fix: readEvery };
  // No thread and nothing to do: said as the Threads row says it (review pass 3).
  if (t.complete && t.threads === 0 && t.unlinked === 0 && t.orphaned === 0)
    return { status: "ok", detail: "none — no subject key two thoughts hold, and no edge standing to close" };
  // Past the bound the counts are of the keys read, and the row says so (review pass 1).
  const among = t.complete ? "" : ` among the first ${t.keys} subject key(s) read`;
  // Only orphans before the cut: said, not "0 thread(s) among the first 0" (review pass 2).
  const head = !t.complete && t.keys === 0 ? "no subject key before the census's cut" : `${t.threads} thread(s)${among}`;
  const scope = t.complete ? "" : `; the census stops at ${THREAD_CENSUS_BOUND} rows (${THREADS_LINK} --status reads every key)`;
  if (t.unlinked === 0 && t.orphaned === 0)
    return { status: "ok", detail: `${t.threads} thread(s)${among}, ${t.thoughts} thought(s) in them, ${t.standing} edge(s) standing — ${t.complete ? "every thread linked" : "each read linked"}${scope}` };
  const differ = [t.unlinked ? `${t.unlinked} key(s) whose edges differ from their thread's` : "", t.orphaned ? `${t.orphaned} key(s) no thought holds still carrying edges` : ""].filter(Boolean).join(", ");
  // --status's shape (review pass 1): standing counts an orphan's edges, so "N of M" read 12 of 5.
  return { status: "warn", detail: `${head}; ${t.standing} edge(s) standing, ${t.whole} once every thread read is linked; ${differ}${scope}`,
           fix: `Link them: ${THREADS_LINK} (in batches; --dry-run counts first, --status names the first ${THREAD_CENSUS_NAMED} keys, each as --key takes it). A brain upgraded to 120 needs it once, for the threads it already held; a gap after that is a delete that could not re-link (a role without the writes, above READ COMMITTED, or beside a held key), or a raw write (120's NOT HERE). Every read works meanwhile, the thread's own included: it reads the subjects, not the edges.` };
}

/**
 * The Findings row: what became of the findings posted to the board, and the
 * acceptance rate over those answered (SMD-2682); none, or why not read.
 */
export function findingsLine(db: Pick<DatabaseSummary, "findings" | "unread">): string {
  const f = db.findings;
  if (f === null) {
    const u = db.unread.findings;
    if (!u) return "no table — migration 087 is not applied";
    // A brain behind this server: the read names 091's column (review pass 1).
    if (/\bpass_settled_at\b.* does not exist/.test(u.message)) return "? (migration 091 is not applied)";
    // The read joins four tables: a refusal or an earlier lock names the one it
    // was (review pass 1); its own timeout names none, since Postgres does not
    // say which (review pass 2).
    const named = deniedObject(u.message)?.name ?? /^not tried — a lock on (\w+)/.exec(u.message)?.[1] ?? (u.reason === "invisible" ? "board_findings_posted" : null);
    return named ? `? (${named} ${unreadWords(u)})` : `? (${unreadWords(u)})`;
  }
  const found = f.found ? `; ${f.found} found on the board from another poster` : "";
  if (f.posted === 0) return `none posted${found}`;
  // The unanswered are in the denominator, so the sentence does not call them answered (review pass 4).
  const { accepted, counted } = acceptance(f);
  const rate = counted
    ? `acceptance ${Math.round((100 * accepted) / counted)}% (${accepted} of ${counted}: accepted over accepted, rejected and unanswered)${f.medianAnswerS === null ? "" : `, median ${ago(f.medianAnswerS)} to an answer`}`
    : "no rate yet (none answered, none past the window)";
  return `${f.posted} posted in ${f.comments} comment(s): ${f.accepted} accepted, ${f.rejected} rejected, ${f.unanswered} unanswered after ${f.windowDays} d, ${f.open} open, ${f.withdrawn} withdrawn — ${rate}${found}`;
}

/** The embedding provider's state, as provider-health.ts keeps it, with how its loop re-probes (SMD-2890); restated here, as this file imports nothing. */
export type ProviderFact = (
  | { status: "unknown" }
  | { status: "answering"; at: string; by: "call" | "probe"; fault?: string }
  | { status: "unreachable"; since: string; at: string; reason: string; detail: string; clears: "call" | "probe" }
) & { reprobeS: number | null; reprobeByCall: boolean };

/**
 * The provider row's words (SMD-2890; review pass 4 made each say what is
 * true of its case): whether the provider embeds, is only reachable, refuses
 * its calls, does not answer, or fails its calls — since when, why, what
 * still works — and what ends an outage: the re-probe (by GET /models, or by
 * one embedding call where GET /models is blind), or only a call that is
 * answered, and why.
 */
export function providerWords(p: NonNullable<ServerFacts["provider"]>): string {
  if (p.status === "unknown") return "not called yet";
  if (p.status === "answering") {
    if (p.fault) return `answering, but refusing its embedding calls (${p.fault}, ${p.at}) — a capture, a search or an edit of a thought's text is refused (EMBEDDING_PROVIDER_ERROR) until that is fixed: check the model is pulled and the key`;
    return p.by === "call" ? `answering (an embedding call answered ${p.at})` : `reachable (GET /models answered ${p.at}); no embedding call made since`;
  }
  const silent = p.reason === "provider_unreachable" || p.reason === "provider_timeout";
  const lead = `${silent ? "unreachable" : "failing its calls"} since ${p.since} (${p.detail}) — serving degraded: a capture lands without its vector, a search answers by exact matches`;
  const ends = p.reprobeS === null ? "it is not re-probed, so a call that is answered clears this"
    : p.clears === "probe" ? `re-probed every ${p.reprobeS} s by GET /models`
    : p.reprobeByCall ? `re-probed every ${p.reprobeS} s by one embedding call, as GET /models cannot see a call's ${p.reason.replace(/^provider_/, "")}`
    : `GET /models cannot see a call's ${p.reason.replace(/^provider_/, "")} and the egress gate refuses the probe's embedding call, so only a call that is answered clears this`;
  return `${lead}; ${ends}`;
}

/** The record as the tool's short table: one fact per line, a label and a value. A client's read of an older core's record renders too (BrainRecord). */
export function renderBrainInfo(info: BrainRecord): string {
  return brainInfoRows(info).map(([label, value]) => `${`${label}:`.padEnd(16)} ${value}`).join("\n");
}

/**
 * The record's facts as [label, value] rows, in the tool's order and words:
 * the one wording of each judgement (ledger current or behind, a worker's
 * state, the proposal queue, a size), which the operator GUI renders as a
 * table of its own (SMD-2280) and renderBrainInfo lays out as text. Typed as a client reads the record (BrainRecord):
 * a fact added since the floor release is read behind carriesFact, and its row left out where the core sent none.
 */
export function brainInfoRows(info: BrainRecord): [label: string, value: string][] {
  const row = (label: string, value: string): [string, string] => [label, value];
  const tail = info.unreleased ? `; this tree adds ${info.unreleased[0] === info.unreleased[1] ? pad3(info.unreleased[0]) : `${pad3(info.unreleased[0])}–${pad3(info.unreleased[1])}`}, unreleased` : "";
  const release = info.releaseRange ? `release range ${pad3(info.releaseRange[0])}–${pad3(info.releaseRange[1])}${tail}` : "no release range recorded";
  const lines = [
    row("Version", `${info.version} (${release})`),
    row("Commit", info.commit),
    row("Store", `${info.store}${info.tier ? ` · tier ${info.tier}` : ""}`),
    row("Embedding", `${info.embedding.model} @ ${info.embedding.dim}`),
    ...(info.provider ? [row("Provider", providerWords(info.provider))] : []),
  ];
  const db = info.database;
  if ("error" in db) {
    lines.push(row("Database", `unavailable — ${db.error}`));
    return lines;
  }
  const counts = db.counts;
  // A count is null when its table is absent (no entry in unread) or its read did not answer.
  const num = (t: CountedTable) => {
    const n = counts?.[t] ?? null;
    return n !== null ? n.toLocaleString("en-US") : `counts.${t}` in db.unread ? "?" : "no table";
  };
  const tree = `this server's tree ends at ${pad3(info.latestMigration)}`;
  const ledgerUnread = db.unread.ledger;
  const ledger = !db.ledger.present
    ? `no schema_migrations table — ${tree}`
    : !db.ledger.readable
      ? `schema_migrations ${ledgerUnread ? unreadWords(ledgerUnread) : "not read"} — ${tree}`
      : db.highestMigration === null
        ? `the ledger records none — ${tree}`
        // `current` judges the highest number alone — a hole, a renamed or an
        // edited migration is migrate.ts --dry-run's to find (SMD-2069).
        : `${pad3(db.highestMigration)} applied — ${tree}${info.ledgerStatus === "current" ? " (current: the ledger's highest is the tree's last)" : info.ledgerStatus === "behind" ? " (the brain is behind it)" : " (the brain is ahead of it)"}`;
  // ob1_config unread is not ob1_config recording nothing (review pass 1).
  const configUnread = db.unread.ob1_config;
  const notConfig = configUnread ? `? (ob1_config ${unreadWords(configUnread)})` : null;
  const recorded = notConfig ?? (db.embedding.model === null && db.embedding.dim === null
    ? "none recorded"
    : `${db.embedding.model ?? "?"} @ ${db.embedding.dim ?? "?"}`);
  lines.push(
    row("Postgres", `${db.postgres} · pgvector ${db.pgvector ? `${db.pgvector.version} (schema ${db.pgvector.schema})` : "not installed"}`),
    row("Schema version", notConfig ?? db.schemaVersion ?? "none recorded (migration 044 writes it)"),
    row("Migrations", ledger),
    row("Brain embedding", recorded),
  );
  if (counts) {
    lines.push(
      row("Rows", `${num("thoughts")} thoughts · ${num("thought_audit")} audit events · ${num("thought_chunks")} chunks · ${num("ob1_entities")} entities`),
      row("Vectors", vectorsLine(db)),
      row("Database size", db.databaseBytes === null ? "?" : formatBytes(db.databaseBytes)),
      row("Board sync", db.boardSync ?? ("boardSync" in db.unread ? "?" : "none — no thought carries a usable Linear watermark")),
      row("Relations", relationsLine(db)),
    );
  }
  lines.push(row("Proposals", proposalsLine(db)));
  // A record from a REST core of the floor release (v2.2.0) carries neither the settled parts' fact nor the subject
  // repository's (a GUI or an MCP server from this tree over that core): each row is left out, as Provider's is. Read
  // as a fact, the absent key threw for the whole table, the status page's 500 (SMD-4446 PR 3a-3, review passes 1
  // and 2). Each is a later key of BrainRecord, so the row's line without carriesFact is a type error (SMD-4780).
  if (carriesFact(db, "settledParts")) lines.push(row("Settled parts", settledPartsLine(db)));
  lines.push(row("Threads", threadsLine(db)));
  lines.push(row("Priority weights", priorityWeightsLine(db)));
  lines.push(row("Work-claim cap", workClaimCapLine(db)));
  if (carriesFact(db, "subjectRepo")) lines.push(row("Subject repository", subjectRepoLine(db)));
  lines.push(row("Priority findings", priorityFindingsLine(db)));
  if (counts) lines.push(row("Findings", findingsLine(db)));
  lines.push(row("Workers", workersLine(db)));
  const calls = modelCallsLine(db);
  if (calls !== null) lines.push(row("Model calls", calls));
  lines.push(row("HNSW", db.hnsw.length === 0 ? "none" : db.hnsw.map((h) => `${h.index} on ${h.table} (m ${h.m}, ef_construction ${h.efConstruction})`).join("; ")));
  const unread = Object.entries(db.unread);
  // A deadline's message is its words; every other reason adds the database's.
  if (unread.length) lines.push(row("Not read", unread.map(([k, u]) => `${k} — ${unreadWords(u)}${u.reason === "deadline" ? "" : `: ${u.message}`}`).join("; ")));
  return lines;
}
