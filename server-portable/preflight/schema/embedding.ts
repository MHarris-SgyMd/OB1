/**
 * preflight/schema/embedding.ts — the embedding contract, the vector models, and the updated_at trigger (SMD-4720):
 * rows of preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order
 * over one connection inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not
 * yet reported warns with the error, and each later one is skipped as not reached.
 */

import { freshBeat, reembedRunner, shellWord, sleepBeatOf } from "../../brain-info.ts";
import { reembedKey } from "../../../db/pass-keys.mjs";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["embedding contract", "vector models", "updated_at trigger"];

const APPLY_021 = "Apply db/migrations/021_embedding_model_per_row.sql.";

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "facts" | "ledgerRemedy">) {
  const { add, embDim, embModel } = ctx;
  const { embUnfit, results, sql, facts, ledgerRemedy } = s;
  // ob1_config records the width and model the schema was created with.
  // A same-width model from a different family produces numerically valid,
  // semantically meaningless vectors — search degrades and nothing errors.
  let recorded: Record<string, string> = {};
  try {
    const cfg = await sql`
            SELECT key, value FROM ob1_config WHERE key IN ('embedding_dim','embedding_model','retag_key')`;
    recorded = Object.fromEntries((cfg as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  } catch (e) {
    // Never swallow this: a silent catch here previously made the whole
    // embedding-contract check disappear without a trace.
    add("embedding contract", "warn", `could not read ob1_config: ${(e as Error).message}`,
        "Apply db/migrations/006_embedding_config.sql.");
  }
  // The column's width, for where the record has none (a hand-applied
  // schema): the re-embed pass check judges a key's width by it, as
  // reembed.ts does, so the two agree on which keys are superseded — this
  // server's OB1_EMBEDDING_DIM stood in before, and a server misconfigured
  // for another width called the live pass one nothing could finish
  // (SMD-1067's second review pass).
  let columnWidth: number | undefined;
  try {
    const [w] = (await sql`SELECT atttypmod AS width FROM pg_attribute WHERE attrelid = 'thoughts'::regclass AND attname = 'embedding'`) as { width: number }[];
    if (w && Number(w.width) > 0) columnWidth = Number(w.width);
  } catch {
    // The schema checks below report a missing table or column.
  }
  if (recorded.embedding_dim && Number(recorded.embedding_dim) !== embDim) {
    add("embedding contract", "fail",
        `schema was built for ${recorded.embedding_dim} dimensions, but OB1_EMBEDDING_DIM=${embDim}`,
        "Match the running config to the schema, or migrate and re-embed.");
  } else if (recorded.embedding_model && recorded.embedding_model !== embModel) {
    add("embedding contract", "warn",
        `schema was built with ${recorded.embedding_model}, now configured for ${embModel}`,
        "Same width, different family: existing vectors are not comparable to new ones. Re-embed.");
  } else if (recorded.embedding_dim) {
    add("embedding contract", "ok", `${recorded.embedding_model} @ ${recorded.embedding_dim} dimensions, matching`);
  }
  // The chain above reports nothing for a record without a width — 006's table
  // present but its embedding_dim row gone, or a record written by a tool that
  // set only the model — and a check that prints nothing looks like one that passed.
  if (!recorded.embedding_dim && results.every((r) => r.name !== "embedding contract")) {
    add("embedding contract", "warn", `ob1_config records no embedding_dim${recorded.embedding_model ? ` (only embedding_model = ${recorded.embedding_model})` : ""} — the width the schema was built for is unrecorded, so nothing here can compare it to OB1_EMBEDDING_DIM=${embDim}`,
        "Apply db/migrations/006_embedding_config.sql, or record the width: INSERT INTO ob1_config (key, value) VALUES ('embedding_dim', '<width>').");
  }

  /**
   * The rows themselves (migration 021, SMD-1068). ob1_config records the
   * model the corpus is MEANT to be at and the claim table (passes.ts) says
   * how far a pass got; neither is a fact about a row, and the claim rows
   * vanish when an operator clears them. Since 021 every vector carries
   * the model that produced it, written by the same statement — so this
   * is the one check that reads what the corpus IS at. Counted from the
   * rows as the chunk-context check is: every labelled vector at the
   * recorded model (the configured one when 006 recorded none) is ok;
   * vectors at another model are a warning, whether or not any claim row
   * remembers the pass that left them — the remedy is the pass, which
   * takes exactly those rows; unlabelled vectors (a row from before 021 no
   * pass vouched for, a raw INSERT, a writer naming no model) are detail:
   * unknown, not wrong. A vector at another model whose thought the
   * operator ACCEPTED — a failed row `reembed.ts --accept-failed` marked
   * succeeded under a key naming the recorded model, and nothing has
   * written the thought since — is detail too (SMD-1067): the acceptance
   * is the operator's word about exactly that vector, and clearing the
   * claim table brings the warning back, which is right. The column
   * absent under this server is a failure: every capture would drop the
   * label and every edit would fail (update_thought writes the column
   * too — `edit signature` (plan.ts) reads its form).
   */
  let haveLabel = false;
  try {
    // pg_attribute: information_schema hides the column from a role with
    // no privilege on thoughts, and said --reapply 021 (SMD-2238).
    const labelCol = await sql`
            SELECT count(*)::int AS c FROM pg_attribute a
              JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
            WHERE n.nspname = 'public' AND r.relname = 'thoughts' AND a.attname = 'embedding_model' AND a.attnum > 0 AND NOT a.attisdropped`;
    haveLabel = Number(labelCol[0].c) >= 1;
    if (!haveLabel) {
      add("vector models", "fail",
          "thoughts.embedding_model does not exist — the server records the model on every vector it stores, and the writers before migration 021 cannot hold it: captures would silently lose the label and edits would fail",
          ledgerRemedy("021", APPLY_021));
    } else {
      // The queries and the arithmetic are pass-keys.mjs's, shared with reembed.ts.
      const { ACCEPTED_BY_MODEL_SQL, ACCEPTED_CAVEAT_PREFIX, CORPUS_BY_MODEL_SQL, summariseCorpusByModel } = await import("../../../db/pass-keys.mjs");
      const atModel = recorded.embedding_model ?? embModel;
      // The column's width first: the key reembed.ts writes is at the
      // column's width whatever a hand-edited record says (third review pass).
      const atDim = Number(columnWidth ?? recorded.embedding_dim ?? embDim);
      const corpus = (await sql.unsafe(CORPUS_BY_MODEL_SQL)) as { model: string | null; c: number }[];
      // The acceptances — under the recorded model's OWN key, exactly
      // (pass-keys.mjs says why) — are read only when a vector at another
      // model needs explaining, and only where the claim table exists: a
      // relation named in a statement is resolved when it is parsed.
      let acceptedRows: { model: string | null; accepted: number }[] = [];
      if (corpus.some((r) => r.model !== null && r.model !== atModel)) {
        const [{ haveClaims }] = await sql`SELECT to_regclass('thought_work_claims') IS NOT NULL AS "haveClaims"`;
        if (haveClaims) acceptedRows = (await sql.unsafe(ACCEPTED_BY_MODEL_SQL, [reembedKey(atModel, atDim), ACCEPTED_CAVEAT_PREFIX])) as { model: string | null; accepted: number }[];
      }
      const { at, unlabelled, others, otherCount, acceptedCount, unaccepted } = summariseCorpusByModel(corpus, atModel, acceptedRows);
      // What is known about the rows NOT at the model: said the same way in
      // every branch, so an accepted vector never drops out of one of them.
      const rest = [
        acceptedCount ? `${acceptedCount} at another model accepted by the operator (${others.filter((r) => r.accepted).map((r) => `${r.model}: ${r.accepted}`).join(", ")})` : null,
        unlabelled ? `${unlabelled} unlabelled (model unknown)` : null,
      ].filter((s): s is string => s !== null);
      const detail = [`${at} at ${atModel}`, ...rest].join(", ");
      // A running sleep scheduler re-embeds them itself, first in each
      // sleep with work (SMD-2679 PR 4b, review pass 3): no hand run
      // offered beside it, whose writes on a vectorless row, audited and
      // not marked background, wake it (review pass 7: not every write).
      // Who runs them, the re-embed pass row's own answer
      // (reembedRunner): the scheduler, or a follower run by hand. A
      // width or model name that forms no key a row carries keeps
      // re-embed out of sleep (sleep.ts's REEMBED_OK): no scheduler to
      // credit (review pass 5, SMD-3486). The scheduler's own key where
      // its fresh row carries one, a checkout's configuration aside
      // (review passes 5 and 6).
      const ownKey = embUnfit === null ? reembedKey(embModel, embDim) : null;
      const sleepRow = facts.workers ? sleepBeatOf(facts.workers.heartbeats) : undefined;
      const schedulerKey = (sleepRow && freshBeat(sleepRow) && sleepRow.reembedJob) || ownKey;
      const runner = schedulerKey === null ? ({ by: "nobody" } as const) : reembedRunner(facts.workers?.heartbeats, schedulerKey, ownKey ?? schedulerKey, recorded.embedding_model, embModel);
      // A switch the scheduler set aside: the sleep row's two ways out, not a hand run beside it (review pass 5).
      // Only where its row shows the switch: a record changed while it is awake is set aside at its next sleep, until then the row says nothing (review pass 6).
      const byAside = runner.by === "aside" && runner.beat.aside?.reembed.kind === "model-switch" ? "The sleep scheduler has re-embed set aside for this switch — the sleep row gives both ways out." : null;
      const accepted = acceptedCount ? "; the accepted rows return through --retry-fallbacks, or when their thought is edited" : "";
      const bySchedule = runner.by === "scheduler" && runner.conflicts.length === 0
        ? `The sleep scheduler re-embeds them, first in each sleep with work — the re-embed pass and sleep rows say where it stands${accepted}.`
        : runner.by === "follower" ? `The re-embed follower running here takes them — the re-embed pass row says where it stands${accepted}.`
        // Not a hand run beside a running scheduler (the acceptance run of review pass 4): its sleep row says the way on.
        : runner.by === "scheduler" ? `The sleep scheduler re-embeds them once the re-embed follower run by hand beside it is stopped — the sleep row says which${accepted}.`
        : runner.by === "stopped" ? `The sleep scheduler, stopped now, re-embeds them once started again (the sleep row) — or by hand, cd db && bun reembed.ts --url $DATABASE_URL: one or the other, not both${accepted}.`
        : null;
      if (unaccepted > 0) {
        // Judged against the RECORD — what the corpus is meant to be at.
        // When the record and this server's configuration disagree the
        // rows are mid-switch and the direction is the operator's: a
        // `--switch-model` from this shell would record THIS model and
        // re-embed the rows at the recorded one — reverting the switch
        // whose finished rows are the majority (first review pass).
        const recordDiffers = recorded.embedding_model !== undefined && recorded.embedding_model !== embModel;
        add("vector models", "warn",
            `${unaccepted} vector(s) at another model (${others.filter((r) => r.c > r.accepted).map((r) => `${r.model}: ${r.c - r.accepted}`).join(", ")}) beside ${detail} — searches rank across the two${recordDiffers ? `; the record says ${recorded.embedding_model} and this server embeds with ${embModel}` : ""}`,
            byAside ?? (recordDiffers
              ? `The record (${recorded.embedding_model}) and this server (${embModel}) disagree, so which rows are out of place depends on which stands. Finish the switch to ${recorded.embedding_model}: cd db && OB1_EMBEDDING_MODEL=${shellWord(recorded.embedding_model)} bun reembed.ts --url $DATABASE_URL, and configure the server for it (and the sleep scheduler, which reads it once: recreate api and sleep); or, if ${embModel} stands: cd db && bun reembed.ts --url $DATABASE_URL --switch-model, which re-embeds the rows at ${recorded.embedding_model} instead.`
              : bySchedule ?? `Re-embed them: cd db && bun reembed.ts --url $DATABASE_URL — the pass takes exactly the rows not at ${embModel}.`));
      } else if (at + unlabelled + otherCount === 0) {
        add("vector models", "ok", "no vectors stored yet");
      } else if (at === 0) {
        // The migration's own motivating corpus: a switch that died, its
        // claim rows cleared, nothing labelled — every vector unknown and
        // none known to be at the model the record names. Unknown is not
        // wrong, but a corpus with NO vector known to be at its model is
        // the state this column exists to make visible (third review pass
        // of SMD-1068) — and so is one whose every vector is at another
        // model with the operator's acceptance: a switch during an outage,
        // every row failed and accepted with --all, would otherwise be
        // green with no vector at the model the server embeds with
        // (SMD-1067's first review pass).
        const recordDiffers = recorded.embedding_model !== undefined && recorded.embedding_model !== embModel;
        add("vector models", "warn",
            `no vector is known to be at ${atModel}: ${rest.join(", ")} — ${acceptedCount ? "nothing is at the model the record names" : "nothing vouches for them, and the corpus may be at any model the record was ever moved to"}`,
            byAside ?? bySchedule ?? `Re-embed them: cd db && bun reembed.ts --url $DATABASE_URL${recordDiffers ? " --switch-model" : ""} — the pass takes every row nothing vouches for, and labels it${acceptedCount ? "; the accepted rows return through --retry-fallbacks, or when their thought is edited" : ""}.`);
      } else {
        add("vector models", "ok", detail);
      }
    }
  } catch (e) {
    add("vector models", "warn", `could not verify: ${(e as Error).message}`, "The check reads thoughts.embedding_model.");
  }

  /**
   * 001's updated_at trigger, still enabled. 021's backfill holds it off
   * inside one DO block, so nothing Daemonic Brain ships can leave it
   * off; a hand DISABLE, or an interrupted statement of the operator's
   * own, can — and from then on no raw or community UPDATE moves
   * updated_at, so 009's if_unchanged_since guard and 021's evidence rule
   * degrade silently. Its own try, before the corpus scan, so a scan that
   * fails cannot hide it (fourth review pass). Read once per start; the
   * remedy is one line.
   */
  try {
    const trg = await sql`SELECT tgenabled AS e FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND tgname = 'thoughts_updated_at'`;
    if (!trg.length) add("updated_at trigger", "fail", "thoughts_updated_at is missing — updated_at would never move", "Apply db/migrations/001_core_schema.sql.");
    else if (trg[0].e === "D") add("updated_at trigger", "fail", "thoughts_updated_at is disabled, so updated_at no longer moves on an update — the if_unchanged_since guard and 021's evidence rule are blind to edits", "ALTER TABLE thoughts ENABLE TRIGGER thoughts_updated_at;");
    else add("updated_at trigger", "ok", "thoughts_updated_at enabled");
  } catch (e) {
    add("updated_at trigger", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_trigger.");
  }
  return { columnWidth, haveLabel, recorded };
}

/** What later areas read of this one's: check()'s return, which index.ts's run() spreads over the base. */
export type Out = Awaited<ReturnType<typeof check>>;
