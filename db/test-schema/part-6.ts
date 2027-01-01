/**
 * part-6.ts — db/test-schema.ts's sections [143] on, the open tail (SMD-4732).
 *
 * A new migration's section goes at this file's end, above `partEnds`, and what it uses goes in the imports and the
 * `brainHelpers(db)` line below (the db typecheck names a name missing from either); db/test-schema.ts's header says
 * how it reads a path from here, and when a part 7 starts after this one.
 *
 * db/test-schema.ts runs the parts in order, each on a database of its own, and reports one total;
 * `./with-postgres.sh bun test-schema/part-6.ts` from db/ runs this part alone and reports it as its own variant.
 * Its database is partBrain()'s: every migration applied once, as [1] leaves one.
 * support.ts has the helpers the sections share.
 */

import { readFileSync } from "node:fs";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { EMBEDDING_DIM, EMBEDDING_MODEL } from "../config.mjs";
import { EXTRACTION_TRIGGER_WRITES, grantPresenceSql, grantStatements, grantedObjects, NAMED_ONLY_GRANT_GROUPS, PLAIN_GRANT_GROUPS, ROLE_GRANT_GROUPS, ROLE_GRANTS } from "../grants.mjs";
import { stripSqlComments } from "../sql-rules.mjs";
import { join } from "node:path";
import { COLUMN_COMMENT_SQL, FUNCTION_COMMENT_SQL, TABLE_COMMENT_SQL } from "../test-support.ts";
import { evidenceIn, ownWords, PASS_SETTLED_PREFIX } from "../../server-portable/consolidate.ts";
import { visibleIn } from "../../server-portable/one-line.ts";
import { MENTION_ROLES, MENTION_TYPES } from "../../server-portable/mentions.ts";
import { ENTITY_TYPES } from "../../server-portable/entities.ts";
import {
  MIGRATIONS, assert, unit, files, lastDefinerOf, FINGERPRINT_RULE, definedIn, brainHelpers, partBrain, partEnds, subst,
} from "./support.ts";

const db = await partBrain(import.meta.url);
const { q, one, src, refused, reapply, functionsNamed, restoreShipped, captureAs } = brainHelpers(db);

console.log("\n[143] Migration 158: a work claim says whose move it is — work_claim_waits, one row a stamp, with its checks, its index and a guard that refuses every change; an unstamped claim read from its lease (a live week's lease as waiting on the maintainer, since unknown) or as unknown; the holder, with its key and token, stamping work or maintainer, with a note and the work it waits behind; a stamp no renewal (the lease, renewed_at and renewals as they were); a stamp that says nothing new not written; another key, another token or none refused CLAIM_NOT_YOURS; an operator key by its agent id parking and lifting, any other refused NOT_OPERATOR; a park standing over the holder's stamps until lifted; a week's lease read over a work stamp more than a day old; a caller not the holder answered, never raised at; a holder now ingested stamping; an ended claim taking no stamp; a malformed state or behind raising; a row written directly held by the guard; the claim's jsonb carrying no state; a re-apply keeping every stamp (SMD-4596)");
{
  type Waiting = { state: string | null; source: string; since: string | null; by: string | null; by_kind: string | null; note: string | null; behind: { issue: string; piece: string | null } | null; under: { state: string; note: string | null } | null };
  type Claim = { id: string; expires_at: string; renewed_at: string | null; renewals: number | null; state: string };
  type Answer = { outcome: string; code: string | null; message: string | null; claim: Claim | null; waiting: Waiting | null; token: string | null };
  const file = files.find((f) => /^\d{3}_claim_waiting\.sql$/.test(f)) ?? "no NNN_claim_waiting.sql";
  await restoreShipped("claim_work");
  const OP_ID = "7d2e3f40-5b6c-4d7e-8f80-91a2b3c4d5e6", AG_ID = "20f1e2d3-c4b5-4a69-8877-6a5b4c3d2e1f";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[143] op', 'operator'), ($2::uuid, '[143] a', 'agent')`, [OP_ID, AG_ID]);
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[143] b', 'agent')`);
  const A = JSON.stringify({ name: "[143] a", agent_id: AG_ID }), B = JSON.stringify({ name: "[143] b" });
  const OP = JSON.stringify({ name: "[143] op", agent_id: OP_ID }), OP_BY_NAME = JSON.stringify({ name: "[143] op" });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, message: null, claim: null, waiting: null, token: null }; }
  };
  const claim = (issue: string, actor: string, piece: string | null = null, lease = 14400) => ans(`SELECT claim_work($1, $2, NULL, $3, NULL, $4::jsonb) AS r`, [issue, piece, lease, actor]);
  const stamp = (id: string | null, state: string | null, actor: string, token: string | null = null, o: { issue?: string | null; piece?: string | null; note?: string | null } = {}) =>
    ans(`SELECT set_work_claim_waiting($1::uuid, $2, $3, $4, $5, $6, $7::jsonb) AS r`, [id, state, token, o.issue ?? null, o.piece ?? null, o.note ?? null, actor]);
  const waitingOf = async (id: string) => (await db.query<{ w: Waiting }>(`SELECT ob1_work_claim_waiting(c, clock_timestamp()) AS w FROM work_claims c WHERE c.id = $1::uuid`, [id])).rows[0].w;
  const stamps = async (id: string) => (await db.query<{ s: string }>(`SELECT COALESCE(string_agg(state, ',' ORDER BY id), '') AS s FROM work_claim_waits WHERE claim_id = $1::uuid`, [id])).rows[0].s;
  const lease = async (id: string) => JSON.stringify((await db.query(`SELECT expires_at, renewed_at, renewals, label FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]);
  const raised = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "taken"; } catch (e) { return (e as Error).message.split("\n")[0]; } };
  const said = (w: Waiting | null) => w === null ? "null" : `${w.state}/${w.source}${w.behind ? ` behind ${w.behind.issue}${w.behind.piece === null ? "" : ` ${w.behind.piece}`}` : ""}${w.note === null ? "" : ` "${w.note}"`}${w.under ? ` over ${w.under.state}` : ""}`;
  try {
    // The shape: the table's checks, its index, both triggers, its comments; the claim's jsonb carrying no state.
    const checks = (await db.query<{ n: string }>(`SELECT conname AS n FROM pg_constraint WHERE conrelid = 'work_claim_waits'::regclass ORDER BY conname`)).rows.map((r) => r.n).join(",");
    const fk = (await db.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'work_claim_waits'::regclass AND contype = 'f'`)).rows[0]?.d ?? "";
    const idx = (await db.query<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'work_claim_waits_newest'`)).rows[0]?.d ?? "";
    const trg = (await db.query<{ n: string }>(`SELECT tgname AS n FROM pg_trigger WHERE tgrelid = 'work_claim_waits'::regclass AND NOT tgisinternal ORDER BY tgname`)).rows.map((r) => r.n).join(",");
    const tc = (await db.query<{ c: string | null }>(`SELECT obj_description('work_claim_waits'::regclass) AS c`)).rows[0].c ?? "";
    const jsonSrc = (await db.query<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE proname = 'ob1_work_claim_json'`)).rows[0].s;
    assert(checks === "work_claim_waits_behind_issue,work_claim_waits_behind_piece,work_claim_waits_behind_state,work_claim_waits_by,work_claim_waits_by_kind,work_claim_waits_claim_id_fkey,work_claim_waits_note,work_claim_waits_operator,work_claim_waits_pkey,work_claim_waits_state"
        && /REFERENCES work_claims\(id\) ON DELETE CASCADE/.test(fk) && /\(claim_id, id DESC\)/.test(idx) && trg === "work_claim_waits_history,work_claim_waits_no_truncate"
        && /Migration 158 \/ SMD-4596/.test(tc) && !/waiting/.test(jsonSrc),
      `work_claim_waits has its checks, a cascading key to its claim, the newest-first index, both triggers and its comment, and the claim's jsonb carrying no state (${checks}; ${trg})`);

    // No stamp: a four-hour lease says nothing; a live week's lease reads as waiting on the maintainer, since unknown; lapsed or released, it says nothing.
    const short = await claim("SMD-8801", A), week = await claim("SMD-8802", A, null, 604800), gone = await claim("SMD-8803", A, null, 604800), ended = await claim("SMD-8804", A, null, 604800);
    await db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '8 days', expires_at = expires_at - interval '8 days' WHERE id = $1::uuid`, [gone.claim!.id]);
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb)`, [ended.claim!.id, ended.token, A]);
    const u = [await waitingOf(short.claim!.id), await waitingOf(week.claim!.id), await waitingOf(gone.claim!.id), await waitingOf(ended.claim!.id)];
    assert(u.map(said).join(" | ") === "null/unknown | maintainer/lease | null/unknown | null/unknown" && u.every((w) => w.since === null && w.by === null && w.under === null),
      `an unstamped claim under a short lease is unknown; under a live week's lease it reads as waiting on the maintainer, from the lease, since no time; lapsed or released it is unknown (${u.map(said).join(" | ")})`);

    // The holder stamps: waiting on the maintainer, with a note. Not a renewal: the lease, renewed_at, renewals and label as they were.
    const before = await lease(short.claim!.id);
    const s1 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "  PR 12 is green:\tthe word to merge " });
    const row1 = (await db.query<{ by: string; kind: string | null; agent: string | null; at: string }>(`SELECT stamped_by AS by, stamped_by_kind AS kind, stamped_by_agent_id::text AS agent, stamped_at::text AS at FROM work_claim_waits WHERE claim_id = $1::uuid`, [short.claim!.id])).rows[0];
    assert(s1.outcome === "stamped" && said(s1.waiting) === `maintainer/stamp "PR 12 is green: the word to merge"` && s1.waiting!.by === "[143] a" && s1.waiting!.by_kind === "agent" && s1.waiting!.since !== null
        && row1.by === "[143] a" && row1.kind === "agent" && row1.agent === AG_ID && s1.token === null && s1.claim!.id === short.claim!.id && (await lease(short.claim!.id)) === before,
      `the holder's stamp is written from the envelope, its note cleaned, and the claim reads as waiting on the maintainer by a stamp; the lease, renewed_at, renewals and label did not move (${s1.outcome}: ${said(s1.waiting)}; ${JSON.stringify(row1)})`);

    // The same again is not written; a changed note is; work replaces it; and the state is case- and space-blind.
    const s2 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "PR 12 is green: the word to merge" });
    const s3 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "PR 12: review pass 1 pushed" });
    const s4 = await stamp(short.claim!.id, " Work ", A, short.token);
    const s5 = await stamp(short.claim!.id, "work", A, short.token);
    assert(s2.outcome === "unchanged" && s2.waiting!.since === s1.waiting!.since && s3.outcome === "stamped" && s4.outcome === "stamped" && said(s4.waiting) === "work/stamp" && s5.outcome === "unchanged"
        && (await stamps(short.claim!.id)) === "maintainer,maintainer,work",
      `a stamp that says the same again is not written and keeps its time; a new note is written; work replaces waiting (${[s2, s3, s4, s5].map((s) => s.outcome).join(", ")}; ${await stamps(short.claim!.id)})`);

    // A stamp outranks the lease: a week's lease stamped work is in work.
    const s6 = await stamp(week.claim!.id, "work", A, week.token);
    assert(said(s6.waiting) === "work/stamp", `a claim under a week's lease, stamped work, is in work: the stamp is read before the lease (${said(s6.waiting)})`);

    // …for a day. Past it the lease is read over the stale work stamp, kept beneath, however lately the week was set; work said again is written, not unchanged; a maintainer stamp is never read over.
    // A stamp cannot be moved, so the read is asked at a later time, and for the writer the stamps are aged with the guard off, as the owner alone can.
    const at = async (id: string, ahead: string) => (await db.query<{ w: Waiting }>(`SELECT ob1_work_claim_waiting(c, clock_timestamp() + $2::interval) AS w FROM work_claims c WHERE c.id = $1::uuid`, [id, ahead])).rows[0].w;
    const age = async (id: string) => {
      await db.exec(`ALTER TABLE work_claim_waits DISABLE TRIGGER work_claim_waits_history`);
      await db.query(`UPDATE work_claim_waits SET stamped_at = stamped_at - interval '2 days' WHERE claim_id = $1::uuid`, [id]);
      await db.exec(`ALTER TABLE work_claim_waits ENABLE TRIGGER work_claim_waits_history`);
    };
    await db.query(`SELECT renew_work_claim($1::uuid, $2, 604800, $3::jsonb)`, [week.claim!.id, week.token, A]);
    const fresh = await waitingOf(week.claim!.id), nearDay = await at(week.claim!.id, "23 hours"), over = await at(week.claim!.id, "25 hours");
    await age(week.claim!.id);
    const aged = await waitingOf(week.claim!.id);
    await db.query(`UPDATE work_claims SET expires_at = renewed_at + interval '1 day' WHERE id = $1::uuid`, [week.claim!.id]);
    const dayLease = await waitingOf(week.claim!.id);
    // A day is 24 hours in every time zone: a stamp 23 and a half hours old, read across a daylight-saving change, is not read over in the zone whose day was 23 hours; one 24 and a half is.
    const zoned = async (tz: string) => {
      await db.exec(`SET TimeZone = '${tz}'`);
      try {
        return (await db.query<{ young: boolean; old: boolean }>(`WITH c AS (SELECT w FROM work_claims w WHERE w.id = $1::uuid)
          SELECT ob1_work_claim_lease_waits(jsonb_populate_record(c.w, '{"claimed_at": "2026-03-01T00:00:00Z", "renewed_at": "2026-03-08T00:00:00Z", "expires_at": "2026-03-15T00:00:00Z"}'), '2026-03-07 20:30:00+00', '2026-03-08 20:00:00+00') AS young,
                 ob1_work_claim_lease_waits(jsonb_populate_record(c.w, '{"claimed_at": "2026-03-01T00:00:00Z", "renewed_at": "2026-03-08T00:00:00Z", "expires_at": "2026-03-15T00:00:00Z"}'), '2026-03-07 19:30:00+00', '2026-03-08 20:00:00+00') AS old FROM c`, [week.claim!.id])).rows[0];
      } finally { await db.exec(`RESET TimeZone`); }
    };
    const utc = await zoned("UTC"), ny = await zoned("America/New_York");
    const vol = (await db.query<{ v: string }>(`SELECT provolatile AS v FROM pg_proc WHERE proname = 'ob1_work_claim_lease_waits'`)).rows[0].v;
    await db.query(`UPDATE work_claims SET expires_at = renewed_at + interval '7 days' WHERE id = $1::uuid`, [week.claim!.id]);
    const s7 = await stamp(week.claim!.id, "work", A, week.token), s7b = await stamp(week.claim!.id, "work", A, week.token);
    const m1 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "kept" });
    await db.query(`SELECT renew_work_claim($1::uuid, $2, 604800, $3::jsonb)`, [short.claim!.id, short.token, A]);
    await age(short.claim!.id);
    const m2 = await waitingOf(short.claim!.id), m3 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "kept" });
    await stamp(short.claim!.id, "work", A, short.token);
    assert(utc.young === false && utc.old === true && ny.young === false && ny.old === true && vol === "s",
      `a day is 24 hours under UTC and under a zone whose clocks went forward that day: a stamp 23.5 hours old stands, one 24.5 is read over; the helper is STABLE (${JSON.stringify([utc, ny])}, ${vol})`);
    assert(said(fresh) === "work/stamp" && said(nearDay) === "work/stamp" && said(over) === "maintainer/lease over work" && over.since === null && over.by === null && said(aged) === "maintainer/lease over work"
        && said(dayLease) === "work/stamp" && s7.outcome === "stamped" && said(s7.waiting) === "work/stamp" && s7b.outcome === "unchanged"
        && m1.outcome === "stamped" && said(m2) === `maintainer/stamp "kept"` && m3.outcome === "unchanged" && (await stamps(week.claim!.id)) === "work,work",
      `a work stamp stands over a week's lease set after it, for a day; past the day the lease is read over it, the stamp kept beneath and no time given; a day's lease is not; work said again is written and read, and then unchanged; a maintainer stamp two days old is never read over (${said(fresh)}, ${said(nearDay)}, ${said(over)}, ${said(aged)} | ${said(dayLease)} | ${s7.outcome}, ${s7b.outcome} | ${said(m2)}, ${m3.outcome})`);

    // Only the holder says so: another key with the token, the key with another claim's token, and no token are refused, nothing written.
    const n1 = await stamp(week.claim!.id, "maintainer", B, week.token), n2 = await stamp(week.claim!.id, "maintainer", A, short.token), n3 = await stamp(week.claim!.id, "maintainer", A, null);
    const n4 = await stamp(week.claim!.id, "maintainer", OP, null), n5 = await stamp("00000000-0000-4000-8000-000000000000", "work", A, week.token), n6 = await stamp(null, "work", A, week.token);
    assert([n1, n2, n3, n4].every((n) => n.outcome === "refused" && n.code === "CLAIM_NOT_YOURS" && said(n.waiting) === "work/stamp") && !/\[143\] b/.test(n1.message ?? "")
        && n5.code === "CLAIM_NOT_FOUND" && n6.code === "CLAIM_NOT_FOUND" && n5.waiting === null && (await stamps(week.claim!.id)) === "work,work",
      `another key with the token, the key with another claim's token, no token and an operator are each refused CLAIM_NOT_YOURS for a holder's state, a claim that is not there CLAIM_NOT_FOUND, and nothing is written (${[n1, n2, n3, n4, n5, n6].map((n) => n.code).join(", ")})`);

    // Behind: a piece alone is of the claim's own ticket; another ticket, whole or a piece; cleared by a stamp without one.
    const p2 = await claim("SMD-8805", A, "PR 2");
    const b1 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: " PR  1 " });
    const b2 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "smd-8801" });
    const b3 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "SMD-8801", piece: "PR 3a" });
    const b4 = await stamp(p2.claim!.id, "maintainer", A, p2.token);
    assert([b1, b2, b3, b4].map((b) => `${b.outcome}: ${said(b.waiting)}`).join(" | ")
        === "stamped: maintainer/stamp behind SMD-8805 PR 1 | stamped: maintainer/stamp behind SMD-8801 | stamped: maintainer/stamp behind SMD-8801 PR 3a | stamped: maintainer/stamp",
      `a claim waits behind a piece of its own ticket, another ticket, or a piece of one, the key cleaned as a claim's is, and a stamp naming none waits behind nothing (${[b1, b2, b3, b4].map((b) => said(b.waiting)).join(" | ")})`);

    // A caller who is not the holder is answered, not raised at, whatever it names as behind: the claim's own piece too.
    const q1 = await stamp(p2.claim!.id, "maintainer", B, p2.token, { piece: "PR 2" }), q2 = await stamp(p2.claim!.id, "maintainer", A, null, { issue: "SMD-8805" });
    assert(q1.code === "CLAIM_NOT_YOURS" && q2.code === "CLAIM_NOT_YOURS", `a caller who is not the holder, naming the claim's own work as behind, is refused CLAIM_NOT_YOURS, not raised at (${q1.code ?? q1.outcome}, ${q2.code ?? q2.outcome})`);

    // A holder whose key was reclassified ingested after it claimed still stamps, its kind kept on the row.
    await db.query(`UPDATE ob1_agents SET kind = 'ingested' WHERE canonical_agent_id = $1::uuid`, [AG_ID]);
    const ing = await stamp(p2.claim!.id, "maintainer", A, p2.token, { note: "reclassified" });
    await db.query(`UPDATE ob1_agents SET kind = 'agent' WHERE canonical_agent_id = $1::uuid`, [AG_ID]);
    const ingBack = await stamp(p2.claim!.id, "maintainer", A, p2.token);
    assert(ing.outcome === "stamped" && ing.waiting!.by_kind === "ingested" && ingBack.outcome === "stamped", `a holder whose key is now ingested stamps its claim, as it may renew it, the kind kept on the stamp (${ing.outcome}, ${ing.waiting?.by_kind})`);

    // What raises: a state outside the four, a behind on work, a claim behind its own work (its piece in another case, its whole ticket, any piece from a whole-ticket claim), a blank piece, a note too long, a malformed token.
    const whole = await claim("SMD-8806", A);
    const bad = [
      await stamp(p2.claim!.id, "done", A, p2.token), await stamp(p2.claim!.id, null, A, p2.token),
      await stamp(p2.claim!.id, "work", A, p2.token, { piece: "PR 1" }), await stamp(p2.claim!.id, "parked", OP, null, { issue: "SMD-8801" }),
      await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: "Pr 2" }), await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "SMD-8805" }),
      await stamp(whole.claim!.id, "maintainer", A, whole.token, { piece: "PR 1" }),
      await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: " \t " }), await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "not a key" }),
      await stamp(p2.claim!.id, "maintainer", A, p2.token, { note: "x".repeat(501) }), await stamp(p2.claim!.id, "maintainer", A, "wc_short"),
    ].map((r) => r.outcome);
    const want = [/^raised: not a state: 'done'/, /^raised: not a state: ''/, /^raised: only a claim waiting on the maintainer waits behind other work; the state given is work/, /the state given is parked/,
      /^raised: a claim cannot wait behind its own work: on SMD-8805/, /cannot wait behind its own work/, /cannot wait behind its own work: on SMD-8806/,
      /a piece to wait behind was given but is blank/, /^raised: not a ticket key/, /a note is at most 500 characters/, /^raised: not a claim token/];
    assert(bad.length === want.length && bad.every((m, i) => want[i].test(m)) && (await stamps(p2.claim!.id)) === "maintainer,maintainer,maintainer,maintainer,maintainer,maintainer" && (await stamps(whole.claim!.id)) === "",
      `a state outside the four, a behind on any state but maintainer, a claim behind its own work, a blank piece, a key that is none, a note past 500 and a malformed token each raise, and nothing is written (${bad.map((m, i) => want[i].test(m) ? "ok" : m.slice(0, 70)).join(", ")})`);

    // The operator parks: by its agent id alone. An agent, the holder and the operator's name alone are refused.
    const o1 = await stamp(p2.claim!.id, "parked", A, p2.token), o2 = await stamp(p2.claim!.id, "parked", OP_BY_NAME, null), o3 = await stamp(p2.claim!.id, "lifted", B, null);
    const park = await stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" });
    assert([o1, o2, o3].every((o) => o.outcome === "refused" && o.code === "NOT_OPERATOR") && /\[143\] a is agent/.test(o1.message ?? "") && /named by its name alone/.test(o2.message ?? "")
        && park.outcome === "stamped" && said(park.waiting) === `parked/stamp "after the release" over maintainer` && park.waiting!.by === "[143] op" && park.waiting!.by_kind === "operator",
      `the holder, an operator's name alone and another agent are each refused NOT_OPERATOR, and the operator's key by its agent id parks the claim, the holder's stamp kept beneath (${[o1, o2, o3].map((o) => o.code).join(", ")}; ${said(park.waiting)})`);

    // A park stands over the holder's stamps: they are written and read beneath it, and show again once lifted. A park said again and a lift with nothing parked write nothing.
    const under = await stamp(p2.claim!.id, "work", A, p2.token);
    const again = await stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" }), renote = await stamp(p2.claim!.id, "parked", OP, null, { note: "after the cut" });
    const lift = await stamp(p2.claim!.id, "lifted", OP, null), liftAgain = await stamp(p2.claim!.id, "lifted", OP, null, { note: "again" }), liftNone = await stamp(whole.claim!.id, "lifted", OP, null);
    assert(under.outcome === "stamped" && said(under.waiting) === `parked/stamp "after the release" over work` && again.outcome === "unchanged" && renote.outcome === "stamped"
        && lift.outcome === "stamped" && said(lift.waiting) === "work/stamp" && lift.waiting!.by === "[143] a" && liftAgain.outcome === "unchanged" && liftNone.outcome === "unchanged"
        && said(liftNone.waiting) === "null/unknown" && (await stamps(whole.claim!.id)) === "" && (await stamps(p2.claim!.id)) === "maintainer,maintainer,maintainer,maintainer,maintainer,maintainer,parked,work,parked,lifted",
      `a holder's stamp under a park is kept beneath it, the claim still parked; lifted, the claim is in work by the holder's stamp; a park said again and a lift with no park standing write nothing (${said(under.waiting)} → ${said(lift.waiting)}; ${await stamps(p2.claim!.id)})`);

    // An ended claim takes no stamp, the holder's or the operator's; its stamps stay and are still read. A lapsed claim not yet released takes one, and stays lapsed.
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb)`, [p2.claim!.id, p2.token, A]);
    const e1 = await stamp(p2.claim!.id, "maintainer", A, p2.token), e2 = await stamp(p2.claim!.id, "parked", OP, null), e3 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: "PR 2" });
    const l1 = await stamp(gone.claim!.id, "maintainer", A, gone.token);
    assert(e1.code === "CLAIM_RELEASED" && e2.code === "CLAIM_RELEASED" && e3.code === "CLAIM_RELEASED" && /an ended claim takes no stamp/.test(e1.message ?? "") && said(e1.waiting) === "work/stamp"
        && l1.outcome === "stamped" && l1.claim!.state === "lapsed" && said(l1.waiting) === "maintainer/stamp",
      `an ended claim takes no stamp and keeps the ones it has; a lapsed claim not yet released takes one and is not revived by it (${e1.code}, ${e2.code}; ${l1.outcome}, ${l1.claim?.state})`);

    // A row written directly: the guard holds an ended claim, a claim that is not there, an operator's state under an agent's id; every UPDATE, DELETE and TRUNCATE; the checks hold the rest.
    const ins = (claimId: string, state: string, agent: string | null, extra = "NULL, NULL") =>
      raised(`INSERT INTO work_claim_waits (claim_id, state, behind_issue, behind_piece, stamped_at, stamped_by, stamped_by_agent_id) VALUES ($1::uuid, $2, ${extra}, now(), 'direct', $3::uuid)`, [claimId, state, agent]);
    const direct = [await ins(p2.claim!.id, "work", null), await ins("00000000-0000-4000-8000-000000000000", "work", null), await ins(whole.claim!.id, "parked", AG_ID), await ins(whole.claim!.id, "parked", null),
      await ins(whole.claim!.id, "waiting", null), await ins(whole.claim!.id, "work", null, "'SMD-8801', NULL"), await ins(whole.claim!.id, "maintainer", null, "NULL, 'PR 1'"), await ins(whole.claim!.id, "maintainer", null, "'smd-8801', NULL"),
      await raised(`UPDATE work_claim_waits SET note = 'edited' WHERE claim_id = $1::uuid`, [short.claim!.id]), await raised(`DELETE FROM work_claim_waits WHERE claim_id = $1::uuid`, [short.claim!.id]),
      await raised(`TRUNCATE work_claim_waits`)];
    const wantDirect = [/has ended, or there is none/, /has ended, or there is none/, /is no key the registry classifies operator/, /stamped_by_agent_id \(none\) is no key the registry classifies operator/, /work_claim_waits_state/, /work_claim_waits_behind_state/,
      /work_claim_waits_behind_piece/, /work_claim_waits_behind_issue/, /work_claim_waits is history: UPDATE refused/, /work_claim_waits is history: DELETE refused/, /work_claim_waits is history: TRUNCATE refused/];
    assert(direct.every((m, i) => wantDirect[i].test(m)) && (await stamps(short.claim!.id)) === "maintainer,maintainer,work,maintainer,work" && (await stamps(whole.claim!.id)) === "",
      `a row written directly is refused on an ended or absent claim, an operator's state without an operator's id, and by each check; no stamp is changed, deleted or truncated (${direct.map((m, i) => wantDirect[i].test(m) ? "ok" : m.slice(0, 60)).join(", ")})`);

    // A re-apply keeps every stamp and every read. It puts 158's own writer back, which the last row asks; the restore below puts the shipped one back.
    const all = async () => JSON.stringify((await db.query(`SELECT w.id, w.claim_id, w.state, w.note, w.stamped_at FROM work_claim_waits w JOIN work_claims c ON c.id = w.claim_id WHERE c.issue LIKE 'SMD-880%' ORDER BY w.id`)).rows);
    const kept = await all(), read = said(await waitingOf(short.claim!.id));
    const writerSrc = async () => String((await db.query<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE proname = 'set_work_claim_waiting'`)).rows[0].s);
    const shippedWriter = await writerSrc();
    await reapply(file.slice(0, 4));
    const reappliedWriter = await writerSrc();
    assert((await all()) === kept && said(await waitingOf(short.claim!.id)) === read && (await stamp(short.claim!.id, "work", A, short.token)).outcome === "unchanged",
      `a re-apply keeps every stamp, and the reads and the writer answer as before (${JSON.parse(kept).length} stamps)`);
    const restored = await restoreShipped("set_work_claim_waiting");
    assert(reappliedWriter !== shippedWriter && (await writerSrc()) === shippedWriter && (await stamp(short.claim!.id, "work", A, short.token)).outcome === "unchanged" && (await all()) === kept,
      `158 re-applied is put right by the restore: 158's writer replaced by the shipped one, every stamp kept (${restored})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    // The shipped writer for the sections after, had the section thrown before its own restore.
    await restoreShipped("set_work_claim_waiting");
    // A stamp goes with its claim's row, and no other way: the delete below is the cascade the guard admits.
    const n = async () => Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM work_claim_waits`)).rows[0].n);
    const had = await n().catch(() => -1);
    const gone = await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-880%'`).then(() => "", (e: Error) => e.message);
    assert(had > 0 && gone === "" && (await n().catch(() => -1)) === 0, `the stamps go with their claims' rows when the owner deletes those, and no stamp is left (${had} before; ${gone.slice(0, 80) || "deleted"})`);
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[143]%'`).catch(() => {});
  }
}

console.log("\n[144] Migration 159: the review list — review_list reads the live claims, each with its state: the claims waiting on the maintainer ranked, by a stamp or read from the lease; a claim of unknown state listed after them, unranked, the oldest first; a claim in work and a parked one left out and counted; the ranked order by the ticket's counted level, a row past the rise age, SMD-4589's key from what the ticket gates and from a piece queued behind, a stamped row before one read from its lease, the longer wait and the older claim; a row placed after its front, a chain followed 10 links, a ring and a front not on the list ranked on their own; the limit, the rise age and the weights checked; a role that may not read the claims refused by the table's name; nothing redefined; a re-apply a no-op (SMD-4596)");
{
  type W = { state: string | null; source: string; since: string | null; note: string | null; behind: { issue: string; piece: string | null } | null };
  type Item = {
    rank: number | null; id: string; issue: string; piece: string | null; holder: string; holder_kind: string | null; label: string | null; claimed_at: string; expires_at: string;
    waiting: W; level: number; level_term: { term: string; value: number; level?: number; maker?: string }; effective: number | null; gates: { key: string; piece: string | null; level: number; due: string | null; from: string } | null;
    waited_s: number | null; risen: boolean; behind: { issue: string; piece: string | null; front: string | null; ring: boolean; deep: boolean } | null; queued: number; size: string | null;
  };
  type List = { items: Item[]; total: number; ranked: number; unknown: number; left_out: { in_work: number; parked: number }; rise_hours: number | null; weights: unknown; now: string };
  type Held = { id: string; token: string };
  const file = files.find((f) => /^\d{3}_review_list\.sql$/.test(f)) ?? "no NNN_review_list.sql";
  await reapply(file.slice(0, 4));
  await restoreShipped("claim_work");
  const OP_ID = "5c1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5", AG_ID = "31e0f1d2-b3a4-4958-8766-594a3b2c1d0e";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[144] op', 'operator'), ($2::uuid, '[144] a', 'agent')`, [OP_ID, AG_ID]);
  const A = JSON.stringify({ name: "[144] a", agent_id: AG_ID }), OP = JSON.stringify({ name: "[144] op", agent_id: OP_ID });
  const WEEK = 604800, SHORT = 14400;
  const pause = () => new Promise((r) => setTimeout(r, 4));
  const claim = async (issue: string, piece: string | null = null, lease = WEEK): Promise<Held> => {
    const r = (await db.query<{ r: { outcome: string; code: string | null; claim: { id: string } | null; token: string | null } }>(`SELECT claim_work($1, $2, NULL, $3, NULL, $4::jsonb) AS r`, [issue, piece, lease, A])).rows[0].r;
    if (r.outcome !== "claimed" || !r.claim || !r.token) throw new Error(`claim of ${issue} ${piece ?? ""}: ${r.outcome} ${r.code ?? ""}`);
    await pause();
    return { id: r.claim.id, token: r.token };
  };
  // A stamp through the one writer; the holder's states with the claim's token, the operator's with none. Answers the stamp's time.
  const stamp = async (c: Held, state: string, o: { issue?: string; piece?: string; note?: string } = {}): Promise<string> => {
    const ops = state === "parked" || state === "lifted";
    const r = (await db.query<{ r: { outcome: string; code: string | null; waiting: W | null } }>(`SELECT set_work_claim_waiting($1::uuid, $2, $3, $4, $5, $6, $7::jsonb) AS r`,
      [c.id, state, ops ? null : c.token, o.issue ?? null, o.piece ?? null, o.note ?? null, ops ? OP : A])).rows[0].r;
    if (r.outcome !== "stamped" || !r.waiting?.since) throw new Error(`stamp ${state}: ${r.outcome} ${r.code ?? ""}`);
    await pause();
    return r.waiting.since;
  };
  const ticket = async (issue: string, links: [string, string][] = []) => {
    const content = `${issue} — [144] ${issue}\nbody`;
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[144] op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
        [content, JSON.stringify({ source: "linear", issue, status: "backlog", status_type: "backlog", project: "Review [144]", labels: [], linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    });
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    if (links.length) await db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [id, JSON.stringify(links.map(([relation, target]) => ({ relation, target })))]);
  };
  const blocks = (...targets: string[]): [string, string][] => targets.map((t) => ["blocks", t]);
  const put = (issue: string, level: number, due: string | null = null) =>
    db.query(`SELECT assert_priority('ticket', $1, $2::int, $3::timestamptz, NULL, NULL, NULL, NULL, false, $4::jsonb)`, [issue, level, due, JSON.stringify({ name: "[144] op", scope: "write" })]);
  // The list, each argument given by name only when the row gives it: the rest are the function's defaults.
  const call = (o: { limit?: number | null; rise?: number | string | null; weights?: unknown; now?: string | null }) => {
    const args: string[] = [], params: unknown[] = [];
    const add = (name: string, cast: string, v: unknown) => { params.push(v); args.push(`${name} => $${params.length}::${cast}`); };
    if ("limit" in o) add("p_limit", "int", o.limit);
    if ("rise" in o) add("p_rise_hours", "numeric", o.rise);
    if ("weights" in o) add("p_weights", "text::jsonb", o.weights === null ? null : JSON.stringify(o.weights));
    if ("now" in o) add("p_now", "timestamptz", o.now);
    return db.query<{ r: List }>(`SELECT review_list(${args.join(", ")}) AS r`, params);
  };
  const list = async (o: Parameters<typeof call>[0] = {}): Promise<List> => (await call(o)).rows[0].r;
  // A refused call, as its SQLSTATE and first line; "listed" when it answers.
  const refused = async (o: Parameters<typeof call>[0]) => { try { await call(o); return "listed"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; } };
  const name = (i: Item) => `${i.issue}${i.piece === null ? "" : `/${i.piece}`}`;
  const rows = (l: List) => l.items.map((i) => `${i.rank ?? "-"}:${name(i)}`).join(" ");
  const counts = (l: List) => `${l.total}=${l.ranked}+${l.unknown} out ${l.left_out.in_work}/${l.left_out.parked}`;
  const of = (l: List, issue: string, piece: string | null = null) => l.items.find((i) => i.issue === issue && i.piece === piece)!;
  const gate = (i: Item) => i.gates === null ? "none" : `${i.gates.from}:${i.gates.key}${i.gates.piece === null ? "" : `/${i.gates.piece}`}@${i.gates.level}${i.gates.due === null ? "" : " due"}`;
  const after = (iso: string, hours: number, ms = 0) => new Date(Date.parse(iso) + hours * 3_600_000 + ms).toISOString();
  const clear = () => db.exec(`DELETE FROM work_claims WHERE issue LIKE 'RV%'`);
  try {
    // The shape: one review_list, plpgsql and STABLE, under its four arguments; the file defines nothing else.
    const fn = (await db.query<{ a: string; l: string; v: string; c: string | null; src: string }>(
      `SELECT pg_get_function_identity_arguments(p.oid) AS a, l.lanname AS l, p.provolatile::text AS v, obj_description(p.oid, 'pg_proc') AS c, p.prosrc AS src
         FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang WHERE s.nspname = 'public' AND p.proname = 'review_list'`)).rows;
    assert(fn.length === 1 && fn[0].a === "p_limit integer, p_rise_hours numeric, p_weights jsonb, p_now timestamp with time zone" && fn[0].l === "plpgsql" && fn[0].v === "s"
        && /Migration \d{3} \/ SMD-4596/.test(fn[0].c ?? "") && definedIn(file).join(",") === "review_list",
      `one review_list (plpgsql, STABLE, limit, rise age, weights, clock) with its comment; the file defines nothing else (${fn.length}; ${fn[0]?.a}; ${definedIn(file).join(",")})`);
    // The size: no row states one, and the order term and the field are there for the ticket that will.
    assert(/NULL::text AS size/.test(fn[0].src) && /CASE p\.size WHEN 'small' THEN 0 WHEN 'large' THEN 2 ELSE 1 END/.test(fn[0].src),
      `the size is NULL for every row, read by an order term that puts a small change first and a large one last once a size is stated`);

    // A claim an earlier section left standing would be a row of this list, which reads every live claim: each is ended here, by the
    // tables' owner, as test-rest-sql ends its own. This section is the suite's last.
    const ended = (await db.query(`UPDATE work_claims SET released_at = clock_timestamp(), released_by = '[144]', release_reason = '[144] reads every live claim' WHERE released_at IS NULL RETURNING id`)).rows.length;
    const stray = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM work_claims WHERE released_at IS NULL`)).rows[0].n);
    const empty = await list();
    assert(stray === 0 && rows(empty) === "" && counts(empty) === "0=0+0 out 0/0" && Number(empty.rise_hours) === 24 && empty.weights === null && typeof empty.now === "string",
      `a brain with no live claim answers an empty list: no row, every count 0, the rise age 24 hours, no weights (${ended} left by earlier sections ended, ${stray} standing; ${JSON.stringify(empty).slice(0, 160)})`);

    // --- The ticket's first Verify point. Three claims in different states: two wait on the maintainer and are listed in the stated order, the High ticket
    // before the Low one that has waited longer and whose key sorts first; the one in work is left out and counted.
    await ticket("RVA-1"); await put("RVA-1", 1); await ticket("RVA-2"); await put("RVA-2", 3); await ticket("RVA-3"); await put("RVA-3", 5);
    const a1 = await claim("RVA-1"), a2 = await claim("RVA-2"), a3 = await claim("RVA-3");
    await stamp(a1, "maintainer", { note: "green: the word to merge" }); await stamp(a2, "maintainer"); await stamp(a3, "work");
    const v1 = await list();
    assert(rows(v1) === "1:RVA-2 2:RVA-1" && counts(v1) === "2=2+0 out 1/0" && v1.items.every((i) => i.waiting.state === "maintainer" && i.waiting.source === "stamp"),
      `three claims in three states: the two waiting on the maintainer are listed, the higher level first, and the one in work is left out and counted (${rows(v1)}; ${counts(v1)})`);
    assert(of(v1, "RVA-2").level === 3 && of(v1, "RVA-2").level_term.term === "level" && of(v1, "RVA-2").level_term.level === 3 && of(v1, "RVA-2").level_term.maker === "[144] op" && of(v1, "RVA-1").level === 1 && Number(of(v1, "RVA-2").effective) >= 3,
      `the level: a High ticket's claim stands above a Low one's that has waited longer, each row naming its level and the term that gave it (${v1.items.map((i) => `${i.issue} ${i.level} ${i.level_term.term}`).join(", ")})`);
    const i1 = of(v1, "RVA-1");
    assert(i1.id === a1.id && i1.piece === null && i1.holder === "[144] a" && i1.holder_kind === "agent" && i1.label === null && !Number.isNaN(Date.parse(i1.claimed_at)) && Date.parse(i1.expires_at) > Date.parse(i1.claimed_at)
        && i1.waiting.note === "green: the word to merge" && i1.waited_s !== null && i1.waited_s >= 0 && i1.waited_s < 600 && i1.risen === false && i1.behind === null && i1.queued === 0 && i1.size === null && i1.gates === null,
      `a row carries its claim, the reader's state whole with its note, the wait in seconds, and no front, queue, key or size where it has none (${JSON.stringify(i1).slice(0, 200)})`);

    // --- The second Verify point. An unstamped claim is listed with where its state came from, never as a stamp: under a week's lease, ranked and read
    // from the lease; under a short one, unknown, after the ranked rows. A ticket the brain does not hold counts the unknown weight, between High and Low.
    const a4 = await claim("RVA-4"), a5 = await claim("RVA-5", null, SHORT);
    const v2 = await list();
    const l4 = of(v2, "RVA-4"), u5 = of(v2, "RVA-5");
    assert(rows(v2) === "1:RVA-2 2:RVA-4 3:RVA-1 -:RVA-5" && counts(v2) === "4=3+1 out 1/0"
        && l4.id === a4.id && l4.waiting.state === "maintainer" && l4.waiting.source === "lease" && l4.waiting.since === null && l4.waited_s === null && l4.risen === false
        && u5.id === a5.id && u5.waiting.state === null && u5.waiting.source === "unknown" && u5.rank === null && u5.waited_s === null && u5.risen === false && u5.gates === null,
      `an unstamped claim is listed with its source, never a stamp: a week's lease read as waiting and ranked, with no wait and not risen; a short one unknown, unranked, after the ranked rows (${rows(v2)}; ${l4.waiting.source}, ${u5.waiting.source})`);
    assert(l4.level === 2 && l4.level_term.term === "unknown" && Number(l4.level_term.value) === 2 && u5.level === 2 && u5.level_term.term === "unknown",
      `a ticket the brain does not hold counts the unknown weight, as the agenda counts one (${l4.level} ${l4.level_term.term}; ${u5.level} ${u5.level_term.term})`);
    // The weights a call gives are the agenda's: the unknown weight raised to 4 puts the unheld ticket's row first; they are echoed; a bad one is 122's refusal.
    const vw = await list({ weights: { unknown: 4 } });
    const badWeight = await refused({ weights: { nope: 1 } }), badWeights = await refused({ weights: [1] });
    assert(rows(vw) === "1:RVA-4 2:RVA-2 3:RVA-1 -:RVA-5" && of(vw, "RVA-4").level === 4 && JSON.stringify(vw.weights) === `{"unknown":4}` && /^22023: not a weight: nope/.test(badWeight) && /^22023: /.test(badWeights),
      `a call's weights are read as the agenda reads them and echoed: unknown at 4 puts the unheld ticket's row above a High; a name that is no weight is refused (${rows(vw)}; ${badWeight.slice(0, 60)})`);
    await clear();

    // --- The rise age. RVB-1 and RVB-2 are Medium; RVB-2 blocks a High, so its key puts it first. RVB-1 was stamped first: past the rise age alone, it
    // rises above the key. RVB-3 is read from its lease, the oldest claim of the three: it never rises.
    await ticket("RVB-9"); await put("RVB-9", 3); await ticket("RVB-1"); await put("RVB-1", 2); await ticket("RVB-2", blocks("RVB-9")); await put("RVB-2", 2);
    await ticket("RVB-3"); await put("RVB-3", 2);
    const b3 = await claim("RVB-3"), b1 = await claim("RVB-1"), b2 = await claim("RVB-2");
    const s1 = await stamp(b1, "maintainer"), s2 = await stamp(b2, "maintainer");
    const gap = Date.parse(s2) - Date.parse(s1);
    const risen = (l: List) => l.items.map((i) => `${i.issue}${i.risen ? "^" : ""}`).join(" ");
    const r0 = await list({ now: after(s2, 1) }), rMid = await list({ now: after(s1, 24, Math.ceil(gap / 2)) }), rBoth = await list({ now: after(s2, 48, 1) });
    assert(gap >= 2 && risen(r0) === "RVB-2 RVB-1 RVB-3" && risen(rMid) === "RVB-1^ RVB-2 RVB-3" && risen(rBoth) === "RVB-2^ RVB-1^ RVB-3" && Number(rMid.rise_hours) === 24,
      `a row past the rise age rises to the top of its level, above a row whose key is better; with both past it the key decides again (an hour on: ${risen(r0)}; one past 24 hours: ${risen(rMid)}; both: ${risen(rBoth)})`);
    assert(of(rBoth, "RVB-3").risen === false && of(rBoth, "RVB-3").waiting.source === "lease" && of(rBoth, "RVB-3").id === b3.id && rows(rBoth) === "1:RVB-2 2:RVB-1 3:RVB-3",
      `a row read from its lease never rises, however old its claim: two days on it stands below both stamped rows, not risen (${risen(rBoth)})`);
    const w48 = of(rBoth, "RVB-2").waited_s ?? -1;
    assert(w48 >= 172_800 && w48 < 172_860 && Number.isInteger(w48), `a stamped row's wait is the whole seconds from its stamp to the clock (${w48} two days on)`);
    const rZero = await list({ rise: 0, now: after(s2, 0, 50) }), rNone = await list({ rise: null, now: after(s2, 48) }), rLong = await list({ rise: 8760, now: after(s2, 48) }), rHalf = await list({ rise: 0.5, now: after(s2, 1) });
    assert(risen(rZero) === "RVB-2^ RVB-1^ RVB-3" && Number(rZero.rise_hours) === 0 && risen(rNone) === "RVB-2 RVB-1 RVB-3" && rNone.rise_hours === null && risen(rLong) === "RVB-2 RVB-1 RVB-3" && Number(rLong.rise_hours) === 8760
        && risen(rHalf) === "RVB-2^ RVB-1^ RVB-3",
      `the rise age is the call's: 0 rises every stamped row and no lease-read one, NULL rises none, a year none yet, half an hour both after an hour; each echoed as applied (0: ${risen(rZero)}; NULL: ${risen(rNone)} ${rNone.rise_hours}; 8760: ${risen(rLong)})`);
    const badRise = [await refused({ rise: -1 }), await refused({ rise: 8760.5 }), await refused({ rise: "NaN" })];
    assert(badRise.every((m) => /^22023: a review list's rise age is 0 to 8760 hours, or NULL for no rise/.test(m)), `a rise age below 0, above 8760 or not a number is refused (${badRise.map((m) => m.slice(0, 40)).join(" | ")})`);
    await clear();

    // --- The key, from what the ticket gates. Four Medium tickets, stamped in key order, so the wait alone would list 1, 2, 3, 4. RVC-2 blocks a High;
    // RVC-3 a High with a due time; RVC-4 an Urgent. The higher gated level first, then the sooner due time, then the row that gates nothing.
    await ticket("RVC-7"); await put("RVC-7", 4); await ticket("RVC-8"); await put("RVC-8", 3); await ticket("RVC-9"); await put("RVC-9", 3, "2031-01-01T00:00:00Z");
    await ticket("RVC-1"); await ticket("RVC-2", blocks("RVC-8")); await ticket("RVC-3", blocks("RVC-9")); await ticket("RVC-4", blocks("RVC-7"));
    for (const k of ["RVC-1", "RVC-2", "RVC-3", "RVC-4"]) { await put(k, 2); await stamp(await claim(k), "maintainer"); }
    const k1 = await list();
    assert(rows(k1) === "1:RVC-4 2:RVC-3 3:RVC-2 4:RVC-1" && k1.items.map(gate).join(" ") === "gated:RVC-7@4 gated:RVC-9@3 due gated:RVC-8@3 none",
      `the key from what the ticket gates: the higher gated level first, then the sooner gated due time, then the row that gates nothing, each row naming the item read (${rows(k1)}; ${k1.items.map(gate).join(" ")})`);
    await clear();

    // --- The key, from a piece queued behind. RVD-1 and RVD-2 are Medium and gate nothing; RVD-1 has waited longer. RVD-3, a High, waits behind RVD-2:
    // RVD-2 takes the key from it and stands first, and RVD-3 follows its front, above the Medium row its own level would put it over anyway.
    await ticket("RVD-1"); await put("RVD-1", 2); await ticket("RVD-2"); await put("RVD-2", 2); await ticket("RVD-3"); await put("RVD-3", 3);
    const d1 = await claim("RVD-1"), d2 = await claim("RVD-2"), d3 = await claim("RVD-3");
    await stamp(d1, "maintainer"); await stamp(d2, "maintainer"); await stamp(d3, "maintainer", { issue: "RVD-2" });
    const q1 = await list();
    const qf = of(q1, "RVD-2"), qb = of(q1, "RVD-3");
    assert(rows(q1) === "1:RVD-2 2:RVD-3 3:RVD-1" && gate(qf) === "queued:RVD-3@3" && qf.queued === 1 && gate(of(q1, "RVD-1")) === "none"
        && qb.behind?.issue === "RVD-2" && qb.behind.piece === null && qb.behind.front === d2.id && qb.behind.ring === false && qb.behind.deep === false && qb.queued === 0,
      `the key from a piece queued behind: a row takes the level of the ticket of the row that waits behind it, names it, and counts it queued; the row behind names its front (${rows(q1)}; ${gate(qf)}; queued ${qf.queued}; front ${qb.behind?.front === d2.id})`);
    await clear();

    // --- A stamped row before one read from its lease; the longer wait; the older claim. Six tickets the brain does not hold, one level. The claims
    // read from their leases are the oldest and their keys sort first; each pair is made in the order its keys would undo.
    const e2 = await claim("RVE-2"), e1 = await claim("RVE-1"), e6 = await claim("RVE-6", null, SHORT), e5 = await claim("RVE-5", null, SHORT), e3 = await claim("RVE-3"), e4 = await claim("RVE-4");
    await stamp(e4, "maintainer"); await stamp(e3, "maintainer");
    const o1 = await list();
    assert(rows(o1).startsWith("1:RVE-4 2:RVE-3 3:") && o1.items.slice(0, 2).every((i) => i.waiting.source === "stamp") && o1.items.slice(2, 4).every((i) => i.waiting.source === "lease"),
      `a stamped row stands before one read from its lease, though the lease-read claims are older and their keys sort first (${rows(o1)})`);
    assert(rows(o1).startsWith("1:RVE-4 2:RVE-3 ") && (of(o1, "RVE-4").waited_s ?? 0) >= (of(o1, "RVE-3").waited_s ?? 0) && Date.parse(of(o1, "RVE-4").waiting.since!) < Date.parse(of(o1, "RVE-3").waiting.since!),
      `among stamped rows the longer wait is first, against the keys' order (${rows(o1)})`);
    assert(/ 3:RVE-2 4:RVE-1 /.test(rows(o1)) && Date.parse(of(o1, "RVE-2").claimed_at) < Date.parse(of(o1, "RVE-1").claimed_at) && of(o1, "RVE-2").id === e2.id && of(o1, "RVE-1").id === e1.id,
      `among rows read from their leases the older claim is first, against the keys' order (${rows(o1)})`);
    assert(rows(o1) === "1:RVE-4 2:RVE-3 3:RVE-2 4:RVE-1 -:RVE-6 -:RVE-5" && counts(o1) === "6=4+2 out 0/0" && of(o1, "RVE-6").id === e6.id && of(o1, "RVE-5").id === e5.id,
      `the rows of unknown state follow the ranked ones, the oldest claim first, against the keys' order (${rows(o1)}; ${counts(o1)})`);
    // The limit cuts the list after the order is made, the ranked rows first; the counts stay the whole list's.
    const m2 = await list({ limit: 2 }), m5 = await list({ limit: 5 }), m100 = await list({ limit: 100 });
    const badLimit = [await refused({ limit: 0 }), await refused({ limit: 101 }), await refused({ limit: null })];
    assert(rows(m2) === "1:RVE-4 2:RVE-3" && counts(m2) === counts(o1) && rows(m5) === "1:RVE-4 2:RVE-3 3:RVE-2 4:RVE-1 -:RVE-6" && rows(m100) === rows(o1)
        && badLimit.every((m) => /^22023: a review list shows 1 to 100 items/.test(m)),
      `the limit shows the first rows of the whole order, ranked before unknown, the counts unchanged; 0, 101 and NULL are refused (2: ${rows(m2)}; 5: ${rows(m5)}; ${badLimit.map((m) => m.slice(0, 30)).join(" | ")})`);
    const badClock = [await refused({ now: null }), await refused({ now: "infinity" })];
    assert(badClock.every((m) => /^22023: review_list's clock is a moment/.test(m)), `a clock that is NULL or not finite is refused (${badClock.map((m) => m.slice(0, 40)).join(" | ")})`);
    await clear();

    // --- The chain. RVF-1 is High and alone. RVF-2 is Low, in three pieces: PR 2 waits behind PR 1 (named in another case), PR 3 behind PR 2. RVF-3, a
    // Critical, waits behind RVF-2's PR 1 too. A row is placed after its front whatever its own keys: the chain stands at its front-most row's Low, below
    // the High; behind the front, depth first, and at one depth each row's own keys, so the Critical leads PR 2.
    await ticket("RVF-1"); await put("RVF-1", 3); await ticket("RVF-2"); await put("RVF-2", 1); await ticket("RVF-3"); await put("RVF-3", 5);
    const f1 = await claim("RVF-1"), fa = await claim("RVF-2", "PR 1"), fb = await claim("RVF-2", "PR 2"), fc = await claim("RVF-2", "PR 3"), fd = await claim("RVF-3");
    await stamp(fc, "maintainer", { piece: "PR 2" }); await stamp(fb, "maintainer", { piece: "pr 1" }); await stamp(fd, "maintainer", { issue: "RVF-2", piece: "PR 1" });
    await stamp(fa, "maintainer"); await stamp(f1, "maintainer");
    const c1 = await list();
    assert(rows(c1) === "1:RVF-1 2:RVF-2/PR 1 3:RVF-3 4:RVF-2/PR 2 5:RVF-2/PR 3",
      `a row with a front is placed after it, whatever its own keys: the chain at its front-most row's level, then by depth, then by each row's own keys (${rows(c1)})`);
    const ca = of(c1, "RVF-2", "PR 1"), cb = of(c1, "RVF-2", "PR 2"), cc = of(c1, "RVF-2", "PR 3"), cd = of(c1, "RVF-3");
    assert(ca.queued === 3 && cb.queued === 1 && cc.queued === 0 && cd.queued === 0 && of(c1, "RVF-1").queued === 0 && gate(ca) === "queued:RVF-3@5" && gate(cb) === "queued:RVF-2/PR 3@1",
      `a front counts the ranked rows behind it at any depth, and its key reads all of them: the Critical two rows on, and a piece of its own ticket (${[ca, cb, cc, cd].map((i) => i.queued).join(",")}; ${gate(ca)}; ${gate(cb)})`);
    assert(cb.behind?.front === fa.id && cb.behind.issue === "RVF-2" && cb.behind.piece === "pr 1" && cc.behind?.front === fb.id && cd.behind?.front === fa.id && ca.behind === null
        && [cb, cc, cd].every((i) => i.behind!.ring === false && i.behind!.deep === false),
      `a front is the ranked row on exactly the work named, the piece compared in any case; each row behind names it (${cb.behind?.piece} -> ${cb.behind?.front === fa.id})`);
    await clear();

    // --- A ring, and a row behind it. Pieces A and B of one ticket each wait behind the other; RVG-2 waits behind A. The ring's rows are ranked on
    // their own and say so; the row behind A follows it as it would any front.
    const ga = await claim("RVG-1", "A"), gb = await claim("RVG-1", "B"), gt = await claim("RVG-2");
    await stamp(gb, "maintainer", { piece: "A" }); await stamp(ga, "maintainer", { piece: "B" }); await stamp(gt, "maintainer", { issue: "RVG-1", piece: "A" });
    const g1 = await list();
    const ra = of(g1, "RVG-1", "A"), rb = of(g1, "RVG-1", "B"), rt = of(g1, "RVG-2");
    assert(rows(g1) === "1:RVG-1/A 2:RVG-2 3:RVG-1/B" && ra.behind?.ring === true && rb.behind?.ring === true && ra.behind.front === gb.id && rb.behind.front === ga.id && ra.behind.deep === false && rb.behind.deep === false
        && rt.behind?.ring === false && rt.behind.deep === false && rt.behind.front === ga.id && ra.queued === 1 && rb.queued === 0 && gate(ra) === "queued:RVG-2@2",
      `rows on a ring are ranked on their own, each saying so, and the read ends; a row behind one of them follows it and is its queue (${rows(g1)}; ring ${ra.behind?.ring}/${rb.behind?.ring}/${rt.behind?.ring}; queued ${ra.queued}/${rb.queued})`);
    await clear();

    // --- A front that is not on the list: work nobody claims, and work whose claim is in work. Each such row is ranked on its own and names no front.
    const h1 = await claim("RVH-1"), h2 = await claim("RVH-2"), h3 = await claim("RVH-3");
    await stamp(h1, "maintainer", { issue: "RVH-9", piece: "PR 4" }); await stamp(h2, "maintainer", { issue: "RVH-3" }); await stamp(h3, "work");
    const n1 = await list();
    assert(rows(n1) === "1:RVH-1 2:RVH-2" && counts(n1) === "2=2+0 out 1/0" && n1.items.every((i) => i.behind !== null && i.behind.front === null && i.behind.ring === false && i.behind.deep === false && i.queued === 0)
        && of(n1, "RVH-1").behind?.issue === "RVH-9" && of(n1, "RVH-1").behind?.piece === "PR 4" && of(n1, "RVH-2").behind?.issue === "RVH-3",
      `a row whose stamp names work with no ranked row, unclaimed or in work, is ranked on its own: it keeps the work named and its front is null (${rows(n1)}; ${n1.items.map((i) => `${i.behind?.issue} ${i.behind?.front}`).join(", ")})`);
    await clear();

    // --- The depth. Twelve pieces of one ticket, each behind the one before. The chain is followed 10 links: P0 to P10 stand in order, and P11, an
    // eleventh link back, is ranked on its own and says so.
    const deepClaims: Held[] = [];
    for (let i = 0; i < 12; i++) deepClaims.push(await claim("RVI-1", `P${i}`));
    for (let i = 11; i >= 1; i--) await stamp(deepClaims[i], "maintainer", { piece: `P${i - 1}` });
    await stamp(deepClaims[0], "maintainer");
    const p1 = await list();
    const last = of(p1, "RVI-1", "P11");
    assert(rows(p1) === Array.from({ length: 12 }, (_, i) => `${i + 1}:RVI-1/P${i}`).join(" ") && last.behind?.deep === true && last.behind.ring === false && last.behind.front === deepClaims[10].id
        && p1.items.slice(1, 11).every((i) => i.behind?.deep === false) && of(p1, "RVI-1", "P0").queued === 10 && of(p1, "RVI-1", "P10").queued === 0 && gate(last) === "none",
      `a chain is followed 10 links: eleven rows stand in the chain's order, and the row an eleventh link back is ranked on its own, saying it is past the depth and naming its front (${last.rank}: deep ${last.behind?.deep}; P0 queued ${of(p1, "RVI-1", "P0").queued})`);
    await clear();

    // --- Parked: left out and counted, the holder's stamp beneath it or not. A park lifted, the row is back.
    const j1 = await claim("RVJ-1"), j2 = await claim("RVJ-2");
    await stamp(j1, "maintainer"); await stamp(j2, "maintainer"); await stamp(j1, "parked", { note: "after the release" });
    const pk = await list();
    await stamp(j1, "lifted");
    const pl = await list();
    assert(rows(pk) === "1:RVJ-2" && counts(pk) === "1=1+0 out 0/1" && rows(pl) === "1:RVJ-1 2:RVJ-2" && counts(pl) === "2=2+0 out 0/0",
      `a parked claim is left out and counted, and listed again once the park is lifted (${rows(pk)}; ${counts(pk)}; lifted: ${rows(pl)})`);

    // --- A claim that lapses, or is released, is no row; neither is counted.
    const lapsed = await list({ now: after(new Date().toISOString(), 24 * 8) });
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'merged', false, $3::jsonb)`, [j2.id, j2.token, A]);
    const released = await list();
    assert(rows(lapsed) === "" && counts(lapsed) === "0=0+0 out 0/0" && rows(released) === "1:RVJ-1" && counts(released) === "1=1+0 out 0/0",
      `only a live claim is a row: past its lease's end, or released, it is neither listed nor counted (eight days on: ${counts(lapsed)}; one released: ${rows(released)})`);

    // --- A chain stands at its front's level: a High piece behind a Low front is listed after it, below a Medium row, and the front names it as its key.
    await ticket("RVX-1"); await ticket("RVX-2"); await ticket("RVX-3");
    await put("RVX-1", 1); await put("RVX-2", 4); await put("RVX-3", 3);
    const xLow = await claim("RVX-1", "PR 1"), xHigh = await claim("RVX-2", "PR 1"), xMed = await claim("RVX-3");
    await stamp(xLow, "maintainer"); await stamp(xMed, "maintainer"); await stamp(xHigh, "maintainer", { issue: "RVX-1", piece: "PR 1" });
    const xl = await list({ limit: 100 });
    const xs = xl.items.filter((i) => i.issue.startsWith("RVX-")).map((i) => `${name(i)}@${i.level}`).join(" ");
    assert(xs === "RVX-3@3 RVX-1/PR 1@1 RVX-2/PR 1@4" && gate(of(xl, "RVX-1", "PR 1")) === "queued:RVX-2/PR 1@4" && of(xl, "RVX-2", "PR 1").behind?.front === xLow.id && of(xl, "RVX-1", "PR 1").queued === 1,
      `a chain stands at its front's level: the High piece that waits behind a Low front is listed after it, below the Medium row, and the front names it as its key (${xs}; ${gate(of(xl, "RVX-1", "PR 1"))})`);
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'RVX-%'`);

    // --- The claims are the subject: a role that may not read them is refused by the table's name, never answered an empty list.
    await db.exec(`DROP ROLE IF EXISTS ob1_t144_reader; CREATE ROLE ob1_t144_reader NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_t144_reader`);
    const asReader = async () => {
      try { await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ob1_t144_reader`); await tx.query(`SELECT review_list() AS r`); }); return "listed"; }
      catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
    };
    const none = await asReader();
    await db.exec(`GRANT SELECT ON work_claims TO ob1_t144_reader`);
    const half = await asReader();
    assert(none === "42501: review_list reads work_claims and work_claim_waits, which this role may not: it needs the claims group (migrate.ts --grant gives it)" && half === "42501: review_list reads work_claim_waits, which this role may not: it needs the claims group (migrate.ts --grant gives it)",
      `a role without SELECT on the claims is refused, 42501, naming each table it may not read and the fix (${none}; with work_claims alone: ${half})`);
    // …and a role that reads the claims and not what the score reads is told the groups, the database's own message kept.
    await db.exec(`GRANT SELECT ON work_claim_waits TO ob1_t144_reader`);
    const unscored = await asReader();
    assert(/^42501: review_list scores each claim's ticket as the agenda does, which this role may not \(permission denied for \w+ [\w.]+\): it needs the priority and items groups beside claims \(migrate\.ts --grant gives them\)$/.test(unscored),
      `a role that reads the claims and not what the score reads is refused, 42501, naming the priority and items groups and keeping the database's message (${unscored})`);
    await db.exec(`REVOKE ALL ON work_claims FROM ob1_t144_reader; REVOKE ALL ON work_claim_waits FROM ob1_t144_reader; REVOKE USAGE ON SCHEMA public FROM ob1_t144_reader; DROP ROLE ob1_t144_reader`);

    // --- A re-apply changes no answer.
    const fixed = after(new Date().toISOString(), 1);
    const before = JSON.stringify(await list({ now: fixed }));
    await reapply(file.slice(0, 4));
    assert(JSON.stringify(await list({ now: fixed })) === before && before.includes(j1.id), `a re-apply answers the same list, text for text (${before.length} characters)`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await clear().catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[144]%'`).catch(() => {});
  }
}

console.log("\n[145] Migration 160: an operator's order that ends one caller's listen streams — order_listen_streams_end an operator key's alone, by its agent id (an agent key, a name alone, an unclassified key refused NOT_OPERATOR; no envelope raises); an empty name NO_NAME, one past 512 characters BAD_NAME and one of 512 four-byte characters taken, a reason blank once cleaned NO_REASON, a long one raised; a key that is no operator's told nothing of a name's orders; the order a row with the name as given, the reason and who made it; a second on that name inside the least time TOO_SOON with the first and when the next may be, three seconds short of it still, another name's taken, one made once the least time has passed; the rows history, never changed, removed or truncated, none written for a key that is no operator's or dated ahead of the clock; SECURITY INVOKER not DEFINER, VOLATILE; a re-apply a no-op (SMD-4493)");
{
  const file = files.find((f) => /^\d{3}_listen_stream_orders\.sql$/.test(f)) ?? "no NNN_listen_stream_orders.sql";
  type Order = { id: string; name: string; reason: string; ordered_by: string; ordered_at: string };
  type OrderOut = { ok: boolean; error?: string; kind?: string | null; key?: string; message?: string; order?: Order; least_seconds?: number; again_at?: string; name?: string; last?: { id: string; ordered_by: string; ordered_at: string } };
  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
  const failure = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return "taken"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")} ${String((e as Error).message).split("\n")[0]}`; }
  };
  // An order that raises is an answer of its own here, so a row says what it got and the suite goes on.
  const order = async (name: string | null, reason: string | null, actor: unknown): Promise<OrderOut> => {
    try { return (await one<{ r: OrderOut }>(`SELECT order_listen_streams_end($1, $2, $3::jsonb) AS r`, [name, reason, actor === null ? null : JSON.stringify(actor)])).r; }
    catch (e) { return { ok: false, error: `raised: ${String((e as Error).message).split("\n")[0]}` }; }
  };
  const rows = async () => (await db.query<{ name: string; reason: string; ordered_by: string; agent: string }>(
    `SELECT name, reason, ordered_by, ordered_by_agent_id::text AS agent FROM listen_stream_orders WHERE ordered_by LIKE '[145]%' ORDER BY ordered_at, id`)).rows;

  await db.exec(`SELECT set_agent_kind('[145] op', 'operator'); SELECT set_agent_kind('[145] ag', 'agent'); INSERT INTO ob1_agents (label) VALUES ('[145] plain') ON CONFLICT DO NOTHING`);
  const idOf = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
  const OP = { name: "[145] op", agent_id: await idOf("[145] op") };
  const AG = { name: "[145] ag", agent_id: await idOf("[145] ag") };
  const PLAIN = { name: "[145] plain", agent_id: await idOf("[145] plain") };

  // The function: one of the name, SECURITY INVOKER (not DEFINER), VOLATILE, 160's comment; the least time a function of its own; the index by name, newest first.
  const meta = await one<{ d: boolean; v: string; c: string | null }>(
    `SELECT p.prosecdef AS d, p.provolatile AS v, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'order_listen_streams_end(text, text, jsonb)'::regprocedure`);
  const least = Number((await one<{ s: number }>(`SELECT ob1_listen_order_least_seconds() AS s`)).s);
  const indexDef = String((await one<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass('listen_stream_orders_by_name')) AS d`)).d);
  assert(meta.d === false && meta.v === "v" && /[Mm]igration 160 \/ SMD-4493/.test(meta.c ?? "") && (await functionsNamed("order_listen_streams_end")) === 1 && least === 1200 && /\(name, ordered_at DESC, id\)/.test(indexDef),
    `order_listen_streams_end: SECURITY INVOKER, VOLATILE, 160's comment, the only one of the name; the least time between two orders 1,200 s; the index by name, newest first, that the pass's read probes (${meta.d}/${meta.v}/${await functionsNamed("order_listen_streams_end")}/${least}; ${indexDef}; its last definer ${lastDefinerOf("order_listen_streams_end")})`);

  // Who may: an operator key by its agent id; an agent's key, a name alone, an unclassified key, an unknown id, and an agent's id under an operator's name refused NOT_OPERATOR saying what it is; no envelope raises. What it takes: a name, at most 512 characters, and a reason, at most 500 and not blank once cleaned. Nothing written.
  const byAgent = await order("[145] laptop", "nope", AG);
  const byName = await order("[145] laptop", "nope", { name: "[145] op" });
  const byPlain = await order("[145] laptop", "nope", PLAIN);
  const byUnknownId = await order("[145] laptop", "nope", { name: "[145] op", agent_id: "00000000-0000-4000-8000-000000000143" });
  const agentIdUnderOpName = await order("[145] laptop", "nope", { name: "[145] op", agent_id: AG.agent_id });
  // What an operator would be told is wrong with its arguments, a key that is no operator's is not: the gate is asked first.
  const agentNoName = await order("", "   ", AG);
  const agentLongReason = await order("[145] laptop", "r".repeat(501), AG);
  const agentLongName = await order("n".repeat(513), "a reason", AG);
  const keysOf = (o: OrderOut) => Object.keys(o).sort().join(",");
  const noEnvelope = await failure(`SELECT order_listen_streams_end('[145] laptop', 'x', NULL)`);
  const noName = await order("", "a reason", OP);
  const nullName = await order(null, "a reason", OP);
  const longName = await order("n".repeat(513), "a reason", OP);
  const noReason = await order("[145] laptop", "   ", OP);
  // Blank once cleaned, as 115's ob1_work_claim_text cleans: a zero-width space, a soft hyphen, a control character.
  const cleanedAway = await Promise.all([String.fromCharCode(0x200b), String.fromCharCode(0xad), String.fromCharCode(1), ` ${String.fromCharCode(0x2060)} `].map((r) => order("[145] laptop", r, OP)));
  const longReason = await failure(`SELECT order_listen_streams_end('[145] laptop', $1, $2::jsonb)`, ["r".repeat(501), JSON.stringify(OP)]);
  assert(byAgent.ok === false && byAgent.error === "NOT_OPERATOR" && byAgent.kind === "agent" && byAgent.key === "[145] ag"
         && byName.ok === false && byName.error === "NOT_OPERATOR" && byName.kind === null && /named by its name alone$/.test(String(byName.message))
         && byPlain.ok === false && byPlain.error === "NOT_OPERATOR" && byPlain.kind === null && /is unclassified$/.test(String(byPlain.message))
         && byUnknownId.error === "NOT_OPERATOR" && agentIdUnderOpName.error === "NOT_OPERATOR" && agentIdUnderOpName.kind === "agent" && agentNoName.error === "NOT_OPERATOR" && agentLongReason.error === "NOT_OPERATOR" && agentLongName.error === "NOT_OPERATOR"
         && [byAgent, byName, byPlain, byUnknownId, agentIdUnderOpName, agentNoName, agentLongReason, agentLongName].every((a) => keysOf(a) === "error,key,kind,message,ok")
         && /needs a holder: no actor envelope names one/.test(noEnvelope)
         && noName.error === "NO_NAME" && nullName.error === "NO_NAME" && longName.error === "BAD_NAME" && /at most 512 characters; this one has 513/.test(String(longName.message)) && noReason.error === "NO_REASON" && cleanedAway.every((a) => a.error === "NO_REASON") && /^22023 a reason is at most 500 characters/.test(longReason)
         && (await rows()).length === 0,
    `an agent key, a name alone, an unclassified key, an unknown id and an agent's id under an operator's name answer NOT_OPERATOR, before the name or the reason is looked at, a reason or a name too long among them, each answer its error, key, kind and message and no more; no envelope raises; an empty name, or none, is NO_NAME, one of 513 characters BAD_NAME, a reason blank or blank once cleaned NO_REASON and a long one raises 22023, nothing written (${byAgent.error}:${byAgent.kind}, ${byName.kind}, ${byPlain.kind}, ${noName.error}, ${nullName.error}, ${longName.error}, ${noReason.error}, ${longReason.slice(0, 40)}, ${noEnvelope.slice(0, 40)}; ${(await rows()).length} row(s))`);

  // The operator's order: a row with the name as given, whole (a space before it kept, its case kept), the reason with its white space collapsed, who made it, and when the next may be.
  const made = await order(" [145] Laptop", "  its client   is gone ", OP);
  const row = (await rows())[0];
  assert(made.ok === true && made.order?.name === " [145] Laptop" && made.order.reason === "its client is gone" && made.order.ordered_by === "[145] op" && /^[0-9a-f-]{36}$/.test(made.order.id) && made.least_seconds === 1200
         && Date.parse(String(made.again_at)) - Date.parse(made.order.ordered_at) === 1_200_000
         && row?.name === " [145] Laptop" && row.reason === "its client is gone" && row.ordered_by === "[145] op" && row.agent === OP.agent_id && (await rows()).length === 1,
    `an operator's order is a row: the name as given, the reason, the operator by name and agent id, and when the next may be made, 1,200 s on (${JSON.stringify(made.order?.name)}, ${JSON.stringify(row)})`);

  // A second on that name inside the least time is TOO_SOON, with the first and when the next may be, and a key that is no operator's is told nothing of it; another name's, one that differs by a space or a letter's case among them, is taken; three seconds short of the least time it is TOO_SOON still, and once it has passed an order on the first name is taken.
  const again = await order(" [145] Laptop", "again", OP);
  const agentOfOrdered = await order(" [145] Laptop", "again", AG);
  const otherName = await order("[145] Laptop", "another name", OP);
  const otherCase = await order(" [145] laptop", "another case", OP);
  // The first order dated 1,197 s before the clock and then 1,200, by a writer the guard does not see: the table's own trigger put aside for a statement.
  // Dated from the clock as it is moved, so the three seconds are the two statements after's to use, not every statement's since the order was made.
  await db.exec(`ALTER TABLE listen_stream_orders DISABLE TRIGGER listen_stream_orders_history`);
  await db.query(`UPDATE listen_stream_orders SET ordered_at = clock_timestamp() - interval '1197 seconds' WHERE id = $1::uuid`, [made.order!.id]);
  await db.exec(`ALTER TABLE listen_stream_orders ENABLE TRIGGER listen_stream_orders_history`);
  const secondShort = await order(" [145] Laptop", "three seconds short of the least time", OP);
  await db.exec(`ALTER TABLE listen_stream_orders DISABLE TRIGGER listen_stream_orders_history`);
  await db.query(`UPDATE listen_stream_orders SET ordered_at = clock_timestamp() - interval '1200 seconds' WHERE id = $1::uuid`, [made.order!.id]);
  await db.exec(`ALTER TABLE listen_stream_orders ENABLE TRIGGER listen_stream_orders_history`);
  const later = await order(" [145] Laptop", "after the least time", OP);
  // The widest name the table takes: 512 characters of four bytes each, each one different so that nothing compresses, which the index on the name must hold.
  const wide = Array.from({ length: 512 }, (_, i) => String.fromCodePoint(0x20000 + i * 7)).join("");
  const widest = await order(wide, "the widest name", OP);
  assert(again.ok === false && again.error === "TOO_SOON" && again.name === " [145] Laptop" && again.last?.id === made.order!.id && again.last.ordered_by === "[145] op" && again.again_at === made.again_at && again.least_seconds === 1200
         && agentOfOrdered.error === "NOT_OPERATOR" && keysOf(agentOfOrdered) === "error,key,kind,message,ok"
         && /was made [0-9] seconds ago, and the least time between two is 1200:/.test(String(again.message)) && /was made 119[7-9] seconds ago/.test(String(secondShort.message))
         && otherName.ok === true && otherCase.ok === true && secondShort.error === "TOO_SOON" && later.ok === true && later.order?.id !== made.order!.id
         && widest.ok === true && widest.order?.name === wide && (await rows()).length === 5,
    `a second order on the name inside the least time is TOO_SOON with the first and when the next may be made, and an agent's key asked of that name is told NOT_OPERATOR and nothing of the order; a name that differs by a space or a case is another name; 1,197 s on it is TOO_SOON still, each refusal saying how many seconds ago the order was made, and 1,200 s on it is taken; and a name of 512 different four-byte characters is taken whole (${again.error}, ${agentOfOrdered.error}, ${otherName.ok}, ${otherCase.ok}, ${secondShort.error}, ${later.ok}, ${widest.ok}; ${(await rows()).length} rows)`);

  // History: a row is never changed or removed, the table never truncated, and none is written for a key the registry does not classify operator.
  const update = await failure(`UPDATE listen_stream_orders SET reason = 'changed' WHERE id = $1::uuid`, [made.order!.id]);
  const remove = await failure(`DELETE FROM listen_stream_orders WHERE id = $1::uuid`, [made.order!.id]);
  const truncate = await failure(`TRUNCATE listen_stream_orders`);
  const direct = await failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ('[145] x', 'r', '[145] ag', $1::uuid, now())`, [AG.agent_id]);
  const directUnknown = await failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ('[145] x', 'r', '[145] op', '00000000-0000-4000-8000-000000000143'::uuid, now())`);
  // An operator's own row written past the function: held to the clock, and to the table's checks, and to nothing of the least time.
  const insertAs = (name: string, reason: string, at: string) => failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ($1, $2, '[145] op', $3::uuid, ${at})`, [name, reason, OP.agent_id]);
  const ahead = await insertAs("[145] ahead", "r", "now() + interval '10 years'");
  const forEver = await insertAs("[145] ahead", "r", "'infinity'");
  const emptyName = await insertAs("", "r", "now()");
  const blankReason = await insertAs("[145] x", "   ", "now()");
  const longDirect = await insertAs("n".repeat(513), "r", "now()");
  // The clock's rule from both sides: no time at all is refused, a minute's grace is given and no more, and an order asked for on a name whose latest row is dated just ahead is told 0 seconds, never fewer.
  const never = await insertAs("[145] ahead", "r", "'-infinity'");
  const justAhead = await insertAs("[145] grace", "r", "now() + interval '58 seconds'");
  const pastGrace = await insertAs("[145] past grace", "r", "now() + interval '62 seconds'");
  const ofGrace = await order("[145] grace", "after a row dated just ahead", OP);
  const longReasonDirect = await insertAs("[145] x", "r".repeat(501), "now()");
  const makerAs = (maker: string) => failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ('[145] x', 'r', $1, $2::uuid, now())`, [maker, OP.agent_id]);
  const blankMaker = await makerAs("  ");
  const longMaker = await makerAs("m".repeat(201));
  const updateName = await failure(`UPDATE listen_stream_orders SET name = name || '!' WHERE id = $1::uuid`, [made.order!.id]);
  const updateTime = await failure(`UPDATE listen_stream_orders SET ordered_at = now() WHERE id = $1::uuid`, [made.order!.id]);
  assert(/^23001 listen_stream_orders is history: UPDATE refused/.test(update) && /^23001 listen_stream_orders is history: DELETE refused/.test(remove) && /^23001 listen_stream_orders is history: TRUNCATE refused/.test(truncate)
         && /^42501 listen_stream_orders: ordered_by_agent_id .* is no key the registry classifies operator/.test(direct) && /^42501 /.test(directUnknown)
         && /^22023 listen_stream_orders: ordered_at .* is no time an order is made at/.test(ahead) && /^22023 /.test(forEver) && /^22023 /.test(never) && justAhead === "taken" && /^22023 /.test(pastGrace)
         && ofGrace.error === "TOO_SOON" && /was made 0 seconds ago/.test(String(ofGrace.message)) && /^23514 /.test(longReasonDirect) && /^23514 /.test(blankMaker) && /^23514 /.test(longMaker) && /^23514 /.test(emptyName) && /^23514 /.test(blankReason) && /^23514 /.test(longDirect)
         && /^23001 /.test(updateName) && /^23001 /.test(updateTime) && (await rows()).length === 6,
    `the orders are history: a change of the reason, the name or the time, a removal and a truncation each refused 23001; a row naming a key that is no operator's or an id the registry does not know refused 42501, one dated more than a minute ahead of the clock, or at no time at all, 22023, where one 58 s ahead is taken, one 62 s ahead is not, and an order then asked for on the first's name is told 0 seconds ago; and an empty name, a blank or long reason, a blank or long maker and a name past 512 characters by the table's own checks (${ahead.slice(0, 30)} | ${emptyName.slice(0, 12)} | ${update.slice(0, 30)} | ${remove.slice(0, 30)} | ${truncate.slice(0, 30)} | ${direct.slice(0, 30)})`);

  // A re-apply is a no-op: one function, the rows as they were, and a third order on the name still too soon.
  await reapply(file);
  const afterReapply = await order(" [145] Laptop", "after a re-apply", OP);
  assert((await functionsNamed("order_listen_streams_end")) === 1 && (await rows()).length === 6 && afterReapply.error === "TOO_SOON",
    `160 applied again is a no-op: one order_listen_streams_end, the six rows kept and the least time still held (${await functionsNamed("order_listen_streams_end")}, ${(await rows()).length}, ${afterReapply.error})`);

  // The section's own rows and agents, removed past the guard that keeps an order for ever.
  await db.exec(`ALTER TABLE listen_stream_orders DISABLE TRIGGER listen_stream_orders_history`);
  await db.exec(`DELETE FROM listen_stream_orders WHERE ordered_by LIKE '[145]%'`);
  await db.exec(`ALTER TABLE listen_stream_orders ENABLE TRIGGER listen_stream_orders_history`);
  await db.exec(`DELETE FROM ob1_agents WHERE label IN ('[145] op', '[145] ag', '[145] plain')`);
}

console.log("\n[146] Migration 161: a stamp's writer folds the case of the piece a claim waits behind, and says an operator's refusal by kind — the same maintainer stamp sent again with its piece in another case is unchanged, one stamp, the row keeping the spelling written, in either order of the two cases; another piece, a new note and a whole ticket are compared as before; a park or a lift by a key that is no operator's answers NOT_OPERATOR with kind, what the registry classifies the key by its agent id (agent, ingested), NULL for a name alone, an unclassified key and an id the registry does not hold, the kind 140's set_work_claim_cap answers the same key, the message 158's; no other answer has the field; every other answer and raise as 158's body gives it; 158 re-applied puts the old rules back and the restore the shipped ones; a re-apply a no-op (SMD-4716)");
{
  type Waiting = { state: string | null; source: string; since: string | null; by: string | null; by_kind: string | null; note: string | null; behind: { issue: string; piece: string | null } | null; under: { state: string; note: string | null } | null };
  type Answer = { outcome: string; code: string | null; message: string | null; claim: { id: string; state: string } | null; waiting: Waiting | null; token: string | null; kind?: string | null };
  const file = files.find((f) => /^\d{3}_claim_waiting_kind\.sql$/.test(f)) ?? "no NNN_claim_waiting_kind.sql";
  const carried = files.find((f) => /^\d{3}_claim_waiting\.sql$/.test(f)) ?? "no NNN_claim_waiting.sql";
  // The file itself first, as [1] applied it: the section runs on its body whatever an earlier section left.
  await reapply(file.slice(0, 4));
  const OP_ID = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d", AG_ID = "6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e", IN_ID = "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f", UN_ID = "8d9e0f1a-2b3c-4d4e-9f5a-6b7c8d9e0f1a";
  const NO_ID = "9e0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[146] op', 'operator'), ($2::uuid, '[146] a', 'agent'), ($3::uuid, '[146] in', 'ingested'), ($4::uuid, '[146] un', NULL)`, [OP_ID, AG_ID, IN_ID, UN_ID]);
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[146] b', 'agent')`);
  const A = JSON.stringify({ name: "[146] a", agent_id: AG_ID }), B = JSON.stringify({ name: "[146] b" });
  const OP = JSON.stringify({ name: "[146] op", agent_id: OP_ID }), OP_BY_NAME = JSON.stringify({ name: "[146] op" });
  const INGESTED = JSON.stringify({ name: "[146] in", agent_id: IN_ID }), UNCLASSIFIED = JSON.stringify({ name: "[146] un", agent_id: UN_ID }), UNHELD = JSON.stringify({ name: "[146] nobody", agent_id: NO_ID });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, message: null, claim: null, waiting: null, token: null }; }
  };
  const claim = (issue: string, actor: string, piece: string | null = null, lease = 14400) => ans(`SELECT claim_work($1, $2, NULL, $3, NULL, $4::jsonb) AS r`, [issue, piece, lease, actor]);
  const stamp = (id: string | null, state: string | null, actor: string, token: string | null = null, o: { issue?: string | null; piece?: string | null; note?: string | null } = {}) =>
    ans(`SELECT set_work_claim_waiting($1::uuid, $2, $3, $4, $5, $6, $7::jsonb) AS r`, [id, state, token, o.issue ?? null, o.piece ?? null, o.note ?? null, actor]);
  const pieces = async (id: string) => (await db.query<{ p: string | null }>(`SELECT behind_piece AS p FROM work_claim_waits WHERE claim_id = $1::uuid ORDER BY id`, [id])).rows.map((r) => r.p);
  const said = (w: Waiting | null) => w === null ? "null" : `${w.state}/${w.source}${w.behind ? ` behind ${w.behind.issue}${w.behind.piece === null ? "" : ` ${w.behind.piece}`}` : ""}${w.note === null ? "" : ` "${w.note}"`}${w.under ? ` over ${w.under.state}` : ""}`;
  const bodyOf = async () => (await db.query<{ m: string }>(`SELECT md5(prosrc) AS m FROM pg_proc WHERE proname = 'set_work_claim_waiting'`)).rows[0].m;

  // Every answer and raise of the writer but the two this file changes, on claims of its own under SMD-88<run>x: run on
  // this file's body and on 158's, and compared. An id, a time and the run's digit are masked; `kind` is listed apart.
  const battery = async (run: number) => {
    const T = (n: number) => `SMD-88${run}${n}`;
    const out: Answer[] = [];
    const call = async (a: Promise<Answer>) => { const r = await a; out.push(r); return r; };
    const short = await claim(T(1), A), week = await claim(T(2), A, null, 604800), p2 = await claim(T(3), A, "PR 2"), whole = await claim(T(4), A), gone = await claim(T(5), A, null, 604800), done = await claim(T(6), A);
    // No claim; the holder's stamps, written and unchanged.
    await call(stamp("00000000-0000-4000-8000-000000000000", "work", A, short.token)); await call(stamp(null, "work", A, short.token));
    await call(stamp(short.claim!.id, "maintainer", A, short.token, { note: "  PR 12 is green:\tthe word to merge " })); await call(stamp(short.claim!.id, "maintainer", A, short.token, { note: "PR 12 is green: the word to merge" }));
    await call(stamp(short.claim!.id, "maintainer", A, short.token, { note: "another" })); await call(stamp(short.claim!.id, " Work ", A, short.token)); await call(stamp(short.claim!.id, "work", A, short.token));
    // Not the holder: another key, another claim's token, no token, an operator; naming the claim's own piece too.
    await call(stamp(week.claim!.id, "maintainer", B, week.token)); await call(stamp(week.claim!.id, "maintainer", A, short.token)); await call(stamp(week.claim!.id, "maintainer", A, null)); await call(stamp(week.claim!.id, "work", OP, null));
    await call(stamp(p2.claim!.id, "maintainer", B, p2.token, { piece: "PR 2" }));
    // Behind: a piece of its own ticket, another ticket, a piece of one, the same piece of a third ticket, none; each said again in the same spelling.
    for (const o of [{ piece: " PR  1 " }, { piece: "PR 1" }, { issue: `smd-88${run}1` }, { issue: T(1) }, { issue: T(1), piece: "PR 3a" }, { issue: T(1), piece: "PR 3a" }, { issue: T(1), piece: "PR 3b" }, { issue: T(2), piece: "PR 3b" }, {}, {}]) await call(stamp(p2.claim!.id, "maintainer", A, p2.token, o));
    // What raises.
    for (const [state, o, token] of [["done", {}, p2.token], [null, {}, p2.token], ["work", { piece: "PR 1" }, p2.token], ["maintainer", { piece: "Pr 2" }, p2.token], ["maintainer", { issue: T(3) }, p2.token],
      ["maintainer", { piece: " \t " }, p2.token], ["maintainer", { issue: "not a key" }, p2.token], ["maintainer", { note: "x".repeat(501) }, p2.token], ["maintainer", {}, "wc_short"]] as const) await call(stamp(p2.claim!.id, state, A, token, o));
    await call(stamp(whole.claim!.id, "maintainer", A, whole.token, { piece: "PR 1" })); await call(stamp(p2.claim!.id, "parked", OP, null, { issue: T(1) }));
    // The operator's states: refused to every key that is no operator's by its agent id, then parked, stamped beneath, parked again, lifted.
    for (const who of [A, OP_BY_NAME, B, INGESTED, UNCLASSIFIED, UNHELD]) { await call(stamp(p2.claim!.id, "parked", who, who === A ? p2.token : null)); await call(stamp(p2.claim!.id, "lifted", who, null)); }
    await call(stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" })); await call(stamp(p2.claim!.id, "work", A, p2.token)); await call(stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" }));
    await call(stamp(p2.claim!.id, "parked", OP, null, { note: "after the cut" })); await call(stamp(p2.claim!.id, "lifted", OP, null)); await call(stamp(p2.claim!.id, "lifted", OP, null, { note: "again" })); await call(stamp(whole.claim!.id, "lifted", OP, null));
    // A work stamp two days old under a week's lease is read over, and written again; then unchanged.
    await call(stamp(week.claim!.id, "work", A, week.token));
    await db.exec(`ALTER TABLE work_claim_waits DISABLE TRIGGER work_claim_waits_history`);
    await db.query(`UPDATE work_claim_waits SET stamped_at = stamped_at - interval '2 days' WHERE claim_id = $1::uuid`, [week.claim!.id]);
    await db.exec(`ALTER TABLE work_claim_waits ENABLE TRIGGER work_claim_waits_history`);
    await call(stamp(week.claim!.id, "work", A, week.token)); await call(stamp(week.claim!.id, "work", A, week.token));
    // A lapsed claim takes a stamp; an ended one none, the holder's or the operator's.
    await db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '8 days', expires_at = expires_at - interval '8 days' WHERE id = $1::uuid`, [gone.claim!.id]);
    await call(stamp(gone.claim!.id, "maintainer", A, gone.token));
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb)`, [done.claim!.id, done.token, A]);
    await call(stamp(done.claim!.id, "maintainer", A, done.token)); await call(stamp(done.claim!.id, "parked", OP, null)); await call(stamp(done.claim!.id, "parked", A, null));
    const mask = (s: string | null) => s === null ? null : s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>").replace(/\d{4}-\d\d-\d\d \d\d:\d\dZ/g, "<time>").replace(/SMD-88\d(\d)/g, "SMD-88x$1");
    return out.map((r) => ({
      line: JSON.stringify([mask(r.outcome), r.code, mask(r.message), mask(said(r.waiting)), r.waiting?.by ?? null, r.waiting?.by_kind ?? null, r.claim?.state ?? null, r.token, Object.keys(r).filter((k) => k !== "kind").sort().join()]),
      code: r.code, hasKind: "kind" in r, kind: r.kind ?? null,
    }));
  };

  try {
    // The shape: the file defines set_work_claim_waiting alone, the only function of the name, its signature and
    // volatility 158's, its comment naming both files.
    const fn = (await db.query<{ args: string; v: string; d: boolean; c: string | null }>(`SELECT pg_get_function_identity_arguments(p.oid) AS args, p.provolatile AS v, p.prosecdef AS d, obj_description(p.oid) AS c FROM pg_proc p WHERE p.proname = 'set_work_claim_waiting'`)).rows;
    assert(definedIn(file).join() === "set_work_claim_waiting" && fn.length === 1
        && fn[0].args === "p_claim uuid, p_state text, p_token text, p_behind_issue text, p_behind_piece text, p_note text, p_actor jsonb" && fn[0].v === "v" && fn[0].d === false
        && /Migration 158 \/ SMD-4596; the kind and the case fold, migration \d{3} \/ SMD-4716\.$/.test(fn[0].c ?? ""),
      `the file defines set_work_claim_waiting alone, one function of the name with 158's seven arguments, VOLATILE and not SECURITY DEFINER, its comment naming both files (${file}; ${fn.length}; ${fn[0]?.args})`);

    // The fold: the same maintainer stamp, its piece in another case, is not written again; the row keeps the spelling written.
    const lowFirst = await claim("SMD-8801", A, "PR 2"), upFirst = await claim("SMD-8802", A, "PR 2");
    const f1 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "pr 1", note: "the word to merge" });
    const f2 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "PR 1", note: "the word to merge" });
    assert(f1.outcome === "stamped" && f2.outcome === "unchanged" && JSON.stringify(await pieces(lowFirst.claim!.id)) === '["pr 1"]' && f2.waiting!.behind!.piece === "pr 1" && f2.waiting!.since === f1.waiting!.since,
      `the same maintainer stamp sent with its piece as "pr 1" and then "PR 1" answers stamped then unchanged: one stamp, its spelling and its time the first one's (${f1.outcome}, ${f2.outcome}; ${JSON.stringify(await pieces(lowFirst.claim!.id))})`);
    const g1 = await stamp(upFirst.claim!.id, "maintainer", A, upFirst.token, { piece: "PR 1" }), g2 = await stamp(upFirst.claim!.id, "maintainer", A, upFirst.token, { piece: "pr 1" });
    assert(g1.outcome === "stamped" && g2.outcome === "unchanged" && JSON.stringify(await pieces(upFirst.claim!.id)) === '["PR 1"]' && g2.waiting!.behind!.piece === "PR 1",
      `in the other order, "PR 1" and then "pr 1", the second is unchanged too, and the one stamp keeps "PR 1": neither side of the comparison is left unfolded, and the stored spelling is not folded (${g1.outcome}, ${g2.outcome}; ${JSON.stringify(await pieces(upFirst.claim!.id))})`);

    // What is still written: a new note with the piece in another case (stored as sent), another piece, a whole other ticket once and not twice, and no piece.
    const h1 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "Pr 1", note: "review pass 1 pushed" });
    const h2 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "PR 3", note: "review pass 1 pushed" });
    const h3 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { issue: "SMD-8802", note: "review pass 1 pushed" }), h4 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { issue: "smd-8802", note: "review pass 1 pushed" });
    const h5 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { issue: "SMD-8802", piece: "pr 1", note: "review pass 1 pushed" }), h6 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { note: "review pass 1 pushed" });
    assert([h1, h2, h3, h4, h5, h6].map((h) => h.outcome).join() === "stamped,stamped,stamped,unchanged,stamped,stamped" && JSON.stringify(await pieces(lowFirst.claim!.id)) === '["pr 1","Pr 1","PR 3",null,"pr 1",null]',
      `a stamp that says something new is written with its own spelling: a new note with the piece as "Pr 1", another piece, a whole other ticket (unchanged when said again, both pieces NULL), a piece of that ticket, and no piece (${[h1, h2, h3, h4, h5, h6].map((h) => h.outcome).join()}; ${JSON.stringify(await pieces(lowFirst.claim!.id))})`);

    // NOT_OPERATOR carries the kind: by the agent id alone, as 140's set_work_claim_cap answers the same key. The message is 158's.
    const who = [["an agent key by its id", A], ["an operator's name alone", OP_BY_NAME], ["an ingested key by its id", INGESTED], ["an unclassified key by its id", UNCLASSIFIED], ["an agent's name alone", B], ["an id the registry does not hold", UNHELD]] as const;
    const parked: Answer[] = [], capKinds: (string | null)[] = [];
    for (const [, actor] of who) {
      parked.push(await stamp(lowFirst.claim!.id, "parked", actor, null));
      const cap = (await db.query<{ r: { ok: boolean; error?: string; kind?: string | null } }>(`SELECT set_work_claim_cap(7, $1::jsonb) AS r`, [actor])).rows[0].r;
      capKinds.push(cap.ok === false && cap.error === "NOT_OPERATOR" && "kind" in cap ? cap.kind ?? null : "140 answered otherwise");
    }
    const kinds = parked.map((p) => ("kind" in p ? p.kind ?? null : "no kind field"));
    assert(parked.every((p) => p.outcome === "refused" && p.code === "NOT_OPERATOR") && kinds[0] === "agent",
      `a park by an agent key named by its agent id answers NOT_OPERATOR with kind "agent" in the database's answer (${JSON.stringify([parked[0].code, kinds[0]])})`);
    assert(kinds[1] === null && kinds[4] === null && "kind" in parked[1] && "kind" in parked[4],
      `a park by an operator's name alone, or an agent's, answers NOT_OPERATOR with kind NULL, the field there: a name lends no kind (${JSON.stringify([kinds[1], kinds[4]])})`);
    assert(kinds[2] === "ingested" && kinds[3] === null && kinds[5] === null,
      `an ingested key by its id answers kind "ingested"; a key the registry holds unclassified, and an id it does not hold, kind NULL (${JSON.stringify([kinds[2], kinds[3], kinds[5]])})`);
    assert(JSON.stringify(kinds) === JSON.stringify(capKinds) && JSON.stringify(capKinds) === '["agent",null,"ingested",null,null,null]',
      `each kind is the one 140's set_work_claim_cap answers the same key: 140's rule (${JSON.stringify(kinds)} | ${JSON.stringify(capKinds)})`);
    const lifted = await stamp(lowFirst.claim!.id, "lifted", A, null), opPark = await stamp(lowFirst.claim!.id, "parked", OP, null), opLift = await stamp(lowFirst.claim!.id, "lifted", OP, null);
    const notYours = await stamp(lowFirst.claim!.id, "work", B, lowFirst.token), none = await stamp("00000000-0000-4000-8000-000000000000", "parked", A, null);
    assert(/; \[146\] a is agent$/.test(parked[0].message ?? "") && /; \[146\] op is named by its name alone$/.test(parked[1].message ?? "") && /; \[146\] in is ingested$/.test(parked[2].message ?? "") && /; \[146\] un is unclassified$/.test(parked[3].message ?? "")
        && lifted.code === "NOT_OPERATOR" && lifted.kind === "agent" && opPark.outcome === "stamped" && opLift.outcome === "stamped"
        && [f1, f2, opPark, opLift, notYours, none].every((a) => !("kind" in a)) && notYours.code === "CLAIM_NOT_YOURS" && none.code === "CLAIM_NOT_FOUND",
      `the message is worded as 158 worded it; a lift is refused with the kind too; an operator's key by its agent id parks and lifts; no other answer has the field: stamped, unchanged, CLAIM_NOT_YOURS, CLAIM_NOT_FOUND (${parked[0].message?.slice(-22)}; ${lifted.code}/${lifted.kind}; ${opPark.outcome}, ${opLift.outcome})`);

    // Nothing else moved: the battery on this file's body, then on 158's re-applied, then on the shipped body restored.
    const shippedBody = await bodyOf();
    const on161 = await battery(1);
    await reapply(carried.slice(0, 4));
    const body158 = await bodyOf();
    const on158 = await battery(2);
    // 158's own rules, while its body stands: the piece compared exactly, and no kind in the answer.
    const old = await claim("SMD-8803", A, "PR 2");
    const o1 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "pr 1" }), o2 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "PR 1" }), o3 = await stamp(old.claim!.id, "parked", A, null);
    const restored = await restoreShipped("set_work_claim_waiting");
    const backBody = await bodyOf();
    const r1 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "pr 1" }), r2 = await stamp(old.claim!.id, "parked", A, null);
    const lines = (b: Awaited<ReturnType<typeof battery>>) => b.map((r) => r.line);
    const differ = on161.map((r, i) => (r.line === on158[i]?.line ? null : `${i}: ${r.line.slice(0, 120)} | ${on158[i]?.line.slice(0, 120)}`)).filter((d) => d !== null);
    assert(on161.length === on158.length && on161.length >= 55 && differ.length === 0 && new Set(lines(on161)).size >= 30,
      `every other answer and raise of the writer is the same text on this file's body and on 158's, an id, a time and the run's ticket digit masked, the kind field apart: ${on161.length} calls (${differ.slice(0, 2).join(" ;; ") || "none differs"})`);
    const codes = (b: Awaited<ReturnType<typeof battery>>) => [...new Set(b.map((r) => r.code ?? "none"))].sort().join();
    assert(codes(on161) === "CLAIM_NOT_FOUND,CLAIM_NOT_YOURS,CLAIM_RELEASED,NOT_OPERATOR,none" && on161.every((r) => r.hasKind === (r.code === "NOT_OPERATOR")) && on158.every((r) => !r.hasKind)
        && JSON.stringify(on161.filter((r) => r.code === "NOT_OPERATOR").map((r) => r.kind)) === JSON.stringify(["agent", "agent", null, null, null, null, "ingested", "ingested", null, null, null, null]),
      `the calls reach each of the writer's four refusals; on this file's body the kind field is on every NOT_OPERATOR answer, a park's and a lift's, and on no other, and on 158's body on none (${codes(on161)}; ${on161.filter((r) => r.hasKind).length} with kind, ${on158.filter((r) => r.hasKind).length} on 158's)`);
    assert(body158 !== shippedBody && o1.outcome === "stamped" && o2.outcome === "stamped" && JSON.stringify(await pieces(old.claim!.id)).startsWith('["pr 1","PR 1"') && o3.code === "NOT_OPERATOR" && !("kind" in o3) && /; \[146\] a is agent$/.test(o3.message ?? ""),
      `158 re-applied puts its own body back: the same stamp in another case is written again, and NOT_OPERATOR has no kind field, the message the same (${o1.outcome}, ${o2.outcome}; ${JSON.stringify(Object.keys(o3).sort())})`);
    assert(backBody === shippedBody && r1.outcome === "unchanged" && r2.code === "NOT_OPERATOR" && r2.kind === "agent" && JSON.stringify(await pieces(old.claim!.id)) === '["pr 1","PR 1"]',
      `the restore puts the shipped body back, the stamp in another case unchanged and the kind answered; the two rows 158's body wrote are kept (${restored}; ${r1.outcome}; ${r2.kind})`);

    // A re-apply is a no-op: the body, every stamp and the answers as they were.
    const all = async () => JSON.stringify((await db.query(`SELECT w.id, w.claim_id, w.state, w.behind_issue, w.behind_piece, w.note, w.stamped_at FROM work_claim_waits w JOIN work_claims c ON c.id = w.claim_id WHERE c.issue LIKE 'SMD-88%' ORDER BY w.id`)).rows);
    const kept = await all();
    await reapply(file.slice(0, 4));
    const a1 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "Pr 1" }), a2 = await stamp(old.claim!.id, "lifted", INGESTED, null);
    assert((await bodyOf()) === shippedBody && (await all()) === kept && a1.outcome === "unchanged" && a2.code === "NOT_OPERATOR" && a2.kind === "ingested" && (await functionsNamed("set_work_claim_waiting")) === 1,
      `a re-apply is a no-op: one function with the same body, every stamp kept, and the writer answers as before (${JSON.parse(kept).length} stamps; ${a1.outcome}; ${a2.kind})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    // The shipped writer, whatever happened above, for the sections after; then the claims with their stamps, and the agents.
    await db.exec(`ALTER TABLE work_claim_waits ENABLE TRIGGER work_claim_waits_history`).catch(() => {});
    await restoreShipped("set_work_claim_waiting");
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-88%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[146]%'`).catch(() => {});
  }
}

console.log("\n[147] Migration 162: a thought's entity mentions take a role, and a caller who states them goes on the thought's log — thought_entities.mention_role (four roles, NULL a plain mention) and record_thought_entities reading an entity's role: an unknown one refused before anything is written, an entity named twice keeping the higher confidence then the first role, a structured pass re-roling its own row, the same set twice writing nothing; record_thought_mentions records a caller's set under source:api:<source> (a set: fewer removes the rest; an extraction never replaces it; another source's row stands; the names gated), locks the row, and appends one mentions event under the caller only when the set moved; its refusals; the action CHECK admits the four; the fold's order leaves the events out (095's body re-applied lets one in and the replay raises), a replay rebuilds the row; the row and the supersession lock held; no aliases from a caller, nor its spelling; a withdrawal re-queues the recorded key's succeeded claim, and nothing else; a merge takes an emptied key's lineage row; a merge keeps the caller's row over an extraction's, and a re-gate reaches a caller's names; a forget's redaction turns their names into the marker (139's body re-applied leaves them); thought_changes lists and filters them; the shape; a re-apply a no-op (SMD-3339)");
{
  type J = Record<string, any>;
  const file = files.find((f) => /^\d{3}_thought_mentions\.sql$/.test(f)) ?? "no NNN_thought_mentions.sql";
  // The file itself first, as [1] applied it: the section runs on its bodies whatever an earlier section left.
  await reapply(file.slice(0, 4));
  const AG = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[147] caller', 'agent')`, [AG]);
  const CALLER = { name: "[147] caller", via: "rest", agent_id: AG };
  // Captured through upsert_thought, as a server captures: its capture event carries what a fold projects.
  const thought = async (content: string) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1, $2::jsonb) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, actor: { name: "[147] capturer" } })])).rows[0].r.id;
  const rtm = async (id: string, source: string, mentions: unknown, actor: unknown = CALLER) =>
    (await db.query<{ r: J }>(`SELECT record_thought_mentions($1::uuid, $2, $3::jsonb, $4::jsonb) AS r`, [id, source, JSON.stringify(mentions), JSON.stringify(actor)])).rows[0].r;
  const rte = async (id: string, key: string, ents: unknown[]) =>
    (await db.query<{ r: J }>(`SELECT record_thought_entities($1::uuid, $2, $3::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [id, key, JSON.stringify(ents)])).rows[0].r;
  const mentionRows = async (id: string) => (await db.query<{ name: string; type: string; role: string | null; key: string; agent: string | null; xmin: string }>(
    `SELECT en.name, en.entity_type AS type, m.mention_role AS role, m.extraction_key AS key, m.canonical_agent_id::text AS agent, m.xmin::text AS xmin
       FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id WHERE m.thought_id = $1::uuid ORDER BY en.name`, [id])).rows;
  const events = async (id: string) => (await db.query<{ action: string; actor_name: string | null; agent: string | null; origin: string | null; diff: J }>(
    `SELECT action, actor_name, canonical_agent_id::text AS agent, origin, diff FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq`, [id])).rows;
  const audits = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit`)).rows[0].n;
  const refusedMsg = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return (e as Error).message; } };
  const ids: string[] = [];
  try {
    // The shape: the column and its CHECK, the action CHECK, seven functions naming 162 (one new, six carried).
    const col = (await db.query<{ t: string; n: string }>(`SELECT data_type AS t, is_nullable AS n FROM information_schema.columns WHERE table_name = 'thought_entities' AND column_name = 'mention_role'`)).rows[0];
    const checks = (await db.query<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid IN ('thought_entities'::regclass, 'thought_audit'::regclass) AND contype = 'c' AND (conname LIKE '%mention_role%' OR pg_get_constraintdef(oid) ~ 'capture') ORDER BY 1`)).rows;
    assert(col?.t === "text" && col.n === "YES" && checks.length === 2 && checks[0].n === "thought_audit_action_check" && /'mentions'/.test(checks[0].d) && /'author'.*'recipient'.*'cc'.*'participant'/.test(checks[1].d),
      `mention_role is a nullable text column held to the four roles, and thought_audit has one action CHECK admitting mentions (${JSON.stringify(checks)})`);
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ~ '162 / SMD-3339' ORDER BY 1`)).rows.map((r) => r.n);
    assert(JSON.stringify(named) === JSON.stringify(["apply_entity_type_gate", "merge_entities", "ob1_audit_redacted_diff", "ob1_thought_events_in_order", "record_thought_entities", "record_thought_mentions", "thought_changes"]),
      `seven functions name 162: one new, six carried (${named.join(", ")})`);

    // The role through record_thought_entities, under a source system's key.
    const t0 = await thought("[147] a ticket naming its people");
    ids.push(t0);
    const r0 = await rte(t0, "source:linear", [{ name: "[147] Ana", type: "person", role: "Author ", confidence: 0.5 }, { name: "[147] Ana", type: "person", role: "cc", confidence: 0.5 },
                                                { name: "[147] Ben", type: "person", role: "participant", confidence: 0.4 }, { name: "[147] Ben", type: "person", confidence: 0.9 }]);
    let rows = await mentionRows(t0);
    assert(r0.ok === true && rows.map((r) => `${r.name}:${r.role}`).join() === "[147] Ana:author,[147] Ben:null",
      `an entity named twice keeps the higher confidence, then the first role (author before cc), a role trimmed and folded (${JSON.stringify(rows.map((r) => [r.name, r.role]))})`);
    const xmin0 = rows.map((r) => r.xmin).join();
    await rte(t0, "source:linear", [{ name: "[147] Ana", type: "person", role: "author", confidence: 0.5 }, { name: "[147] Ben", type: "person", confidence: 0.9 }]);
    assert((await mentionRows(t0)).map((r) => r.xmin).join() === xmin0, "the same set again writes no row");
    const r0b = await rte(t0, "source:linear", [{ name: "[147] Ana", type: "person", role: "recipient", confidence: 0.5 }, { name: "[147] Ben", type: "person", confidence: 0.9 }]);
    rows = await mentionRows(t0);
    assert(r0b.mentions === 1 && rows.find((r) => r.name === "[147] Ana")?.role === "recipient" && rows.find((r) => r.name === "[147] Ben")?.xmin === xmin0.split(",")[1],
      `another role for its own standing row rewrites that row alone, counted as a mention written (${JSON.stringify(r0b)})`);
    const msg0 = await refusedMsg(`SELECT record_thought_entities($1::uuid, 'source:linear', '[{"name":"[147] Cy","type":"person","role":"boss"}]'::jsonb)`, [t0]);
    assert(/an entity's role is one of author, recipient, cc, participant, or null; got boss/.test(msg0) && (await mentionRows(t0)).length === 2,
      `an unknown role is refused before anything is written (${msg0.slice(0, 120)})`);
    await rte(t0, "extract:m@p147", [{ name: "[147] Ana", type: "person", role: "author" }, { name: "[147] Dot", type: "tool" }]);
    rows = await mentionRows(t0);
    assert(rows.find((r) => r.name === "[147] Ana")?.role === "recipient" && rows.find((r) => r.name === "[147] Ana")?.key === "source:linear" && rows.find((r) => r.name === "[147] Dot")?.key === "extract:m@p147",
      `an extraction naming the source's entity leaves its row and its role (${JSON.stringify(rows.map((r) => [r.name, r.key, r.role]))})`);

    // record_thought_mentions: the caller's set, the event under its key.
    const t1 = await thought("[147] Email from Ana to Ben, cc Cy, about Atlas");
    ids.push(t1);
    const SET = [{ name: "[147] Ana", type: "person", role: "author", confidence: 1 }, { name: "[147] Ben", type: "person", role: "recipient", confidence: 1 }, { name: "[147] Cy", type: "person", role: "cc" }];
    const upd = async (id: string) => (await db.query<{ u: string }>(`SELECT updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].u;
    const upd0 = await upd(t1);
    const a1 = await rtm(t1, "gmail-header", SET);
    let evs = (await events(t1)).filter((e) => e.action === "mentions");
    rows = await mentionRows(t1);
    assert(a1.ok === true && a1.added === 3 && a1.removed === 0 && a1.changed === 0 && a1.mentions === 3 && typeof a1.event === "string" && a1.key === "source:api:gmail-header"
        && evs.length === 1 && evs[0].actor_name === "[147] caller" && evs[0].agent === AG && evs[0].origin === "rest"
        && evs[0].diff.key === "source:api:gmail-header" && evs[0].diff.added.map((e: J) => `${e.name}:${e.role}`).join() === "[147] Ana:author,[147] Ben:recipient,[147] Cy:cc" && !("removed" in evs[0].diff) && !("changed" in evs[0].diff)
        && rows.every((r) => r.key === "source:api:gmail-header" && r.agent === AG),
      `the first call adds three under source:api:gmail-header, each row carrying the caller's agent id, and appends one mentions event naming the caller, its door and the three (${JSON.stringify(a1)})`);
    const n1 = await audits(), x1 = rows.map((r) => r.xmin).join();
    const a2 = await rtm(t1, "gmail-header", SET);
    assert(a2.ok === true && a2.added === 0 && a2.removed === 0 && a2.changed === 0 && a2.event === null && (await audits()) === n1 && (await mentionRows(t1)).map((r) => r.xmin).join() === x1,
      `the same set again writes no row and appends no event (${JSON.stringify(a2)})`);
    const a3 = await rtm(t1, "gmail-header", [SET[0], { ...SET[1], role: "cc" }]);
    evs = (await events(t1)).filter((e) => e.action === "mentions");
    const last = evs[evs.length - 1].diff;
    assert(a3.added === 0 && a3.removed === 1 && a3.changed === 1 && a3.mentions === 2 && evs.length === 2 && !("added" in last)
        && last.changed[0].name === "[147] Ben" && last.changed[0].role.before === "recipient" && last.changed[0].role.after === "cc" && last.removed[0].name === "[147] Cy",
      `a re-role and a drop: one event saying which (${JSON.stringify(last)})`);
    const a3c = await rtm(t1, "gmail-header", [{ ...SET[0], confidence: 0.7 }, { ...SET[1], role: "cc" }]);
    const lastc = (await events(t1)).filter((e) => e.action === "mentions").at(-1)!.diff;
    const anaConf = (await db.query<{ c: string }>(`SELECT m.confidence::text AS c FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id WHERE m.thought_id = $1::uuid AND en.name = '[147] Ana'`, [t1])).rows[0]?.c;
    assert(a3c.changed === 1 && a3c.added === 0 && a3c.removed === 0 && anaConf === "0.70" && lastc.changed?.length === 1 && lastc.changed[0].name === "[147] Ana"
        && lastc.changed[0].confidence.before === 1 && lastc.changed[0].confidence.after === 0.7 && lastc.changed[0].role.before === "author" && lastc.changed[0].role.after === "author",
      `another confidence for a stated mention is a change: the row takes it and the event says it, the role unmoved (review pass 1: it was dropped) (${JSON.stringify(lastc)})`);
    assert((await upd(t1)) === upd0, "the thought's row is unmoved by every call: updated_at as captured");
    const a4 = await rtm(t1, "gmail-header", []);
    assert(a4.removed === 2 && a4.mentions === 0 && (await mentionRows(t1)).length === 0, `an empty set clears the source's mentions (${JSON.stringify(a4)})`);
    await rtm(t1, "gmail-header", SET);

    // Other passes beside it: an extraction never replaces it, another source's row stands, the caller takes over an extracted row.
    await rte(t1, "extract:m@p147", [{ name: "[147] Ana", type: "person" }, { name: "[147] Atlas", type: "project" }]);
    rows = await mentionRows(t1);
    assert(rows.find((r) => r.name === "[147] Ana")?.key === "source:api:gmail-header" && rows.find((r) => r.name === "[147] Ana")?.role === "author" && rows.some((r) => r.name === "[147] Atlas" && r.key === "extract:m@p147"),
      "an extraction adds its own mentions and leaves the caller's");
    await rte(t1, "source:linear", [{ name: "[147] Dot", type: "tool" }]);
    const a5 = await rtm(t1, "gmail-header", [...SET, { name: "[147] Atlas", type: "project", role: "participant" }, { name: "[147] Dot", type: "tool" }]);
    rows = await mentionRows(t1);
    assert(a5.added === 1 && a5.held_elsewhere === 1 && rows.find((r) => r.name === "[147] Atlas")?.key === "source:api:gmail-header" && rows.find((r) => r.name === "[147] Dot")?.key === "source:linear",
      `the caller naming an extracted entity takes its row over; another source's row stands, counted held_elsewhere (${JSON.stringify(a5)})`);
    const other = await rtm(t1, "authorship", [{ name: "[147] Ana", type: "person", role: "author" }]);
    assert(other.added === 0 && other.held_elsewhere === 1, `another of the caller's sources on the same entity is held elsewhere too: one row per (thought, entity) (${JSON.stringify(other)})`);

    // The gate: a caller's names are an extraction's, not a source system's.
    const t2 = await thought("[147] a second thought");
    ids.push(t2);
    const g = await rtm(t2, "gmail-header", [{ name: "SMD-147", type: "person" }, { name: "2026", type: "topic" }, { name: "[147] Ana", type: "person", role: "author" }]);
    rows = await mentionRows(t2);
    const sameAna = (await db.query<{ n: number }>(`SELECT count(DISTINCT entity_id)::int AS n FROM thought_entities WHERE thought_id = ANY($1::uuid[]) AND entity_id IN (SELECT id FROM ob1_entities WHERE name = '[147] Ana')`, [[t0, t1, t2]])).rows[0].n;
    assert(g.refused === 1 && g.retyped === 1 && rows.some((r) => r.name === "SMD-147" && r.type === "project") && !rows.some((r) => r.name === "2026") && sameAna === 1,
      `a caller's names go through the gate (a number refused, a ticket id retyped to project) and one name and type resolve to one entity across the source's, the caller's and the extraction's thoughts (${JSON.stringify(g)})`);

    // Refusals: nothing written, no event.
    const n2 = await audits(), rows2 = JSON.stringify(await mentionRows(t1));
    const bad: [J, string, number | undefined][] = [
      [await rtm(t1, "Gmail", SET), "BAD_SOURCE", undefined],
      [await rtm(t1, "api:gmail", SET), "BAD_SOURCE", undefined],
      [await rtm(t1, "x".repeat(64), SET), "BAD_SOURCE", undefined],
      [await rtm(t1, "gmail-header", { a: 1 }), "BAD_MENTIONS", undefined],
      [await rtm(t1, "gmail-header", [SET[0], { name: "X", type: "person", mention_role: "author" }]), "BAD_MENTIONS", 1],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "person", role: "boss" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: " ", type: "person" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "animal" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "person", confidence: "high" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "person", aliases: [1] }]), "BAD_MENTIONS", 0],
      // Review pass 5: no aliases at all — they would fold into the shared entity, recorded in no event.
      [await rtm(t1, "gmail-header", [SET[0], { name: "X", type: "person", aliases: ["Y"] }]), "BAD_MENTIONS", 1],
      [await rtm(t1, "gmail-header", ["X"]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", Array.from({ length: 201 }, (_, i) => ({ name: `P${i}`, type: "person" }))), "BAD_MENTIONS", undefined],
      [await rtm("00000000-0000-4000-8000-000000000147", "gmail-header", SET), "NOT_FOUND", undefined],
    ];
    const wrong = bad.filter(([r, code, index]) => r.ok !== false || r.error !== code || r.index !== index);
    assert(wrong.length === 0 && (await audits()) === n2 && JSON.stringify(await mentionRows(t1)) === rows2,
      `each malformed call is refused by its code, BAD_MENTIONS naming the first faulty mention's place, and none writes a row or an event (${wrong.map(([r]) => JSON.stringify(r)).join("; ") || `${bad.length} refused`})`);
    const scalar = await refusedMsg(`SELECT record_thought_mentions($1::uuid, 'gmail-header', '[]'::jsonb, '"[147] caller"'::jsonb)`, [t1]);
    assert(/p_actor must be a JSON object, got string/.test(scalar), `a scalar actor is refused by name (${scalar.slice(0, 80)})`);
    const fourth = await refusedMsg(`SELECT ob1_append_thought_event($1::uuid, 'mention', NULL, '{}'::jsonb, NULL)`, [t1]);
    assert(/thought_audit_action_check/.test(fourth), `an action outside the four is refused by the CHECK (${fourth.slice(0, 100)})`);

    // thought_changes lists them, filters by them, and names its lists.
    const ch = (await db.query<{ action: string; head: string; changed: string[] | null; present: boolean }>(
      `SELECT action, head, changed, present FROM thought_changes(NULL, NULL, '[147] caller', NULL, ARRAY['mentions'], 201)`)).rows;
    assert(ch.length >= 6 && ch.every((c) => c.action === "mentions" && c.present && /^\[147\] (Email from Ana|a second thought)/.test(c.head))
        && ch.some((c) => JSON.stringify(c.changed) === '["changed","removed"]') && ch.some((c) => JSON.stringify(c.changed) === '["added"]'),
      `thought_changes filters by mentions: each with the thought's current text and the lists it holds (${JSON.stringify(ch.map((c) => c.changed))})`);
    const unfiltered = (await db.query<{ n: number }>(`SELECT count(*) FILTER (WHERE action = 'mentions')::int AS n FROM thought_changes(NULL, NULL, '[147] caller', NULL, NULL, 201)`)).rows[0].n;
    assert(unfiltered === ch.length, `…and lists them unfiltered (${unfiltered})`);
    const tcMsg = await refusedMsg(`SELECT * FROM thought_changes(NULL, NULL, NULL, NULL, ARRAY['mention'])`);
    assert(/unknown action mention; the actions are capture, update, delete and mentions/.test(tcMsg), `a misspelt action is refused, the four named (${tcMsg.slice(0, 100)})`);

    // The fold: the order leaves the events out, and a replay rebuilds the row; 095's body lets them in and the replay raises.
    const order = async () => (await db.query<{ id: string; action: string }>(`SELECT id, action FROM ob1_thought_events_in_order($1::uuid[])`, [[t1]])).rows;
    const whole = (await db.query<{ n: number }>(`SELECT count(*) FILTER (WHERE action = 'mentions')::int AS n FROM ob1_thought_events_in_order(NULL)`)).rows[0].n;
    const ord = await order();
    assert(ord.length >= 1 && ord.every((e) => e.action !== "mentions") && whole === 0, `the fold's order leaves the mentions events out, a list and the whole log alike (${ord.length} events)`);
    const image = async () => JSON.stringify((await db.query(`SELECT id, content, content_fingerprint, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [t1])).rows);
    const replay = async (evs: { id: string }[]) => {
      await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`);
      await db.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [t1]);
      await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`);
      for (const e of evs) await db.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [e.id]);
    };
    const before = await image();
    let replayMsg = "";
    const differing = (a: string, b: string) => { const x = JSON.parse(a)[0] ?? {}, y = JSON.parse(b)[0] ?? {}; return Object.keys({ ...x, ...y }).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).map((k) => `${k}: ${JSON.stringify(y[k])} → ${JSON.stringify(x[k])}`).join("; "); };
    try { await db.exec("BEGIN"); await replay(ord); const after = await image(); replayMsg = after === before ? "same" : `differs: ${differing(after, before)}`; } catch (e) { replayMsg = (e as Error).message; } finally { await db.exec("ROLLBACK"); }
    assert(replayMsg === "same" && (await image()) === before, `a replay of the thought's events in the fold's order rebuilds its row, updated_at included (${replayMsg.slice(0, 400)})`);
    await reapply("095");
    const ord095 = await order();
    let raised = "";
    try { await db.exec("BEGIN"); await replay(ord095); } catch (e) { raised = (e as Error).message; } finally { await db.exec("ROLLBACK"); }
    assert(ord095.some((e) => e.action === "mentions") && /unknown action mentions/.test(raised),
      `mutant: 095's order re-applied lets the mentions events in, and the replay raises on the first (${raised.slice(0, 100)})`);
    await restoreShipped("ob1_thought_events_in_order");
    assert((await order()).every((e) => e.action !== "mentions"), "the restore puts 162's order back");

    // The redaction: a mentions event's names become the marker and its entity ids null, the key, types and roles
    // kept; 139's body leaves the names.
    const sample = { key: "source:api:x", added: [{ entity_id: "e1", type: "person", name: "Ana", role: "author" }], removed: [{ entity_id: "e2", type: "tool", name: "Dot", role: null }],
                     changed: [{ entity_id: "e3", type: "person", name: "Ben", role: { before: "recipient", after: "cc" } }] };
    const redact = async () => (await db.query<{ d: J }>(`SELECT ob1_audit_redacted_diff($1::jsonb, 'mentions') AS d`, [JSON.stringify(sample)])).rows[0].d;
    const red = await redact();
    assert(JSON.stringify(red) === JSON.stringify({ key: "source:api:x", added: [{ name: "[forgotten]", role: "author", type: "person", entity_id: null }],
                                                    changed: [{ name: "[forgotten]", role: { after: "cc", before: "recipient" }, type: "person", entity_id: null }],
                                                    removed: [{ name: "[forgotten]", role: null, type: "tool", entity_id: null }] }),
      `the redaction turns every entity name in added, removed and changed into the marker and nulls its entity id — an entity another thought mentions outlives the forget (review pass 1) — the key, types and roles kept (${JSON.stringify(red)})`);
    await reapply("139");
    const red139 = await redact();
    assert(JSON.stringify(red139).includes('"Ana"'), "mutant: 139's body re-applied leaves the names (its tombstone arm reads no lists)");
    await restoreShipped("ob1_audit_redacted_diff");
    assert(JSON.stringify(await redact()) === JSON.stringify(red), "the restore puts 162's redaction back");
    const fg = await refusedMsg(`SELECT forget_thought($1::uuid, '{"name": "[147] op"}'::jsonb, false)`, [t1]);
    const left = (await events(t1)).filter((e) => e.action === "mentions");
    const leftText = JSON.stringify(left.map((e) => e.diff));
    const anaLives = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_entities WHERE name = '[147] Ana'`)).rows[0].n;
    assert(fg === "" && left.length >= 4 && !leftText.match(/"\[147\] (Ana|Ben|Cy|Atlas)"/) && leftText.includes("[forgotten]") && !/"entity_id":"[0-9a-f-]{36}"/.test(leftText) && anaLives === 1,
      `forgetting the thought redacts its mentions events' names and entity ids in the log, though Ana, mentioned by another thought, outlives it (${fg.slice(0, 120) || `${left.length} events redacted`})`);

    // The carried writer matters: 141's body re-applied reads no role.
    const t3 = await thought("[147] a third thought");
    ids.push(t3);
    await reapply("141");
    const r141 = await rtm(t3, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
    const rows141 = await mentionRows(t3);
    const role141 = rows141.length === 0 ? "no row" : rows141[0].role;
    await restoreShipped("record_thought_entities");
    assert(r141.added === 1 && role141 === null, `mutant: 141's body re-applied writes the mention with no role (${role141})`);
    await rtm(t3, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
    assert((await mentionRows(t3))[0]?.role === "author", "the restore puts 162's writer back: the same set now takes its role, a change of role");

    // The row lock (review pass 2: nothing held it): an identical repeat writes no row, so only the writer's FOR NO KEY
    // UPDATE marks the thought's row.
    let mine: boolean | string = "unread";
    let review: boolean | string = "unread";
    try {
      await db.exec("BEGIN");
      const again = await rtm(t3, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      mine = again.added === 0 && again.changed === 0
        // The lock is taken in a subtransaction (the bounded wait's EXCEPTION block, review pass 5), so the row is marked
        // by its id: at or above this transaction's own, where an earlier transaction's lock is below it.
        ? (await db.query<{ m: boolean }>(`SELECT xmax::text::bigint >= pg_current_xact_id()::xid::text::bigint AS m FROM thoughts WHERE id = $1::uuid`, [t3])).rows[0].m
        : `the repeat wrote: ${JSON.stringify(again)}`;
      // Review pass 3: the supersession lock, which forget_thought and delete_thought take first, held too.
      // This connection's (pid), and so this transaction's.
      review = (await db.query<{ h: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                                                  AND objid::bigint = (hashtext('ob1:supersession-review')::bigint & 4294967295)) AS h`)).rows[0].h;
    } finally { await db.exec("ROLLBACK"); }
    assert(mine === true, `the writer locks the thought's row before it reads the set, as update_thought does: an identical repeat leaves the row marked by an id of its transaction's own, a subtransaction's (${mine})`);
    assert(review === true, `…and holds the supersession advisory lock, so a forget or a delete, which take it first, never runs beside it: a forget locks entities before the thoughts it touches, and deadlocked against a statement holding one of those thoughts (review pass 3) (${review})`);

    // A merge keeps 053's rule (review pass 2): the caller's row on a thought stands over the extraction's, with its role.
    const t4 = await thought("[147] Bobby wrote to Robert");
    ids.push(t4);
    await rte(t4, "extract:m@p147", [{ name: "[147] Robert", type: "person", confidence: 0.6 }]);
    await rtm(t4, "gmail-header", [{ name: "[147] Bobby", type: "person", role: "author" }]);
    const robert = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Robert'`)).rows[0].id;
    const bobby = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Bobby'`)).rows[0].id;
    const lineageBefore = (await db.query<{ k: string }>(`SELECT produced_by AS k FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid ORDER BY 1`, [t4])).rows.map((r) => r.k).join();
    const mg = (await db.query<{ r: J }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [robert, bobby])).rows[0].r;
    const after = await mentionRows(t4);
    const lineageAfter = (await db.query<{ k: string }>(`SELECT produced_by AS k FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid ORDER BY 1`, [t4])).rows.map((r) => r.k).join();
    assert(mg.ok === true && mg.mentions_moved === 1 && after.length === 1 && after[0].name === "[147] Robert" && after[0].key === "source:api:gmail-header" && after[0].role === "author"
        && lineageBefore === "extract:m@p147,source:api:gmail-header" && lineageAfter === "source:api:gmail-header",
      `a merge onto an entity the extraction mentions on the thought keeps the caller's row, its key and role, and the extraction's lineage row goes with its last mention (${JSON.stringify(after)}; ${lineageBefore} → ${lineageAfter})`);

    // A re-gate reaches a caller's names (review pass 2): a caller's mention shields no entity, a source system's does.
    const t5 = await thought("[147] a thought naming a year");
    ids.push(t5);
    await db.query(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('topic', '2031', normalize_entity_name('2031')), ('topic', '2032', normalize_entity_name('2032'))`);
    await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key)
                    SELECT $1::uuid, id, 0.5, CASE name WHEN '2031' THEN 'source:api:gmail-header' ELSE 'source:linear' END FROM ob1_entities WHERE name IN ('2031', '2032') AND entity_type = 'topic'`, [t5]);
    const gated = (await db.query<{ r: J }>(`SELECT apply_entity_type_gate() AS r`)).rows[0].r;
    const left2 = (await db.query<{ n: string }>(`SELECT name AS n FROM ob1_entities WHERE name IN ('2031', '2032') ORDER BY 1`)).rows.map((r) => r.n).join();
    assert(gated.ok === true && gated.refused_entities >= 1 && left2 === "2032",
      `apply_entity_type_gate refuses a name a caller's mention held (2031) and leaves one a source system's holds (2032) (${left2}; ${JSON.stringify(gated)})`);
    await db.query(`DELETE FROM thought_entities WHERE thought_id = $1::uuid`, [t5]);
    await db.exec(`DELETE FROM ob1_entities WHERE name = '2032' AND entity_type = 'topic'`);

    // Any withdrawal re-queues the extraction (review passes 5 to 7): the extraction may have named the entity, and
    // its row is gone with the caller's, taken over or dropped under 053's rule while the caller held the entity.
    // Only the recorded key's succeeded claim; a pending, a failed or a retired key's claim is left.
    const keyWas = (await db.query<{ v: string }>(`SELECT value AS v FROM ob1_config WHERE key = 'entity_extraction_key'`)).rows[0]?.v ?? null;
    await db.query(`INSERT INTO ob1_config (key, value) VALUES ('entity_extraction_key', 'extract:m@p147') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    try {
      const t6 = await thought("[147] Ana's note, extracted");
      ids.push(t6);
      const claimOf = async (key: string) => (await db.query<{ s: string; a: number }>(`SELECT status AS s, attempt_count AS a FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = $2`, [t6, key])).rows[0];
      // 016's trigger pooled the capture under the recorded key already; both claims set succeeded, as an extraction
      // under each key leaves them.
      await db.query(`INSERT INTO thought_work_claims (thought_id, work_type, status, finished_at) VALUES ($1::uuid, 'extract:m@p147', 'succeeded', now()), ($1::uuid, 'extract:old@p1', 'succeeded', now())
                      ON CONFLICT (thought_id, work_type) DO UPDATE SET status = 'succeeded', finished_at = now(), ttl_expires_at = NULL`, [t6]);
      await rte(t6, "extract:m@p147", [{ name: "[147] Ana", type: "person" }]);
      const took = await rtm(t6, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }, { name: "[147] Only Caller", type: "person" }]);
      const tookEv = (await events(t6)).filter((x) => x.action === "mentions").at(-1)!.diff;
      const tookRows = await mentionRows(t6);
      // Withdrawing the mention only the caller held re-queues all the same, the retired key's claim left (review
      // pass 7: nothing kept tells it from one the extraction named).
      const callerOnly = await rtm(t6, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      const afterCallerOnly = await claimOf("extract:m@p147"), oldAfter = await claimOf("extract:old@p1");
      // A claim already pending is not touched again: the second withdrawal re-queues nothing.
      const withdrawn = await rtm(t6, "gmail-header", []);
      const claim = await claimOf("extract:m@p147");
      assert(took.added === 2 && took.took_over === 1 && took.requeued === 0 && tookRows.find((r) => r.name === "[147] Ana")?.key === "source:api:gmail-header"
          && tookEv.added.find((x: J) => x.name === "[147] Ana")?.took_over === "extract:m@p147" && !("took_over" in tookEv.added.find((x: J) => x.name === "[147] Only Caller"))
          && callerOnly.removed === 1 && callerOnly.requeued === 1 && afterCallerOnly?.s === "pending" && oldAfter?.s === "succeeded"
          && withdrawn.removed === 1 && withdrawn.requeued === 0 && claim?.s === "pending" && (await mentionRows(t6)).length === 0,
        `a statement taking the extraction's row over says so (took_over); a withdrawal sends the recorded key's succeeded claim back to the pool, the retired key's left, and one already pending is not touched (${JSON.stringify([took.took_over, callerOnly.requeued, withdrawn.requeued, afterCallerOnly, oldAfter, claim])})`);
      // A failed claim is the operator's to return: a withdrawal leaves it.
      await db.query(`UPDATE thought_work_claims SET status = 'failed', attempt_count = 3, last_error = 'boom', finished_at = now() WHERE thought_id = $1::uuid AND work_type = 'extract:m@p147'`, [t6]);
      await rte(t6, "extract:m@p147", [{ name: "[147] Ana", type: "person" }]);
      await rtm(t6, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      const again = await rtm(t6, "gmail-header", []);
      const failed = await claimOf("extract:m@p147");
      assert(again.removed === 1 && again.requeued === 0 && failed?.s === "failed" && failed.a === 3,
        `a withdrawal leaves a failed claim failed, its attempts counted (${JSON.stringify([again.requeued, failed])})`);
      // Review pass 7: the caller first, the extraction after — its Ana dropped under 053's rule — then the withdrawal:
      // the extraction ran while the caller held Ana, so it may have named her, and goes back to the pool.
      const t8 = await thought("[147] Ana wrote first, extracted after");
      ids.push(t8);
      await rtm(t8, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      await rte(t8, "extract:m@p147", [{ name: "[147] Ana", type: "person" }, { name: "[147] Launch", type: "project" }]);
      await db.query(`INSERT INTO thought_work_claims (thought_id, work_type, status, finished_at) VALUES ($1::uuid, 'extract:m@p147', 'succeeded', clock_timestamp())
                      ON CONFLICT (thought_id, work_type) DO UPDATE SET status = 'succeeded', finished_at = clock_timestamp(), ttl_expires_at = NULL`, [t8]);
      const late = await rtm(t8, "gmail-header", []);
      const lateClaim = (await db.query<{ s: string }>(`SELECT status AS s FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = 'extract:m@p147'`, [t8])).rows[0];
      assert(late.removed === 1 && late.requeued === 1 && lateClaim?.s === "pending",
        `a withdrawal after an extraction that ran while the caller held the entity re-queues it, whichever wrote first (review pass 7) (${JSON.stringify([late.requeued, lateClaim])})`);
    } finally {
      if (keyWas === null) await db.exec(`DELETE FROM ob1_config WHERE key = 'entity_extraction_key'`);
      else await db.query(`UPDATE ob1_config SET value = $1 WHERE key = 'entity_extraction_key'`, [keyWas]);
    }

    // A merge takes a key's lineage row with its last row on the thought, whatever the key (review pass 7).
    const t9 = await thought("[147] Bob and Robert, two sources");
    ids.push(t9);
    await rtm(t9, "gmail-header", [{ name: "[147] Bob Builder", type: "person" }]);
    await rtm(t9, "cal", [{ name: "[147] Robert Builder", type: "person" }]);
    const keysOn = async () => (await db.query<{ k: string }>(`SELECT produced_by AS k FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid ORDER BY 1`, [t9])).rows.map((r) => r.k).join();
    const lineageWas = await keysOn();
    const robertId = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Robert Builder'`)).rows[0].id;
    const bobId = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Bob Builder'`)).rows[0].id;
    await db.query(`SELECT merge_entities($1::uuid, $2::uuid)`, [robertId, bobId]);
    const lineageNow = await keysOn();
    assert(lineageWas === "source:api:cal,source:api:gmail-header" && lineageNow === "source:api:cal" && (await mentionRows(t9)).map((r) => r.key).join() === "source:api:cal",
      `a merge dropping a source's last row on a thought takes that key's lineage row with it (${lineageWas} → ${lineageNow})`);

    // A caller's pass adds no alias to a shared entity, its spelling included (review pass 6).
    const aliasesOf = async (name: string) => (await db.query<{ a: string[] }>(`SELECT aliases AS a FROM ob1_entities WHERE name = $1`, [name])).rows[0]?.a ?? null;
    const t7 = await thought("[147] a thought naming Ana in another case");
    ids.push(t7);
    const aliasBefore = JSON.stringify(await aliasesOf("[147] Ana"));
    const spelt = await rtm(t7, "gmail-header", [{ name: "[147] ANA", type: "person", role: "author" }]);
    assert(spelt.added === 1 && JSON.stringify(await aliasesOf("[147] Ana")) === aliasBefore && (await mentionRows(t7))[0]?.name === "[147] Ana",
      `a caller's other spelling resolves to the entity and adds no alias to it (${aliasBefore} → ${JSON.stringify(await aliasesOf("[147] Ana"))})`);

    // The lists the operation's schema reads (SMD-3339 PR 2; server-portable/mentions.ts): its types are 016's and the
    // extractor's, its roles the column's CHECK, in order. test-rest-sql [35] holds the schema itself to 162, case by case.
    const roleCheck = (await db.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'thought_entities_mention_role_check'`)).rows[0]?.d ?? "";
    assert(JSON.stringify(MENTION_TYPES) === JSON.stringify(ENTITY_TYPES) && JSON.stringify([...roleCheck.matchAll(/'([a-z]+)'/g)].map((m) => m[1])) === JSON.stringify(MENTION_ROLES),
      `mentions.ts's types are entities.ts's, its roles the column's CHECK's in order (its bounds are held to 162 in test-rest-sql [35]) (${JSON.stringify(MENTION_TYPES)} | ${roleCheck})`);

    // A re-apply is a no-op: one action CHECK, one writer of each name, t3's rows and the log's length as they were.
    const state = async () => JSON.stringify([(await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'thought_audit'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ 'capture'`)).rows,
      await functionsNamed("record_thought_mentions"), await functionsNamed("record_thought_entities"), await mentionRows(t3), await audits()]);
    const kept = await state();
    await reapply(file.slice(0, 4));
    assert((await state()) === kept, `a re-apply is a no-op: one action CHECK, one writer of each name, the third thought's rows and the log's length as they were (${kept.slice(0, 120)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await restoreShipped("record_thought_entities", "ob1_thought_events_in_order", "ob1_audit_redacted_diff", "thought_changes").catch(() => {});
    await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`).catch(() => {});
    await db.query(`DELETE FROM thoughts WHERE id = ANY($1::uuid[])`, [ids]).catch(() => {});
    await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`).catch(() => {});
    await db.exec(`DELETE FROM ob1_entities e WHERE (e.name LIKE '[147]%' OR e.name = 'SMD-147') AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.entity_id = e.id)`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[147]%'`).catch(() => {});
  }
}

console.log("\n[148] Migration 163: the settled parts' listing — list_settled_parts lists the parts in one status (NULL: every status), oldest judged first and ties by id, each as its row holds it with who decided it, both thoughts as they are now with their first 200 characters and whether the text goes on beyond them, whether each text has moved, its trust and the thought that supersedes it now, its newest successor, and the whole-thought proposal on its pair, one the pass itself settled marked as the pass's with the settle's note; each quote shown in its thought's text with the context asked for either side and whether the text goes on beyond it, at the text's edges and at its first place as whole words (ob1_quote_place, held to the pass's own rule), read as the part's identity reads a statement where the text holds it in other capitals or spacing; a text that has not moved since the part was judged is not judged again (ob1_part_quote_place), and one that has moved is said to have lost a quote it no longer holds as whole words, a letter or a digit standing beside one of its ends (one that goes on past a punctuation mark is still held: SMD-4638); the statement read in the holder's text and the showing words in the other's; one pass's by its key; a keyset cursor of two values with page_key and remaining, a partial one refused by name; the page capped at 200 and the context at 500; the index on (status, judged_at, id); a re-apply a no-op (SMD-4446)");
{
  const file = files.find((f) => f.endsWith("_parts_listing.sql")) ?? "no _parts_listing.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const SIG = "list_settled_parts(text, int, text, timestamptz, uuid, int)";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  // settle_stale_part's file comes with the parts' own (CARRIES): it amends three of the catalog comments that file
  // writes, and restored without it they stood as that file left them to the suite's end (review pass 5, which
  // named the function here; review pass 6 put the rule in the helper, for every restore that reaches the file).
  const restored148 = await restoreShipped("list_settled_parts", "record_settled_part", "review_settled_part", "record_supersession_proposal", "update_thought");
  // What 154 adds to the comments 151 writes, read as the restore leaves them: the files it ran are printed only.
  const comments148 = await one<{ t: string | null; s: string | null }>(`SELECT obj_description('settled_parts'::regclass, 'pg_class') AS t,
    col_description('settled_parts'::regclass, (SELECT attnum::int FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attname = 'status')) AS s`);
  // Two of this section's thoughts begin with white space (the row that reads a page's own fingerprint): the
  // cleanup reads past it. Left standing, their part's lineage row fails the next section's restore of an older
  // file, whose CHECK on a lineage row's kind names no part.
  const MINE = `btrim(content, E' \n\t') LIKE '[148]%'`;
  await db.exec(`DELETE FROM thoughts WHERE ${MINE}`);
  await db.exec(`SELECT set_agent_kind('[148] op', 'operator'); INSERT INTO ob1_agents (label) VALUES ('[148] late') ON CONFLICT DO NOTHING`);

  try {
    // The shape: one function, STABLE and SECURITY INVOKER, its columns in order, its comment, its four sentinels,
    // and the index; and the two helpers it asks, beside it.
    const meta = await one<{ d: boolean; v: string; cols: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v,
        array_to_string(array(SELECT n FROM unnest(p.proargnames, p.proargmodes) AS u(n, m) WHERE m = 't'), ',') AS cols FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    const COLS = "id,status,holder,statement,shown_by,word,word_group,reason,judge_key,judged_at,reviewed_at,review_note,reviewed_by,reviewed_by_agent,reviewed_by_kind,reviewed_by_kind_now,"
      + "older_id,older_created_at,older_head,older_head_more,older_edited,older_trust,older_superseded_by,newer_id,newer_created_at,newer_head,newer_head_more,newer_edited,newer_trust,newer_superseded_by,"
      + "statement_in_text,statement_before,statement_after,statement_more_before,statement_more_after,shown_by_in_text,shown_by_before,shown_by_after,shown_by_more_before,shown_by_more_after,"
      + "whole_id,whole_status,whole_verdict,whole_superseding_id,whole_by_pass,whole_note,page_key,remaining";
    // The helper the listing asks where a text says a quote: one function, this file's, IMMUTABLE and PARALLEL SAFE, in plpgsql.
    const PLACE_SIG = "ob1_quote_place(text, text)";
    const place = await one<{ d: boolean; v: string; par: string; lang: string; src: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v, p.proparallel AS par, l.lanname AS lang, p.prosrc AS src
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::regprocedure`, [PLACE_SIG]);
    const placeComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [PLACE_SIG])).c ?? "";
    // …and the one a part's reader asks (review pass 3): a text the part was judged at is not judged again.
    const PART_PLACE_SIG = "ob1_part_quote_place(text, text, boolean)";
    const partPlace = await one<{ d: boolean; v: string; par: string; lang: string; src: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v, p.proparallel AS par, l.lanname AS lang, p.prosrc AS src
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::regprocedure`, [PART_PLACE_SIG]);
    const partPlaceComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [PART_PLACE_SIG])).c ?? "";
    const index = (await one<{ d: string | null }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'settled_parts_listing_idx'`))?.d ?? "";
    assert((await functionsNamed("list_settled_parts")) === 1 && meta.d === false && meta.v === "s" && meta.cols === COLS
        && new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(comment) && /ob1:parts-listing/.test(body) && /ob1:a-quote-is-read-as-the-identity-reads-it/.test(body)
        && /ob1:a-page-reads-each-thought-once/.test(body) && /ob1:each-place-is-asked-once/.test(body)
        // What no row of results can show, read from the source: the fold is made in the list of the subquery that
        // selects the page's thoughts, kept whole, so it is not repeated at each of its readers and no thought outside
        // the page is folded. (That the places are asked once a row, and that the page keeps its order, were read
        // from the source too until review pass 2: rows below hold both by behaviour.)
        && /lower\(regexp_replace\(t\.content, '\\s\+', ' ', 'g'\)\) AS folded,[^;]*?\n\s+OFFSET 0\) y\n/.test(body)
        // The pass's settle marker is one string here too, as in rebuild_derived and the settle ([61]).
        && body.split(`review_note LIKE '${PASS_SETTLED_PREFIX}%'`).length === 2
        && (await functionsNamed("ob1_quote_place")) === 1 && place.d === false && place.v === "i" && place.par === "s" && place.lang === "plpgsql"
        && /ob1:a-quote-stands-as-whole-words/.test(place.src) && /ob1:an-end-the-pass-took-in-is-not-asked/.test(place.src) && new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(placeComment)
        && (await functionsNamed("ob1_part_quote_place")) === 1 && partPlace.d === false && partPlace.v === "i" && partPlace.par === "s" && partPlace.lang === "plpgsql"
        && /ob1:a-text-the-part-was-judged-at-is-not-judged-again/.test(partPlace.src) && new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(partPlaceComment)
        && /ON (public\.)?settled_parts USING btree \(status, judged_at, id\)$/.test(index),
      `one list_settled_parts, STABLE and SECURITY INVOKER, its ${COLS.split(",").length} columns in order, its comment naming ${NUM}, the four sentinels and the pass's settle marker once, the fold in a subquery kept whole, the index on (status, judged_at, id); one ob1_quote_place, IMMUTABLE, PARALLEL SAFE and SECURITY INVOKER in plpgsql, with its two sentinels and its comment, and one ob1_part_quote_place beside it, declared alike, with its sentinel and its comment (${meta.d}/${meta.v}; ${place.d}/${place.v}/${place.par}/${place.lang}; ${index.slice(-60)})`);

    type Row = {
      id: string; status: string; holder: string; statement: string; shown_by: string; word: string; word_group: string; reason: string; judge_key: string; review_note: string | null;
      judged_at: Date | string; reviewed_at: Date | string | null; older_head_more: boolean; newer_head_more: boolean;
      reviewed_by: string | null; reviewed_by_agent: boolean; reviewed_by_kind: string | null; reviewed_by_kind_now: string | null;
      older_id: string; older_created_at: Date | string; older_head: string; older_edited: boolean; older_trust: string | null; older_superseded_by: string | null;
      newer_id: string; newer_created_at: Date | string; newer_head: string; newer_edited: boolean; newer_trust: string | null; newer_superseded_by: string | null;
      statement_in_text: boolean; statement_before: string | null; statement_after: string | null; statement_more_before: boolean | null; statement_more_after: boolean | null;
      shown_by_in_text: boolean; shown_by_before: string | null; shown_by_after: string | null; shown_by_more_before: boolean | null; shown_by_more_after: boolean | null;
      whole_id: string | null; whole_status: string | null; whole_verdict: string | null; whole_superseding_id: string | null; whole_by_pass: boolean | null; whole_note: string | null; page_key: string; remaining: string | number;
    };
    const JUDGE = "consolidate:stub+writer@p4d6", OTHER = "consolidate:other+writer@p4d6", PAGED = "consolidate:paged+writer@p4d6";
    const list = (status: string | null, limit: number | null, key: string | null, o: { after?: (string | null)[]; context?: number | null } = {}) =>
      q<Row>(`SELECT * FROM list_settled_parts($1::text, $2::int, $3::text, $4::timestamptz, $5::uuid, $6::int)`,
        [status, limit, key, o.after?.[0] ?? null, o.after?.[1] ?? null, o.context === undefined ? 12 : o.context]);
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer" });
    type T = { id: string };
    const cap = async (content: string, at: number, trust?: string) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp", ...(trust ? { trust } : {}) }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r.id;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    const PART = (n: number) => `record_settled_part($1::uuid, $2::uuid, $${n}, $${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $1::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $2::uuid)), '${RECIPE}'::jsonb)`;
    type Rec = { action?: string; id?: string };
    const made = (r: Rec) => { if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`); return r.id; };
    // One part, a statement of its own.
    const part = async (o: string, n: string, holder: string, statement: string, shown: string, word: string, reason: string, key = JUDGE) =>
      made((await one<{ r: Rec }>(`SELECT ${PART(3)} AS r`, [o, n, holder, statement, shown, word, reason, key])).r);

    const O1 = await cap("[148] The exporter ships on Friday. The count stands at 40. The review is open. Once more: The count stands at 40.", 90);
    const N1 = await cap("[148] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday", 91);
    const O2 = await cap("[148] rota: Ana covers Monday; the pager is with Ben", 92);
    const N2 = await cap("[148] rota changed: Cy covers Monday; the pager went to Dee", 93);
    const pA = await part(O1, N1, "older", "The exporter ships on Friday", "the exporter shipped on Thursday", "implements", "[148] reason A");
    const pB = await part(O1, N1, "older", "The count stands at 40", "the count is 52 now", "updates", "[148] reason B");
    const pC = await part(O1, N1, "newer", "the review closed on Monday", "The review is open", "corrects", "[148] reason C");
    const pD = await part(O2, N2, "older", "Ana covers Monday", "Cy covers Monday", "revises", "[148] reason D");
    const pE = await part(O2, N2, "older", "the pager is with Ben", "the pager went to Dee", "withdraws", "[148] reason E", OTHER);
    const byId = (rows: Row[]) => new Map(rows.map((r) => [r.id, r]));

    // Each part as its row holds it, and both thoughts as they are: the default lists the pending ones.
    const first = byId(await list("pending", 50, JUDGE));
    const a = first.get(pA)!, b = first.get(pB)!, c = first.get(pC)!, d = first.get(pD)!;
    assert(first.size === 4 && !first.has(pE) && a.status === "pending" && a.holder === "older" && a.statement === "The exporter ships on Friday" && a.shown_by === "the exporter shipped on Thursday"
        && a.word === "implements" && a.word_group === "done_or_settled" && c.word_group === "no_longer_holds" && a.reason === "[148] reason A" && a.judge_key === JUDGE
        && a.reviewed_by === null && a.reviewed_by_agent === false && a.reviewed_by_kind === null && a.reviewed_by_kind_now === null
        && a.older_id === O1 && a.newer_id === N1 && d.older_id === O2 && d.newer_id === N2 && a.older_head === "[148] The exporter ships on Friday. The count stands at 40. The review is open. Once more: The count stands at 40."
        && a.newer_head.startsWith("[148] the exporter shipped on Thursday") && !a.older_edited && !a.newer_edited && a.whole_id === null && a.whole_status === null,
      `the pending parts of one pass, each as its row holds it: the holder, both quotes, the word and its group, the reason and the key, no reviewer, and both thoughts with their heads, neither moved, no whole-thought proposal (${first.size} listed)`);

    // A quote in its text: the context asked for either side, at the text's edges, and the first place of a statement
    // the text says twice. The statement is read in the holder's text and the showing words in the other's.
    assert(a.statement_in_text && a.statement_before === "[148] " && a.statement_after === ". The count "
        && a.shown_by_in_text && a.shown_by_before === "[148] " && a.shown_by_after === "; the count "
        && b.statement_before === " on Friday. " && b.statement_after === ". The review"
        && c.holder === "newer" && c.statement_in_text && c.statement_before === " is 52 now; " && c.statement_after === ""
        && c.shown_by_in_text && c.shown_by_before === "ands at 40. " && c.shown_by_after === ". Once more:"
        // Whether the text goes on beyond each context: not before one that starts the text, nor after one that ends it.
        && a.statement_more_before === false && a.statement_more_after === true && c.statement_more_before === true && c.statement_more_after === false && c.shown_by_more_before === true && c.shown_by_more_after === true,
      `each quote in its thought's text with twelve characters either side, and whether the text goes on beyond them: at the text's start, at its end (an empty context), a statement said twice at its first place, and a newer holder's statement read in the newer text with its showing words in the older (${JSON.stringify([a.statement_before, a.statement_after, b.statement_before, c.statement_before, c.statement_after, c.shown_by_before, a.statement_more_before, a.statement_more_after, c.statement_more_after])})`);

    // The context's bounds: 120 for NULL, none at zero or below, 500 at most.
    const LONG_O = await cap(`[148] ${"x".repeat(700)} the long statement stands here ${"y".repeat(700)}`, 94);
    const LONG_N_TEXT = `[148] the long statement was withdrawn ${"z".repeat(300)}`;
    const LONG_N = await cap(LONG_N_TEXT, 95);
    const pL = await part(LONG_O, LONG_N, "older", "the long statement stands here", "the long statement was withdrawn", "withdraws", "[148] reason L");
    const ctx = async (context: number | null) => { const r = byId(await list("pending", 50, JUDGE, { context })).get(pL)!; return `${r.statement_before?.length}/${r.statement_after?.length}`; };
    assert((await ctx(null)) === "120/120" && (await ctx(0)) === "0/0" && (await ctx(-5)) === "0/0" && (await ctx(7)) === "7/7" && (await ctx(500)) === "500/500" && (await ctx(5000)) === "500/500",
      `the context is 120 characters either side for NULL, none at zero or below, as many as asked up to 500, and 500 past that (${await ctx(null)}, ${await ctx(0)}, ${await ctx(7)}, ${await ctx(5000)})`);
    // A thought's head is its first 200 characters, each side's own.
    const longRow = byId(await list("pending", 50, JUDGE)).get(pL)!;
    assert(longRow.older_head === `[148] ${"x".repeat(194)}` && longRow.newer_head === LONG_N_TEXT.slice(0, 200) && longRow.older_head.length === 200 && longRow.newer_head.length === 200
        // …and whether the text goes on beyond it is said beside it (review pass 4): both of these do, and neither thought of the first pair.
        && longRow.older_head_more === true && longRow.newer_head_more === true && a.older_head_more === false && a.newer_head_more === false,
      `each thought's head is its own first 200 characters, with whether its text goes on beyond them (${longRow.older_head.length}, ${longRow.newer_head.length}; ${longRow.older_head_more}/${longRow.newer_head_more}, ${a.older_head_more}/${a.newer_head_more})`);

    // A text edited in capitals and spacing alone still holds the statement as the part's identity reads it: not
    // edited by its fingerprint, in the text, and no context, the row's own characters being no longer there.
    await edit(O2, "[148] rota:  ANA   covers monday; the pager is with Ben");
    const folded = byId(await list("pending", 50, JUDGE)).get(pD)!;
    assert(!folded.older_edited && folded.statement_in_text && folded.statement_before === null && folded.statement_after === null && folded.statement_more_before === null && folded.statement_more_after === null
        && folded.shown_by_in_text && folded.shown_by_before === "ta changed: ",
      `a text edited in capitals and spacing alone: not edited by its fingerprint, the statement still in the text as the identity reads it, with no context and no word of more text; the other quote as before (${folded.older_edited}, ${folded.statement_in_text}, ${folded.statement_before}, ${folded.statement_more_before})`);
    // An edit that takes the showing words out of the newer text: that side reads edited and its quote gone, and
    // the statement's side is as it was.
    await edit(N1, "[148] the exporter shipped on Thursday; the count was corrected; the review closed on Monday");
    const moved = byId(await list("pending", 50, JUDGE));
    assert(moved.get(pB)!.newer_edited && !moved.get(pB)!.older_edited && !moved.get(pB)!.shown_by_in_text && moved.get(pB)!.shown_by_before === null && moved.get(pB)!.statement_in_text && moved.get(pB)!.statement_before === " on Friday. "
        && moved.get(pA)!.newer_edited && moved.get(pA)!.shown_by_in_text && moved.get(pA)!.shown_by_before === "[148] ",
      `an edit that takes one quote out of the newer text: every part of the pair reads that side edited, the quote that left is said gone with no context, and one still there is shown (${moved.get(pB)!.shown_by_in_text}, ${moved.get(pA)!.shown_by_in_text})`);

    // The statuses: a decision leaves the pending listing and joins its own, with who decided it; NULL lists every
    // status; a word that is no status lists nothing. The reviewer's kind is the one recorded at the decision, and
    // the registry's now beside it for a key classified after it decided.
    const agent = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
    const decide = async (id: string, decision: string, label: string, note: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT review_settled_part($1::uuid, $2, $3, $4::jsonb, true) AS r`, [id, decision, note, JSON.stringify({ name: label, agent_id: await agent(label) })])).r;
    await decide(pA, "reject", "[148] op", "[148] not settled");
    await decide(pC, "accept", "[148] late", "[148] agreed");
    await db.exec(`SELECT set_agent_kind('[148] late', 'agent')`);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const rejected = await list("rejected", 50, JUDGE), accepted = await list("accepted", 50, JUDGE), pending = await list("pending", 50, JUDGE), every = await list(null, 50, JUDGE);
    assert(rejected.length === 1 && rejected[0].id === pA && rejected[0].reviewed_by === "[148] op" && rejected[0].reviewed_by_agent === true && rejected[0].reviewed_by_kind === "operator" && rejected[0].review_note === "[148] not settled"
        && accepted.length === 1 && accepted[0].id === pC && accepted[0].reviewed_by === "[148] late" && accepted[0].reviewed_by_agent === true && accepted[0].reviewed_by_kind === null && accepted[0].reviewed_by_kind_now === "agent"
        && pending.map((r) => r.id).sort().join() === [pB, pD, pL].sort().join() && every.length === 5 && (await list("nonsense", 50, JUDGE)).length === 0,
      `a rejected part is listed under rejected with its reviewer, kind and note, an accepted one with the registry's kind now where its key was classified after it decided; pending lists the rest, NULL all five, and a word that is no status none (${rejected.length}/${accepted.length}/${pending.length}/${every.length})`);
    // Review pass 4. When a part was decided is its own column's: the row's own time on a decided part, and none
    // on an undecided one. No suite read the value through the function, whose columns come by position, and the
    // judged time given twice passed them all: an undecided part then carried a time, and a decided one the day
    // it was judged. Each time is compared where it is stored.
    const timed = await q<{ status: string; decided: boolean | null; judged: boolean }>(`SELECT l.status, l.reviewed_at = s.reviewed_at AS decided, l.judged_at = s.judged_at AS judged
        FROM list_settled_parts(NULL::text, 50, $1::text, NULL::timestamptz, NULL::uuid, 12) l JOIN settled_parts s ON s.id = l.id`, [JUDGE]);
    assert(timed.length === 5 && timed.every((r) => r.judged === true && r.decided === (r.status === "pending" ? null : true)) && timed.filter((r) => r.decided === true).length === 2
        && pending.every((r) => r.reviewed_at === null) && rejected[0].reviewed_at !== null && accepted[0].reviewed_at !== null,
      `when a part was decided is the row's own time, read through the listing: on the two decided parts, and none on the three undecided (${timed.map((r) => `${r.status} ${r.decided}`).sort().join(", ")})`);

    // One pass's parts by its key exactly; NULL lists every pass.
    const others = await list("pending", 50, OTHER);
    const both = (await list("pending", 200, null)).filter((r) => r.reason.startsWith("[148]"));
    assert(others.length === 1 && others[0].id === pE && both.length === 4 && (await list("pending", 50, "consolidate:stub")).length === 0,
      `the judge key selects one pass's parts exactly, a prefix of a key none, and NULL every pass (${others.length}, ${both.length})`);

    // The whole-thought proposal on a part's pair: none, then pending with its verdict, then accepted with the
    // thought that stands.
    const whole = String((await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.8, '[148] whole', 0.9, $3::text) AS id`, [O2, N2, JUDGE])).id);
    // Two proposals that each share one thought with the first pair and are not its own: a part names neither.
    for (const [o, n] of [[O1, N2], [O2, N1]]) await db.query(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.7, '[148] another pair', 0.9, $3::text)`, [o, n, JUDGE]);
    const besideRows = await list("pending", 50, JUDGE);
    const beside = byId(besideRows);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'accept', NULL, NULL, NULL, true)`, [whole]);
    const besideAccepted = byId(await list("pending", 50, JUDGE));
    assert(beside.get(pD)!.whole_id === whole && beside.get(pD)!.whole_status === "pending" && beside.get(pD)!.whole_verdict === "newer_supersedes_older" && beside.get(pD)!.whole_superseding_id === null
        && beside.get(pB)!.whole_id === null && besideRows.length === 3 && besideAccepted.get(pD)!.whole_status === "accepted" && besideAccepted.get(pD)!.whole_superseding_id === N2
        // No reviewer's decision is the pass's settle, and a pair with no proposal says neither.
        && beside.get(pD)!.whole_by_pass === false && besideAccepted.get(pD)!.whole_by_pass === false && beside.get(pB)!.whole_by_pass === null
        // The accept made the newer thought supersede the older: the older side names it, and nothing supersedes the newer.
        && beside.get(pD)!.older_superseded_by === null && besideAccepted.get(pD)!.older_superseded_by === N2 && besideAccepted.get(pD)!.newer_superseded_by === null,
      `a part names the whole-thought proposal on its own pair, pending with its verdict and then accepted with the thought that stands, which its older side then names as what supersedes it; a proposal on a pair that shares only one of its thoughts is not its own, and lists no part twice (${beside.get(pD)!.whole_status} → ${besideAccepted.get(pD)!.whole_status}; ${besideRows.length} listed; ${besideAccepted.get(pD)!.older_superseded_by === N2})`);

    // The order and the cursor: 207 rows of one pass, written by hand with their times, three times shared by many
    // rows so ties fall inside pages and across their edges. Each row once, oldest first and ties by id, as this
    // row's own sort of the times and ids gives them; remaining counts from each page's first row on.
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at)
                    SELECT $1::uuid, $2::uuid, 'older', '[148] paged statement ' || g, '[148] shown ' || g, 'updates', '[148] paged', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00.123456+00' + make_interval(secs => (g % 3))
                      FROM generate_series(1, 207) g`, [O1, N1, PAGED]);
    const stored = await q<{ id: string; us: string }>(`SELECT id::text AS id, (extract(epoch FROM judged_at) * 1000000)::bigint::text AS us FROM settled_parts WHERE judge_key = $1`, [PAGED]);
    const order = stored.sort((x, y) => (BigInt(x.us) < BigInt(y.us) ? -1 : BigInt(x.us) > BigInt(y.us) ? 1 : x.id < y.id ? -1 : 1)).map((r) => r.id);
    const walk = async (limit: number, status: string | null = "pending") => {
      const seen: string[] = [], remainings: number[] = [];
      let after: string[] | undefined;
      for (let n = 0; n < 100; n++) {
        const rows = await list(status, limit, PAGED, { after });
        seen.push(...rows.map((r) => r.id));
        remainings.push(rows.length ? Number(rows[0].remaining) : 0);
        if (!rows.length || Number(rows[0].remaining) <= rows.length) break;
        after = JSON.parse(rows[rows.length - 1].page_key) as string[];
      }
      return { seen, remainings };
    };
    const w200 = await walk(1000), w7 = await walk(7);
    assert(order.length === 207 && new Set(stored.map((r) => r.us)).size === 3 && w200.seen.join() === order.join() && w200.remainings.join() === "207,7",
      `a page is 200 rows at most, whatever is asked: every row once, oldest judged first and ties by id, in two pages, remaining 207 then 7 (${w200.remainings.join()})`);
    assert(w7.seen.join() === order.join() && new Set(w7.seen).size === 207 && w7.remainings[0] === 207 && w7.remainings.at(-1)! <= 7,
      `pages of 7: every row once, in order, across ${w7.remainings.length} pages whose edges fall inside ties on judged_at`);
    // Review pass 2. The page's own ORDER BY, held by behaviour. With nested loops off the join gives the page's rows
    // in another order, and both walks still give every row once in the listing's order. (A row read the ORDER BY
    // from the function's source, on the ground that no plan this suite can make reorders the page. This setting
    // makes one: with the ORDER BY taken out, both walks fail here and pass above.)
    let o200: Awaited<ReturnType<typeof walk>> | null = null, o7: Awaited<ReturnType<typeof walk>> | null = null;
    await db.exec(`SET enable_nestloop = off`);
    try { o200 = await walk(1000); o7 = await walk(7); } catch { /* the row fails */ } finally { await db.exec(`RESET enable_nestloop`); }
    assert(o200 !== null && o7 !== null && o200.seen.join() === order.join() && o200.remainings.join() === "207,7" && o7.seen.join() === order.join(),
      `the page's rows come in the listing's order under a plan that joins them in another: both walks again with nested loops off (${o200?.remainings.join() ?? "threw"})`);
    // Review pass 4. The page is chosen by time and then id, whatever the plan reads it from. Every walk above lists
    // one status, which the index hands over already tied by id, so the page's own tie by id was held by nothing:
    // without it a walk of every status, which no index orders, skipped the rows a tie placed before its cursor.
    const all200 = await walk(1000, null), all7 = await walk(7, null);
    assert(all200.seen.join() === order.join() && all200.remainings.join() === "207,7" && all7.seen.join() === order.join() && new Set(all7.seen).size === 207,
      `a walk of every status gives each row once, oldest judged first and ties by id, in pages of 200 and of 7 (${all200.seen.length} and ${new Set(all7.seen).size} of 207; ${all200.remainings.join()})`);
    // …and what a call that names neither gets: the pending parts, 20 a page, with 120 characters either side.
    const byDefault = await q<{ status: string; remaining: string | number }>(`SELECT status, remaining FROM list_settled_parts()`);
    const pendingInAll = (await one<{ c: number }>(`SELECT count(*)::int AS c FROM settled_parts WHERE status = 'pending'`)).c;
    const [ctxDefault] = await q<{ b: number; a: number }>(`SELECT char_length(statement_before) AS b, char_length(statement_after) AS a FROM list_settled_parts('pending', 50, $1::text) WHERE id = $2::uuid`, [JUDGE, pL]);
    assert(byDefault.length === 20 && byDefault.every((r) => r.status === "pending") && Number(byDefault[0]?.remaining) === pendingInAll && pendingInAll > 207 && ctxDefault?.b === 120 && ctxDefault.a === 120,
      `a call that names neither a status, a size nor a context lists the pending parts and counts no other, 20 of them, with 120 characters either side of a quote (${byDefault.length} of ${byDefault[0]?.remaining}, ${pendingInAll} pending; ${ctxDefault?.b}/${ctxDefault?.a})`);
    // …and each quote's place is asked once a row. The helper is replaced by a copy that counts its calls and gives
    // the shipped helper's answer, declared as the shipped one is so the planner treats it alike. A page of rows
    // whose quotes their texts do not hold asks twice a row for the places and twice for the fold's arm, and no
    // more. (A row read the subquery's OFFSET 0 from the source: with it taken out the places are asked again at
    // each of their readers.)
    let calls = -1, counted = 0;
    await db.exec(`CREATE SEQUENCE calls_148; ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_shipped;
      CREATE FUNCTION ob1_quote_place(p_text text, p_quote text) RETURNS int LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $f$ BEGIN PERFORM nextval('calls_148'); RETURN ob1_quote_place_shipped(p_text, p_quote); END $f$`);
    try {
      counted = (await list("pending", 20, PAGED)).length;
      calls = Number((await one<{ n: string }>(`SELECT last_value::text AS n FROM calls_148`)).n);
    } catch { /* the row fails */ } finally {
      await db.exec(`DROP FUNCTION ob1_quote_place(text, text); ALTER FUNCTION ob1_quote_place_shipped(text, text) RENAME TO ob1_quote_place; DROP SEQUENCE calls_148`);
    }
    // Review pass 7. "The shipped helper is back" asked only that one function has the name, which the counting copy
    // has too: with the restore taken out of the finally the row passed, the copy under the name, the shipped body
    // beside it under another and the sequence standing. The row asks what it says: the name holds the shipped body,
    // by its sentinel, and neither leaving stands.
    const back = await one<{ shipped: boolean | null; copy: boolean; seq: boolean }>(`SELECT (SELECT bool_and(p.prosrc LIKE '%ob1:a-quote-stands-as-whole-words%') FROM pg_proc p WHERE p.proname = 'ob1_quote_place') AS shipped,
        to_regprocedure('ob1_quote_place_shipped(text, text)') IS NOT NULL AS copy, to_regclass('calls_148') IS NOT NULL AS seq`);
    assert(counted === 20 && calls === 4 * counted && (await functionsNamed("ob1_quote_place")) === 1 && back.shipped === true && back.copy === false && back.seq === false,
      `a page asks where each quote stands once a row: ${calls} calls of the helper for ${counted} rows whose two quotes their texts do not hold, two for the places and two for the fold's arm, and the shipped helper is back under its name, by its sentinel, with neither the counting copy nor its sequence left (${back.shipped}/${back.copy}/${back.seq})`);
    const [top] = await list("pending", 1, PAGED), dflt = await list("pending", null, PAGED), least = await list("pending", 0, PAGED);
    const key0 = JSON.parse(top.page_key) as string[];
    assert(top.id === order[0] && key0.length === 2 && /^2026-10-01 00:00:0[0-2]\.123456\+00$/.test(key0[0]) && key0[1] === top.id && dflt.length === 20 && least.length === 1,
      `page_key holds the row's two values as text, judged_at to the microsecond and the id; a NULL limit lists 20 and a limit below one lists one (${top.page_key}; ${dflt.length}, ${least.length})`);
    // A partial cursor is refused by name, with its code, whichever value is missing.
    const refusal = async (after: (string | null)[]) => list("pending", 5, PAGED, { after }).then(() => "listed", (e: unknown) => `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message}`);
    const PARTIAL = "22023: list_settled_parts: the after-cursor is two values, p_after_judged_at and p_after_id, both set or neither";
    assert((await refusal([key0[0], null])) === PARTIAL && (await refusal([null, key0[1]])) === PARTIAL,
      `a cursor of one value is refused by name, whichever is missing (${await refusal([key0[0], null])})`);

    // Review pass 1. Where a text says a quote is one rule, ob1_quote_place: the pass's (consolidate.ts's
    // holdsWords: no letter or digit on either side), held here to places counted by hand. A first place inside a
    // word sends it on to a later one, by a pattern in which no character of the quote is the pattern's own: each
    // case with a mark in it has a wrong place an unescaped mark would find. Review pass 2: an end that is a mark
    // the pass takes into a run untested (an emphasis mark, a link's bracket before, the parenthesis closing its
    // target after) is not asked what stands beside it. Review pass 5: by the quote's one character, so an opening
    // bracket or a closing parenthesis of no link is not asked either; every other end is. (The cases were also held to a copy
    // of the pass's rule written out here, which read code points where the pass reads UTF-16 units and took no
    // case through the pass's functions: the row after this one asks the pass itself.)
    const placeOf = async (t: string | null, quote: string | null) => (await one<{ at: number | null }>(`SELECT ob1_quote_place($1::text, $2::text) AS at`, [t, quote])).at;
    const PLACES: [string | null, string | null, number][] = [
      ["It is compatible with PostgreSQL 16.", "compatible with PostgreSQL 16", 7], ["incompatible with postgresql 16", "compatible with postgresql 16", 0],
      ["the count is 52", "the count is 5", 0], ["The count is 5", "The count is 5", 1], ["Untested on staging; later tested on staging.", "tested on staging", 28],
      ["the cost (est.) is $5.00 [approx] now", "cost (est.) is $5.00 [approx]", 5], ["x(b) and (b)", "(b)", 10], ["v1.2 and 1x2 and 1.2", "1.2", 18],
      ["ab\\d and \\d", "\\d", 10], ["ab{2} then b{2}", "b{2}", 12], ["ab? no: b?", "b?", 9], ["xone\nline and one\nline", "one\nline", 15],
      // A mark the pass takes in untested, at an end: not asked. Any other end is: a full stop before a digit, a per cent sign.
      ["Config: we set retry_count to 5 for the exporter.", "_count to 5", 21], ["Config: we set retry_count to 52 for the exporter.", "_count to 5", 0],
      ["the cost (est.)imated today", "the cost (est.)", 1], ["a[b]c and [b]", "[b]", 11], ["a[b] and [b]", "[b]", 2],
      ["It is un**locked** door stays shut", "**locked** door stays", 9], ["see[the form](https://x.example/f)s here", "[the form](https://x.example/f)", 4],
      ["a `code`x and b", "`code`", 3], ["a`code` and b", "`code`", 2], ["x~~gone~~y", "~~gone~~", 2], ["snake_case_name here", "_case_", 6], ["**bold**ly said", "**bold**", 1],
      ["the count is 5.2 now, was 5. then", "is 5.", 0], ["the count is 5.2 now, it is 5. then", "is 5.", 26], ["it is 80%x and 80% y", "80%", 16],
      // No quote, and no text: 0, never NULL, and an empty quote is found nowhere, a text of one space and an empty text included.
      ["x", "", 0], [" ", "", 0], ["", "", 0], ["", "x", 0], [null, "x", 0], ["abc", null, 0], [null, null, 0], ["It is done.x", "done.", 0], ["It is done. Next", "done.", 7], ["snake_case_name here", "case", 7],
      ["two  spaces here", "two  spaces", 1], ["line one\nline two", "one\nline", 6], ["the 100% rule and 100%", "100%", 5], ["aaa aa a", "a", 8],
      // The later place is the first that stands as whole words, not the last (review pass 3: a greedy lead before the quote passed every case here).
      ["xab ab ab", "ab", 5],
      ["end of text", "text", 8], ["Start here", "Start", 1],
      // Review pass 7, four terms no case held. A digit before a quote's place, the first and a later one: every case
      // with something before a quote put a letter there, and "letters alone" for either class passed. And a later
      // place beside an end the pass took in: that end is not asked there either. The cases above with such an end
      // are found at their first place, or hold nothing beside that end at the later one, so a later place asked
      // beside both ends whatever the quote's ends are passed too.
      ["10 of them and 0 of them", "0 of them", 16], ["a[b]c and x[b]", "[b]", 12], ["x(b) and (b)c", "(b)", 10],
      // Letters and digits beyond ASCII, as this database's locale classes them (the file's header says which).
      ["déjà vu", "jà", 0], ["il a déjà vu", "déjà", 6], ["число 5 и число 52", "число 5", 1], ["число 52 и число 5", "число 5", 12],
    ];
    const placed: string[] = [];
    for (const [t, quote, want] of PLACES) {
      const at = await placeOf(t, quote);
      if (at !== want) placed.push(`${JSON.stringify(quote)} in ${JSON.stringify(t)}: ${at}, wanted ${want}`);
    }
    assert(placed.length === 0,
      `ob1_quote_place gives where a text first says a quote as whole words: ${PLACES.length} cases, among them a quote inside a longer word or number, a digit before its place, a later place past one inside a word, marks a pattern would read as its own, an end that is a mark the pass takes in beside a letter, at a first place and at a later one, a line break, NULL and empty arguments, and letters beyond ASCII (${placed.length ? placed.join("; ") : "all as wanted"})`);

    // Review pass 2. The helper is held to the pass's own code. For a text and a quote as a model types it, the run
    // the pass records (evidenceIn, then ownWords) is found by the helper in the text it was taken from, at the run's
    // own place. The first case is the review's: the pass took an identifier's underscore into the run, which then
    // began on a mark beside a letter, and the listing said of the unmoved text "no longer in its text". Since
    // SMD-4529 the pass takes in only markup its fold dropped, so the run is `count to 5`, after the underscore. That
    // case is recorded as a part and listed.
    const RUNS: [string, string, string][] = [
      ["[148] Config: we set retry_count to 5 for the exporter.", "count to 5", "count to 5"],
      ["[148] It is **done** now, and stays so.", "done", "**done**"],
      ["[148] The __bold__ claim stands.", "bold claim", "__bold__ claim"],
      ["[148] Run `make all` first, then test.", "make all", "`make all`"],
      ["[148] The [status page](https://x.example/s) is green today.", "status page is green", "[status page](https://x.example/s) is green"],
      ["[148] See the [status page](https://x.example/s)", "the status page", "the [status page](https://x.example/s)"],
      ["[148] The rate is 80% this week.", "rate is 80%", "rate is 80%"],
      ["[148] The count is 5 today.", "The count is 5", "The count is 5"],
    ];
    const runs: string[] = [];
    for (const [t, typed, want] of RUNS) {
      const run = evidenceIn(typed, t) ? ownWords(typed, t) : null;
      const at = run === null ? null : await placeOf(t, run);
      if (run !== want || at !== [...t.slice(0, t.indexOf(want))].length + 1) runs.push(`${JSON.stringify(typed)} in ${JSON.stringify(t)}: the pass records ${JSON.stringify(run)}, the helper finds it at ${at}`);
    }
    const RO = await cap(RUNS[0][0], 110), RN = await cap("[148] the retry count was raised to 8 for the exporter", 111);
    const pRun = await part(RO, RN, "older", RUNS[0][2], "raised to 8", "updates", "[148] reason run");
    const ran = byId(await list("pending", 50, JUDGE)).get(pRun)!;
    assert(runs.length === 0 && !ran.older_edited && ran.statement_in_text && ran.statement_before === "e set retry_" && ran.statement_after === " for the exp",
      `every run the pass records from these ${RUNS.length} texts is found by the helper where the text holds it, a run that begins or ends on a mark the pass took in among them; and a part recorded with the first case's run is listed in its unmoved text, with its context (${runs.length ? runs.join("; ") : `${ran.statement_in_text}: ${JSON.stringify(ran.statement_before)}`})`);

    // Review pass 3. A text the part was judged at is not judged again (ob1_part_quote_place). The helper asks the
    // database's classes what stands beside a quote, and the pass asks its own: a vowel sign or a circled letter is a
    // letter to one and not to the other, so the helper said of a text nobody had edited that it no longer held a run
    // the pass had recorded from it. It was the third seam between the two rules in three passes, so the two are no
    // longer asked to agree where the pass has answered. Held by hand first, on cases no class decides: an unmoved
    // text's quote is placed where its characters stand, at a whole-words place where there is one and at the first
    // place otherwise; a moved text's, and that of a text not known to be unmoved, by the helper alone.
    const partPlaceOf = async (t: string | null, quote: string | null, movedSince: boolean | null) =>
      (await one<{ at: number | null }>(`SELECT ob1_part_quote_place($1::text, $2::text, $3::boolean) AS at`, [t, quote, movedSince])).at;
    const PART_PLACES: [string | null, string | null, boolean | null, number][] = [
      ["the count is 52", "the count is 5", false, 1], ["the count is 52", "the count is 5", true, 0], ["the count is 52", "the count is 5", null, 0],
      ["the count is 52, and the count is 5", "the count is 5", false, 22], ["the count is 52, and the count is 5", "the count is 5", true, 22],
      ["The count is 5", "The count is 5", false, 1], ["The count is 5", "The count is 5", true, 1], ["incompatible", "compatible", false, 3], ["abc", "x", false, 0], ["abc", "x", true, 0],
      // No quote, and no text: 0, never NULL. An empty quote stands nowhere, though position() finds one at 1.
      ["x", "", false, 0], [" ", "", false, 0], ["", "", false, 0], [null, "x", false, 0], ["abc", null, false, 0], [null, null, null, 0],
    ];
    const partPlaced: string[] = [];
    for (const [t, quote, movedSince, want] of PART_PLACES) {
      const at = await partPlaceOf(t, quote, movedSince);
      if (at !== want) partPlaced.push(`${JSON.stringify(quote)} in ${JSON.stringify(t)}, moved ${movedSince}: ${at}, wanted ${want}`);
    }
    // Then by the pass's own code, on the three runs the review found: each is placed in its unmoved text where the
    // run stands, whatever the helper says of it under this database's classes, and a moved text gets the helper's
    // answer. What the helper says is in the row's message, and is no part of the row: the classes are the locale's.
    const SEAMS: [string, string][] = [
      ["[148] ระบบนี้ดีมากแล้ว ใช้งานได้", "มากแล้ว"], ["[148] यह काम पूरा हो गया है", "काम पूर"], [`[148] see note ${String.fromCodePoint(0x24b6)}the count is 5`, "the count is 5"],
    ];
    const seams: string[] = [], helperSaid: (number | null)[] = [];
    for (const [t, typed] of SEAMS) {
      const run = evidenceIn(typed, t) ? ownWords(typed, t) : null;
      const helper = run === null ? null : await placeOf(t, run);
      const unmoved = run === null ? null : await partPlaceOf(t, run, false), movedAt = run === null ? null : await partPlaceOf(t, run, true);
      helperSaid.push(helper);
      if (run !== typed || unmoved !== [...t.slice(0, t.indexOf(typed))].length + 1 || movedAt !== helper) seams.push(`${JSON.stringify(typed)} in ${JSON.stringify(t)}: the pass records ${JSON.stringify(run)}, placed at ${unmoved} unmoved and ${movedAt} moved, the helper ${helper}`);
    }
    assert(partPlaced.length === 0 && seams.length === 0,
      `ob1_part_quote_place does not judge again a text the part was judged at: ${PART_PLACES.length} cases by hand (an unmoved text's quote at a whole-words place where there is one, else where its characters first stand; a moved text's, and one not known to be unmoved, by the helper alone; 0 for no quote or no text), and the ${SEAMS.length} runs the pass records beside a vowel sign or a circled letter, each placed in its own unmoved text (${partPlaced.concat(seams).join("; ") || `the helper alone says ${helperSaid.join(", ")} of them here`})`);
    // …and by the listing: a part whose statement is such a run is listed in its unmoved text, with its context.
    const TO = await cap(SEAMS[0][0], 112), TN = await cap("[148] the system was switched off in May", 113);
    const pT = await part(TO, TN, "older", SEAMS[0][1], "switched off in May", "updates", "[148] reason seam");
    const seamRow = byId(await list("pending", 100, JUDGE)).get(pT)!, seamAt = SEAMS[0][0].indexOf(SEAMS[0][1]);
    assert(!seamRow.older_edited && seamRow.statement_in_text && seamRow.statement_before === SEAMS[0][0].slice(seamAt - 12, seamAt) && seamRow.statement_after === SEAMS[0][0].slice(seamAt + SEAMS[0][1].length)
        && seamRow.statement_more_before === true && seamRow.statement_more_after === false,
      `a part whose statement the pass took after a vowel sign is listed in its unmoved text, with the context either side (${seamRow.statement_in_text}: ${JSON.stringify([seamRow.statement_before, seamRow.statement_after])})`);
    // Each quote is read by its own text's flag, whichever thought holds the statement. Four quotes that each stand
    // inside a longer number in their own text, which no class reads as whole words. All four are shown while neither
    // text has moved. An edit of the older text alone asks that text's two again, which it does not say, and leaves
    // the newer text's two as they were. An edit of the newer text's capitals alone is no move by the fingerprint:
    // its two quotes stay in the text as the identity reads them, with no context, their own characters being gone.
    const MO = await cap("[148] seam: the count is 52 in the ledger, and the tally is 70 too", 114);
    const MN = await cap("[148] seam: the count rose to 60 by June, and the tally fell to 31", 115);
    const pM1 = await part(MO, MN, "older", "the count is 5", "the count rose to 6", "updates", "[148] reason M1");
    const pM2 = await part(MO, MN, "newer", "the tally fell to 3", "the tally is 7", "corrects", "[148] reason M2");
    const quotesOf = async (id: string) => {
      const r = byId(await list("pending", 100, JUDGE)).get(id)!;
      return JSON.stringify([r.statement_in_text, r.statement_before, r.statement_after, r.shown_by_in_text, r.shown_by_before, r.shown_by_after]);
    };
    const m1 = await quotesOf(pM1), m2 = await quotesOf(pM2);
    await edit(MO, "[148] seam: the count is 52 in the ledger, and the tally is 70 too (checked)");
    const m1o = await quotesOf(pM1), m2o = await quotesOf(pM2);
    await edit(MN, "[148] seam: THE COUNT rose to 60 by June, and THE TALLY fell to 31");
    const m1n = await quotesOf(pM1), m2n = await quotesOf(pM2), mEdited = byId(await list("pending", 100, JUDGE)).get(pM1)!;
    assert(m1 === JSON.stringify([true, "[148] seam: ", "2 in the led", true, "[148] seam: ", "0 by June, a"]) && m2 === JSON.stringify([true, "y June, and ", "1", true, "ledger, and ", "0 too"])
        && m1o === JSON.stringify([false, null, null, true, "[148] seam: ", "0 by June, a"]) && m2o === JSON.stringify([true, "y June, and ", "1", false, null, null])
        && m1n === JSON.stringify([false, null, null, true, null, null]) && m2n === JSON.stringify([true, null, null, false, null, null]) && mEdited.older_edited && !mEdited.newer_edited,
      `each quote is read by its own text's flag: four quotes inside longer numbers are shown in place while neither text has moved, the older text's two are asked again and found gone once it is edited, an older holder's statement and a newer holder's showing words, and the newer text's two stay through an edit of its capitals alone, read through the fold with no context (${m1} → ${m1o} → ${m1n}; ${m2} → ${m2o} → ${m2n})`);
    // Review pass 3, what no row held. Each side's capture time is its own thought's: no row read either column, and
    // the two swapped passed. And who decided: a decision that names a reviewer and no agent says no agent (the
    // column read from the name passed).
    const dated = async (content: string, at: string) =>
      (await one<{ id: string }>(`INSERT INTO thoughts (content, content_fingerprint, metadata, created_at) VALUES ($1, content_fingerprint_of($1), '{}', $2::timestamptz) RETURNING id::text`, [content, at])).id;
    const DO = await dated("[148] dated: the gate opens at nine", "2030-01-02T03:04:05Z"), DN = await dated("[148] dated: the gate now opens at ten", "2030-06-07T08:09:10Z");
    const pDt = await part(DO, DN, "older", "the gate opens at nine", "the gate now opens at ten", "updates", "[148] reason dated");
    const datedRow = byId(await list("pending", 100, JUDGE)).get(pDt)!;
    await db.query(`SELECT review_settled_part($1::uuid, 'reject', '[148] by a name alone', $2::jsonb, true)`, [pDt, JSON.stringify({ name: "[148] a name alone" })]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const nameless = byId(await list("rejected", 50, JUDGE)).get(pDt);
    // Review pass 4. The registry's kind now is read for a recorded agent alone. The name above is one the registry
    // does not hold, so it read no kind with the guard or without it; this one the registry classifies (the
    // section's operator), and a decision under it that named no agent has no kind now either. (Without the guard
    // the registry's reading of the bare label came back: an operator, beside "no agent recorded".)
    const pDn = await part(DO, DN, "older", "opens at nine", "opens at ten", "updates", "[148] reason a held name");
    await db.query(`SELECT review_settled_part($1::uuid, 'reject', '[148] by a held name alone', $2::jsonb, true)`, [pDn, JSON.stringify({ name: "[148] op" })]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const heldName = byId(await list("rejected", 50, JUDGE)).get(pDn);
    const registrySays = (await one<{ k: string | null }>(`SELECT ob1_registry_kind(NULL::uuid, '[148] op') AS k`)).k;
    assert(new Date(datedRow.older_created_at).toISOString() === "2030-01-02T03:04:05.000Z" && new Date(datedRow.newer_created_at).toISOString() === "2030-06-07T08:09:10.000Z"
        && nameless?.reviewed_by === "[148] a name alone" && nameless.reviewed_by_agent === false && nameless.reviewed_by_kind === null && nameless.reviewed_by_kind_now === null
        && heldName?.reviewed_by === "[148] op" && heldName.reviewed_by_agent === false && heldName.reviewed_by_kind_now === null && registrySays === "operator",
      `each side's capture time is its own thought's, and a decision that names a reviewer and no agent is listed with the name and no agent, and with no kind now though the registry classifies that name (${new Date(datedRow.older_created_at).toISOString()}, ${new Date(datedRow.newer_created_at).toISOString()}; ${nameless?.reviewed_by}/${nameless?.reviewed_by_agent}; ${heldName?.reviewed_by}: now ${heldName?.reviewed_by_kind_now}, the registry of the name ${registrySays})`);
    // Review pass 6. The kind now is the deciding agent's own, read by its id alone. Asked by the id and else by the
    // name the row recorded, a key that decided unclassified, was renamed, and whose old name a new key then took
    // and was classified under, read as the new key's kind: "classified after it decided", of a key nobody had
    // classified. And the restore above brought 154 with 151, by the helper's own table.
    await db.exec(`INSERT INTO ob1_agents (label) VALUES ('[148] renamed') ON CONFLICT DO NOTHING`);
    const pRn = await part(DO, DN, "older", "gate opens at nine", "gate now opens at ten", "updates", "[148] reason a key renamed since");
    await decide(pRn, "reject", "[148] renamed", "[148] by a key renamed since");
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const renamedId = await agent("[148] renamed");
    await db.query(`UPDATE ob1_agents SET label = '[148] renamed away' WHERE canonical_agent_id = $1::uuid`, [renamedId]);
    await db.exec(`SELECT set_agent_kind('[148] renamed', 'operator')`);
    const reused = byId(await list("rejected", 50, JUDGE)).get(pRn);
    const nameSays = (await one<{ k: string | null }>(`SELECT ob1_registry_kind(NULL::uuid, '[148] renamed') AS k`)).k;
    const idSays = (await one<{ k: string | null }>(`SELECT ob1_registry_kind($1::uuid, NULL) AS k`, [renamedId])).k;
    await db.query(`SELECT set_agent_kind('[148] renamed away', 'agent')`);
    const classified = byId(await list("rejected", 50, JUDGE)).get(pRn);
    assert(reused?.reviewed_by === "[148] renamed" && reused.reviewed_by_agent === true && reused.reviewed_by_kind === null && reused.reviewed_by_kind_now === null
        && nameSays === "operator" && idSays === null && (await agent("[148] renamed")) !== renamedId
        && classified?.reviewed_by_kind === null && classified.reviewed_by_kind_now === "agent"
        && /\(settle_stale_part, migration 154\)/.test(comments148.t ?? "") && /\(settle_stale_part, migration 154\)/.test(comments148.s ?? ""),
      `the kind now is the deciding agent's own, by its id: a key that decided unclassified and was renamed reads no kind though another key holds its old name and a kind, and its own kind once it is classified (now ${reused?.reviewed_by_kind_now}, the registry of the name ${nameSays}, of the id ${idSays}; then ${classified?.reviewed_by_kind_now}); and a restore of the parts' file brings 154's sentence back to the table's and the status column's comments (${restored148})`);
    // 151's CHECK names the four statuses the reader's one list holds (part-listing.ts's PART_STATUSES, from which
    // the selection's words are made): a status added to one and not the other fails here.
    const { PART_STATUSES } = await import("../../server-portable/part-listing.ts");
    const statusCheck = (await one<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'settled_parts_status_check'`))?.d ?? "";
    assert([...statusCheck.matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]).join() === PART_STATUSES.join() && PART_STATUSES.length === 4,
      `151's CHECK on a part's status names the reader's four, in its order (${statusCheck})`);
    // PR 3a-2, review pass 4. A whole-thought proposal's statuses and verdicts are the store's two lists, from which
    // the settled parts' value, the proposals' selection and the proposals tool's input are made: the table's own CHECKs name
    // the same words, read here as 151's is above. (The lists were compared with words typed in a test, and the
    // status CHECK read by a pattern that a fifth word also matches: a status added by a later file passed.)
    const { PROPOSAL_STATUS_WORDS, PROPOSAL_VERDICT_WORDS } = await import("../../server-portable/store.ts");
    const wholeChecks = (await q<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND contype = 'c'`)).map((r) => r.d);
    const wordsOf = (column: string) => [...(wholeChecks.find((d) => new RegExp(`^CHECK \\(\\(${column} = ANY \\(`).test(d)) ?? "").matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
    assert([...wordsOf("status")].sort().join() === [...PROPOSAL_STATUS_WORDS].sort().join() && wordsOf("status").length === 4
        && [...wordsOf("verdict")].sort().join() === [...PROPOSAL_VERDICT_WORDS].sort().join() && wordsOf("verdict").length === 3,
      `the proposals' CHECKs on a status and on a verdict name the store's two lists of them, no word more and none fewer (${wordsOf("status").join()}; ${wordsOf("verdict").join()})`);
    // PR 3a-2, review pass 6. A part's eight words and its two groups are the pass's list and the listing's
    // (PART_WORDS, PART_GROUP_WORDS), which this cut's value, its block and its tool's description read; the
    // description's row takes the first four words for one group and the last four for the other, by position. 151's
    // CHECK names the same eight in the list's order, and its generated column files them so. (No row compared them:
    // a group added by a later file reached the reply as null, and a list reordered turned the description's row red
    // with a sentence that files words under the wrong group.)
    const { PART_WORDS } = await import("../../server-portable/consolidate-decide.ts");
    const { PART_GROUP_WORDS } = await import("../../server-portable/part-listing.ts");
    const wordCheck = (await one<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'settled_parts_word'`))?.d ?? "";
    const groupExpr = (await one<{ e: string }>(`SELECT pg_get_expr(d.adbin, d.adrelid) AS e FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                                                  WHERE d.adrelid = 'settled_parts'::regclass AND a.attname = 'word_group'`))?.e ?? "";
    const quoted = (t: string) => [...t.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
    // The column's CASE, an arm a group: the words of its WHEN, then the group of its THEN.
    const arms = [...groupExpr.matchAll(/WHEN (.*?) THEN '([a-z_]+)'::text/g)].map((m) => ({ group: m[2], words: quoted(m[1]) }));
    assert(quoted(wordCheck).join() === PART_WORDS.join() && PART_WORDS.length === 8
        && arms.map((a) => a.group).join() === Object.keys(PART_GROUP_WORDS).join() && arms.length === 2
        && arms[0].words.join() === PART_WORDS.slice(0, 4).join() && arms[1].words.join() === PART_WORDS.slice(4).join(),
      `151's CHECK on a part's word names the pass's eight in its order, and its group column files the first four under the listing's first group and the last four under its second (${quoted(wordCheck).join()}; ${arms.map((a) => `${a.group}: ${a.words.join(" ")}`).join("; ")})`);

    // The listing asks ob1_quote_place's rule of each text as it stands. A context that reaches its text's edge exactly
    // is not cut; a statement the text says first inside a longer word is shown at its first place as whole words.
    const WO = await cap("[148] It is Compatible with PostgreSQL 16 on the fleet. The count is 5 today. Untested on staging; later tested on staging.", 96);
    const WN = await cap("[148] the fleet moved to PostgreSQL 17 and the count rose", 97);
    const pW1 = await part(WO, WN, "older", "Compatible with PostgreSQL 16", "moved to PostgreSQL 17", "updates", "[148] reason W1");
    const pW2 = await part(WO, WN, "older", "The count is 5", "the count rose", "updates", "[148] reason W2");
    const pW3 = await part(WO, WN, "older", "tested on staging", "the fleet moved", "resolves", "[148] reason W3");
    const words = byId(await list("pending", 50, JUDGE));
    assert(words.get(pW1)!.statement_in_text && words.get(pW1)!.statement_before === "[148] It is " && words.get(pW1)!.statement_more_before === false && words.get(pW1)!.statement_more_after === true
        && words.get(pW3)!.statement_in_text && words.get(pW3)!.statement_before === "ging; later " && words.get(pW3)!.statement_after === "." && words.get(pW3)!.statement_more_before === true && words.get(pW3)!.statement_more_after === false
        && words.get(pW2)!.shown_by_in_text && words.get(pW2)!.shown_by_after === "" && words.get(pW2)!.shown_by_more_after === false,
      `a context of twelve characters that reaches its text's start exactly is not said to be cut, and a statement the text says first inside a longer word is shown at its first place as whole words (${JSON.stringify([words.get(pW1)!.statement_before, words.get(pW1)!.statement_more_before, words.get(pW3)!.statement_before, words.get(pW3)!.statement_after])})`);
    // An edit that runs a quote on into a letter or a digit takes it out of the text, read through the fold (the
    // capitals moved too) and read exactly (the other side's digits); one still there as a whole word, in other
    // capitals, stays. (One an edit continues past a punctuation mark is still held, "5" in "5,000": SMD-4638.)
    await edit(WO, "[148] It is Incompatible with PostgreSQL 16 on the fleet. THE count is 52 today. Untested on staging; later Tested on staging.");
    await edit(WN, "[148] the fleet moved to PostgreSQL 170 and the count rose");
    const inside = byId(await list("pending", 50, JUDGE));
    assert(inside.get(pW1)!.older_edited && !inside.get(pW1)!.statement_in_text && inside.get(pW1)!.statement_before === null && !inside.get(pW2)!.statement_in_text
        && inside.get(pW3)!.statement_in_text && inside.get(pW3)!.statement_before === null
        && inside.get(pW1)!.newer_edited && !inside.get(pW1)!.shown_by_in_text && inside.get(pW1)!.shown_by_before === null && inside.get(pW1)!.shown_by_more_before === null
        && inside.get(pW2)!.shown_by_in_text && inside.get(pW2)!.shown_by_after === "" && inside.get(pW3)!.shown_by_in_text,
      `a statement an edit left inside a longer word ("Incompatible") or number ("52") is no longer in its text, read through the fold, nor are showing words an edit ran on into a number ("170"), read exactly; a statement still there as whole words in other capitals stays, with no context (${[inside.get(pW1)!.statement_in_text, inside.get(pW2)!.statement_in_text, inside.get(pW3)!.statement_in_text, inside.get(pW1)!.shown_by_in_text].join("/")})`);

    // Whether the text goes on beyond a context is the listing's word, said at each edge: the context as long as
    // what lies beside the quote is whole, and one character shorter is cut.
    const EO = await cap("[148] ab The edge statement cd", 98), EN = await cap("[148] the edge statement was withdrawn", 99);
    const pEdge = await part(EO, EN, "older", "The edge statement", "the edge statement was withdrawn", "withdraws", "[148] reason edge");
    const edge = async (context: number) => {
      const r = byId(await list("pending", 50, JUDGE, { context })).get(pEdge)!;
      return JSON.stringify([r.statement_before, r.statement_more_before, r.statement_after, r.statement_more_after, r.shown_by_before, r.shown_by_more_before, r.shown_by_after, r.shown_by_more_after]);
    };
    assert((await edge(9)) === JSON.stringify(["[148] ab ", false, " cd", false, "[148] ", false, "", false]) && (await edge(8)) === JSON.stringify(["148] ab ", true, " cd", false, "[148] ", false, "", false])
        && (await edge(6)) === JSON.stringify(["8] ab ", true, " cd", false, "[148] ", false, "", false])
        // Review pass 5: one character short of what stands before the showing words (the flag was read at 6 and at 3).
        && (await edge(5)) === JSON.stringify(["] ab ", true, " cd", false, "148] ", true, "", false])
        && (await edge(3)) === JSON.stringify(["ab ", true, " cd", false, "8] ", true, "", false]) && (await edge(2)) === JSON.stringify(["b ", true, " c", true, "] ", true, "", false])
        && (await edge(0)) === JSON.stringify(["", true, "", true, "", true, "", false]),
      `more text is said before a context that stops short of the text's start and after one that stops short of its end, and not at a context that reaches the edge exactly, for either quote and whatever its length; with no context asked for, wherever text stands beside the quote (9: ${await edge(9)}; 6: ${await edge(6)}; 2: ${await edge(2)})`);
    // The fold a quote is read through is its own text's: an older holder's statement in the older text and its
    // showing words in the newer, a newer holder's the other way round. Three of the four here are held by their own
    // text as the fold reads it alone, by neither text exactly nor by the other text's fold; the older holder's
    // statement still stands in its text exactly, and is shown there.
    const pEdgeN = await part(EO, EN, "newer", "the edge statement was withdrawn", "ab The edge", "corrects", "[148] reason edge N");
    await edit(EN, "[148] THE  edge statement was withdrawn");
    await edit(EO, "[148] AB  The edge statement cd");
    const sides = byId(await list("pending", 50, JUDGE));
    const eo = sides.get(pEdge)!, en = sides.get(pEdgeN)!;
    assert(eo.statement_in_text && eo.statement_before === "[148] AB  " && eo.shown_by_in_text && eo.shown_by_before === null
        && en.holder === "newer" && en.statement_in_text && en.statement_before === null && en.shown_by_in_text && en.shown_by_before === null && !eo.older_edited && !eo.newer_edited,
      `each quote is read through the fold of its own text, whichever thought holds the statement: an older holder's showing words in the newer text's fold, and a newer holder's statement in the newer text's and its showing words in the older's (${[eo.statement_in_text, eo.shown_by_in_text, en.statement_in_text, en.shown_by_in_text].join("/")})`);

    // Review pass 3. Whether text follows a context is counted on the text as it stands, its length taken once a
    // thought: the older text holds two spaces now, which its fold reads as one, and three characters follow the
    // statement. A length taken from the fold said none followed a context of two.
    assert((await edge(2)) === JSON.stringify(["  ", true, " c", true, null, null, null, null]) && (await edge(3)) === JSON.stringify(["B  ", true, " cd", false, null, null, null, null]),
      `more text is said after a context by the text's own length, not its fold's: three characters follow the statement in a text with a run of two spaces, more than a context of two and no more than one of three (${await edge(2)}; ${await edge(3)})`);

    // Each side's trust, and the thought that supersedes it now, a third thought among them: its newest successor by
    // capture time, the one 068's pointer holds and every read of a thought names (review pass 2: the listing named
    // the first, as the proposals' listing does, 094). A part's pair says nothing of a thought outside it.
    const IO = await cap("[148] a page an importer copied in says the gate is open", 100, "ingested"), IN = await cap("[148] the gate was closed on Monday", 101);
    const pI = await part(IO, IN, "older", "the gate is open", "the gate was closed on Monday", "updates", "[148] reason I");
    const trustOf = async (id: string) => (await one<{ t: string | null }>(`SELECT metadata->>'trust' AS t FROM thoughts WHERE id = $1::uuid`, [id])).t;
    // Each superseder with an id of this row's choosing, so the newest by capture time has neither the lowest id nor
    // the highest, and it is the first of the three written.
    const later = async (id: string, content: string, at: string, supersedes: string) =>
      (await one<{ id: string }>(`INSERT INTO thoughts (id, content, content_fingerprint, metadata, created_at, supersedes) VALUES ($1::uuid, $2, content_fingerprint_of($2), '{}', $3::timestamptz, $4::uuid) RETURNING id::text`, [id, content, at, supersedes])).id;
    const none = byId(await list("pending", 50, JUDGE)).get(pI)!;
    const third = await later("14100000-0000-4000-8000-000000000002", "[148] a third thought that replaces the page", "2031-06-01T00:00:00Z", IO);
    const one3 = byId(await list("pending", 50, JUDGE)).get(pI)!;
    const earlier = await later("14100000-0000-4000-8000-000000000003", "[148] an earlier thought that replaced the page first", "2031-01-01T00:00:00Z", IO);
    await later("14100000-0000-4000-8000-000000000001", "[148] a thought between the two that replaces the page too", "2031-03-01T00:00:00Z", IO);
    const two3 = byId(await list("pending", 50, JUDGE)).get(pI)!;
    const pointer = (await one<{ n: string | null }>(`SELECT new_id::text AS n FROM ob1_superseded_by WHERE old_id = $1::uuid`, [IO]))?.n ?? null;
    assert(none.older_trust === "ingested" && none.older_trust === (await trustOf(IO)) && none.newer_trust === (await trustOf(IN)) && none.newer_trust !== "ingested"
        && none.older_superseded_by === null && none.newer_superseded_by === null && one3.older_superseded_by === third && two3.older_superseded_by === third && third !== earlier
        && pointer === third && two3.newer_superseded_by === null,
      `each side carries its thought's trust, ingested for outside text, and the thought that supersedes it now: here a third thought outside the pair, which is still the one named once two earlier captures name the side too, their ids running another way, as the brain's own pointer names it (${none.older_trust}/${none.newer_trust}; ${one3.older_superseded_by === third}, ${two3.older_superseded_by === third}, the pointer ${pointer === third})`);

    // Review pass 3. Two superseders captured at one instant: the higher id, as 068's rule orders them (capture time
    // then id, both descending), and as the brain's own pointer names it. The id's term was held by no row.
    const fourth = await later("14100000-0000-4000-8000-000000000004", "[148] a fourth thought that replaces the page at the third's own instant", "2031-06-01T00:00:00Z", IO);
    const tie3 = byId(await list("pending", 100, JUDGE)).get(pI)!;
    const pointerAtTie = (await one<{ n: string | null }>(`SELECT new_id::text AS n FROM ob1_superseded_by WHERE old_id = $1::uuid`, [IO]))?.n ?? null;
    assert(tie3.older_superseded_by === fourth && pointerAtTie === fourth && fourth !== third,
      `of two superseders captured at one instant the listing names the one with the higher id, as the brain's own pointer does (${tie3.older_superseded_by === fourth}, the pointer ${pointerAtTie === fourth})`);

    // A whole-thought proposal the pass itself settled (067's marker) is marked as the pass's: no reviewer made
    // that rejection. A reviewer's is not, though its note holds the marker's words further in.
    const SO = await cap("[148] the valve is open, the engineer noted", 102), SN = await cap("[148] the valve was shut in May", 103);
    const pS = await part(SO, SN, "older", "the valve is open", "the valve was shut in May", "updates", "[148] reason S");
    const propose = async (o: string, n: string) => String((await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.8, '[148] whole', 0.9, $3::text) AS id`, [o, n, JUDGE])).id);
    const sWhole = await propose(SO, SN);
    const wholeOf = async (id: string) => { const r = byId(await list(null, 200, JUDGE)).get(id)!; return `${r.whole_status}/${r.whole_by_pass}`; };
    const wholeNoteOf = async (id: string) => byId(await list(null, 200, JUDGE)).get(id)!.whole_note;
    const pendingWhole = await wholeOf(pS), pendingNote = await wholeNoteOf(pS);
    // The pass settles a stale proposal only (067): a forced rebuild of the newer thought sets it stale, and the part with it.
    await db.query(`SELECT rebuild_derived($1::uuid, 'operator: force', false, NULL, true)`, [SN]);
    // Review pass 3. A stale part is listed under stale, and not under pending: one status is one status.
    const staleIds = (await list("stale", 100, JUDGE)).map((r) => r.id), pendingIds = (await list("pending", 100, JUDGE)).map((r) => r.id);
    const settledBy = (await one<{ r: { ok?: boolean; settled?: boolean } }>(`SELECT settle_supersession_proposal($1::uuid, $2::text, $3::jsonb, $4::text, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $5::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $6::uuid)), '{"deterministic": false}'::jsonb) AS r`,
      [sWhole, `${PASS_SETTLED_PREFIX} no conflict found again at ${JUDGE}`, JSON.stringify({ name: "[148] op", agent_id: await agent("[148] op") }), JUDGE, SO, SN])).r;
    const wWhole = await propose(WO, WN);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'reject', $2, NULL, NULL, false)`, [wWhole, `[148] a reviewer's no, not ${PASS_SETTLED_PREFIX} a person's`]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const settledWhole = await wholeOf(pS), settledNote = await wholeNoteOf(pS);
    // A later rebuild sets the pass's own rejection stale again (067): no longer a settle. And the mark is a
    // rejection's alone: an accept whose note begins with the marker, which the function takes from a raw caller, is
    // a decision, not the pass's settle.
    await db.query(`SELECT rebuild_derived($1::uuid, 'operator: force', false, NULL, true)`, [SN]);
    const reopenedWhole = await wholeOf(pS), reopenedNote = await wholeNoteOf(pS);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'accept', $2, NULL, NULL, true)`, [sWhole, `${PASS_SETTLED_PREFIX} a raw caller's accept under the marker`]);
    // A reviewer's rejection with no note at all says no settle, not nothing.
    const eWhole = await propose(EO, EN);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'reject', NULL, NULL, NULL, false)`, [eWhole]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const acceptedWhole = await wholeOf(pS), underMarkerNote = await wholeNoteOf(pS);
    const acceptedNote = (await one<{ n: string | null }>(`SELECT review_note AS n FROM supersession_proposals WHERE id = $1::uuid`, [sWhole])).n ?? "";
    assert(pendingWhole === "pending/false" && settledBy.settled === true && settledWhole === "rejected/true" && reopenedWhole === "stale/false"
        && acceptedWhole === "accepted/false" && acceptedNote.startsWith(PASS_SETTLED_PREFIX) && (await wholeOf(pW2)) === "rejected/false" && (await wholeOf(pEdge)) === "rejected/false" && (await wholeOf(pI)) === "null/null",
      `a whole-thought proposal the pass itself settled is marked as the pass's, and no longer once a rebuild has set it stale again, nor when it is accepted under a note that begins with the marker; a reviewer's rejection is not, with a note that holds the marker's words further in or with none; a pending one is not, and a pair with none says neither (${pendingWhole} → ${settledWhole} → ${reopenedWhole} → ${acceptedWhole}; ${await wholeOf(pW2)}; ${await wholeOf(pEdge)}; ${await wholeOf(pI)})`);

    // Review pass 3. The settle's own note comes with the mark, as the pass wrote it: it says why, and the listing
    // read it for the marker and dropped it. No other proposal's note comes: not a pending one's, a reopened one's,
    // an accept's under the marker, nor a reviewer's rejection whose note holds the marker's words further in.
    assert(settledNote === `${PASS_SETTLED_PREFIX} no conflict found again at ${JUDGE}` && pendingNote === null && reopenedNote === null && underMarkerNote === null
        && (await wholeNoteOf(pW2)) === null && (await wholeNoteOf(pEdge)) === null && (await wholeNoteOf(pI)) === null,
      `a whole the pass itself settled comes with the settle's note, whole; a pending proposal, one a rebuild reopened, an accept under the marker, a reviewer's rejection and a pair with no proposal come with none (${settledNote}; ${[pendingNote, reopenedNote, underMarkerNote, await wholeNoteOf(pW2)].join("/")})`);
    assert(staleIds.includes(pS) && !pendingIds.includes(pS) && !staleIds.includes(pB) && pendingIds.includes(pB),
      `a part a rebuild set stale is listed under stale and not under pending, and a pending one the other way (${staleIds.length} stale, ${pendingIds.length} pending)`);

    // A page reads each thought once and takes its fingerprint by 016's rule from its own fold: a text whose white
    // space and capitals the fold changes, at both ends too, reads unmoved, and its quote is shown in it.
    const raw = async (content: string) => (await one<{ id: string }>(`INSERT INTO thoughts (content, content_fingerprint, metadata) VALUES ($1, content_fingerprint_of($1), '{}') RETURNING id::text`, [content])).id;
    const FO = await raw("  [148]\tThe  Lantern\n is LIT in Été  "), FN = await raw("\n[148] the lantern\twent out\n");
    const pF = await part(FO, FN, "older", "The  Lantern", "went out", "updates", "[148] reason F");
    const folds = byId(await list("pending", 50, JUDGE)).get(pF)!;
    assert(!folds.older_edited && !folds.newer_edited && folds.statement_in_text && folds.statement_before === "  [148]\t" && folds.statement_more_before === false
        && folds.shown_by_in_text && folds.shown_by_after === "\n" && folds.shown_by_more_after === false,
      `a text with white space at both ends, a tab, a line break and capitals reads unmoved by the page's own fingerprint of it, 016's rule, and its quotes are shown in it as it stands (${folds.older_edited}/${folds.newer_edited}; ${JSON.stringify([folds.statement_before, folds.shown_by_after])})`);

    // Review pass 3. A quote is folded as its text is, its own runs of white space among them: the text wrapped
    // again and set in other capitals, which is no move by the fingerprint, still holds a statement recorded with
    // two spaces in it. (The quote's own collapse was held by no row: every folded statement here had single spaces.)
    await edit(FO, "[148] THE LANTERN is lit in Été");
    const rewrapped = byId(await list("pending", 100, JUDGE)).get(pF)!;
    assert(!rewrapped.older_edited && rewrapped.statement === "The  Lantern" && rewrapped.statement_in_text && rewrapped.statement_before === null,
      `a statement recorded with a run of two spaces is still in its text once the text is wrapped again, read through the fold of both (${rewrapped.older_edited}, ${rewrapped.statement_in_text}, ${rewrapped.statement_before})`);
    // Review pass 4. The showing words are folded by the same rule, in their own arm: the row above reads the
    // statement's alone, and the other arm with the quote's white space left as it came passed every row.
    const BKO = await raw("[148] the beacon is lit"), BKN = await raw("[148] the beacon\twent  out at dawn");
    const pSh = await part(BKO, BKN, "older", "the beacon is lit", "went  out", "updates", "[148] reason shown fold");
    const shownPlain = byId(await list("pending", 100, JUDGE)).get(pSh)!;
    await edit(BKN, "[148] THE BEACON went out at dawn");
    const shownFold = byId(await list("pending", 100, JUDGE)).get(pSh)!;
    assert(shownPlain.shown_by_in_text && shownPlain.shown_by_before === " the beacon\t" && !shownFold.newer_edited && shownFold.shown_by === "went  out" && shownFold.shown_by_in_text && shownFold.shown_by_before === null
        && shownFold.statement_in_text && shownFold.statement_before === "[148] ",
      `showing words recorded with a run of two spaces are still in their text once it is wrapped again, read through the fold of both (${shownFold.newer_edited}, ${shownFold.shown_by_in_text}, ${shownFold.shown_by_before})`);
    // Review pass 7. White space at a quote's own ends, which 151's CHECK admits and a raw caller's row can carry.
    // The listing's catalog comment says a quote is read with "white space at either end folded", and no row held
    // it: with the trim taken out of either arm every row passed. What the listing does with such a quote, as it
    // stands. In a text that has not moved it is shown where its characters stand, its own spaces among them. Once
    // the text has moved it is asked for whole words as recorded, which a letter beside its space fails; then it is
    // read through the fold, its ends trimmed, and is still in its text, with no context, though the text holds its
    // characters as they were. The pass writes no such run since SMD-4529 (a run never starts or ends on white
    // space); whether the store refuses a raw caller's is SMD-5350.
    const ENDS_O = await cap("[148] ends: plan the count stands at 40 now, and the rest", 136), ENDS_N = await cap("[148] ends: status the count is 52 by June", 137);
    const pEnds = await part(ENDS_O, ENDS_N, "older", " the count stands at 40 ", " the count is 52 ", "updates", "[148] reason ends");
    const endsUnmoved = await quotesOf(pEnds);
    await edit(ENDS_O, "[148] ends: plan the count stands at 40 now, and the rest (checked)");
    await edit(ENDS_N, "[148] ends: status the count is 52 by June (checked)");
    const endsRow = byId(await list("pending", 100, JUDGE)).get(pEnds), endsMoved = await quotesOf(pEnds);
    assert(endsRow?.statement === " the count stands at 40 " && endsRow.shown_by === " the count is 52 "
        && endsUnmoved === JSON.stringify([true, "] ends: plan", "now, and the", true, "ends: status", "by June"])
        && endsRow.older_edited && endsRow.newer_edited && endsMoved === JSON.stringify([true, null, null, true, null, null]),
      `a statement and showing words recorded with white space at both ends are shown in their unmoved texts where their characters stand, and once each text has moved are read through the fold with the white space at either end folded: still in their texts, with no context (${endsUnmoved} → ${endsMoved})`);
    // Review pass 4. Whether a thought's text goes on beyond its head, at the edge: a text of 200 characters does
    // not, and one of 201 does, by the text's own length (the longer one holds a run of two spaces, so its fold
    // is 200 long: the fold's length said nothing followed).
    const H200 = `[148] exact ${"e".repeat(188)}`, H201 = `[148] exactly  ${"f".repeat(186)}`;
    const HO = await raw(H200), HN = await raw(H201);
    const pH = await part(HO, HN, "older", "exact", "exactly", "updates", "[148] reason head");
    const heads = byId(await list("pending", 100, JUDGE)).get(pH)!;
    assert(H200.length === 200 && H201.length === 201 && heads.older_head === H200 && heads.older_head_more === false && heads.newer_head === H201.slice(0, 200) && heads.newer_head_more === true,
      `a thought of 200 characters is all in its head, and one of 201 goes on beyond it (${heads.older_head.length}: ${heads.older_head_more}; ${heads.newer_head.length}: ${heads.newer_head_more})`);
    // Review pass 5. Each side's flag at both lengths: the row above puts the 200 on the older side and the 201 on the
    // newer alone, so a newer text of exactly 200 said to go on, and an older one of 201 said not to, each passed.
    const HEAD_O2 = await raw(`[148] exactly  ${"g".repeat(186)}`), HEAD_N2 = await raw(`[148] exact ${"h".repeat(188)}`);
    const pHead2 = await part(HEAD_O2, HEAD_N2, "older", "exactly", "exact", "updates", "[148] reason head twin");
    const heads2 = byId(await list("pending", 100, JUDGE)).get(pHead2);
    assert(heads2?.older_head.length === 200 && heads2.older_head_more === true && heads2.newer_head.length === 200 && heads2.newer_head_more === false,
      `…and the other way round: an older thought of 201 characters goes on beyond its head, and a newer one of 200 does not (${heads2?.older_head_more}; ${heads2?.newer_head_more})`);
    // Review pass 5. The newer side's trust and superseder: the rows above give both to the older side alone, and
    // with the newer side's two columns read as NULL every row passed. Its showing words stand at another place than
    // the statement, with nine characters after them: what follows them is counted from their own place.
    const GATE_N_TEXT = "[148] a later page an importer copied in says the gate is shut, for now";
    const GATE_O = await cap("[148] the gate was open on Friday", 130), GATE_N = await cap(GATE_N_TEXT, 131, "ingested");
    const pGate = await part(GATE_O, GATE_N, "older", "the gate was open on Friday", "the gate is shut", "updates", "[148] reason gate");
    const gateLater = await later("14100000-0000-4000-8000-000000000009", "[148] a thought that replaces the later page", "2031-08-01T00:00:00Z", GATE_N);
    const gate = async (context: number) => byId(await list("pending", 100, JUDGE, { context })).get(pGate);
    const mirrored = await gate(12), follows = GATE_N_TEXT.length - (GATE_N_TEXT.indexOf("the gate is shut") + "the gate is shut".length);
    assert(mirrored?.newer_trust === "ingested" && mirrored.older_trust === (await trustOf(GATE_O)) && mirrored.older_trust !== "ingested"
        && mirrored.newer_superseded_by === gateLater && mirrored.older_superseded_by === null
        && follows === 9 && (await gate(follows))?.shown_by_more_after === false && (await gate(follows - 1))?.shown_by_more_after === true,
      `the newer side carries its own trust and the thought that supersedes it, as the older side does, and what follows the showing words is counted from their own place (${mirrored?.older_trust}/${mirrored?.newer_trust}; ${mirrored?.newer_superseded_by === gateLater}; ${follows} follow)`);
    // Review pass 5. A quote at its text's first character: every other text here begins "[148] " ahead of its quote,
    // and twelve readings of a place of 1 as no place passed. Both quotes here begin their texts; 22 characters
    // follow the showing words, so a context of 21 is cut and one of 22 reaches the text's end.
    const KILN_O = await cap("[148] the kiln is hot today", 132), KILN_N = await cap("[148] the kiln cooled by noon, and the rest", 133);
    const pKiln = await part(KILN_O, KILN_N, "older", "[148] the kiln is hot", "[148] the kiln cooled", "updates", "[148] reason first");
    const kiln = async (context: number) => {
      const r = byId(await list("pending", 100, JUDGE, { context })).get(pKiln);
      return JSON.stringify(r ? [r.statement_in_text, r.statement_before, r.statement_more_before, r.statement_after, r.statement_more_after, r.shown_by_in_text, r.shown_by_before, r.shown_by_more_before, r.shown_by_after, r.shown_by_more_after] : "not listed");
    };
    assert((await kiln(12)) === JSON.stringify([true, "", false, " today", false, true, "", false, " by noon, an", true])
        && (await kiln(21)) === JSON.stringify([true, "", false, " today", false, true, "", false, " by noon, and the res", true])
        && (await kiln(22)) === JSON.stringify([true, "", false, " today", false, true, "", false, " by noon, and the rest", false]),
      `a quote that begins its text is in it, with an empty context before it that is not cut, and what follows it is cut or whole by the text's own length (${await kiln(12)})`);
    // …and through the fold: each text written again in other capitals still says its quote, from its first character.
    await edit(KILN_O, "[148] THE KILN is hot today");
    await edit(KILN_N, "[148] THE KILN cooled by noon, and the rest");
    assert((await kiln(12)) === JSON.stringify([true, null, null, null, null, true, null, null, null, null]),
      `…and one its text holds from its first character in other capitals is in its text too, with no context (${await kiln(12)})`);
    // Review pass 5. A moved text is read as it is written, through 016's fold of capitals and white space alone, and
    // not through the fold of markup and typography the pass reads a quote by: an edit that only sets one word of the
    // statement in bold reads as having taken the statement out. Said in the file's header; SMD-5351 is the cure.
    const VANE_O = await cap("[148] the vane points north today", 134), VANE_N = await cap("[148] the vane was turned south at noon", 135);
    const pVane = await part(VANE_O, VANE_N, "older", "the vane points north", "the vane was turned south", "updates", "[148] reason vane");
    await edit(VANE_O, "[148] the **vane** points north today");
    const vane = byId(await list("pending", 100, JUDGE)).get(pVane);
    assert(vane?.older_edited === true && vane.statement_in_text === false && vane.statement_before === null && vane.shown_by_in_text === true && vane.newer_edited === false,
      `a statement whose text an edit only re-marked, one word set in bold, reads as no longer in its text: a moved text is read by its characters and 016's fold, not by the pass's fold of markup (${vane?.older_edited}, ${vane?.statement_in_text})`);

    // Review pass 2. The page's fingerprint is 016's rule written out, a measured trade, and nothing held the copy to
    // the function. Texts a fold could read another way each read unmoved against content_fingerprint_of's own
    // answer, which the part's write takes. A later file that changes what the function folds fails this row until
    // the listing is redefined with it: by the function's own source, read here (review pass 4: the eight texts
    // alone passed for five of eleven changed folds a reviewer tried, curly quotes and a soft hyphen among them,
    // which none of the eight holds).
    const fpSource = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'content_fingerprint_of(text)'::regprocedure`)).s).trim();
    const AWKWARD = ["[148] lantern a\u00a0no-break space", "[148] lantern zero\u200bwidth", "[148] lantern narrow\u202fno-break", "[148] lantern composed \u00e9t\u00e9", "[148] lantern decomposed e\u0301te\u0301", "[148] lantern form\ffeed and line\u2028separator", "[148] lantern \u3000ideographic space\u3000", "[148] lantern CAPITALS \t and\n breaks  "];
    const misread: string[] = [];
    for (const [i, t] of AWKWARD.entries()) {
      const ao = await raw(t), an = await raw(`[148] the lantern went out, ${i}`);
      const pa = await part(ao, an, "older", "lantern", "went out", "updates", `[148] reason awkward ${i}`);
      const r = byId(await list("pending", 100, JUDGE)).get(pa);
      if (!r || r.older_edited || r.newer_edited) misread.push(JSON.stringify(t));
    }
    assert(misread.length === 0 && fpSource === FINGERPRINT_RULE,
      `the page's own fingerprint agrees with content_fingerprint_of on ${AWKWARD.length} texts a fold could read another way, a no-break space, a zero-width space, composed and decomposed letters and an ideographic space among them, and the function is the one the copy was written from, its source word for word (${misread.length ? `read as moved: ${misread.join(", ")}` : "each unmoved"}; its last definer ${lastDefinerOf("content_fingerprint_of")}; ${fpSource === FINGERPRINT_RULE ? "the rule as copied" : fpSource.slice(0, 120)})`);

    // A re-apply is a no-op: one function of each name, the index as it was, the listing the same.
    const before = JSON.stringify(await list(null, 50, JUDGE));
    const again = await reapply(file.slice(0, 4));
    assert(again === file && (await functionsNamed("list_settled_parts")) === 1 && (await functionsNamed("ob1_quote_place")) === 1 && (await functionsNamed("ob1_part_quote_place")) === 1 && JSON.stringify(await list(null, 50, JUDGE)) === before
        && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM pg_indexes WHERE tablename = 'settled_parts' AND indexname = 'settled_parts_listing_idx'`)).c === 1,
      `a re-apply is a no-op: one listing, one of each helper, one index, the listing as it was (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    // The parts go with their thoughts (151's cascade), and their lineage rows with them.
    await db.exec(`DELETE FROM thoughts WHERE ${MINE}`);
    const left = (await one<{ c: number }>(`SELECT (SELECT count(*) FROM thoughts WHERE content LIKE '%[148]%')::int + (SELECT count(*) FROM settled_parts WHERE reason LIKE '[148]%')::int AS c`)).c;
    assert(left === 0, `the section leaves no thought and no part of its own behind (${left})`);
    await db.exec(`DELETE FROM ob1_agents WHERE label IN ('[148] op', '[148] late', '[148] renamed', '[148] renamed away')`);
  }
}

console.log("\n[149] Migration 164: the settled parts that stand on a thought — settled_parts_on gives, for each thought asked for, its accepted parts whose statement its text still says, read as the part's identity reads a statement; the first few of each in the order the text says them, with how many stand in all; each with its own words and the other thought of the pair; a pending, rejected or stale part on no read, and a statement edited out of its thought on none; through an index on the holder for accepted rows (SMD-4446 PR 3c)");
{
  const file = files.find((f) => f.endsWith("_parts_on_thoughts.sql")) ?? "no _parts_on_thoughts.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const SIG = "settled_parts_on(uuid[], int)";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("settled_parts_on", "record_settled_part", "review_settled_part", "update_thought");
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[149]%'`);
  await db.exec(`SELECT set_agent_kind('[149] op', 'operator')`);

  try {
    // The shape, a cell for each thing held, so a failure names its cell. Review pass 4: one assert of some
    // twenty-four conjuncts stood here, its message naming none, and half of them pinned the source's text for what
    // the read costs and answers: how often a helper's name stands in it, that position( does not, two MATERIALIZED,
    // one call written out, the literal 500. A body that answered and cost the same failed them, and a comment
    // naming a helper would have. Those are out: the cost is held by counting calls, below, and the answers by the
    // rows. What stays is what no row can see: the catalog's facts, the sentinels, and the two clauses a plan is
    // read from, which a brain this small plans with no index scan; test-upgrade [20cz] measures the plan on 600 thoughts.
    const meta = await one<{ d: boolean; v: string; cols: string; cfg: string | null }>(`SELECT p.prosecdef AS d, p.provolatile AS v, array_to_string(p.proconfig, ',') AS cfg,
        array_to_string(array(SELECT n FROM unnest(p.proargnames, p.proargmodes) AS u(n, m) WHERE m = 't'), ',') AS cols FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    const COLS = "holder_id,id,statement,shown_by,word,word_group,other_is,other_id,other_created_at,other_trust,other_head,judged_at,accepted_at,holder_edited,shown_by_in_text,place,total";
    const index = (await one<{ d: string | null }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'settled_parts_accepted_holder_idx'`))?.d ?? "";
    const cells: [string, boolean][] = [
      ["one function", (await functionsNamed("settled_parts_on")) === 1],
      ["SECURITY INVOKER", meta.d === false],
      ["STABLE", meta.v === "s"],
      [`its ${COLS.split(",").length} columns in order`, meta.cols === COLS],
      [`its comment naming ${NUM}`, new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(comment) && comment.includes(`(${NUM}, SMD-4446)`)],
      ["the three sentinels", /ob1:parts-on-a-thought/.test(body) && /ob1:a-holder-is-read-once/.test(body) && /ob1:a-part-shows-while-its-thought-says-it/.test(body)],
      // Planned once a connection, and 098's bound on a lock's wait (review pass 4), in the order the file sets them.
      ["its two settings", meta.cfg === "plan_cache_mode=force_generic_plan,lock_timeout=200ms"],
      ["the index on the holder for accepted rows", /ON (public\.)?settled_parts USING btree \(holder_id\) WHERE \(status = 'accepted'(::text)?\)$/.test(index)],
      // The read asks the index's own terms: the status and the holder, and nothing that would read the rest of the table.
      ["the read asking by that index's terms", /WHERE s\.status = 'accepted' AND s\.holder_id = ANY\(p_ids\)/.test(body)],
      // …and gives its rows in one order: by thought, then where its text says each, then the part's id.
      ["its rows in one order", /ORDER BY g\.holder_id, g\.place, g\.id;\s*END\s*$/.test(body)],
    ];
    const broken = cells.filter(([, held]) => !held).map(([name]) => name);
    assert(broken.length === 0,
      `one settled_parts_on: ${cells.map(([name]) => name).join(", ")} (${broken.length ? `NOT SO: ${broken.join("; ")}` : "each holds"}; ${meta.d}/${meta.v}/${meta.cfg}; ${index.slice(-70)})`);

    // Review pass 4. The read looks for a quote through 016's fold written out, and takes "moved" from 016's
    // function: one rule in two places, as in 163's listing, which [148] holds the same way. Every fold in the body
    // is by the rule's own pattern, and the function is the one the copies were written from, its source word for
    // word. A later file that changes what the function folds fails here until this read is redefined with it (no
    // row of this section or of [20cz] failed for one the fourth code review simulated).
    const code = stripSqlComments(body);
    const folds = code.split("regexp_replace(").length - 1, byRule = code.split(", '\\s+', ' ', 'g')").length - 1;
    const ruleSource = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'content_fingerprint_of(text)'::regprocedure`)).s).trim();
    assert(folds === 4 && byRule === folds && ruleSource === FINGERPRINT_RULE,
      `the fold the read writes out is the one content_fingerprint_of says "moved" by: four folds in the body, each by the rule's own pattern, and the function the one the read was written from, its source word for word (${folds} folds, ${byRule} by the pattern; its last definer ${lastDefinerOf("content_fingerprint_of")}; ${ruleSource === FINGERPRINT_RULE ? "the rule as copied" : ruleSource.slice(0, 120)})`);

    type Row = {
      holder_id: string; id: string; statement: string; shown_by: string; word: string; word_group: string; other_is: string; other_id: string; other_created_at: Date | string | null;
      other_trust: string | null; other_head: string; judged_at: Date | string | null; accepted_at: Date | string | null; holder_edited: boolean; shown_by_in_text: boolean; place: number; total: number;
    };
    const on = (ids: (string | null)[] | null, per?: number | null) =>
      per === undefined ? q<Row>(`SELECT * FROM settled_parts_on($1::uuid[])`, [ids]) : q<Row>(`SELECT * FROM settled_parts_on($1::uuid[], $2::int)`, [ids, per]);
    const JUDGE = "consolidate:stub+writer@p4d6";
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer" });
    type T = { id: string };
    const cap = async (content: string, at: number, event?: Record<string, unknown>) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL, ...(event ? { event } : {}) }), unit(at)])).r.id;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    type Rec = { action?: string; id?: string };
    const part = async (o: string, n: string, holder: string, statement: string, shown: string, word: string) => {
      const r = (await one<{ r: Rec }>(`SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, '[149] a reason', $7, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $1::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $2::uuid)), $8::jsonb) AS r`,
        [o, n, holder, statement, shown, word, JUDGE, RECIPE])).r;
      if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    const OP = (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[149] op'`)).id;
    const decide = async (id: string, decision: string) => {
      const r = (await one<{ r: { ok?: boolean; status?: string } }>(`SELECT review_settled_part($1::uuid, $2, '[149] a note', $3::jsonb, true) AS r`, [id, decision, JSON.stringify({ name: "[149] op", agent_id: OP })])).r;
      await db.exec(`SELECT set_config('ob1.actor', '', false)`);
      if (r.ok !== true) throw new Error(`not decided: ${JSON.stringify(r)}`);
    };

    // One pair, the older thought holding four statements and the newer one; the parts recorded out of the order the
    // older text says them, so the read's order is the text's and not the rows'.
    const O1 = await cap("[149] The exporter ships on Friday. The count stands at 40. The review is open. The budget is 10k. Once more: The count stands at 40.", 90);
    const N1 = await cap("[149] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday; the budget went to 12k", 91, { trust: "ingested" });
    const pCount = await part(O1, N1, "older", "The count stands at 40", "the count is 52 now", "updates");
    const pShip = await part(O1, N1, "older", "The exporter ships on Friday", "the exporter shipped on Thursday", "implements");
    const pReview = await part(O1, N1, "older", "The review is open", "the review closed on Monday", "resolves");
    const pBudget = await part(O1, N1, "older", "The budget is 10k", "the budget went to 12k", "revises");
    const pNewer = await part(O1, N1, "newer", "the budget went to 12k", "The budget is 10k", "corrects");

    // Before any decision: a pending part is on no read.
    const none = await on([O1, N1], 50);
    await decide(pCount, "accept"); await decide(pShip, "accept"); await decide(pNewer, "accept"); await decide(pBudget, "reject");
    const first = await on([O1, N1], 50);
    const mine = first.filter((r) => r.holder_id === O1), theirs = first.filter((r) => r.holder_id === N1);
    const [ship, count] = mine;
    // Review pass 5: a cell for each thing held, as the shape row above has them since review pass 4. One assert
    // joined these twenty-seven conditions under a message that named none: a body wrong in any one column failed
    // it with the passing run's words.
    const newerPart = theirs[0];
    const firstCells: [string, boolean][] = [
      ["none on any read before an accept", none.length === 0],
      ["two on the older thought and one on the newer", mine.length === 2 && theirs.length === 1],
      ["a pending and a rejected part on none", !first.some((r) => r.id === pReview || r.id === pBudget)],
      ["the first part its own words", ship !== undefined && ship.id === pShip && ship.statement === "The exporter ships on Friday" && ship.shown_by === "the exporter shipped on Thursday"],
      ["its word and its group", ship !== undefined && ship.word === "implements" && ship.word_group === "done_or_settled"],
      ["the other thought: which of the pair, its id and its trust", ship !== undefined && ship.other_is === "newer" && ship.other_id === N1 && ship.other_trust === "ingested"],
      ["the other thought's first words", ship !== undefined && ship.other_head === "[149] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday; the budget went to 12k"],
      ["its three times given", ship !== undefined && ship.other_created_at !== null && ship.judged_at !== null && ship.accepted_at !== null],
      ["its two flags", ship !== undefined && ship.holder_edited === false && ship.shown_by_in_text === true],
      ["how many stand on its thought", ship !== undefined && Number(ship.total) === 2],
      ["a newer holder's part names the older thought, with no trust given", newerPart !== undefined && newerPart.id === pNewer && newerPart.other_is === "older" && newerPart.other_id === O1 && newerPart.other_trust === null],
      ["…its group and its total", newerPart !== undefined && newerPart.word_group === "no_longer_holds" && Number(newerPart.total) === 1],
      // Review pass 1: whether a NEWER holder's text has moved is read against the newer fingerprint (no row read it).
      ["…and its own text is not said edited", newerPart !== undefined && newerPart.holder_edited === false && newerPart.shown_by_in_text === true],
    ];
    const firstBroken = firstCells.filter(([, held]) => !held).map(([name]) => name);
    assert(firstBroken.length === 0,
      `with none accepted, none on any read; then the accepted parts alone, a pending and a rejected one on none: each with its own words, its word and group, the other thought of the pair (which it is, its trust, its first words), its times, and how many stand on its thought; a newer holder's part names the older as the other, and its own text is not said edited (${firstBroken.length ? `NOT SO: ${firstBroken.join("; ")}` : "each holds"}; ${none.length} → ${mine.length} + ${theirs.length})`);

    // The order is the text's: the exporter (said first) before the count, though the count's row is the older; a
    // statement the text says twice stands at its first place.
    assert(count.id === pCount && Number(ship.place) === "[149] ".length + 1 && Number(count.place) === "[149] The exporter ships on Friday. ".length + 1 && Number(ship.place) < Number(count.place),
      `the parts of one thought come in the order its text says them, not the order they were recorded in, and a statement said twice stands at its first place (${ship.place}, ${count.place})`);

    // A stale part is on no read either: a rebuild's mark says it is to be judged again.
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [pReview]);
    const withStale = await on([O1], 50);
    await db.query(`UPDATE settled_parts SET status = 'pending' WHERE id = $1::uuid`, [pReview]);
    await decide(pReview, "accept");
    const three = await on([O1], 50);
    assert(withStale.length === 2 && three.length === 3 && three.map((r) => r.id).join() === [pShip, pCount, pReview].join() && three.every((r) => Number(r.total) === 3),
      `a stale part is on no read; accepted, it joins the others in its place in the text, and each row counts the three (${withStale.length} → ${three.map((r) => r.place).join(", ")})`);

    // How many of each thought: three by default and for NULL, as many as asked from one to fifty, one below one; the
    // total says how many stand whatever is shown.
    const per = async (n: number | null | undefined) => { const r = await on([O1], n); return `${r.length}/${r[0] ? Number(r[0].total) : 0}`; };
    const BULK_O = await cap(`[149] bulk: ${Array.from({ length: 52 }, (_, i) => `item ${String(i + 1).padStart(2, "0")} stands;`).join(" ")}`, 92);
    const BULK_N_TEXT = `[149] bulk, later: every item was closed. ${"z".repeat(520)}`;
    const BULK_N = await cap(BULK_N_TEXT, 93);
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                    SELECT $1::uuid, $2::uuid, 'older', 'item ' || lpad(g::text, 2, '0') || ' stands', 'every item was closed', 'resolves', '[149] bulk', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00+00', 'accepted', timestamptz '2026-10-02 00:00:00+00'
                      FROM generate_series(1, 52) g`, [BULK_O, BULK_N, JUDGE]);
    const bulk = await on([BULK_O], 1000), two = await on([O1, BULK_O], 2);
    assert((await per(undefined)) === "3/3" && (await per(null)) === "3/3" && (await per(2)) === "2/3" && (await per(1)) === "1/3" && (await per(0)) === "1/3" && (await per(-4)) === "1/3"
        && bulk.length === 50 && Number(bulk[0].total) === 52 && bulk[0].statement === "item 01 stands" && bulk[49].statement === "item 50 stands"
        && two.filter((r) => r.holder_id === O1).length === 2 && two.filter((r) => r.holder_id === BULK_O).length === 2 && two.filter((r) => r.holder_id === BULK_O).every((r) => Number(r.total) === 52)
        // Three of a thought that holds fifty-two, by default and for NULL; the other thought's first 500 characters,
        // the length the reads title a thought from (review pass 1: 200); the row's own two times.
        && (await on([BULK_O])).length === 3 && (await on([BULK_O], null)).length === 3 && bulk[0].other_head === BULK_N_TEXT.slice(0, 500) && bulk[0].other_head.length === 500
        && new Date(String(bulk[0].judged_at)).toISOString() === "2026-10-01T00:00:00.000Z" && new Date(String(bulk[0].accepted_at)).toISOString() === "2026-10-02T00:00:00.000Z",
      `three parts of a thought by default and for NULL, as many as asked from one to fifty and one below one, each thought counted apart; the total says how many stand whatever is shown; the other thought's first 500 characters, and the part's own two times, judged and accepted (${await per(undefined)}, ${await per(2)}, ${await per(0)}; ${bulk.length} of ${bulk[0]?.total})`);

    // What is asked: a thought with none, an id that is no thought, NULL and an empty list give no row; an id asked
    // twice gives its parts once; a NULL among the ids is passed over.
    const BARE = await cap("[149] a thought no part names", 94);
    assert((await on([BARE], 50)).length === 0 && (await on(["00000000-0000-4000-8000-0000000000aa"], 50)).length === 0 && (await on(null, 50)).length === 0 && (await on([], 50)).length === 0
        && (await on([O1, O1, null, BARE], 50)).length === 3,
      "a thought with no part, an id that is no thought, NULL and an empty list give no row; an id asked twice gives its parts once, and a NULL among the ids is passed over");

    // The fold: a text edited in capitals and spacing alone still says the statement, as the part's identity reads
    // it. Its fingerprint has not moved, and the part's place is its place in the folded text. Both places the text
    // says it are edited, so the statement is found through the fold alone.
    await edit(O1, "[149] The exporter ships on Friday. THE   COUNT stands at 40. The review is open. The budget is 10k. Once more: the COUNT  stands at 40.");
    const folded = await on([O1], 50);
    assert(folded.length === 3 && folded.map((r) => r.id).join() === [pShip, pCount, pReview].join() && folded.every((r) => r.holder_edited === false)
        && Number(folded[1].place) === "[149] the exporter ships on friday. ".length + 1,
      `a text edited in capitals and spacing alone still says its statement: the part stands, in its place among the others, and its thought does not read as edited (${folded.map((r) => r.place).join(", ")})`);
    // Edited elsewhere: the parts stand, and each says its thought has moved since it was judged.
    await edit(O1, "[149] The exporter ships on Friday. THE   COUNT stands at 40. The review is open. The budget is 10k. A line added later.");
    const elsewhere = await on([O1], 50);
    // Edited out: the statement leaves its thought, and the part is on no read. Its row stays, accepted, and the
    // listing still has it.
    await edit(O1, "[149] The exporter ships on Friday. The count was taken again. The review is open. The budget is 10k. A line added later.");
    const out = await on([O1], 50);
    const kept = await one<{ status: string; listed: number }>(`SELECT s.status, (SELECT count(*)::int FROM list_settled_parts('accepted', 200) l WHERE l.id = s.id AND NOT l.statement_in_text) AS listed FROM settled_parts s WHERE s.id = $1::uuid`, [pCount]);
    assert(elsewhere.length === 3 && elsewhere.every((r) => r.holder_edited === true)
        && out.map((r) => r.id).join() === [pShip, pReview].join() && out.every((r) => Number(r.total) === 2 && r.holder_edited === true) && kept.status === "accepted" && kept.listed === 1,
      `a text edited elsewhere keeps its parts, each saying its thought has moved; a statement edited out of its thought is on no read and is not counted, while its row stays accepted and the listing still has it, its quote said gone (${elsewhere.length} → ${out.length} of ${out[0]?.total})`);

    // Review pass 1: standing is read from the words at each read. A statement that left its thought and is in it
    // again is shown again, by the judgement made before it left: nothing acted on the accepted part meanwhile. Then
    // out once more, for the rows below.
    await edit(O1, "[149] The exporter ships on Friday. A new line. The count stands at 40. The review is open. The budget is 10k. A line added later.");
    const back = await on([O1], 50);
    await edit(O1, "[149] The exporter ships on Friday. The count was taken again. The review is open. The budget is 10k. A line added later.");
    assert(back.map((r) => r.id).join() === [pShip, pCount, pReview].join() && back.every((r) => Number(r.total) === 3 && r.holder_edited === true) && (await on([O1], 50)).length === 2,
      `a statement that left its thought and is in it again is shown settled again, by the judgement made before it left, its thought said to have moved; out again, it is on no read (${out.length} → ${back.length} → 2)`);

    // The other thought's side. Its words in other capitals and spacing are still its words, as the fold reads
    // them; edited out, the row says so, and the part still stands on its holder.
    await edit(N1, "[149] THE EXPORTER   shipped on thursday; the count is 52 now; the review closed on Monday; the budget went to 12k");
    const shownFolded = (await on([O1], 50))[0], newerFolded = (await on([N1], 50))[0];
    await edit(N1, "[149] the exporter went out early; the count is 52 now; the review closed on Monday; the budget went to 12k");
    const shown = await on([O1], 50), newerMoved = (await on([N1], 50))[0];
    // Review pass 1: N1 holds a part of its own (pNewer). Its text in other capitals and spacing has not moved; with
    // other words it has, and the part says so, read against the NEWER fingerprint.
    assert(newerFolded?.id === pNewer && newerFolded.holder_edited === false && newerMoved?.id === pNewer && newerMoved.holder_edited === true && newerMoved.shown_by_in_text === true,
      `a part the newer thought holds says its thought has moved once that text's words change, and not for capitals and spacing alone (${newerFolded?.holder_edited} → ${newerMoved?.holder_edited})`);
    assert(shownFolded.id === pShip && shownFolded.shown_by_in_text === true && shown.length === 2 && shown[0].id === pShip && shown[0].shown_by_in_text === false && shown[0].shown_by === "the exporter shipped on Thursday" && shown[1].shown_by_in_text === true
        && shown[0].other_head.startsWith("[149] the exporter went out early"),
      `the words that show a part in other capitals and spacing are still in the other thought, as the fold reads them; edited out of it, the part still stands on its holder, with the words as its row keeps them, said to be no longer in that text, and the other thought's first words as they are now (${shown[0].shown_by_in_text}, ${shown[1].shown_by_in_text})`);

    // The other thought deleted takes the part with it (151's cascade): nothing stands on the holder.
    const before = (await on([BULK_O], 50)).length;
    await db.query(`SELECT delete_thought($1::uuid)`, [BULK_N]);
    assert(before === 50 && (await on([BULK_O], 50)).length === 0, `a part goes with either of its thoughts: the other thought deleted, nothing stands on the holder (${before} → 0)`);

    // Nothing here superseded a thought, and the parts are those written less the pair deleted. This is 151's
    // behaviour, an accept that points at nothing and a cascade, and not the read's (review pass 4: the row said "no
    // read having moved one", and held nothing of the read). The read cannot write: it is STABLE, which the shape
    // row holds, and Postgres refuses a write in such a function (run on PostgreSQL 16: 0A000).
    const marks = await one<{ pointed: number; rows: number }>(`SELECT (SELECT count(*)::int FROM thoughts WHERE content LIKE '[149]%' AND supersedes IS NOT NULL) AS pointed, (SELECT count(*)::int FROM settled_parts WHERE reason LIKE '[149]%') AS rows`);
    assert(marks.pointed === 0 && marks.rows === 5, `no accept of the section superseded a thought, and the parts' rows are those written less the deleted pair's: five (${marks.pointed}, ${marks.rows})`);

    // Review pass 1: a part stands on its thought while the text says its statement as whole words, the pass's own
    // rule (163's ob1_quote_place): an edit that leaves the statement inside a longer word or number takes the part
    // off the read, read exactly or through the fold, where a plain substring kept it. The showing words likewise.
    const WO = await cap("[149] The tally is 5 today. It is Compatible with PostgreSQL 16. Untested on staging; later tested on staging.", 96);
    const WN = await cap("[149] the tally rose to 9; the fleet moved to PostgreSQL 17", 97);
    const pTally = await part(WO, WN, "older", "The tally is 5", "the tally rose to 9", "updates");
    const pCompat = await part(WO, WN, "older", "Compatible with PostgreSQL 16", "moved to PostgreSQL 17", "updates");
    const pTested = await part(WO, WN, "older", "tested on staging", "the fleet moved", "resolves");
    for (const id of [pTally, pCompat, pTested]) await decide(id, "accept");
    const standW = await on([WO], 10);
    // "tested on staging" is first said inside "Untested": its place is the later one, as whole words.
    const testedW = standW.find((r) => r.id === pTested);
    await edit(WO, "[149] THE tally is 52 today. It is Incompatible with PostgreSQL 16. Untested on staging; later Tested on staging.");
    await edit(WN, "[149] the tally rose to 90; the fleet moved to PostgreSQL 17");
    const afterW = await on([WO], 10);
    const stillW = afterW.find((r) => r.id === pTested);
    assert(standW.map((r) => r.id).join() === [pTally, pCompat, pTested].join() && standW.every((r) => r.shown_by_in_text && Number(r.total) === 3)
        && testedW !== undefined && Number(testedW.place) === "[149] The tally is 5 today. It is Compatible with PostgreSQL 16. Untested on staging; later ".length + 1
        && afterW.length === 1 && stillW !== undefined && Number(stillW.total) === 1 && stillW.holder_edited === true && stillW.shown_by_in_text === true,
      `a part stands on its thought while the text says its statement as whole words: one first said inside a longer word stands at its later place; edited inside a longer word ("Incompatible") or number ("52") two parts leave the read, exactly and through the fold, and one still said as whole words in other capitals stays (${standW.length} → ${afterW.length}; place ${testedW?.place})`);
    // The showing words by the same rule, on a part still standing: "the tally rose to 9" is not said by "rose to 90".
    const pMoved = await part(WO, WN, "older", "Untested on staging", "the tally rose to 90", "updates");
    await decide(pMoved, "accept");
    await edit(WN, "[149] the tally rose to 900; the fleet moved to PostgreSQL 17");
    const shownW = await on([WO], 10);
    assert(shownW.length === 2 && shownW.find((r) => r.id === pMoved)?.shown_by_in_text === false && shownW.find((r) => r.id === pTested)?.shown_by_in_text === true,
      `the words that show a part are read as whole words too: showing words an edit ran on into a longer number are no longer in the other text, and others still are (${shownW.map((r) => r.shown_by_in_text).join("/")})`);

    // Review pass 1: every place is on one scale, the folded text's. A part found as written was placed by its offset
    // in the text and one found through the fold by its offset in the folded text: with thirty spaces before the
    // first statement and the second edited in capitals alone, the second (folded place 36) came before the first
    // (47 as written), and a read of one showed the lamp where the text says the gate first.
    const SO = await cap(`[149] one scale.${" ".repeat(30)}The gate is shut. The lamp is lit.`, 100), SN = await cap("[149] the gate was opened and the lamp put out", 101);
    const pGate = await part(SO, SN, "older", "The gate is shut", "the gate was opened", "updates"), pLamp = await part(SO, SN, "older", "The lamp is lit", "the lamp put out", "updates");
    await decide(pGate, "accept"); await decide(pLamp, "accept");
    await edit(SO, `[149] one scale.${" ".repeat(30)}The gate is shut. the LAMP is lit.`);
    const scaled = await on([SO], 50), scaledOne = await on([SO], 1);
    assert(scaled.map((r) => r.id).join() === [pGate, pLamp].join() && scaled.every((r) => r.holder_edited === false && Number(r.total) === 2)
        && Number(scaled[0].place) === "[149] one scale. ".length + 1 && Number(scaled[1].place) === "[149] one scale. the gate is shut. ".length + 1 && scaledOne.length === 1 && scaledOne[0].id === pGate,
      `every part of a thought is placed on one scale, the folded text's: a statement found as written after a long run of white space still comes before one an edit of capitals left to the fold, and a read of one shows the text's first (${scaled.map((r) => r.place).join(", ")}; ${scaledOne[0]?.id === pGate})`);

    // ...and in the other thought's text alone: the holder's own text saying the same words does not keep them shown.
    const HO = await cap("[149] The valve is open. The valve was shut, they said.", 98), HN = await cap("[149] The valve was shut in May", 99);
    const pValve = await part(HO, HN, "older", "The valve is open", "The valve was shut", "updates");
    await decide(pValve, "accept");
    const valveBefore = (await on([HO]))[0]?.shown_by_in_text;
    await edit(HN, "[149] The valves were shut in May");
    const valveAfter = (await on([HO]))[0]?.shown_by_in_text;
    assert(valveBefore === true && valveAfter === false, `the showing words are read in the other thought's text alone: the holder's own text saying them does not keep them shown (${valveBefore} -> ${valveAfter})`);

    // Review pass 2: the other thought's time is the OTHER thought's. Both thoughts of a pair are moved back, by ten
    // days and by five, so neither time is the holder's, nor when the part was judged or accepted: a read that gave
    // any of those in this column passed every suite.
    const TO = await cap("[149] times: the door is open", 102), TN = await cap("[149] times: the door was closed", 103);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '10 days' WHERE id = $1::uuid`, [TO]);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '5 days' WHERE id = $1::uuid`, [TN]);
    const pDoor = await part(TO, TN, "older", "the door is open", "the door was closed", "updates"), pDoorBack = await part(TO, TN, "newer", "the door was closed", "the door is open", "corrects");
    await decide(pDoor, "accept"); await decide(pDoorBack, "accept");
    const ms = (v: Date | string | null) => (v === null ? NaN : v instanceof Date ? v.getTime() : new Date(v).getTime());
    const capturedAt = Object.fromEntries((await q<{ id: string; at: Date | string }>(`SELECT id::text AS id, created_at AS at FROM thoughts WHERE id IN ($1::uuid, $2::uuid)`, [TO, TN])).map((r) => [r.id, ms(r.at)]));
    const [doorOn] = await on([TO], 5), [doorBackOn] = await on([TN], 5);
    assert(doorOn?.id === pDoor && doorBackOn?.id === pDoorBack && ms(doorOn.other_created_at) === capturedAt[TN] && ms(doorBackOn.other_created_at) === capturedAt[TO] && capturedAt[TO] < capturedAt[TN]
        && ms(doorOn.other_created_at) !== ms(doorOn.judged_at) && ms(doorOn.other_created_at) !== ms(doorOn.accepted_at),
      `the other thought's time is that thought's own capture time, not the holder's and not the part's: the older's part gives the newer's, and the newer's the older's (${new Date(capturedAt[TO]).toISOString()} / ${new Date(capturedAt[TN]).toISOString()})`);

    // Review pass 2. What is looked for is the run the pass stored, and the pass takes a mark at a run's edge in with
    // it: `_count to 5` from `retry_count to 5`. PR 3a-1's second review pass made 163's helper not ask what stands
    // beside such an end, so the accepted part shows on its thought, as written and through the fold. Before it no
    // read found one, though its thought never moved.
    const MO = await cap("[149] marks: we set retry_count to 5 for the exporter.", 104), MN = await cap("[149] marks: the retry count went to 9", 105);
    const pMark = await part(MO, MN, "older", "_count to 5", "the retry count went to 9", "updates");
    await decide(pMark, "accept");
    const [marked] = await on([MO], 5);
    await edit(MO, "[149] marks: we set RETRY_COUNT to 5 for the exporter.");
    const [markedFolded] = await on([MO], 5);
    assert(marked?.id === pMark && Number(marked.place) === "[149] marks: we set retry".length + 1 && marked.holder_edited === false
        && markedFolded?.id === pMark && Number(markedFolded.place) === Number(marked.place) && markedFolded.holder_edited === false,
      `a part whose stored run begins with a mark the pass took in beside a letter shows on its thought, as written and through the fold (${marked?.place}, ${markedFolded?.place})`);

    // Review pass 3. A text the part was judged at is not judged again (163's ob1_part_quote_place; PR 3a-1's third
    // review found the listing saying "no longer in its text" of texts nobody had edited). The pass records a
    // statement by its own rule, which is not the database's at every character: a Thai statement that follows a
    // vowel sign, which this database reads as standing inside a word. Accepted, such a part stands on its unmoved
    // thought. Then by cases no class decides. A statement and showing words that each stand inside a longer number
    // in their own unmoved text are on the read. Each text is asked for whole words once it has moved, by its own
    // flag: an edit of the other thought says its words are gone and leaves the part standing, and an edit of the
    // holder takes the part off the read. For an older holder and for a newer one, whose two flags are the other way.
    const VO = await cap("[149] ระบบนี้ดีมากแล้ว ใช้งานได้", 106), VN = await cap("[149] the system was switched off in May", 107);
    const pThai = await part(VO, VN, "older", "มากแล้ว", "switched off in May", "updates");
    await decide(pThai, "accept");
    const [thaiOn] = await on([VO], 5);
    const helperOnThai = (await one<{ at: number }>(`SELECT ob1_quote_place(lower($1::text), lower($2::text)) AS at`, ["[149] ระบบนี้ดีมากแล้ว ใช้งานได้", "มากแล้ว"])).at;
    const NO = await cap("[149] seam: the count is 52 in the ledger", 108), NN = await cap("[149] seam: the count rose to 60 by June", 109);
    const pInside = await part(NO, NN, "older", "the count is 5", "the count rose to 6", "updates");
    await decide(pInside, "accept");
    const [insideOn] = await on([NO], 5);
    await edit(NN, "[149] seam: the count rose to 60 by June (checked)");
    const [otherMoved] = await on([NO], 5);
    await edit(NO, "[149] seam: the count is 52 in the ledger (checked)");
    const holderMoved = await on([NO], 5);
    const QO = await cap("[149] seam: the tally is 70 in the ledger", 110), QN = await cap("[149] seam: the tally fell to 31 by June", 111);
    const pInsideN = await part(QO, QN, "newer", "the tally fell to 3", "the tally is 7", "corrects");
    await decide(pInsideN, "accept");
    const [newerOn] = await on([QN], 5);
    await edit(QO, "[149] seam: the tally is 70 in the ledger (checked)");
    const [newerOtherMoved] = await on([QN], 5);
    await edit(QN, "[149] seam: the tally fell to 31 by June (checked)");
    const newerHolderMoved = await on([QN], 5);
    assert(thaiOn?.id === pThai && thaiOn.holder_edited === false && thaiOn.shown_by_in_text === true && Number(thaiOn.place) === "[149] ระบบนี้ดี".length + 1
        && insideOn?.id === pInside && insideOn.holder_edited === false && insideOn.shown_by_in_text === true && Number(insideOn.place) === "[149] seam: ".length + 1
        && otherMoved?.id === pInside && otherMoved.holder_edited === false && otherMoved.shown_by_in_text === false && holderMoved.length === 0
        && newerOn?.id === pInsideN && newerOn.other_is === "older" && newerOn.holder_edited === false && newerOn.shown_by_in_text === true && Number(newerOn.place) === "[149] seam: ".length + 1
        && newerOtherMoved?.id === pInsideN && newerOtherMoved.holder_edited === false && newerOtherMoved.shown_by_in_text === false && newerHolderMoved.length === 0,
      `a text the part was judged at is not judged again: an accepted part whose statement the pass took after a vowel sign stands on its unmoved thought (the helper alone says ${helperOnThai} of it here), and so does one whose statement and showing words each stand inside a longer number; each text is asked for whole words once it has moved, the other thought's saying its words are gone and the holder's taking the part off the read, for an older holder and a newer (${[thaiOn?.place, insideOn?.shown_by_in_text, otherMoved?.shown_by_in_text, holderMoved.length, newerOn?.shown_by_in_text, newerOtherMoved?.shown_by_in_text, newerHolderMoved.length].join(", ")})`);

    // The third code review, on the read's own terms: seven that no row held, each mutant passing the section.
    // The folds first. Every text above is one line of single spaces. Here a statement and its showing words are
    // stored over line breaks, and a second pair with white space at either end, on thoughts nobody edited: both
    // parts stand, at their places in the folded text, their words in the other thought. Then both thoughts are
    // wrapped again, a tab, line breaks and runs of spaces where single spaces and line breaks stood. 016 reads
    // neither as moved, and the read is the same. So the holder's fold, the statement's at every run and not the
    // first alone, the other thought's and the showing words' own each read a tab or a line break as a space, and
    // white space at either end of a stored run as nothing.
    const FO_TEXT = "[149] fold: The exporter ships\non Friday\nat noon, they said. The lamp is lit.";
    const FN_TEXT = "[149] fold: it went out\non Thursday\nat ten; the lamp was put out";
    const FO = await cap(FO_TEXT, 112), FN = await cap(FN_TEXT, 113);
    const pFold = await part(FO, FN, "older", "The exporter ships\non Friday\nat noon", "went out\non Thursday\nat ten", "updates");
    const pTrim = await part(FO, FN, "older", "\n The lamp is lit\t", "\tthe lamp was put out \n", "updates");
    await decide(pFold, "accept"); await decide(pTrim, "accept");
    const foldShape = (rows: Row[]) => rows.map((r) => `${r.id === pFold ? "fold" : r.id === pTrim ? "trim" : "another"}@${r.place}:${r.holder_edited}/${r.shown_by_in_text}/${r.total}`).join(" ");
    const foldA = foldShape(await on([FO], 5));
    const FO_WRAPPED = "[149] fold: The exporter\tships on\nFriday at\n\n noon, they said. The   lamp\nis lit.";
    const FN_WRAPPED = "[149] fold: it went out on\nThursday at\tten; the lamp\nwas put   out";
    await edit(FO, FO_WRAPPED); await edit(FN, FN_WRAPPED);
    const wrapped = await q<{ id: string; content: string }>(`SELECT id::text AS id, content FROM thoughts WHERE id IN ($1::uuid, $2::uuid)`, [FO, FN]);
    const foldB = foldShape(await on([FO], 5));
    const FOLD_HELD = `fold@${"[149] fold: ".length + 1}:false/true/2 trim@${"[149] fold: the exporter ships on friday at noon, they said. ".length + 1}:false/true/2`;
    // Review pass 7. The head of the stored showing words. FN says the lamp's words after a space, so a fold that
    // left white space at the head of the stored run still found them there: with rtrim for btrim on the showing
    // words the four sections that hold the cut passed (the review's mutant), and 151 admits such a run. A second
    // pair's other thought says the same stored run straight after a bracket, where only a run trimmed at its head
    // is found.
    const BO = await cap("[149] fold: the lamp by the door is lit.", 130), BN = await cap("[149] fold: later (the lamp was put out) by hand", 131);
    const pBracket = await part(BO, BN, "older", "the lamp by the door is lit", "\tthe lamp was put out \n", "updates");
    await decide(pBracket, "accept");
    const [bracketed] = await on([BO], 5);
    assert(foldA === FOLD_HELD && foldB === FOLD_HELD && wrapped.find((t) => t.id === FO)?.content === FO_WRAPPED && wrapped.find((t) => t.id === FN)?.content === FN_WRAPPED
        && bracketed?.id === pBracket && bracketed.shown_by_in_text === true && bracketed.holder_edited === false && Number(bracketed.total) === 1,
      `a statement and showing words stored over line breaks, and a pair stored with white space at either end, stand on thoughts nobody edited, and still do once both thoughts are wrapped again with a tab, line breaks and runs of spaces: each fold reads any white space, at every run, and none at a stored run's ends, the head of the showing words among them, which a second other thought says straight after a bracket (${foldA} | ${foldB} | ${bracketed?.shown_by_in_text})`);

    // The cut's tie. Three later thoughts each show one statement settled: three parts at one place, a part being
    // one pair's judgement. Which of them the first `per` keeps is by the part's id, the order's last key, and not
    // by the order the rows were written in. Review pass 5: they are written c2, c3, c1, in neither order of their
    // ids. Written largest id first, the row passed with the id out of the window's order: this engine's plan hands
    // a holder's parts over in the reverse of the order written, so they reached the window smallest first anyway.
    // Review pass 7: nor by a key put before the id. The three shared one time of judging and one of accepting, so a
    // window ordered by place, then when judged, then id passed the four sections that hold the cut (the review's
    // mutant). Each has times of its own now, the smallest id judged last, and neither time's order, up or down, is
    // the ids'.
    const KO = await cap("[149] tie: the door is open, as the plan says", 114);
    const KN = [await cap("[149] tie: the door was closed on Monday", 115), await cap("[149] tie: the door stayed closed on Tuesday", 116), await cap("[149] tie: the door is closed for good", 117)];
    const TIE_WRITTEN = ["00000000-0000-4000-8000-0000000142c2", "00000000-0000-4000-8000-0000000142c3", "00000000-0000-4000-8000-0000000142c1"];
    const TIE = [...TIE_WRITTEN].sort();
    for (const [i, id] of TIE_WRITTEN.entries()) {
      await db.query(`INSERT INTO settled_parts (id, older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                      VALUES ($1::uuid, $2::uuid, $3::uuid, 'older', 'the door is open', 'closed', 'updates', '[149] a tie', 'fp-o', 'fp-n', $4::text, timestamptz '2026-10-01 00:00:00+00' + $5::int * interval '1 hour', 'accepted', timestamptz '2026-10-02 00:00:00+00' + $6::int * interval '1 hour')`, [id, KO, KN[i], JUDGE, i, (i + 2) % 3]);
    }
    const tieOne = await on([KO], 1), tieTwo = await on([KO], 2), tieAll = await on([KO], 5);
    // The ids in the order of each of a part's two times, as the read gives the times back.
    const tieBy = (at: (r: Row) => Date | string | null) => [...tieAll].sort((a, b) => ms(at(a)) - ms(at(b))).map((r) => r.id);
    const tieJudged = tieBy((r) => r.judged_at), tieAccepted = tieBy((r) => r.accepted_at);
    const inIdOrder = (ids: string[]) => ids.join() === TIE.join() || ids.join() === [...TIE].reverse().join();
    assert(tieOne.length === 1 && tieOne[0].id === TIE[0] && Number(tieOne[0].total) === 3 && tieTwo.map((r) => r.id).join() === [TIE[0], TIE[1]].join()
        && tieAll.map((r) => r.id).join() === TIE.join() && new Set(tieAll.map((r) => Number(r.place))).size === 1 && TIE_WRITTEN.join() !== TIE.join() && TIE_WRITTEN.join() !== [...TIE].reverse().join()
        && new Set(tieAll.map((r) => ms(r.judged_at))).size === 3 && new Set(tieAll.map((r) => ms(r.accepted_at))).size === 3 && tieJudged[2] === TIE[0] && !inIdOrder(tieJudged) && !inIdOrder(tieAccepted),
      `parts at one place are cut by their ids: of three written in neither order of their ids, each judged and accepted at a time of its own, the smallest id judged last and neither time's order the ids', a read of one keeps the smallest and a read of two the two smallest (${tieOne[0]?.id.slice(-2)}; ${tieTwo.map((r) => r.id.slice(-2)).join()}; place ${tieAll[0]?.place}; judged ${tieJudged.map((id) => id.slice(-2)).join()}; accepted ${tieAccepted.map((id) => id.slice(-2)).join()})`);

    // Which words the other thought is asked for: the words that show the part, never the statement. The other
    // thought here says the holder's statement itself, and once edited no longer says the showing words. And both
    // texts are read whole: a statement far into its thought stands, and showing words far into the other thought
    // are found there, past the 500 characters the row carries of it and past the 6,000 the pass reads.
    const GO = await cap("[149] quote: the gate is shut.", 118), GN = await cap("[149] quote: the gate is shut no longer; it was opened in May", 119);
    const pQuote = await part(GO, GN, "older", "the gate is shut", "it was opened in May", "updates");
    await decide(pQuote, "accept");
    const [quoteHeld] = await on([GO], 5);
    await edit(GN, "[149] quote: the gate is shut no longer; it stood open by June");
    const [quoteGone] = await on([GO], 5);
    const FAR = "word ".repeat(1300);
    const LO = await cap(`[149] far: ${FAR}the valve is open.`, 120), LN = await cap(`[149] far: ${FAR}the valve was shut in May`, 121);
    const pFar = await part(LO, LN, "older", "the valve is open", "the valve was shut in May", "updates");
    await decide(pFar, "accept");
    const [far] = await on([LO], 5);
    // Review pass 7. …and the fold's arm reads the other thought whole too. LN says its words as written, so the
    // first arm finds them and the second never reads that text: with that arm given the text's first 6,000
    // characters the four sections that hold the cut passed (the review's mutant), and SMD-4643 is to decide a bound
    // on the text read. A second pair's other thought says the words as far in and, once edited, in other capitals,
    // which only the fold finds: on a text 016 reads as unmoved (capitals alone), then on one that has moved (words
    // more), where the arm asks for whole words. Which of the two each read is, the row asks by the read's own test.
    const UO = await cap("[149] far, folded: the pump is on.", 132), UN = await cap(`[149] far, folded: ${FAR}the pump was switched off in May`, 133);
    const pFarFold = await part(UO, UN, "older", "the pump is on", "the pump was switched off in May", "updates");
    await decide(pFarFold, "accept");
    const farOtherMoved = async () => (await one<{ moved: boolean }>(`SELECT s.newer_fingerprint IS DISTINCT FROM content_fingerprint_of(x.content) AS moved FROM settled_parts s JOIN thoughts x ON x.id = s.newer_id WHERE s.id = $1::uuid`, [pFarFold])).moved;
    await edit(UN, `[149] far, folded: ${FAR}THE PUMP was switched OFF in May`);
    const [farFold] = await on([UO], 5), farFoldWas = await farOtherMoved();
    await edit(UN, `[149] far, folded: ${FAR}THE PUMP was switched OFF in May, as planned`);
    const [farFoldMoved] = await on([UO], 5), farFoldIs = await farOtherMoved();
    assert(quoteHeld?.id === pQuote && quoteHeld.shown_by_in_text === true && quoteGone?.id === pQuote && quoteGone.shown_by_in_text === false && quoteGone.holder_edited === false
        && far?.id === pFar && Number(far.place) === `[149] far: ${FAR}`.length + 1 && far.shown_by_in_text === true && far.other_head.length === 500 && !far.other_head.includes("valve")
        && farFold?.id === pFarFold && farFold.shown_by_in_text === true && farFoldWas === false && farFoldMoved?.id === pFarFold && farFoldMoved.shown_by_in_text === true && farFoldIs === true
        && farFoldMoved.holder_edited === false && !farFoldMoved.other_head.includes("PUMP"),
      `the other thought is asked for the words that show the part, not for the statement: one that says the statement and no longer those words reads as not holding them; and both texts are read whole, a statement ${FAR.length} characters into its thought standing and showing words as far into the other found, as written and, where that thought says them in other capitals, through the fold, on a text that has not moved and on one that has (${quoteHeld?.shown_by_in_text} -> ${quoteGone?.shown_by_in_text}; place ${far?.place}, ${far?.shown_by_in_text}; through the fold ${farFold?.shown_by_in_text}, and moved ${farFoldIs}: ${farFoldMoved?.shown_by_in_text})`);

    // Review pass 5. The first character. No fixture put a statement, or the words that show it, where its thought
    // begins, so the read's tests of a place (above 0) passed as "above 1" in every section: a thought that
    // opens with its settled statement would have lost the part. Here the statement opens the older thought and
    // the showing words the newer; then the newer is set in other capitals and given words more, so its text has
    // moved, no longer holds the words as written, and the fold's arm finds them at its first character.
    // Review pass 6: the edit changed capitals alone, which 016's fingerprint folds, so the text had not moved, and no
    // row in any suite held the fold's arm for a text that has: a body that answered "not shown" for every moved
    // text passed. (And of the read's three tests of a place this row holds two: the as-written arm's stands at
    // "above 1", as pass 5's own tag says.)
    const ZO = await cap("[149] first: the hatch is shut. The rest follows.", 124), ZN = await cap("[149] first: the hatch was opened in May, and stays so", 125);
    const pZ = await part(ZO, ZN, "older", "[149] first: the hatch is shut", "[149] first: the hatch was opened in May", "updates");
    await decide(pZ, "accept");
    const [zWritten] = await on([ZO], 5);
    await edit(ZN, "[149] FIRST: THE HATCH WAS OPENED IN MAY, and stays so, as of June");
    const [zFolded] = await on([ZO], 5);
    assert(zWritten?.id === pZ && Number(zWritten.place) === 1 && zWritten.shown_by_in_text === true && Number(zWritten.total) === 1
        && zFolded?.id === pZ && Number(zFolded.place) === 1 && zFolded.shown_by_in_text === true && zFolded.holder_edited === false,
      `a statement that opens its thought stands at place 1, and showing words that open the other thought are found there, as written and, once that thought is edited into other capitals and words more, through the fold (${zWritten?.place}/${zWritten?.shown_by_in_text} -> ${zFolded?.place}/${zFolded?.shown_by_in_text})`);
    // Review pass 5. An end the helper does not ask beside. The header, the function's comment and two READMEs said
    // a statement an edit ran on into a letter or digit is on no read, and named no exception: 163's helper asks
    // nothing beside a statement's own closing parenthesis (nor an opening bracket, nor an emphasis mark), so this
    // one still stands, its holder said edited; the same edit after a digit takes the part off the read.
    const EO = await cap("[149] mark: the cost (est.) is high, they said.", 126), EN = await cap("[149] mark: the cost came in under plan", 127);
    const DO = await cap("[149] digit: the count is 5, they said.", 128), DN = await cap("[149] digit: the count went past fifty", 129);
    const pE = await part(EO, EN, "older", "the cost (est.)", "the cost came in under plan", "updates");
    const pD = await part(DO, DN, "older", "the count is 5", "the count went past fifty", "updates");
    await decide(pE, "accept"); await decide(pD, "accept");
    const ended = [(await on([EO], 5)).length, (await on([DO], 5)).length];
    await edit(EO, "[149] mark: the cost (est.)imated is high, they said."); await edit(DO, "[149] digit: the count is 52, they said.");
    const endRows = await on([EO], 5), digitRows = await on([DO], 5);
    assert(ended.join() === "1,1" && endRows.length === 1 && endRows[0].id === pE && endRows[0].holder_edited === true && digitRows.length === 0,
      `a statement an edit ran on into a letter from its own closing parenthesis still stands, its holder said edited, where one run on into a digit after a digit is on no read (${ended.join()} -> ${endRows.length}/${endRows[0]?.holder_edited}, ${digitRows.length})`);

    // The read's cost, held by counting calls, as [148] holds the listing's. (No row's answer shows it: three bodies
    // that undo review pass 1's cost fixes keep every row, and kept every count of names in the source that the
    // shape row made until review pass 4 took those out. They read the
    // other thought before the cut, take the fingerprint once a part, or fold every thought of the brain.) Both
    // functions are replaced by copies that count their calls and answer as the shipped ones do, declared as those
    // are. A thought with twelve parts, three asked for: the helper once a part for the places and once a row
    // returned for the other thought's words, and one fingerprint, the holder's. A thought with none: neither. A
    // part whose words the other thought no longer says: the helper once more, in the arm that reads the fold, and
    // one more fingerprint, the other thought's, taken in that arm alone.
    const CO = await cap(`[149] cost: ${Array.from({ length: 12 }, (_, i) => `entry ${String(i + 1).padStart(2, "0")} holds;`).join(" ")}`, 122);
    const CN = await cap("[149] cost, later: every entry was closed", 123);
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                    SELECT $1::uuid, $2::uuid, 'older', 'entry ' || lpad(g::text, 2, '0') || ' holds', 'every entry was closed', 'resolves', '[149] cost', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00+00', 'accepted', timestamptz '2026-10-02 00:00:00+00'
                      FROM generate_series(1, 12) g`, [CO, CN, JUDGE]);
    const counts: string[] = [];
    await db.exec(`CREATE SEQUENCE calls_149_place; CREATE SEQUENCE calls_149_print;
      ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_shipped;
      CREATE FUNCTION ob1_quote_place(p_text text, p_quote text) RETURNS int LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $f$ BEGIN PERFORM nextval('calls_149_place'); RETURN ob1_quote_place_shipped(p_text, p_quote); END $f$;
      ALTER FUNCTION content_fingerprint_of(text) RENAME TO content_fingerprint_of_shipped;
      CREATE FUNCTION content_fingerprint_of(p_content text) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $f$ BEGIN PERFORM nextval('calls_149_print'); RETURN content_fingerprint_of_shipped(p_content); END $f$`);
    try {
      const counted = async (ids: string[], per: number) => {
        await db.exec(`ALTER SEQUENCE calls_149_place RESTART; ALTER SEQUENCE calls_149_print RESTART`);
        const rows = await on(ids, per);
        const n = await one<{ place: string; print: string }>(`SELECT (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM calls_149_place)::text AS place, (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM calls_149_print)::text AS print`);
        return `${rows.length} rows, ${n.place} places, ${n.print} fingerprints`;
      };
      counts.push(await counted([CO], 3));
      counts.push(await counted([BARE], 3));
      counts.push(await counted([GO], 5));
    } catch (e) { counts.push(`threw: ${(e as Error).message.slice(0, 120)}`); } finally {
      await db.exec(`DROP FUNCTION ob1_quote_place(text, text); ALTER FUNCTION ob1_quote_place_shipped(text, text) RENAME TO ob1_quote_place;
        DROP FUNCTION content_fingerprint_of(text); ALTER FUNCTION content_fingerprint_of_shipped(text) RENAME TO content_fingerprint_of;
        DROP SEQUENCE calls_149_place; DROP SEQUENCE calls_149_print`);
    }
    assert(counts.join(" | ") === "3 rows, 15 places, 1 fingerprints | 0 rows, 0 places, 0 fingerprints | 1 rows, 3 places, 2 fingerprints"
        && (await functionsNamed("ob1_quote_place")) === 1 && (await functionsNamed("content_fingerprint_of")) === 1 && (await on([CO], 3)).length === 3,
      `the read asks where a quote stands once a part of the thoughts asked for and once a row returned, and takes one fingerprint a holder: twelve parts and three rows, a thought with none, and a part whose words the other thought no longer says, which the fold's arm asks once more with that thought's fingerprint; the shipped functions are back (${counts.join(" | ")})`);

    // A re-apply is a no-op: one function, the index as it was, the read the same.
    const was = JSON.stringify(await on([O1, N1], 50));
    const again = await reapply(file.slice(0, 4));
    assert(again === file && (await functionsNamed("settled_parts_on")) === 1 && JSON.stringify(await on([O1, N1], 50)) === was
        && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM pg_indexes WHERE tablename = 'settled_parts' AND indexname = 'settled_parts_accepted_holder_idx'`)).c === 1,
      `a re-apply is a no-op: one function, one index, the read as it was (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    // The parts go with their thoughts (151's cascade), and their lineage rows with them.
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[149]%'`);
    await db.exec(`DELETE FROM ob1_agents WHERE label = '[149] op'`);
  }
}

console.log("\n[150] Migration 165: the validity read's partly settled mark — thought_validity carries, beside a thought's validity state, the accepted settled parts standing on it: validity.settled {total, parts}, each part its id, group and word, the other thought of its pair and which it is, when it was accepted, whether its thought's text has moved and whether the words that show it are still in the other; in the order the thought's text says them, at most three, total counting them all; none as an empty list; a pending, rejected or stale part and a statement edited out in no mark; no word of either thought; for a role that may not read the parts null, with part in unread, under either plan; no state, found level or record of any axis moved, the answer less the mark being the stale parts' file's whole; one read for the call, 164's, after the loop and behind an IF of its own; the body that file's verbatim but for the mark and its comment that file's with the key named and two sentences after; 149 or that file applied again takes the mark away and the shipped file restores it; a re-apply a no-op (SMD-4446)");
{
  const file = files.find((f) => f.endsWith("_partly_settled.sql")) ?? "no _partly_settled.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const staleFile = files.find((f) => f.endsWith("_stale_parts.sql")) ?? "no _stale_parts.sql";
  const validityFile = files.find((f) => /^\d{3}_thought_validity\.sql$/.test(f)) ?? "no NNN_thought_validity.sql";
  const onFile = files.find((f) => f.endsWith("_parts_on_thoughts.sql")) ?? "no _parts_on_thoughts.sql";
  const SIG = "thought_validity(uuid[])";
  // The sentence this file adds to the function's comment, whole (review pass 1: the rows read its first and last
  // words with anything between). Review pass 4: its count of parts is the function's own c_parts, read from the
  // file, where both were typed (a c_parts of 20 left the catalog saying "at most 3" with every row passing once
  // three counts were retyped); and it names no count of the server's, which a change of fetch's bound would have
  // left wrong in every brain.
  const C_PARTS = /\bc_parts\s+constant\s+int\s*:=\s*(\d+)\s*;/.exec(readFileSync(join(MIGRATIONS, file), "utf8"))?.[1] ?? "no c_parts";
  const markSentence = (lockMs: string) => ` Since migration ${file.slice(0, 3)} (SMD-4446) validity carries settled beside its state: {total, parts:[{part, group, word, other, other_is, accepted_at, edited, shown_by_in_text}]}, the accepted settled parts standing on the thought as settled_parts_on (${onFile.slice(0, 3)}) reads them, at most ${C_PARTS} in the order its text says them with total counting them all (fetch shows more of a thought's, each with its words); {total:0, parts:[]} with none, and null where the role may not read settled_parts (part in unread) or where that read could not be run (part read; the envelope's settled_unread then gives the SQLSTATE and the message: a function away, EXECUTE refused, or a lock not granted in that read's ${lockMs} ms). It is a mark beside the state and moves none: the state is as it reads, a superseded thought with a part superseded.`;
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("thought_validity", "settled_parts_on", "record_settled_part", "review_settled_part", "record_supersession_proposal", "update_thought");
  // SMD-2011 PR 2a: the window reads' file (183) last defines thought_validity now, carrying this file's body whole with
  // the valid window beside the state ([166] holds that nothing else moved). This section holds this file's own read:
  // it applies the file over the shipped one here, the rows that put the shipped read back put this file back instead,
  // and the finally restores the shipped read.
  await reapply(file.slice(0, 4));
  // Review pass 7: the bound that sentence names is the read's own setting, read from the catalog once the shipped
  // read stands, as its count of parts is read from the file. It was typed here and in the comment, so a later
  // carrier of the read with another bound left every brain's comment naming one the read no longer has, with
  // this row passing.
  const LOCK_MS = /lock_timeout=(\d+)ms/.exec(String((await one<{ c: unknown }>(`SELECT proconfig AS c FROM pg_proc WHERE oid = 'settled_parts_on(uuid[], int)'::regprocedure`)).c))?.[1] ?? "no lock_timeout";
  const MARK_SENTENCE = markSentence(LOCK_MS);
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[150]%'`);
  await db.exec(`SELECT set_agent_kind('[150] op', 'operator')`);

  try {
    // The shape: one function, the only one this file defines, STABLE and SECURITY INVOKER as it was; its comment
    // keeps 149's and the stale parts' sentences, names the key in the answer's shape and says what this file adds; the
    // sentinel is in the body.
    const meta = await one<{ d: boolean; v: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    assert((await functionsNamed("thought_validity")) === 1 && definedIn(file).join() === "thought_validity" && meta.d === false && meta.v === "s"
        && /Migration 149 \/ SMD-3887\./.test(comment) && new RegExp(`Since migration ${staleFile.slice(0, 3)} \\(SMD-4446\\) a settled part's lineage row`).test(comment)
        && /validity:\{state, found, records, settled\}, review:\{state, records\}/.test(comment)
        && comment.endsWith(MARK_SENTENCE)
        && /ob1:partly-settled-sits-beside-the-state/.test(body),
      `one thought_validity, the only function this file defines, STABLE and SECURITY INVOKER still; its comment keeps 149's and the stale parts' sentences, names settled in the answer's shape and says what ${NUM} adds; the sentinel (${meta.d}/${meta.v}; ${lastDefinerOf("thought_validity")}; ${definedIn(file).join()})`);

    // Nothing else of thought_validity moves: this file's is the stale parts' file's verbatim but for the mark's
    // two pieces, each taken out by its own text, and a piece that is not found counts against the row ([139]'s
    // rule: a replace that finds nothing changes nothing). Its comment is that file's with the key named in the
    // answer's shape and two sentences after, the mark's and that it moves no state (taken out as one piece).
    const text = (f: string) => readFileSync(join(MIGRATIONS, f), "utf8");
    const validityIn = (f: string) => { const x = text(f); const i = x.indexOf("CREATE OR REPLACE FUNCTION thought_validity("); return i < 0 ? `no thought_validity in ${f}` : x.slice(i, x.indexOf("\n$$;\n", i)); };
    const commentIn = (f: string) => { const x = text(f); const i = x.indexOf("COMMENT ON FUNCTION thought_validity(uuid[]) IS\n"); return i < 0 ? `no comment on thought_validity in ${f}` : x.slice(i, x.indexOf("';\n", i) + 3); };
    const less = (whole: string, pieces: [string | RegExp, string][]) => {
      let out = whole, found = 0;
      for (const [piece, without] of pieces) { const next = out.replace(piece, without); if (next !== out) found++; out = next; }
      return { out, found };
    };
    // Review pass 1: no piece is a span of anything. The mark's read is its code whole, under comment lines that are
    // comment lines (a statement put in above `IF r_part THEN` was inside a `[\s\S]*?` and passed, a contested thought
    // then reading unknown past fifty ids); the key is its line whole; the comment's sentence is the sentence. And
    // three pieces more since the answer is gathered in an array and made JSON once.
    // Review pass 2: the read is in a block of its own, under comment lines that name the files by number.
    // Review pass 5: the read is made after the loop, so the loop is the stale parts' file's own but for the
    // gathering, and the mark is two pieces: its declarations, and after the loop its read with the answer's
    // making, where each found thought takes its key. (Read first, it gave up on a lock and the loop then waited
    // for the same lock: test-upgrade's leg for this file holds that, on a Postgres with two sessions.)
    const listingFile = files.find((f) => f.endsWith("_parts_listing.sql")) ?? "no _parts_listing.sql";
    const MARK_READ = [
      "  IF r_part AND EXISTS (SELECT 1 FROM unnest(v_out) AS g(o) WHERE g.o -> 'found' = 'true'::jsonb) THEN",
      `    -- A block of its own (review pass 2): ${onFile.slice(0, 3)}'s read, or ${listingFile.slice(0, 3)}'s helper under`,
      "    -- it, can be away or closed to the caller on a brain changed by hand, and",
      "    -- since PR 3c-1's fourth pass it gives up on a lock after 200 ms (55P03:",
      "    -- review pass 4). The mark is then not read, null with `part` still read,",
      "    -- the envelope says which of the three it was, and the rest of the answer",
      "    -- stands, as fetch and the pages answer `settled: null` there. Before,",
      `    -- every validity call raised, where ${staleFile.slice(0, 3)}'s body answered.`,
      "    -- After the loop (review pass 5), where it was the call's first read:",
      "    -- under a lock held on thoughts or on settled_parts it gave up after its",
      "    -- 200 ms, the loop then waited for the same lock with no bound, and the",
      "    -- call answered without its mark for a lock that was gone. Here it asks",
      "    -- for locks the call holds already, wherever the loop read the table.",
      "    -- And only where the call found a thought (review pass 6): one whose ids",
      `    -- are no thought has nothing to mark, and ${staleFile.slice(0, 3)}'s body read no part for`,
      "    -- it. Made for such a call, the read waited its 200 ms on a lock held on",
      "    -- settled_parts, and the envelope named a state beside no thought.",
      "    BEGIN",
      "      SELECT jsonb_object_agg(x.holder_id::text, jsonb_build_object('total', x.total, 'parts', x.parts)) INTO v_settled",
      "        FROM (SELECT s.holder_id, max(s.total) AS total,",
      "                     jsonb_agg(jsonb_build_object('part', s.id, 'group', s.word_group, 'word', s.word, 'other', s.other_id, 'other_is', s.other_is,",
      "                                                  'accepted_at', s.accepted_at, 'edited', s.holder_edited, 'shown_by_in_text', s.shown_by_in_text)",
      "                               ORDER BY s.place, s.id) AS parts",
      "                FROM settled_parts_on(v_ids, c_parts) s",
      "               GROUP BY s.holder_id) x;",
      "    EXCEPTION WHEN undefined_function OR insufficient_privilege OR lock_not_available THEN",
      "      v_mark_why  := SQLSTATE;",
      "      v_mark_said := SQLERRM;",
      "    END;",
      "  END IF;",
    ].join("\n");
    const SENTINEL = [
      "  -- ob1:partly-settled-sits-beside-the-state — a CONTRACT SENTINEL, not prose",
      "  -- (the 014 convention), read by db/test-schema.ts and by preflight's",
      "  -- validity row, which takes it for \"this body carries the mark\". The",
      "  -- accepted settled parts standing on each thought asked for: a statement",
      "  -- of its text that the other thought of a pair shows no longer holds, or",
      "  -- is done, while the thought stands (docs/claim-validity.md;",
      `  -- docs/subject-anchored-claims.md, row 8). One read for the call, ${onFile.slice(0, 3)}'s:`,
      "  -- the read fetch and the search and list pages make, so the mark here and",
      "  -- the parts there cannot disagree. It is set beside each validity state",
      "  -- below and moves nothing: no state, no found level and no record of any",
      "  -- axis reads it. Behind its own IF, as every read here is: a role that may",
      "  -- not read settled_parts is never planned against it, gets null for the",
      "  -- mark, and has `part` in unread.",
    ].join("\n");
    // The answer's making, after the read: each found thought takes its key, and the envelope its reason.
    const MARK_SET = [
      "  -- Each found thought's validity takes the mark, beside the state and never",
      "  -- in place of it: the parts standing on the thought, none as an empty list",
      "  -- (the one place none is given its shape), and null where the role may not",
      `  -- read them or ${onFile.slice(0, 3)}'s read could not be run. The envelope says why the mark`,
      "  -- was not read, where its read was tried and could not be made. Absent",
      "  -- otherwise: an answer whose mark was read, or was not asked for, is as it",
      "  -- was.",
      "  RETURN jsonb_build_object('ok', true, 'cap', c_cap, 'thoughts',",
      "           COALESCE((SELECT jsonb_agg(CASE WHEN e.o -> 'found' = 'true'::jsonb",
      "                                           THEN jsonb_set(e.o, '{validity,settled}',",
      "                                                          CASE WHEN r_part AND v_mark_why IS NULL",
      "                                                               THEN COALESCE(v_settled -> (e.o ->> 'id'), jsonb_build_object('total', 0, 'parts', '[]'::jsonb))",
      "                                                               ELSE 'null'::jsonb END)",
      "                                           ELSE e.o END ORDER BY e.n)",
      "                       FROM unnest(v_out) WITH ORDINALITY AS e(o, n)), '[]'::jsonb))",
      "         || CASE WHEN v_mark_why IS NULL THEN '{}'::jsonb",
      "                 ELSE jsonb_build_object('settled_unread', jsonb_build_object('state', v_mark_why, 'message', v_mark_said)) END;",
    ].join("\n");
    const PIECES: [string | RegExp, string][] = [
      [`  -- partly settled (${NUM}): how many parts of a thought the read lists, and\n  -- the accepted parts standing on each thought asked for, by the thought's\n  -- id (null until read, and where no thought asked for holds one).\n  c_parts     constant int := ${C_PARTS};\n  v_settled   jsonb;\n  -- Where ${onFile.slice(0, 3)}'s read of them was tried and could not be made: its SQLSTATE\n  -- and what Postgres said, for the answer's envelope (review pass 4). The\n  -- mark is read where the role may read the parts and that read answered:\n  -- r_part AND v_mark_why IS NULL (review pass 5: a flag of its own said\n  -- the same, and the handler set both).\n  v_mark_why  text;\n  v_mark_said text;\n`, ""],
      // Review pass 3: the sentinel's comment as its text, the read's file by the number the tree gives it. A pattern
      // for "comment lines" stood here: it took any line, a number left behind by a renumber among them, and a
      // lone carriage return as part of a comment, which Postgres ends there.
      [`  END LOOP;\n\n${SENTINEL}\n${MARK_READ}\n\n${MARK_SET}`, "  END LOOP;\n\n  RETURN jsonb_build_object('ok', true, 'cap', c_cap, 'thoughts', v_out);"],
      ["  -- Each thought's answer, gathered as an array and made JSON once at the end\n  -- (SMD-4446 PR 3c-3, review pass 1): appended to a jsonb array, the whole\n  -- answer was copied at every thought.\n  v_out       jsonb[] := '{}';\n", "  v_out       jsonb := '[]'::jsonb;\n"],
      ["      v_out := array_append(v_out, v_gone);\n", "      v_out := v_out || jsonb_build_array(v_gone);\n"],
      ["    v_out := array_append(v_out, jsonb_build_object(\n", "    v_out := v_out || jsonb_build_array(jsonb_build_object(\n"],
    ];
    const COMMENT_PIECES: [string | RegExp, string][] = [
      ["validity:{state, found, records, settled}, review:{state, records}", "validity:{state, found, records}, review:{state, records}"],
      // The sentence as the file writes it, a quote doubled (review pass 2: the sentence gained one).
      [`${MARK_SENTENCE.replace(/'/g, "''")}';\n`, "';\n"],
    ];
    const asStale = less(validityIn(file), PIECES), commentAsStale = less(commentIn(file), COMMENT_PIECES);
    assert(asStale.out === validityIn(staleFile) && asStale.found === PIECES.length
        && commentAsStale.out === commentIn(staleFile) && commentAsStale.found === COMMENT_PIECES.length,
      `this file's thought_validity is ${staleFile.slice(0, 3)}'s verbatim but for the mark and the answer's gathering, each of its ${PIECES.length} pieces there whole, and its comment is that file's with the key named and two sentences after (${asStale.found} and ${commentAsStale.found} found; ${asStale.out.length} vs ${validityIn(staleFile).length} chars, ${commentAsStale.out.length} vs ${commentIn(staleFile).length})`);

    type Part = { part: string; group: string; word: string; other: string; other_is: string; accepted_at: string; edited: boolean; shown_by_in_text: boolean };
    type Mark = { total: number; parts: Part[] };
    type V = { id: string; found: boolean; validity?: { state: string; found: string; records: unknown[]; settled?: Mark | null }; review?: { state: string }; freshness?: { state: string }; unread: string[] };
    const READ_SQL = `SELECT thought_validity($1::uuid[]) AS r`;
    const read = async (ids: (string | null)[]) => (await one<{ r: { ok: boolean; thoughts: V[] } }>(READ_SQL, [ids])).r.thoughts;
    const v = async (id: string) => (await read([id]))[0];
    const mark = async (id: string) => (await v(id)).validity?.settled ?? null;
    const ids = (m: Mark | null | undefined) => (m?.parts ?? []).map((p) => p.part).join();
    // The answer less the mark: what the read said before this file.
    const lessMark = (ts: V[]) => JSON.stringify(ts.map((t) => { if (!t.validity) return t; const { settled: _mark, ...rest } = t.validity; return { ...t, validity: rest }; }));
    const JUDGE = "consolidate:stub+writer@p4d6";
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer" });
    const cap = async (content: string, at: number) =>
      (await one<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r.id;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    type Rec = { action?: string; id?: string };
    const part = async (o: string, n: string, holder: string, statement: string, shown: string, word: string) => {
      const r = (await one<{ r: Rec }>(`SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, '[150] a reason', $7, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $1::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $2::uuid)), $8::jsonb) AS r`,
        [o, n, holder, statement, shown, word, JUDGE, RECIPE])).r;
      if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    const OP = (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[150] op'`)).id;
    const ACTOR = JSON.stringify({ name: "[150] op", agent_id: OP });
    const decide = async (id: string, decision: string) => {
      const r = (await one<{ r: { ok?: boolean; status?: string } }>(`SELECT review_settled_part($1::uuid, $2, '[150] a note', $3::jsonb, true) AS r`, [id, decision, ACTOR])).r;
      await db.exec(`SELECT set_config('ob1.actor', '', false)`);
      if (r.ok !== true) throw new Error(`not decided: ${JSON.stringify(r)}`);
    };
    // No part: an empty list and a total of 0, in jsonb's own key order.
    const NONE = JSON.stringify({ parts: [], total: 0 });

    // One pair, the older thought holding four statements and the newer one; the parts recorded out of the order the
    // older text says them.
    const O1 = await cap("[150] The exporter ships on Friday. The count stands at 40. The review is open. The budget is 10k.", 95);
    const N1 = await cap("[150] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday; the budget went to 12k", 96);
    const BARE = await cap("[150] a thought no part names", 97);
    const pCount = await part(O1, N1, "older", "The count stands at 40", "the count is 52 now", "updates");
    const pShip = await part(O1, N1, "older", "The exporter ships on Friday", "the exporter shipped on Thursday", "implements");
    const pReview = await part(O1, N1, "older", "The review is open", "the review closed on Monday", "resolves");
    const pBudget = await part(O1, N1, "older", "The budget is 10k", "the budget went to 12k", "revises");
    const pNewer = await part(O1, N1, "newer", "the budget went to 12k", "The budget is 10k", "corrects");

    // With none accepted: the key is there, an empty list, for a thought parts name and for one none does.
    const before = await read([O1, N1, BARE]);
    assert(before.length === 3 && before.every((t) => t.validity !== undefined && "settled" in t.validity && JSON.stringify(t.validity.settled) === NONE && t.validity.state === "unchallenged" && t.unread.length === 0),
      `with no part accepted the mark is an empty list with a total of 0, the key there, on a thought pending parts name as on one no part names (${before.map((t) => JSON.stringify(t.validity?.settled)).join(" ")})`);

    // Accepted, a part is in its thought's mark: its id, group and word, the other thought of the pair and which it
    // is, the time it was accepted, and the two flags. In the order the text says them, not the order recorded or
    // decided in. A rejected part and a pending one are in none.
    await decide(pCount, "accept"); await decide(pShip, "accept"); await decide(pNewer, "accept"); await decide(pBudget, "reject");
    const mO = await mark(O1), mN = await mark(N1);
    const [ship, count] = mO?.parts ?? [];
    const acceptedAt = async (id: string) => new Date(String((await one<{ t: string }>(`SELECT reviewed_at::text AS t FROM settled_parts WHERE id = $1::uuid`, [id])).t)).getTime();
    const KEYS = "accepted_at,edited,group,other,other_is,part,shown_by_in_text,word";
    assert(mO?.total === 2 && ids(mO) === [pShip, pCount].join() && Object.keys(ship ?? {}).sort().join() === KEYS && Object.keys(mO ?? {}).sort().join() === "parts,total"
        && ship.group === "done_or_settled" && ship.word === "implements" && ship.other === N1 && ship.other_is === "newer" && ship.edited === false && ship.shown_by_in_text === true
        && new Date(ship.accepted_at).getTime() === (await acceptedAt(pShip)) && new Date(count.accepted_at).getTime() === (await acceptedAt(pCount)) && count.word === "updates"
        && mN?.total === 1 && ids(mN) === pNewer && mN.parts[0].group === "no_longer_holds" && mN.parts[0].word === "corrects" && mN.parts[0].other === O1 && mN.parts[0].other_is === "older",
      `an accepted part is in its thought's mark with its id, group and word, the other thought of its pair and which that is, and when it was accepted; the parts in the order the text says them, not the order recorded or decided in; a rejected and a pending part in none; a newer holder's part names the older as the other (${mO?.total}: ${(mO?.parts ?? []).map((p) => p.word).join(", ")}; ${mN?.total}: ${mN?.parts[0]?.other_is}; keys ${Object.keys(ship ?? {}).sort().join()})`);
    // No word of either thought: the statement and the words that show it are fetch's to give.
    const carried = JSON.stringify([mO, mN]);
    assert(carried.length > 300 && !/exporter|stands at|52 now|budget|friday|thursday|review is|closed on/i.test(carried),
      `the mark carries no word of either thought: not the statement and not the words that show it (${carried.length} characters)`);

    // The mark and 164's read cannot disagree: the same parts, in the same order, and the same count.
    const on = await q<{ id: string; total: number }>(`SELECT id::text AS id, total FROM settled_parts_on($1::uuid[], 3)`, [[O1]]);
    assert(on.map((r) => r.id).join() === ids(mO) && Number(on[0]?.total) === mO?.total, `the mark lists the parts 164's read gives for the thought, in its order, and counts as it counts (${on.length} of ${on[0]?.total})`);

    // A stale part is in no mark; accepted, it joins the others at its place in the text.
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [pReview]);
    const withStale = await mark(O1);
    await db.query(`UPDATE settled_parts SET status = 'pending' WHERE id = $1::uuid`, [pReview]);
    await decide(pReview, "accept");
    const three = await mark(O1);
    assert(withStale?.total === 2 && ids(withStale) === [pShip, pCount].join() && three?.total === 3 && ids(three) === [pShip, pCount, pReview].join(),
      `a stale part is in no mark; accepted, it joins the others at its place in the text (${withStale?.total} → ${three?.total})`);

    // Three of a thought that holds more, the first in its text's order, and the total counts them all (review pass 2:
    // twenty, fetch's count, until the bound was priced).
    const BULK_O = await cap(`[150] bulk: ${Array.from({ length: 22 }, (_, i) => `item ${String(i + 1).padStart(2, "0")} stands;`).join(" ")}`, 98);
    const BULK_N = await cap("[150] bulk, later: every item was closed", 99);
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                    SELECT $1::uuid, $2::uuid, 'older', 'item ' || lpad(g::text, 2, '0') || ' stands', 'every item was closed', 'resolves', '[150] bulk', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00+00', 'accepted', timestamptz '2026-10-02 00:00:00+00'
                      FROM generate_series(22, 1, -1) g`, [BULK_O, BULK_N, JUDGE]);
    const bulk = await mark(BULK_O);
    const firstThree = (await q<{ id: string }>(`SELECT id::text AS id FROM settled_parts WHERE older_id = $1::uuid ORDER BY statement LIMIT 3`, [BULK_O])).map((r) => r.id).join();
    assert(bulk?.total === 22 && bulk.parts.length === 3 && ids(bulk) === firstThree && bulk.parts.every((p) => p.edited === true && new Date(p.accepted_at).toISOString() === "2026-10-02T00:00:00.000Z"),
      `a thought holding twenty-two standing parts lists three, the first in its text's order, and its total says twenty-two; a part judged at another text says its thought has moved (${bulk?.parts.length} of ${bulk?.total})`);

    // The state stands beside the mark, whatever it is: a superseded thought with an accepted part is superseded, a
    // contested one contested, and an unchallenged one unchallenged.
    const S_O = await cap("[150] The gate opens at nine. The badge desk is on floor two.", 100);
    const S_N = await cap("[150] the gate opens at ten now; the badge desk is on floor two", 101);
    const C_O = await cap("[150] The rota is Ana's. The pager is with Ben.", 102);
    const C_N = await cap("[150] the rota went to Cy; the pager is with Ben", 103);
    const pGate = await part(S_O, S_N, "older", "The gate opens at nine", "the gate opens at ten now", "revises");
    const pRota = await part(C_O, C_N, "older", "The rota is Ana's", "the rota went to Cy", "updates");
    await decide(pGate, "accept"); await decide(pRota, "accept");
    await db.query(`SELECT update_thought($1::uuid, p_actor => $2::jsonb, p_provenance => $3::jsonb)`, [S_N, ACTOR, JSON.stringify({ supersedes: S_O })]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    await db.query(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.83, '[150]', 0.9, 'consolidate:[150]@p1', NULL, NULL, NULL, NULL)`, [C_O, C_N]);
    const ALL = [O1, N1, BARE, BULK_O, S_O, S_N, C_O, C_N];
    const withMark = await read(ALL);
    const by = (id: string) => withMark.find((t) => t.id === id)!;
    const said = (id: string) => `${by(id).validity?.state}/${by(id).validity?.found}/${by(id).validity?.settled?.total}`;
    assert(said(O1) === "unchallenged/unchallenged/3" && said(S_O) === "superseded/superseded/1" && said(C_O) === "contested/contested/1" && said(S_N) === "unchallenged/unchallenged/0" && said(BARE) === "unchallenged/unchallenged/0"
        && ids(by(S_O).validity?.settled) === pGate && ids(by(C_O).validity?.settled) === pRota,
      `the state stands beside the mark: an unchallenged thought with three parts is unchallenged, a superseded one with a part superseded, a contested one with a part contested, and a thought with none says so beside its state (${[O1, S_O, C_O, S_N, BARE].map(said).join(" ")})`);

    // The call: each thought its own parts, in the order asked, a repeat once; an id that is no thought has no
    // validity and so no mark.
    const ghost = "00000000-0000-4000-8000-0000000001a3";
    const mixed = await read([BARE, O1, ghost, null, N1, O1]);
    assert(mixed.map((t) => t.id).join() === [BARE, O1, ghost, N1].join() && JSON.stringify(mixed[0].validity?.settled) === NONE && ids(mixed[1].validity?.settled) === [pShip, pCount, pReview].join()
        && mixed[2].found === false && mixed[2].validity === undefined && ids(mixed[3].validity?.settled) === pNewer,
      `in one call each thought carries its own parts, in the order asked and a repeat once; an id that is no thought has no validity and no mark (${mixed.map((t) => t.validity?.settled?.total ?? "none").join(", ")})`);

    // It moves nothing. The stale parts' file applied again is the read without the mark: its answer for every
    // thought here is this file's less the one key, character for character. 149 applied again has no mark either,
    // and reads each state the same. This file restores the mark (SMD-2011 PR 2a: it was the shipped file until 183).
    await reapply(staleFile.slice(0, 4));
    const noMark = await read(ALL);
    await reapply(validityFile.slice(0, 4));
    const noMark149 = await read(ALL);
    const restored = await reapply(file.slice(0, 4));
    const back = await read(ALL);
    const states = (ts: V[]) => ts.map((t) => `${t.validity?.state}/${t.validity?.found}`).join();
    assert(lessMark(withMark) === JSON.stringify(noMark) && JSON.stringify(withMark) !== JSON.stringify(noMark) && noMark.every((t) => t.validity !== undefined && !("settled" in t.validity))
        && noMark149.every((t) => t.validity !== undefined && !("settled" in t.validity)) && states(noMark149) === states(withMark)
        && JSON.stringify(back) === JSON.stringify(withMark),
      `the mark moves nothing: ${staleFile.slice(0, 3)} applied again answers as this file does less the one key, for every thought here, superseded, contested and unchallenged; ${validityFile.slice(0, 3)} applied again has no mark and reads each state the same; this file restores the mark (${lessMark(withMark) === JSON.stringify(noMark)}; ${states(noMark149) === states(withMark)}; restored ${restored})`);

    // The texts move. Edited elsewhere, a thought keeps its parts and each says its text has moved. A statement
    // edited out leaves the mark and the count. The other thought's words edited out: the part stands, and says so.
    await edit(O1, "[150] The exporter ships on Friday. The count stands at 40. The review is open. The budget is 10k. A line added later.");
    const elsewhere = await mark(O1);
    await edit(O1, "[150] The exporter ships on Friday. The count was taken again. The review is open. The budget is 10k. A line added later.");
    const out = await mark(O1);
    await edit(N1, "[150] the exporter went out early; the count is 52 now; the review closed on Monday; the budget went to 12k");
    const shown = await mark(O1);
    assert(elsewhere?.total === 3 && elsewhere.parts.every((p) => p.edited === true && p.shown_by_in_text === true)
        && out?.total === 2 && ids(out) === [pShip, pReview].join()
        && shown?.total === 2 && shown.parts[0].part === pShip && shown.parts[0].shown_by_in_text === false && shown.parts[1].shown_by_in_text === true
        && (await one<{ s: string }>(`SELECT status AS s FROM settled_parts WHERE id = $1::uuid`, [pCount])).s === "accepted",
      `a text edited elsewhere keeps its parts, each saying it has moved; a statement edited out of its thought leaves the mark and its count, its row still accepted; the other thought's words edited out, the part stands and says they are no longer there (${elsewhere?.total} → ${out?.total}; ${shown?.parts.map((p) => p.shown_by_in_text).join()})`);

    // A role that may not read the parts: the mark is null, the key there, and part is in unread; the validity state
    // is as the owner reads it. Under a custom plan and a generic one, with no permission error: the read is behind
    // its own IF. Granted the table, the role reads the mark.
    await db.exec(`DROP ROLE IF EXISTS ob1_150_reader; CREATE ROLE ob1_150_reader;
      GRANT SELECT ON thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten TO ob1_150_reader`);
    const asReader = async (list: string[], plan: string): Promise<V[]> => {
      await db.exec(`SET ROLE ob1_150_reader; SET plan_cache_mode = ${plan}`);
      try { return await read(list); }
      catch (e) { return [{ id: `raised ${String((e as { code?: string }).code ?? "?")}`, found: false, unread: [] }]; }
      finally { await db.exec(`RESET plan_cache_mode; RESET ROLE`); }
    };
    const unreadSaid = (ts: V[]) => ts.map((t) => `${t.validity?.state}|${t.validity !== undefined && "settled" in t.validity ? JSON.stringify(t.validity.settled) : "no key"}|${t.unread.join()}`).join(" ");
    const custom = await asReader([O1, S_O, BARE], "force_custom_plan"), generic = await asReader([O1, S_O, BARE], "force_generic_plan");
    await db.exec(`GRANT SELECT ON settled_parts TO ob1_150_reader`);
    const granted = await asReader([O1, S_O, BARE], "force_generic_plan");
    await db.exec(`REVOKE ALL ON thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten, settled_parts FROM ob1_150_reader; DROP ROLE ob1_150_reader`);
    const UNREAD = "unchallenged|null|part superseded|null|part unchallenged|null|part";
    assert(unreadSaid(custom) === UNREAD && unreadSaid(generic) === UNREAD
        && granted.map((t) => `${t.validity?.state}|${t.validity?.settled?.total}|${t.unread.join()}`).join(" ") === "unchallenged|2| superseded|1| unchallenged|0|",
      `a role that may not read settled_parts gets null for the mark, the key there, and part in unread, its validity state as the owner reads it, under a custom plan and a generic one and with no permission error; granted the table, it reads the mark (${unreadSaid(custom)} ; ${unreadSaid(generic)} ; ${granted.map((t) => t.validity?.settled?.total).join()})`);

    // Review pass 2. The read of the parts away, or closed to the caller: the mark is null with `part` still read, and
    // the rest of the answer is as it was. Before, every validity call raised there, where the stale parts' body
    // answered and fetch and the pages answer `settled: null`. Three ways: 164's read renamed away, 163's helper under
    // it renamed away, and EXECUTE on the read taken from the role that asks.
    const whole = await read([O1, S_O, BARE]);
    const raised = (e: unknown): V[] => [{ id: `raised ${String((e as { code?: string }).code ?? "?")}`, found: false, unread: [] }];
    // Review pass 4: the envelope's reason beside each answer, as its state and what Postgres said.
    const why: string[] = [];
    type Envelope = { ok: boolean; thoughts: V[]; settled_unread?: { state?: string; message?: string } };
    const readSaying = async (ids: (string | null)[]): Promise<V[]> => {
      const r = (await one<{ r: Envelope }>(READ_SQL, [ids])).r;
      why.push("settled_unread" in r ? `${r.settled_unread?.state}: ${r.settled_unread?.message}` : "no key");
      return r.thoughts;
    };
    const awayRead = async (away: string, back: string): Promise<V[]> => {
      await db.exec(away);
      try { return await readSaying([O1, S_O, BARE]); } catch (e) { why.push(`raised ${String((e as { code?: string }).code ?? "?")}`); return raised(e); } finally { await db.exec(back); }
    };
    const noRead = await awayRead(`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away`, `ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`);
    const noHelper = await awayRead(`ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_away`, `ALTER FUNCTION ob1_quote_place_away(text, text) RENAME TO ob1_quote_place`);
    const CLOSED_TABLES = "thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten, settled_parts";
    await db.exec(`DROP ROLE IF EXISTS ob1_150_closed; CREATE ROLE ob1_150_closed; GRANT SELECT ON ${CLOSED_TABLES} TO ob1_150_closed; REVOKE EXECUTE ON FUNCTION settled_parts_on(uuid[], int) FROM PUBLIC`);
    let closed: V[];
    try { await db.exec(`SET ROLE ob1_150_closed`); closed = await readSaying([O1, S_O, BARE]); }
    catch (e) { why.push(`raised ${String((e as { code?: string }).code ?? "?")}`); closed = raised(e); }
    finally { await db.exec(`RESET ROLE; GRANT EXECUTE ON FUNCTION settled_parts_on(uuid[], int) TO PUBLIC; REVOKE ALL ON ${CLOSED_TABLES} FROM ob1_150_closed; DROP ROLE ob1_150_closed`); }
    const NOT_RUN = "unchallenged|null| superseded|null| unchallenged|null|";
    // Review pass 4: a lock. 164's read gives up on one after 200 ms (PR 3c-1's fourth pass), and the handler named
    // two states, so a lock would have failed the whole call. One session holds no lock against itself, so the read
    // is replaced by one that raises what a lock's timeout raises; test-upgrade's leg for this file holds the lock
    // itself, on PostgreSQL 16. And any other failure of the read still fails the call, by choice: one that raises a
    // statement's timeout does.
    const RAISES = (state: string, said: string) => `ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away;
      CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
        LANGUAGE plpgsql STABLE AS $f$ BEGIN RAISE EXCEPTION '${said}' USING ERRCODE = '${state}'; END $f$`;
    const BACK = `DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`;
    const locked = await awayRead(RAISES("55P03", "canceling statement due to lock timeout"), BACK);
    const timedOut = await awayRead(RAISES("57014", "canceling statement due to statement timeout"), BACK);
    const after = await readSaying([O1, S_O, BARE]);
    assert(unreadSaid(noRead) === NOT_RUN && unreadSaid(noHelper) === NOT_RUN && unreadSaid(closed) === NOT_RUN && unreadSaid(locked) === NOT_RUN
        && lessMark(noRead) === lessMark(whole) && lessMark(noHelper) === lessMark(whole) && lessMark(closed) === lessMark(whole) && lessMark(locked) === lessMark(whole) && JSON.stringify(after) === JSON.stringify(whole),
      `where the read of the parts cannot be run, its function away, the helper under it away, EXECUTE closed to the role, or a lock's timeout raised, the mark is null with part still read and every other key of the answer is as it was; put back, the mark is read again (${unreadSaid(noRead)} ; ${unreadSaid(noHelper)} ; ${unreadSaid(closed)} ; ${unreadSaid(locked)})`);
    assert(why.length === 6 && /^42883: function settled_parts_on\(.*\) does not exist/.test(why[0]) && /^42883: function ob1_quote_place\(.*\) does not exist/.test(why[1])
        && /^42501: permission denied for function settled_parts_on/.test(why[2]) && why[3] === "55P03: canceling statement due to lock timeout" && why[4] === "raised 57014" && why[5] === "no key"
        && timedOut[0]?.id === "raised 57014",
      `the envelope says which it was, by the state Postgres gave and its words: a function away (the read's or the helper's), EXECUTE refused, a lock's timeout; a statement's timeout under the read fails the call, as any other failure does; and an answer whose mark was read has no such key (${why.map((w) => w.slice(0, 44)).join(" | ")})`);

    // Review pass 3. One read for the call, behind an IF of its own, held by counting the read's calls. (Eleven clauses
    // read the function's source for it, and each is a clause of the comparison with the stale parts' file above. And
    // since review pass 2's block answers a refused read, the role's rows above pass with the read moved out of its
    // IF: a role that may not read the parts then pays a refused read and a rolled-back subtransaction at every
    // call, and no row said so.) 164's read is replaced by a copy that counts its calls and answers as the shipped
    // one does. Three thoughts asked by a role that reads the parts: one call. The same three by a role that may
    // not: none, and the answer the rows above read.
    const COUNT_TABLES = "thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten";
    let counted = "threw";
    const NO_THOUGHT_150 = "00000000-0000-4000-8000-000000000150";
    await db.exec(`CREATE SEQUENCE calls_150; ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_shipped;
      CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
        LANGUAGE plpgsql STABLE AS $f$ BEGIN PERFORM nextval('calls_150'); RETURN QUERY SELECT * FROM settled_parts_on_shipped(p_ids, p_per); END $f$;
      DROP ROLE IF EXISTS ob1_150_counted; CREATE ROLE ob1_150_counted; GRANT SELECT ON ${COUNT_TABLES} TO ob1_150_counted; GRANT USAGE ON SEQUENCE calls_150 TO ob1_150_counted`);
    try {
      const calls = async () => Number((await one<{ n: string }>(`SELECT (CASE WHEN is_called THEN last_value ELSE 0 END)::text AS n FROM calls_150`)).n);
      const ownerSaid = (await read([O1, S_O, BARE])).map((t) => t.validity?.settled?.total).join();
      const afterOwner = await calls();
      // Review pass 6: nor does a call that found no thought make it: an id that is none, an empty list, nulls alone.
      // The read was made for each, with nothing to mark.
      await read([NO_THOUGHT_150]);
      await q(`SELECT thought_validity('{}'::uuid[]) AS r UNION ALL SELECT thought_validity(ARRAY[NULL, NULL]::uuid[])`);
      const afterNone = await calls();
      let roleSaid = "raised";
      await db.exec(`SET ROLE ob1_150_counted`);
      try { roleSaid = unreadSaid(await read([O1, S_O, BARE])); } catch (e) { roleSaid = `raised ${String((e as { code?: string }).code ?? "?")}`; } finally { await db.exec(`RESET ROLE`); }
      counted = `${ownerSaid} in ${afterOwner} call(s); none found in ${afterNone - afterOwner}; ${roleSaid} in ${(await calls()) - afterNone}`;
    } catch (e) { counted = `threw: ${(e as Error).message.slice(0, 120)}`; } finally {
      await db.exec(`RESET ROLE; DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on;
        DROP OWNED BY ob1_150_counted; DROP ROLE ob1_150_counted; DROP SEQUENCE calls_150`);
    }
    assert(counted === `2,1,0 in 1 call(s); none found in 0; ${UNREAD} in 0` && (await functionsNamed("settled_parts_on")) === 1 && JSON.stringify(await read([O1, S_O, BARE])) === JSON.stringify(whole),
      `the mark is one read for the call, behind an IF of its own: three thoughts asked by a role that reads the parts make one call of 164's read; a call that found no thought, an id that is none, an empty list or nulls alone, makes none; and asked by a role that may not read the parts, none; the shipped read is back (${counted})`);

    // …and any other failure of that read fails the call, by choice (the file's header, review pass 3): the three the
    // body answers are states a deployment can be in, and another error is a fault an answer should not hide. A
    // stand-in that raises one of its own: the call raises it, where a body that caught everything answered "not read".
    let faulted = "answered";
    await db.exec(`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_shipped;
      CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
        LANGUAGE plpgsql STABLE AS $f$ BEGIN RAISE EXCEPTION 'a fault of the read''s own' USING ERRCODE = 'data_exception'; END $f$`);
    try { await read([O1, S_O, BARE]); } catch (e) { faulted = `raised ${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.slice(0, 40)}`; } finally {
      await db.exec(`DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on`);
    }
    assert(faulted === "raised 22000: a fault of the read's own" && JSON.stringify(await read([O1, S_O, BARE])) === JSON.stringify(whole),
      `a failure of the mark's read that is none of the three the handler names (a missing function, a refusal, a lock's timeout) fails the call, and is not answered as not read; the shipped read back, the call answers as it did (${faulted})`);

    // Review pass 5: the answer is made after the loop, from the thoughts gathered. A list with no id to ask, empty
    // or nulls alone, gathers none, and still answers its thoughts as a list. (Review pass 6: this said "with no
    // word of a mark", which held only while the mark's read could run. The row after this one holds it with the
    // read away.)
    const noIds = await q<{ r: { ok?: boolean; cap?: number; thoughts?: unknown; settled_unread?: unknown } }>(`SELECT thought_validity('{}'::uuid[]) AS r UNION ALL SELECT thought_validity(ARRAY[NULL, NULL]::uuid[])`);
    assert(noIds.length === 2 && noIds.every((n) => n.r.ok === true && n.r.cap === 100 && Array.isArray(n.r.thoughts) && n.r.thoughts.length === 0 && !("settled_unread" in n.r)),
      `a list with no id to ask, empty or nulls alone, answers ok with its thoughts an empty list (${JSON.stringify(noIds.map((n) => n.r)).slice(0, 120)})`);

    // Review pass 6: the mark's read is made only where the call found a thought. With the read away, a call for an
    // id that is no thought, an empty list and nulls alone each answer with no reason in the envelope: each carried
    // the state, 42883 beside no thought to mark, since the read was made for every call. A call that found one
    // thought beside the id that is none still says it.
    await db.exec(`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away`);
    let noneFound = "threw";
    try {
      const said = async (sqlText: string) => { const r = (await one<{ r: Envelope }>(sqlText)).r; return `${r.thoughts.length} ${"settled_unread" in r ? r.settled_unread?.state : "no key"}`; };
      noneFound = [await said(`SELECT thought_validity(ARRAY['${NO_THOUGHT_150}']::uuid[]) AS r`), await said(`SELECT thought_validity('{}'::uuid[]) AS r`), await said(`SELECT thought_validity(ARRAY[NULL]::uuid[]) AS r`),
        await said(`SELECT thought_validity(ARRAY['${NO_THOUGHT_150}', '${BARE}']::uuid[]) AS r`)].join(" | ");
    } catch (e) { noneFound = `threw: ${(e as Error).message.slice(0, 100)}`; } finally { await db.exec(`ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`); }
    assert(noneFound === "1 no key | 0 no key | 0 no key | 2 42883" && JSON.stringify(await read([O1, S_O, BARE])) === JSON.stringify(whole),
      `with the read of the parts away, a call that found no thought, an id that is none, an empty list or nulls alone, answers with no reason in its envelope, the read not made for it; a call that found a thought beside that id still names the state; put back, the mark is read (${noneFound})`);

    // Review pass 2: preflight's by-hand remedy for a missing read names one file, the last definer the brain can take.
    // This file alone, where the function is gone, gives its own read, its source and its comment (the read this
    // section holds since SMD-2011 PR 2a; the window reads' file is the shipped one). And the
    // stale parts' file alone gives what 149 and then that file give, which is the remedy between 151 and 164.
    const sourceNow = async () => { const r = await one<{ s: string; c: string | null }>(`SELECT p.prosrc AS s, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]); return `${r.s}\n--\n${String(r.c)}`; };
    const shippedSource = await sourceNow();
    await db.exec(`DROP FUNCTION thought_validity(uuid[])`);
    await reapply(file.slice(0, 4));
    const aloneLast = await sourceNow();
    await db.exec(`DROP FUNCTION thought_validity(uuid[])`);
    await reapply(staleFile.slice(0, 4));
    const aloneStale = await sourceNow();
    await reapply(validityFile.slice(0, 4)); await reapply(staleFile.slice(0, 4));
    const chainStale = await sourceNow();
    const restoredLast = await reapply(file.slice(0, 4));
    assert(aloneLast === shippedSource && aloneStale === chainStale && aloneStale !== shippedSource && (await sourceNow()) === shippedSource,
      `with the function gone, this file alone gives its read, source and comment; the stale parts' file alone gives what ${validityFile.slice(0, 3)} and then that file give; this file restores the read (${aloneLast === shippedSource}/${aloneStale === chainStale}; restored ${restoredLast})`);

    // It reads only: the parts' rows are as they were written and decided, and the one pointer here is the one set.
    const marks = await one<{ pointed: number; accepted: number; rejected: number }>(`SELECT (SELECT count(*)::int FROM thoughts WHERE content LIKE '[150]%' AND supersedes IS NOT NULL) AS pointed,
        (SELECT count(*)::int FROM settled_parts WHERE status = 'accepted') AS accepted, (SELECT count(*)::int FROM settled_parts WHERE status = 'rejected') AS rejected`);
    assert(marks.pointed === 1 && marks.accepted === 28 && marks.rejected === 1, `the read writes nothing: the one pointer of the section is the one it set, and the parts stand as decided, twenty-eight accepted and one rejected (${marks.pointed}, ${marks.accepted}, ${marks.rejected})`);

    // A re-apply is a no-op: one function, the read the same.
    const was = JSON.stringify(await read(ALL));
    const again = await reapply(file.slice(0, 4));
    assert(again === file && (await functionsNamed("thought_validity")) === 1 && JSON.stringify(await read(ALL)) === was, `a re-apply is a no-op: one function, the read as it was (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`RESET ROLE`);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    // Review pass 2's rows put these back themselves; here for a row that threw between its two halves. Before the
    // file is applied again (review pass 3: after it, where the file's own guard refused a schema without the read
    // and nothing below it ran). The counting row's stand-in goes the same way. Review pass 7: so does the stand-in
    // the lock's and the timeout's rows put under the read's name, should the statement that takes it away throw:
    // the read was put back only where nothing stood under its name, and that stand-in does.
    await db.exec(`DO $$ BEGIN
      IF to_regprocedure('settled_parts_on_shipped(uuid[], int)') IS NOT NULL THEN EXECUTE 'DROP FUNCTION IF EXISTS settled_parts_on(uuid[], int)'; EXECUTE 'ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on'; END IF;
      IF to_regprocedure('settled_parts_on_away(uuid[], int)') IS NOT NULL THEN EXECUTE 'DROP FUNCTION IF EXISTS settled_parts_on(uuid[], int)'; EXECUTE 'ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on'; END IF;
      IF to_regprocedure('ob1_quote_place_away(text, text)') IS NOT NULL AND to_regprocedure('ob1_quote_place(text, text)') IS NULL THEN EXECUTE 'ALTER FUNCTION ob1_quote_place_away(text, text) RENAME TO ob1_quote_place'; END IF;
      IF to_regprocedure('settled_parts_on(uuid[], int)') IS NOT NULL THEN EXECUTE 'GRANT EXECUTE ON FUNCTION settled_parts_on(uuid[], int) TO PUBLIC'; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_150_closed') THEN EXECUTE 'DROP OWNED BY ob1_150_closed'; EXECUTE 'DROP ROLE ob1_150_closed'; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_150_counted') THEN EXECUTE 'DROP OWNED BY ob1_150_counted'; EXECUTE 'DROP ROLE ob1_150_counted'; END IF;
      IF to_regclass('calls_150') IS NOT NULL THEN EXECUTE 'DROP SEQUENCE calls_150'; END IF;
    END $$`);
    await restoreShipped("thought_validity");
    // The parts and the proposal go with their thoughts (151's and 029's cascades), and their lineage rows with them.
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[150]%'`);
    await db.exec(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_150_reader') THEN EXECUTE 'DROP OWNED BY ob1_150_reader'; EXECUTE 'DROP ROLE ob1_150_reader'; END IF; END $$`);
    await db.exec(`DELETE FROM ob1_agents WHERE label = '[150] op'`);
  }
  // No part and no part's lineage row is left for a later section's re-apply of an older file to trip on.
  const left = (await db.query<{ parts: number; rows: number }>(`SELECT (SELECT count(*)::int FROM settled_parts) AS parts, (SELECT count(*)::int FROM derivations WHERE artifact_kind = 'part') AS rows`)).rows[0];
  assert(left.parts === 0 && left.rows === 0, `the section leaves no part and no part's lineage row behind (${left.parts}, ${left.rows})`);
}

console.log("\n[151] Migration 166: two helpers carry a function's grants across a change of its signature — ob1_capture_function_acl reads the grants of the form that stands, none where the new form stands or none does, and where one of that name stands in no listed form raises unless ob1_function_forms says a later migration made it (a re-apply); ob1_replay_function_acl refuses a capture naming another new form, records the form it carries grants to, and puts each EXECUTE grant back, a grant option kept; all three the migrator's alone (SMD-4742)");
{
  type Capture = { migration: number; form: string; acl: string };
  const file = files.find((f) => /^\d{3}_function_acl_helpers\.sql$/.test(f)) ?? "no NNN_function_acl_helpers.sql";
  // The file itself first, as [1] applied it: the section runs on its bodies whatever an earlier section left.
  await reapply(file.slice(0, 4));
  const val = async <T>(sql: string, params: unknown[] = []) => (await db.query<{ v: T }>(sql, params)).rows[0]?.v;
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return `${(e as { code?: string }).code ?? "?"}: ${(e as Error).message}`; } };
  // Each call here is migration 500's unless it passes another number.
  const AT = 500;
  const captureRaw = (name: string, sigs: string[], at = AT) => val<string>(`SELECT ob1_capture_function_acl($1, $2, $3::text[]) AS v`, [at, name, sigs]);
  const capture = async (name: string, sigs: string[], at = AT) => JSON.parse((await captureRaw(name, sigs, at)) ?? "null") as Capture;
  const captureRefused = (name: string | null, sigs: string[] | null, at: number | null = AT) => refused(`SELECT ob1_capture_function_acl($1, $2, $3::text[])`, [at, name, sigs]);
  const replay = (target: string, cap: Capture | string | null) => db.query(`SELECT ob1_replay_function_acl($1::regprocedure, $2)`, [target, typeof cap === "string" || cap === null ? cap : JSON.stringify(cap)]);
  const can = (role: string, fn: string, priv = "EXECUTE") => val<boolean>(`SELECT has_function_privilege($1, $2, $3) AS v`, [role, fn, priv]);
  const acl = (fn: string) => val<string | null>(`SELECT proacl::text AS v FROM pg_proc WHERE oid = $1::regprocedure`, [fn]);
  const made = async (args: string) => val<number | null>(`SELECT migration AS v FROM ob1_function_forms WHERE function_name = $1 AND arg_types = $2`, [F, args]);
  const F = "ob1_t151_f";
  // A role whose name must be quoted, as an operator's may be.
  const ODD = `"ob1_t151 Ops-Reader"`;
  const owner = (await val<string>(`SELECT current_user AS v`)) ?? "?";
  try {
    await db.exec(`CREATE ROLE ob1_t151_a NOLOGIN; CREATE ROLE ob1_t151_b NOLOGIN; CREATE ROLE ${ODD} NOLOGIN;`);

    // The shape: the table, granted to no role, and two invoker functions held from PUBLIC, each comment naming the file.
    const shape = (await db.query<{ n: string; d: boolean; pub: boolean; c: string }>(
      `SELECT p.proname AS n, p.prosecdef AS d, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, obj_description(p.oid, 'pg_proc') AS c
         FROM pg_proc p WHERE p.oid IN ('ob1_capture_function_acl(integer, text, text[])'::regprocedure, 'ob1_replay_function_acl(regprocedure, text)'::regprocedure) ORDER BY 1`)).rows;
    const table = (await db.query<{ acl: string | null; c: string; cols: string }>(
      `SELECT c.relacl::text AS acl, obj_description(c.oid, 'pg_class') AS c,
              (SELECT string_agg(a.attname, ',' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
         FROM pg_class c WHERE c.oid = 'ob1_function_forms'::regclass`)).rows[0];
    const zero = await refused(`INSERT INTO ob1_function_forms (function_name, arg_types, migration) VALUES ('ob1_t151_zero', '', 0)`);
    assert(shape.length === 2 && shape.every((r) => !r.d && !r.pub && /Migration 166 \(SMD-4742\)/.test(r.c))
           && (table?.acl ?? "{}").replace(/^\{|\}$/g, "").split(",").filter(Boolean).every((e) => e.startsWith(`${owner}=`)) && /Migration 166 \(SMD-4742\)/.test(table?.c ?? "") && table.cols === "function_name,arg_types,migration,recorded_at" && /^23514: /.test(zero),
      `both helpers stand, SECURITY INVOKER, EXECUTE not PUBLIC's, and ob1_function_forms with its four columns, granted to no role and refusing a migration of 0; each comment names 166 (${JSON.stringify(shape.map((r) => [r.n, r.d, r.pub]))}; ${table?.acl}; ${table?.cols}; ${zero})`);

    // An old form held from PUBLIC, granted to one role with the grant option, to another without, and to one whose
    // name needs quoting; the signature changes through the helpers, as a migration changes one.
    await db.exec(`CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a WITH GRANT OPTION;
      GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_b, ${ODD};`);
    const held = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const fresh = await can("public", `${F}(int, text)`);
    await replay(`${F}(int, text)`, held);
    const after = [await can("ob1_t151_a", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION"), await can("ob1_t151_b", `${F}(int, text)`),
      await can("ob1_t151_b", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION"), await can("ob1_t151 Ops-Reader", `${F}(int, text)`), await can("public", `${F}(int, text)`)];
    const roundAcl = (await acl(`${F}(int, text)`)) ?? "";
    assert(held.migration === AT && held.form === `${F}(int, text)` && /ob1_t151_a=X\*/.test(held.acl) && /ob1_t151_b=X\//.test(held.acl) && fresh === true
           && JSON.stringify(after) === "[true,true,false,true,false]" && roundAcl.includes(`${owner}=X/`) && (await made("pg_catalog.int4, pg_catalog.text")) === AT,
      `the capture names its migration, the new form and the old form's grants; the replay puts them on the new form — the first role's grant option kept, the second's grant without one, the quoted role's, the owner's own, and PUBLIC's EXECUTE that a new form starts with taken back — and records the form under 500, its argument types by schema and internal name (${JSON.stringify(held)}; then ${roundAcl}; ${JSON.stringify(after)})`);

    // The new form stands, as on a re-apply: nothing to carry, and nothing replayed over what it holds.
    const again = await capture(F, ["int, text", "int"]);
    await replay(`${F}(int, text)`, again);
    assert(again.acl === "" && JSON.stringify([await can("ob1_t151_a", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION"), await can("public", `${F}(int, text)`)]) === "[true,false]",
      `where the new form stands the capture carries nothing, and its replay leaves the form's grants as they are (${JSON.stringify(again)}; ${await acl(`${F}(int, text)`)})`);

    // A replay onto a form that already holds grants the owner made, ones the capture lacks, takes them back: the result
    // is what was captured, not the two together.
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_b;`);
    const onlyB = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int, text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int, text) TO ob1_t151_a, ${ODD};`);
    await replay(`${F}(int, text)`, onlyB);
    const swapped = [await can("ob1_t151_a", `${F}(int, text)`), await can("ob1_t151 Ops-Reader", `${F}(int, text)`), await can("ob1_t151_b", `${F}(int, text)`)];
    assert(JSON.stringify(swapped) === "[false,false,true]",
      `a replay onto a form holding grants the owner made to other roles, the quoted one's among them, leaves only what was captured (${onlyB.acl}; then ${await acl(`${F}(int, text)`)}; ${JSON.stringify(swapped)})`);

    // Two earlier forms stand: the newer, listed first, is the one read.
    await db.exec(`DROP FUNCTION ${F}(int, text);
      CREATE FUNCTION ${F}(a int, b int) RETURNS int LANGUAGE sql AS 'SELECT a'; REVOKE ALL ON FUNCTION ${F}(int, int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int, int) TO ob1_t151_b;
      CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a'; REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a;`);
    const newest = await capture(F, ["int, text", "int, int", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int, int); DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    // One earlier form stands, listed third: read all the same.
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a;`);
    const third = await capture(F, ["int, text", "int, int", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    assert(/ob1_t151_b=X\//.test(newest.acl) && !/ob1_t151_a=/.test(newest.acl) && /ob1_t151_a=X\//.test(third.acl),
      `with two earlier forms standing, the capture reads the newer one's grants, the first listed after the new form; one standing, listed third, is read too (${newest.acl}; ${third.acl})`);

    // A list copied from an earlier file, its own new form not put first: the capture finds the listed "new" form
    // standing and carries nothing, the migration drops that form, and the replay onto the real new form is refused
    // rather than leaving it PUBLIC's.
    await replay(`${F}(int, text)`, await capture(F, ["int, text", "int"]));
    await db.exec(`REVOKE ALL ON FUNCTION ${F}(int, text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int, text) TO ob1_t151_a;`);
    const copied = await capture(F, ["int, text", "int"], 600);
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int, b text, c bool) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const copiedReplay = await refused(`SELECT ob1_replay_function_acl($1::regprocedure, $2)`, [`${F}(int, text, bool)`, JSON.stringify(copied)]);
    assert(copied.acl === "" && /^22023: .*the capture named ob1_t151_f\(int, text\) as the new form, not ob1_t151_f\(integer,text,boolean\)/.test(copiedReplay),
      `a capture whose list names another new form than the replay's target is refused at the replay (${JSON.stringify(copied)}; ${copiedReplay})`);

    // A list that misses the form that stands: a mistyped earlier signature, or one left out. Before 166 the ladder
    // carried nothing here and the grants were lost with no error. The capture raises whether the form that stands was
    // made through the helpers by an earlier migration or by the caller's own, or before the helpers (no row).
    await db.exec(`DROP FUNCTION ${F}(int, text, bool); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    await replay(`${F}(int, text)`, await capture(F, ["int, text", "int"], 500));
    const mistyped = await captureRefused(F, ["int, text, bool", "int, int"], 600);
    const missing = await captureRefused(F, ["int, text, bool"], 600);
    const ownMade = await captureRefused(F, ["int, text, bool", "int, int"], 500);
    // Now its row is gone, and a later migration's row names a form of that name that no longer stands.
    await db.exec(`DELETE FROM ob1_function_forms WHERE function_name = '${F}';
      INSERT INTO ob1_function_forms (function_name, arg_types, migration) VALUES ('${F}', 'pg_catalog.bool', 900);`);
    const unrecorded = await captureRefused(F, ["int, text, bool", "int, int"], 600);
    assert(/^22023: .*no signature listed for ob1_t151_f matches a form that stands \(ob1_t151_f\(integer,text\)\)/.test(mistyped) && [missing, ownMade, unrecorded].every((m) => /^22023: .*no signature listed/.test(m)),
      `a function of that name standing in no listed form is refused (22023), naming the form that stands — made by an earlier migration through the helpers, by the caller's own, or with no row of ob1_function_forms while a later migration's row names a form that no longer stands (${mistyped}; ${missing}; ${ownMade}; ${unrecorded})`);

    // The chain review pass 1 found. 500 moves f(int) to f(int, text), and 600 moves it on to f(int, text, bool), each
    // through the helpers. Then both are applied again on their own, in order, as an operator following preflight's
    // remedies or a suite's per-file re-apply runs them. (A full --reapply first re-runs the file that made f(int), so
    // 500's capture finds that form listed.) 500's capture finds 600's form, which ob1_function_forms says 600 made, and
    // carries nothing. One form stands after, its grants kept.
    const step = async (at: number, from: string[], to: string) => {
      const c = await captureRaw(F, from, at);
      for (const old of from.slice(1)) await db.exec(`DROP FUNCTION IF EXISTS ${F}(${old})`);
      // Each form is held from PUBLIC, as a core form is. An earlier form re-made beside the new one then holds other
      // grants, so a capture that read it, instead of finding the new form standing, would replay them over the operator's.
      await db.exec(`CREATE OR REPLACE FUNCTION ${F}(${to}) RETURNS int LANGUAGE sql AS 'SELECT 1'; REVOKE ALL ON FUNCTION ${F}(${to}) FROM PUBLIC`);
      await replay(`${F}(${from[0]})`, c ?? null);
    };
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a WITH GRANT OPTION;`);
    await step(500, ["int, text", "int"], "a int, b text");
    await step(600, ["int, text, bool", "int, text", "int"], "a int, b text, c bool");
    const later = await capture(F, ["int, text", "int"], 500);
    let chained = "";
    try {
      await step(500, ["int, text", "int"], "a int, b text");
      await step(600, ["int, text, bool", "int, text", "int"], "a int, b text, c bool");
    } catch (e) {
      chained = (e as Error).message;
    }
    const forms = (await db.query<{ s: string }>(`SELECT p.oid::regprocedure::text AS s FROM pg_proc p WHERE p.proname = $1 ORDER BY 1`, [F])).rows.map((r) => r.s);
    assert(later.acl === "" && chained === "" && JSON.stringify(forms) === JSON.stringify(["ob1_t151_f(integer,text,boolean)"]) && (await made("pg_catalog.int4, pg_catalog.text, pg_catalog.bool")) === 600
           && (await can("ob1_t151_a", `${F}(int, text, bool)`, "EXECUTE WITH GRANT OPTION")) === true && (await can("public", `${F}(int, text, bool)`)) === false,
      `two changes of a signature through the helpers, applied again on their own in order: the first file's capture finds the form the second made and carries nothing rather than raising; one form stands after, recorded under 600, its grants kept (${JSON.stringify(later)}; ${chained || "ran"}; ${forms.join(", ")}; ${await acl(`${F}(int, text, bool)`)})`);

    // A third file, 700, goes back to f(int, text), which 500 made first. The form is now recorded under 700, the
    // migration that made the one standing, and it carries the grants 600's form held.
    await step(700, ["int, text", "int, text, bool"], "a int, b text");
    assert((await made("pg_catalog.int4, pg_catalog.text")) === 700 && (await can("ob1_t151_a", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION")) === true,
      `a form made again by a later migration is recorded under it (${await made("pg_catalog.int4, pg_catalog.text")}; ${await acl(`${F}(int, text)`)})`);
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int, b text, c bool) RETURNS int LANGUAGE sql AS 'SELECT a';`);

    // The recorded argument types do not move with the search path: a form whose type lives in another schema,
    // recorded with that schema on the path, is found by a capture run with it off.
    const G = "ob1_t151_g";
    const path = (await val<string>(`SELECT current_setting('search_path') AS v`)) ?? "public";
    await db.exec(`CREATE SCHEMA ob1_t151_t; CREATE DOMAIN ob1_t151_t.d148 AS int;
      SET search_path TO ob1_t151_t, ${path};
      CREATE FUNCTION public.${G}(a d148) RETURNS int LANGUAGE sql AS 'SELECT 1';`);
    await db.query(`SELECT ob1_replay_function_acl($1::regprocedure, ob1_capture_function_acl(500, $2, ARRAY['d148']))`, [`${G}(d148)`, G]);
    await db.exec(`SET search_path TO ${path}`);
    const offPathType = (JSON.parse((await captureRaw(G, ["int, text"], 400)) ?? "null") as Capture | null)?.acl;
    const gRow = await val<string>(`SELECT arg_types AS v FROM ob1_function_forms WHERE function_name = $1`, [G]);
    await db.exec(`DROP FUNCTION public.${G}(ob1_t151_t.d148); DROP DOMAIN ob1_t151_t.d148; DROP SCHEMA ob1_t151_t; DELETE FROM ob1_function_forms WHERE function_name = '${G}';`);
    assert(gRow === "ob1_t151_t.d148" && offPathType === "",
      `a form's argument types are recorded by schema and name, so a capture with that schema off the search path still finds the later migration's row (${gRow}; ${JSON.stringify(offPathType)})`);

    // No function of that name (a file applied again after a later one dropped it): nothing to carry. One of that name
    // in a schema off the path is not this brain's. The capture refuses an empty or NULL list, no number, a NULL name,
    // or one that is not a plain identifier. The replay refuses a NULL target, and a capture missing, not JSON or not
    // the capture's shape.
    const none = await capture("ob1_t151_none", ["int", "text"]);
    await db.exec(`CREATE SCHEMA ob1_t151_s; CREATE FUNCTION ob1_t151_s.ob1_t151_none(a int) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const offPath = await capture("ob1_t151_none", ["int, text", "int, int"]);
    const capRefusals = [await captureRefused(F, []), await captureRefused(F, null), await captureRefused(F, ["int"], null), await captureRefused(null, ["int"])];
    const names: string[] = [];
    for (const n of [`public.${F}`, `"${F}"`, F.toUpperCase()]) names.push(await captureRefused(n, ["int, text, bool"]));
    const target = `${F}(int, text, bool)`;
    const noTarget = await refused(`SELECT ob1_replay_function_acl(NULL, '{}')`);
    const repRefusals = [];
    for (const c of [null, "", "not json", JSON.stringify({ migration: 600, form: target }), JSON.stringify({ form: target, acl: "" }), JSON.stringify([1])]) repRefusals.push(await refused(`SELECT ob1_replay_function_acl($1::regprocedure, $2)`, [target, c]));
    assert(none.acl === "" && offPath.acl === "" && capRefusals.every((m) => /^22023: .*needs the calling migration's number, a function name and its signatures/.test(m))
           && names.every((m) => /^22023: .*is not a plain lower-case function name/.test(m)) && /^22023: .*needs the function/.test(noTarget)
           && /^22023: .*nothing was captured/.test(repRefusals[0]) && /^22023: .*nothing was captured/.test(repRefusals[1]) && repRefusals.slice(2).every((m) => /^22023: .*is not what ob1_capture_function_acl returns/.test(m)),
      `no function of that name carries nothing, nor one in a schema off the path; the capture refuses an empty or NULL list, no number, a NULL name, and a qualified, quoted or upper-case one; the replay a NULL target and a capture missing, not JSON, short of a field or not an object (${none.acl}; ${offPath.acl}; ${capRefusals.join(" | ")}; ${names.join(" | ")}; ${noTarget}; ${repRefusals.join(" | ")})`);

    // The default grants (proacl NULL) carry nothing, and the new form keeps PUBLIC's EXECUTE; PUBLIC's grant written
    // out beside a role's (proacl not NULL) is replayed to PUBLIC.
    await db.exec(`DROP FUNCTION ${F}(int, text, bool); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const dflt = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    await replay(`${F}(int, text)`, dflt);
    const dfltPublic = await can("public", `${F}(int, text)`);
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_b;`);
    const withPublic = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    await replay(`${F}(int, text)`, withPublic);
    // The first role reaches it through PUBLIC, so its absence is read from the grants themselves.
    const replayed = await acl(`${F}(int, text)`);
    const kept = [await can("public", `${F}(int, text)`), await can("ob1_t151_b", `${F}(int, text)`), /ob1_t151_a=/.test(replayed ?? "")];
    assert(dflt.acl === "" && dfltPublic === true && /(^|[{,])=X\//.test(withPublic.acl) && JSON.stringify(kept) === "[true,true,false]",
      `the default grants carry nothing and leave the new form PUBLIC's; PUBLIC's grant written out is replayed to PUBLIC beside the role's, and nothing else (${dflt.acl}; ${withPublic.acl}; then ${replayed}; ${JSON.stringify(kept)})`);

    // A re-apply keeps the table's rows, replaces both functions and holds them from PUBLIC again.
    const rows = await val<number>(`SELECT count(*)::int AS v FROM ob1_function_forms WHERE function_name = '${F}'`);
    await db.exec(`GRANT EXECUTE ON FUNCTION ob1_replay_function_acl(regprocedure, text) TO PUBLIC`);
    await reapply(file.slice(0, 4));
    assert((await can("public", "ob1_replay_function_acl(regprocedure, text)")) === false && (await can("public", "ob1_capture_function_acl(integer, text, text[])")) === false
           && (rows ?? 0) > 0 && (await val<number>(`SELECT count(*)::int AS v FROM ob1_function_forms WHERE function_name = '${F}'`)) === rows,
      `a re-apply keeps ob1_function_forms' rows and holds both functions from PUBLIC again (${rows} rows)`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DROP FUNCTION IF EXISTS ${F}(int); DROP FUNCTION IF EXISTS ${F}(int, int); DROP FUNCTION IF EXISTS ${F}(int, text); DROP FUNCTION IF EXISTS ${F}(int, text, bool);`).catch(() => {});
    await db.exec(`DROP FUNCTION IF EXISTS ob1_t151_s.ob1_t151_none(int); DROP SCHEMA IF EXISTS ob1_t151_s;`).catch(() => {});
    await db.exec(`DROP FUNCTION IF EXISTS public.ob1_t151_g(ob1_t151_t.d148); DROP DOMAIN IF EXISTS ob1_t151_t.d148; DROP SCHEMA IF EXISTS ob1_t151_t;`).catch(() => {});
    await db.exec(`DELETE FROM ob1_function_forms WHERE function_name = 'ob1_t151_g'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_function_forms WHERE function_name = '${F}'`).catch(() => {});
    await db.exec(`DROP ROLE IF EXISTS ob1_t151_a; DROP ROLE IF EXISTS ob1_t151_b; DROP ROLE IF EXISTS ${ODD};`).catch(() => {});
  }
}

console.log("\n[152] Migration 167: a work claim records where its holder works — work_claims.worktree, branch and session, nullable text, commented; ob1_work_claim_place reading the three from one object, cleaning each and holding it to its own bound on its own, naming one past it or with nothing left, refusing anything but an object, a key outside the three (by its length, never echoed) and a value that is no string; fill_work_claim_place setting each field the place records over the holder's own unreleased claim (the latest wins), one left out, null or not recorded kept, one not recorded named, writing nothing when nothing would change, moving neither lease nor count, refusing another key's claim (showing nothing of it), a wrong token, a released claim and an unknown one; ob1_work_claim_json carrying the three; claim_work and renew_work_claim left as 152 made them, one form each; the listing as the server reads it carrying them; a re-apply keeping every value, and a re-apply of 152 put right by the restore (SMD-5193)");
{
  type Claim = { id: string; renewals: number | null; expires_at: string; worktree: string | null; branch: string | null; session: string | null };
  type Answer = { outcome: string; code: string | null; claim: Claim | null; token: string | null; unrecorded?: Record<string, string>; place?: Record<string, string | null> };
  const file = files.find((f) => /^\d{3}_claim_place\.sql$/.test(f)) ?? "no NNN_claim_place.sql";
  await restoreShipped("ob1_work_claim_json");
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[152] a', 'agent'), ('[152] b', 'agent')`);
  const A = JSON.stringify({ name: "[152] a" }), B = JSON.stringify({ name: "[152] b" });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, claim: null, token: null }; }
  };
  const claim = (issue: string, actor: string, token: string | null = null) => ans(`SELECT claim_work($1, NULL, NULL, 14400, $2, $3::jsonb) AS r`, [issue, token, actor]);
  const renew = (id: string, token: string, actor: string) => ans(`SELECT renew_work_claim($1::uuid, $2, 14400, $3::jsonb) AS r`, [id, token, actor]);
  const release = (id: string, token: string, actor: string) => ans(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb) AS r`, [id, token, actor]);
  const fill = (id: string, token: string | null, place: unknown, actor: string) =>
    ans(`SELECT fill_work_claim_place($1::uuid, $2, $3::jsonb, $4::jsonb) AS r`, [id, token, place === undefined ? null : JSON.stringify(place), actor]);
  const xminOf = async (id: string) => (await db.query<{ x: string }>(`SELECT xmin::text AS x FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]?.x;
  const placeOf = async (id: string) => (await db.query<{ p: string }>(`SELECT concat_ws('|', coalesce(worktree, '-'), coalesce(branch, '-'), coalesce(session, '-')) AS p FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]?.p;
  const placeRead = async (place: unknown) => {
    try { return JSON.stringify((await db.query(`SELECT * FROM ob1_work_claim_place($1::jsonb, 'the test')`, [JSON.stringify(place)])).rows[0]); }
    catch (e) { return `raised ${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
  };
  try {
    // The shape: three nullable text columns, each commented.
    const cols = (await db.query<{ c: string; t: string; n: string; d: string | null }>(
      `SELECT column_name AS c, data_type AS t, is_nullable AS n,
              col_description('work_claims'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'work_claims'::regclass AND attname = column_name)) AS d
         FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name IN ('worktree', 'branch', 'session') ORDER BY column_name`)).rows;
    assert(cols.length === 3 && cols.every((c) => c.t === "text" && c.n === "YES" && /Migration 167 \/ SMD-5193/.test(c.d ?? "")),
      `work_claims.worktree, branch and session are nullable text, each commented (${JSON.stringify(cols.map((c) => [c.c, c.t, c.n]))})`);

    // The reader: cleaned, null where absent or JSON null; each string given held to its own bound on its own, one past it
    // or with nothing left once cleaned named in unrecorded and the others kept (review pass 3: one past its bound raised,
    // and the fill lost all three); refusals by shape, a stray key by its length alone.
    const read = [
      await placeRead({ worktree: "  calm\tfox ", branch: "smd-1/x", session: "" }),
      await placeRead({}),
      await placeRead({ branch: null }),
      await placeRead({ worktree: "w".repeat(200), branch: "b".repeat(256), session: "s".repeat(101) }),
      await placeRead({ worktree: "calm-fox", branch: "\u200b\u2060", session: "s".repeat(100) }),
      await placeRead({ worktree: "w".repeat(201), branch: "b".repeat(255), session: "   " + "s".repeat(100) + "\n" }),
    ];
    const bad = [
      await placeRead(["calm-fox"]),
      await placeRead({ worktree: "calm-fox", secret_key: "x" }),
      await placeRead({ branch: 5 }),
    ];
    assert(read[0] === JSON.stringify({ worktree: "calm fox", branch: "smd-1/x", session: null, unrecorded: { session: "empty" } })
        && read[1] === JSON.stringify({ worktree: null, branch: null, session: null, unrecorded: {} }) && read[2] === read[1]
        && read[3] === JSON.stringify({ worktree: "w".repeat(200), branch: null, session: null, unrecorded: { branch: "past_bound", session: "past_bound" } })
        && read[4] === JSON.stringify({ worktree: "calm-fox", branch: null, session: "s".repeat(100), unrecorded: { branch: "empty" } })
        && read[5] === JSON.stringify({ worktree: null, branch: "b".repeat(255), session: "s".repeat(100), unrecorded: { worktree: "past_bound" } }),
      `ob1_work_claim_place cleans each field as a label is, null where absent or JSON null, and holds each string to its own bound on its own: one past it or with nothing left once cleaned named, the others kept, a value at its bound kept, the bound held after cleaning (${read.map((r) => r.slice(0, 120)).join(" ; ")})`);
    assert(bad.every((b) => b.startsWith("raised 22023")) && /this is array/.test(bad[0]) && /another key \(10 characters\)/.test(bad[1]) && !/secret_key/.test(bad[1])
        && /branch is a string or null; this one is number/.test(bad[2]),
      `ob1_work_claim_place refuses (22023) an array, a stray key by its length alone, and a number (${bad.map((b) => b.slice(0, 90)).join(" ; ")})`);

    // JSON null reads as three NULLs, as its comment says (review pass 5: no row read it). And the fill, like 115's
    // calls, refuses outside READ COMMITTED, its read of the claim otherwise predating its lock.
    const jsonNull = await placeRead(null);
    let isolation = "";
    await db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try { await db.query(`SELECT fill_work_claim_place('00000000-0000-0000-0000-000000008759'::uuid, 'wc_' || repeat('a', 64), '{}'::jsonb, $1::jsonb)`, [A]); }
    catch (e) { isolation = `${String((e as { code?: string }).code ?? "?")} ${(e as Error).message.split("\n")[0]}`; }
    finally { await db.exec("ROLLBACK"); }
    assert(jsonNull === read[1] && /^0A000 fill_work_claim_place must run under READ COMMITTED; this transaction is REPEATABLE READ/.test(isolation),
      `JSON null reads as three NULLs, and the fill refuses (0A000) under REPEATABLE READ (${jsonNull} | ${isolation.slice(0, 100)})`);

    // The claim functions: 152's, one form each.
    const forms = [await functionsNamed("claim_work"), await functionsNamed("renew_work_claim"), await functionsNamed("fill_work_claim_place")];
    assert(forms.join() === "1,1,1" && (await db.query<{ ok: boolean }>(`SELECT to_regprocedure('claim_work(text,text,text,integer,text,jsonb)') IS NOT NULL AND to_regprocedure('renew_work_claim(uuid,text,integer,jsonb)') IS NOT NULL AS ok`)).rows[0].ok === true,
      `claim_work and renew_work_claim keep 152's signatures, one form each, beside one fill (${forms.join()})`);

    // A new claim answers the three as null; the fill records them, moving neither the lease nor the count.
    const c1 = await claim("SMD-8751", A);
    const f1 = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", branch: "smd-8751-x" }, A);
    assert(c1.outcome === "claimed" && c1.claim!.worktree === null && c1.claim!.branch === null && c1.claim!.session === null
        && f1.outcome === "filled" && f1.code === null && f1.claim!.worktree === "calm-fox" && f1.claim!.branch === "smd-8751-x" && f1.claim!.session === null
        && f1.claim!.expires_at === c1.claim!.expires_at && f1.claim!.renewals === 0,
      `a new claim answers its place null, and the holder's fill records what is given, the lease and count unmoved (${c1.claim?.worktree}; ${f1.outcome} ${f1.claim?.worktree}/${f1.claim?.branch}/${f1.claim?.session}, ${f1.claim?.renewals})`);

    // The latest wins (review pass 3): each field recorded replaces the claim's own; one left out, null or not recorded
    // keeps it; the lease and count unmoved. A renewal answers the place.
    const f2 = await fill(c1.claim!.id, c1.token, { worktree: "other-tree", session: "sess-1" }, A);
    const r1 = await renew(c1.claim!.id, c1.token!, A);
    const renewedAs = r1.claim!;
    const f3 = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", branch: null, session: "s".repeat(101) }, A);
    assert(f2.outcome === "filled" && JSON.stringify(f2.unrecorded) === "{}" && r1.claim!.worktree === "other-tree" && r1.claim!.branch === "smd-8751-x" && r1.claim!.session === "sess-1"
        && f3.outcome === "filled" && JSON.stringify(f3.unrecorded) === JSON.stringify({ session: "past_bound" }) && (await placeOf(c1.claim!.id)) === "calm-fox|smd-8751-x|sess-1"
        && f3.claim!.expires_at === renewedAs.expires_at && f3.claim!.renewals === renewedAs.renewals,
      `each field recorded replaces the claim's own, one left out, null or past its bound keeps it, one past its bound named, the lease and count unmoved (${JSON.stringify([r1.claim?.worktree, f3.unrecorded])}; ${await placeOf(c1.claim!.id)})`);
    // Nothing is written when nothing would change (review pass 3): the same place again leaves the row's version.
    const xBefore = await xminOf(c1.claim!.id);
    const same = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", branch: "smd-8751-x" }, A);
    const xSame = await xminOf(c1.claim!.id);
    const changed = await fill(c1.claim!.id, c1.token, { branch: "smd-8751-y" }, A);
    const xChanged = await xminOf(c1.claim!.id);
    await fill(c1.claim!.id, c1.token, { branch: "smd-8751-x" }, A);
    // A session alone (a resumed session in the same worktree, review pass 4), and a worktree alone, each write.
    const xBeforeSession = await xminOf(c1.claim!.id);
    const sessionOnly = await fill(c1.claim!.id, c1.token, { session: "sess-2" }, A);
    const xSession = await xminOf(c1.claim!.id);
    const worktreeOnly = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox-2" }, A);
    const xWorktree = await xminOf(c1.claim!.id);
    const placeAfter = await placeOf(c1.claim!.id);
    await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", session: "sess-1" }, A);
    assert(same.outcome === "filled" && xSame === xBefore && changed.outcome === "filled" && xChanged !== xSame
        && sessionOnly.outcome === "filled" && xSession !== xBeforeSession && worktreeOnly.outcome === "filled" && xWorktree !== xSession
        && placeAfter === "calm-fox-2|smd-8751-x|sess-2"
        && JSON.stringify(worktreeOnly.place) === JSON.stringify({ branch: "smd-8751-x", session: "sess-2", worktree: "calm-fox-2" }),
      `the same place again writes nothing, and a change of any one field writes, the session alone included; the fill answers the place as the row holds it (${xBefore} -> ${xSame} -> ${xChanged}; ${xBeforeSession} -> ${xSession} -> ${xWorktree}; ${placeAfter}; ${JSON.stringify(worktreeOnly.place)})`);

    // Refusals write nothing and show nothing of another's claim.
    const c2 = await claim("SMD-8752", A);
    const notYours = await fill(c2.claim!.id, c2.token, { worktree: "b-tree" }, B);
    const wrongToken = await fill(c2.claim!.id, c1.token, { worktree: "b-tree" }, A);
    const unknown = await fill("00000000-0000-0000-0000-000000008753", c2.token, { worktree: "b-tree" }, A);
    const noToken = await fill(c2.claim!.id, null, { worktree: "b-tree" }, A);
    const stray = await fill(c2.claim!.id, c2.token, { worktree: "b-tree", path: "/x" }, A);
    assert(notYours.code === "CLAIM_NOT_YOURS" && notYours.claim === null && wrongToken.code === "CLAIM_NOT_YOURS" && unknown.code === "CLAIM_NOT_FOUND"
        && /^raised: fill_work_claim_place needs the claim's token/.test(noToken.outcome) && /^raised: fill_work_claim_place: a place takes/.test(stray.outcome)
        && (await placeOf(c2.claim!.id)) === "-|-|-",
      `a fill is refused for another key (showing no claim), a wrong token, an unknown claim, no token and a stray key, and writes nothing (${notYours.code}, ${wrongToken.code}, ${unknown.code}, ${noToken.outcome.slice(0, 60)}, ${stray.outcome.slice(0, 60)}; ${await placeOf(c2.claim!.id)})`);

    // A released claim: refused, its answer and the release's both carrying the place.
    await fill(c2.claim!.id, c2.token, { branch: "smd-8752" }, A);
    const done = await release(c2.claim!.id, c2.token!, A);
    const late = await fill(c2.claim!.id, c2.token, { worktree: "late" }, A);
    assert(done.outcome === "released" && done.claim!.branch === "smd-8752" && late.code === "CLAIM_RELEASED" && late.claim!.branch === "smd-8752" && (await placeOf(c2.claim!.id)) === "-|smd-8752|-",
      `a released claim's fill is refused CLAIM_RELEASED and writes nothing; the release's answer carries the place (${done.claim?.branch}, ${late.code}, ${await placeOf(c2.claim!.id)})`);

    // The listing as the server reads it (store-sql.ts's expressions): 143's columns kept, the place read by the claim's id.
    // store-sql.ts's listClaims, its join as written there (review pass 4: per-column subqueries here tested no server query).
    const listed = (await db.query<{ issue: string; worktree: string | null; branch: string | null; session: string | null }>(
      `SELECT l.issue, wj.j ->> 'worktree' AS worktree, wj.j ->> 'branch' AS branch, wj.j ->> 'session' AS session
         FROM list_work_claims(ARRAY['SMD-8751', 'SMD-8752'], NULL, true, 10) WITH ORDINALITY AS l
         LEFT JOIN LATERAL (SELECT to_jsonb(w) AS j FROM work_claims w WHERE w.id = l.id) wj ON true
        ORDER BY l.ordinality`)).rows;
    const outCols = (await db.query<{ out: string }>(`SELECT pg_get_function_result('list_work_claims(text[],text,boolean,integer,text,text,timestamptz,uuid)'::regprocedure) AS out`)).rows[0].out;
    assert(JSON.stringify(listed.map((r) => [r.issue, r.worktree, r.branch, r.session])) === JSON.stringify([["SMD-8751", "calm-fox", "smd-8751-x", "sess-1"], ["SMD-8752", null, "smd-8752", null]])
        && !/worktree|branch|session/.test(outCols),
      `the listing, read as the server reads it, carries each claim's place, and list_work_claims keeps 143's columns (${JSON.stringify(listed)})`);

    // A re-apply keeps every value. 152 applied again puts its ob1_work_claim_json back, without the place; the restore
    // (CARRIES: 167 carries 152) makes 167's again.
    const places = async () => (await db.query<{ id: string; p: string }>(`SELECT id::text AS id, concat_ws('|', worktree, branch, session) AS p FROM work_claims WHERE issue LIKE 'SMD-875%' ORDER BY id`)).rows;
    const before = JSON.stringify(await places());
    const again = await reapply(file.slice(0, 4));
    const after = JSON.stringify(await places());
    await reapply("152_");
    const under152 = await renew(c1.claim!.id, c1.token!, A);
    const fill152 = await fill(c1.claim!.id, c1.token, { session: "sess-152" }, A);
    await fill(c1.claim!.id, c1.token, { session: "sess-1" }, A);
    const restored = await restoreShipped("ob1_work_claim_json");
    const under167 = await renew(c1.claim!.id, c1.token!, A);
    assert(again === file && after === before && under152.claim !== null && !("worktree" in under152.claim) && under167.claim!.worktree === "calm-fox"
        && fill152.outcome === "filled" && !("worktree" in (fill152.claim ?? {})) && fill152.place?.session === "sess-152" && fill152.place?.worktree === "calm-fox"
        && (await functionsNamed("claim_work")) === 1 && (await functionsNamed("renew_work_claim")) === 1,
      `a re-apply keeps every place; 152 re-applied answers without it, and the restore puts back 167's answer, which carries it (${after === before}; ${under152.claim ? "worktree" in under152.claim : "no claim"} -> ${restored}: ${under167.claim?.worktree})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-875%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[152]%'`).catch(() => {});
  }
}

console.log("\n[153] Migration 169: the parent's side of child_of (SMD-5218) — thought_facets_validate admits a parent_of link and names it when it refuses another word; record_source_links keeps it, where it dropped it; consolidation_tickets_linked joins a parent and the child its row names, either way round, and not once the link closes; each comment names 169; 079 or 134 re-applied by hand puts back a body with no parent_of, and the restore brings the link back");
{
  const file = files.find((f) => /^\d{3}_parent_of_link\.sql$/.test(f)) ?? "no NNN_parent_of_link.sql";
  type R = { ok: boolean; added: number; closed: number; kept: number; dropped: number };
  const thought = async (content: string, metadata: Record<string, unknown>) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1, $2::jsonb) AS r`, [content, JSON.stringify({ metadata })])).rows[0].r.id;
  const record = async (id: string, links: { relation: string; target: string }[]) =>
    (await db.query<{ r: R }>(`SELECT record_source_links($1::uuid, 'linear', $2::jsonb) AS r`, [id, JSON.stringify(links)])).rows[0].r;
  const raw = async (id: string, relation: string) => {
    try {
      await db.query(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'link', jsonb_build_object('system', 'jira', 'relation', $2::text, 'target', 'JIRA-1'))`, [id, relation]);
      await db.query(`DELETE FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' AND payload->>'system' = 'jira'`, [id]);
      return "admitted";
    } catch (e) { return `refused: ${(e as Error).message.split("\n")[0]}`; }
  };
  const linked = async (a: string, b: string) =>
    (await db.query<{ l: boolean }>(`SELECT consolidation_tickets_linked($1::jsonb, $2::jsonb) AS l`, [JSON.stringify({ ticket: a }), JSON.stringify({ ticket: b })])).rows[0].l;
  const comment = async (sig: string) => (await db.query<{ c: string | null }>(`SELECT obj_description($1::regprocedure, 'pg_proc') AS c`, [sig])).rows[0].c ?? "";
  try {
    await restoreShipped("record_source_links", "thought_facets_validate", "consolidation_tickets_linked");
    // The parent's row, as board-sync writes one (SMD-5218 PR 2): its children as parent_of, its own parent as child_of.
    const parent = await thought("[153] SMD-8761 the parent", { source: "linear", issue: "SMD-8761" });
    const first = await record(parent, [{ relation: "parent_of", target: "SMD-8762" }, { relation: "child_of", target: "SMD-8760" }, { relation: "parent", target: "SMD-8763" }]);
    const stored = (await db.query<{ r: string }>(`SELECT payload->>'relation' || '=' || (payload->>'target') AS r FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' AND valid_until IS NULL ORDER BY 1`, [parent])).rows.map((x) => x.r).join(" ");
    assert(first.ok && first.added === 2 && first.dropped === 1 && stored === "child_of=SMD-8760 parent_of=SMD-8762",
      `record_source_links keeps parent_of beside child_of and still drops a word no source states (${JSON.stringify(first)} | ${stored})`);
    const again = await record(parent, [{ relation: "parent_of", target: "SMD-8762" }, { relation: "child_of", target: "SMD-8760" }]);
    assert(again.added === 0 && again.kept === 2 && again.closed === 0, `the same set twice writes nothing (${JSON.stringify(again)})`);
    // The validator: parent_of admitted on any system's link; another word refused, the message naming parent_of.
    const admitted = await raw(parent, "parent_of"), refused = await raw(parent, "parent");
    assert(admitted === "admitted" && /a link's relation must be references, child_of, parent_of, blocks, blocked_by, relates_to or duplicate_of, got 'parent'/.test(refused),
      `the validator admits parent_of and names it when it refuses another word (${admitted} | ${refused})`);
    // 079's rule: a parent and the child its row names are linked, from either thought's side; a ticket it does not
    // name is not.
    const both = [await linked("SMD-8761", "SMD-8762"), await linked("SMD-8762", "SMD-8761"), await linked("SMD-8762", "SMD-8763")];
    assert(JSON.stringify(both) === "[true,true,false]", `consolidation_tickets_linked joins the parent and the child its parent_of names, either way round, and no other (${JSON.stringify(both)})`);
    await record(parent, [{ relation: "child_of", target: "SMD-8760" }]);
    const closed = await linked("SMD-8761", "SMD-8762");
    assert(closed === false, `once the source stops stating the parent_of link it is closed, and the two are no longer linked (${closed})`);
    await record(parent, [{ relation: "parent_of", target: "SMD-8762" }, { relation: "child_of", target: "SMD-8760" }]);
    const comments = [await comment("thought_facets_validate()"), await comment("record_source_links(uuid, text, jsonb)"), await comment("consolidation_tickets_linked(jsonb, jsonb)")];
    assert(/references \| child_of \| parent_of \(since 169\) \| blocks/.test(comments[0]) && /Migrations 042, 053, 084, 102, 111, 120, 134, 169[,.]/.test(comments[0])
        && /since 169, parent_of \(SMD-5218\)/.test(comments[1]) && /child_of \| parent_of \(since 169\) \| blocks/.test(comments[2]) && /Migrations 079, 169 \(SMD-2448, SMD-5218\)/.test(comments[2]),
      "each function's comment names parent_of and 169");
    // 079 and 134 re-applied by hand each put back a body with no parent_of (preflight's remedies name 169 after them);
    // each restore brings the link back.
    await reapply("079");
    const under079 = await linked("SMD-8761", "SMD-8762");
    const restored079 = await restoreShipped("consolidation_tickets_linked");
    const after079 = await linked("SMD-8761", "SMD-8762");
    await reapply("134");
    const under134 = await raw(parent, "parent_of");
    const restored134 = await restoreShipped("thought_facets_validate");
    const after134 = await raw(parent, "parent_of");
    assert(under079 === false && after079 === true
        && under134.startsWith("refused: a link's relation must be references, child_of, blocks") && after134 === "admitted",
      `079 re-applied reads the parent_of link as no link and 134 re-applied refuses it; each restore brings the link back (${under079} ${restored079} ${after079} | ${under134.slice(0, 80)} | ${restored134} ${after134})`);
    // A re-apply of 169 is a no-op: one body each, the link standing.
    const reapplied = await reapply(file.slice(0, 4));
    assert(reapplied === file && (await functionsNamed("record_source_links")) === 1 && (await functionsNamed("consolidation_tickets_linked")) === 1 && (await functionsNamed("thought_facets_validate")) === 1
        && await linked("SMD-8761", "SMD-8762"),
      "a re-apply of 169 leaves one body of each and the link standing");
    // 169 re-applied puts back its validator, from before the support kind (SMD-3896): the shipped one restored.
    await restoreShipped("thought_facets_validate");
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[153]%'`).catch(() => {});
  }
}

console.log("\n[154] Migration 170: the entity listing's two indexes — ob1_entities (entity_type, last_seen_at DESC, id DESC), which reads a type's newest page with no sort, and thought_entities (extraction_key, mention_role, entity_id) partial on a source: key, which a generic plan uses where the reader states the predicate beside the key and not where it does not; each commented; a re-apply a no-op; anything else under either name refused by name, an INVALID one too; dropped, built again (SMD-2993 PR 2)");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_entity_listing_indexes.sql")) ?? "no _entity_listing_indexes.sql";
  const NAMES = ["ob1_entities_type_seen_idx", "thought_entities_source_key_idx"] as const;
  const defs = async () => Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, (await db.query<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass($1)) AS d`, [n])).rows[0].d ?? ""] as const)));
  const SHAPES = {
    ob1_entities_type_seen_idx: /^CREATE INDEX ob1_entities_type_seen_idx ON public\.ob1_entities USING btree \(entity_type, last_seen_at DESC, id DESC\)$/,
    thought_entities_source_key_idx: /^CREATE INDEX thought_entities_source_key_idx ON public\.thought_entities USING btree \(extraction_key, mention_role, entity_id\) WHERE \(extraction_key ~~ 'source:%'::text\)$/,
  };
  const refusal = async () => { try { await reapply(file); return "applied"; } catch (e) { return (e as Error).message; } };
  try {
    const d = await defs();
    const notes = await Promise.all(NAMES.map(async (n) => (await db.query<{ c: string | null }>(`SELECT obj_description(to_regclass($1), 'pg_class') AS c`, [n])).rows[0].c ?? ""));
    assert(NAMES.every((n) => SHAPES[n].test(d[n])) && notes.every((c) => /Migration 170 \/ SMD-2993/.test(c)),
      `both indexes in their shapes, each commented naming the migration (${JSON.stringify(d)})`);
    // The plans they are for, the planner kept off a sequential or bitmap scan of the suite's few rows: a type's
    // newest page read from the index with no sort; a count under a source's key from the partial index in a generic
    // plan where the statement states the predicate, and not where it leaves it to the parameter.
    const plan = async (sql: string) => (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`)).rows.map((r) => r["QUERY PLAN"]).join(" | ");
    await db.exec(`SET enable_seqscan = off; SET enable_bitmapscan = off; SET plan_cache_mode = force_generic_plan;
      PREPARE s154(text) AS SELECT count(*) FROM thought_entities m WHERE m.extraction_key = $1 AND m.extraction_key LIKE 'source:%';
      PREPARE n154(text) AS SELECT count(*) FROM thought_entities m WHERE m.extraction_key = $1`);
    let newest = "", stated = "", unstated = "";
    try {
      newest = await plan(`SELECT id FROM ob1_entities WHERE entity_type = 'person' ORDER BY last_seen_at DESC, id DESC LIMIT 5`);
      stated = await plan(`EXECUTE s154('source:api:gmail')`);
      unstated = await plan(`EXECUTE n154('source:api:gmail')`);
    } finally {
      await db.exec(`DEALLOCATE s154; DEALLOCATE n154; RESET enable_seqscan; RESET enable_bitmapscan; RESET plan_cache_mode`);
    }
    assert(/ob1_entities_type_seen_idx/.test(newest) && !/Sort/.test(newest) && /thought_entities_source_key_idx/.test(stated) && !/thought_entities_source_key_idx/.test(unstated),
      `a type's newest page reads the entities' index unsorted; a generic plan counting a source's key reads the partial index when the statement states its predicate, and cannot when it does not (${newest} || ${stated} || ${unstated})`);
    let again: string;
    try { again = await reapply(file); } catch (e) { again = `threw: ${(e as Error).message}`; }
    const n = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = ANY($1::text[])`, [[...NAMES]])).rows[0].n;
    assert(again === file && n === 2 && JSON.stringify(await defs()) === JSON.stringify(d), `170 applied again changes nothing: the two indexes, the same definitions (${again.slice(0, 80)}, ${n})`);
    // Anything else under either name refused, never recorded as applied over it (100's rule).
    await db.exec(`DROP INDEX ob1_entities_type_seen_idx; CREATE INDEX ob1_entities_type_seen_idx ON ob1_entities (entity_type, last_seen_at)`);
    const wrongOrder = await refusal();
    await db.exec(`DROP INDEX ob1_entities_type_seen_idx`);
    await reapply(file);
    await db.exec(`DROP INDEX thought_entities_source_key_idx; CREATE INDEX thought_entities_source_key_idx ON thought_entities (extraction_key, mention_role, entity_id)`);
    const noPredicate = await refusal();
    await db.exec(`DROP INDEX thought_entities_source_key_idx; CREATE TABLE thought_entities_source_key_idx (x int)`);
    const table = await refusal();
    await db.exec(`DROP TABLE thought_entities_source_key_idx`);
    await reapply(file);
    assert(/migration 170: ob1_entities_type_seen_idx exists but is not a btree on ob1_entities \(entity_type, last_seen_at DESC, id DESC\): CREATE INDEX ob1_entities_type_seen_idx ON public\.ob1_entities USING btree \(entity_type, last_seen_at\)\. Drop it \(an index: DROP INDEX CONCURRENTLY, which leaves writes to ob1_entities running\) and re-run/.test(wrongOrder)
        && /migration 170: thought_entities_source_key_idx exists but is not a btree on thought_entities \(extraction_key, mention_role, entity_id\) WHERE extraction_key LIKE 'source:%': CREATE INDEX thought_entities_source_key_idx ON public\.thought_entities USING btree \(extraction_key, mention_role, entity_id\)\. /.test(noPredicate)
        && /migration 170: thought_entities_source_key_idx exists but is not .*: a relation of kind r\./.test(table)
        && JSON.stringify(await defs()) === JSON.stringify(d),
      `an index of another order, one without the predicate, and a table under a name: each refused, naming it and what to do; dropped, the file builds each again in its shape (${wrongOrder.slice(0, 100)} | ${noPredicate.slice(0, 100)} | ${table.slice(0, 100)})`);
    // Last, and put back in place, so no section after meets the index INVALID (the order PGlite needed).
    await db.exec(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'thought_entities_source_key_idx'::regclass`);
    const invalid = await refusal();
    await db.exec(`UPDATE pg_index SET indisvalid = true WHERE indexrelid = 'thought_entities_source_key_idx'::regclass`);
    assert(/migration 170: thought_entities_source_key_idx exists but is INVALID — a CONCURRENTLY build or drop that did not finish/.test(invalid),
      `an INVALID index in the shape: refused, naming it (${invalid.slice(0, 120)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  }
}

console.log("\n[155] Migration 171: what a settled part's decision proves and records — review_settled_part under one more argument, the six-argument form gone and its grants carried; a decision with no actor that names a reviewer refused before anything is read, whatever the session holds; p_was the decision read, a decided status with its reviewed_at and an undecided one with none, compared to the millisecond, so a decision made in between is a stale read whatever status it left; two decisions on one row never at one time; an accept recording whether it was forced and each text's fingerprint, a reject clearing them, and the three columns held together and to an accepted row (SMD-4446 PR 3b-1)");
{
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message}`; } };
  const file = files.find((f) => f.endsWith("_part_decisions.sql")) ?? "no _part_decisions.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const partsFile = files.find((f) => f.endsWith("_settled_parts.sql")) ?? "no _settled_parts.sql";
  const OLD = "review_settled_part(uuid, text, text, jsonb, boolean, text)", SIG = "review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("record_settled_part", "review_settled_part", "update_thought");
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[155]%'`);

  try {
    // The shape: one form, the later one, not SECURITY DEFINER; its comment names this file; the three sentinels in
    // the body that stands; the three columns, each commented, after the reviewer's; the CHECK, once and validated.
    const forms = (await q<{ a: string; d: boolean }>(`SELECT pg_get_function_identity_arguments(oid) AS a, prosecdef AS d FROM pg_proc WHERE proname = 'review_settled_part'`));
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const cols = (await q<{ a: string }>(`SELECT attname AS a FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`)).map((r) => r.a);
    const colComments = await Promise.all(["accepted_forced", "accepted_older_fingerprint", "accepted_newer_fingerprint"].map(async (c) => (await one<{ c: string | null }>(COLUMN_COMMENT_SQL, ["settled_parts", c])).c ?? ""));
    const check = await q<{ d: string; v: boolean }>(`SELECT pg_get_constraintdef(oid) AS d, convalidated AS v FROM pg_constraint WHERE conrelid = 'settled_parts'::regclass AND conname = 'settled_parts_accept_record'`);
    assert(forms.length === 1 && /p_was text, p_was_at timestamp with time zone$/.test(forms[0].a) && forms[0].d === false && new RegExp(`Migration ${NUM} / SMD-4446`).test(comment)
        && /ob1:a-decision-names-its-reviewer/.test(body) && /ob1:a-decision-is-on-the-row-as-read/.test(body) && /ob1:a-part-never-writes-supersedes/.test(body)
        && cols.slice(-3).join() === "accepted_forced,accepted_older_fingerprint,accepted_newer_fingerprint" && colComments.every((c) => new RegExp(`Migration ${NUM} / SMD-4446`).test(c))
        && check.length === 1 && check[0].v === true,
      `one review_settled_part, under the seventh argument, not SECURITY DEFINER, its comment naming ${NUM}; the body keeps the parts' file's two sentinels and holds its own; the three columns an accept records, commented, after the reviewer's; one CHECK on them, validated (${forms.map((f) => f.a.split(", ").length).join()} argument(s); ${cols.slice(-3).join()}; ${check.length} check)`);
    // The body is the parts' file's but for what this file says it changes: every line of that file's function that
    // this one drops is one of the seven it rewrites, so nothing else of the decision moved unsaid.
    const fnIn = (f: string) => { const x = readFileSync(join(MIGRATIONS, f), "utf8"); const i = x.indexOf("CREATE OR REPLACE FUNCTION review_settled_part("); return i < 0 ? [] : x.slice(i, x.indexOf("\n$$;\n", i)).split("\n"); };
    const mine = new Set(fnIn(file));
    const dropped = fnIn(partsFile).filter((l) => !mine.has(l));
    const REWRITTEN = [/^  -- The row's status as the caller read it\./, /^  -- another status is refused\.$/, /^  p_was {16}text {8}DEFAULT NULL$/, /^  IF p_actor IS NOT NULL THEN$/, /^    PERFORM set_config\('ob1\.actor', p_actor::text, true\);$/, /^  END IF;$/,
      /^  -- can have changed under a reader is the status:/, /^  -- have decided, a rebuild may have set the row stale\. A caller that gives$/, /^  -- the status it read is refused when the row's is another, and told the$/, /^  -- row's\. The status is all it compares:/, /^  -- leave the row in the status the caller read are not seen/,
      /^  -- read, then an accept and a second rejection by others, and the first$/, /^  -- caller's accept landed on the second, 10 of 10: review pass 4\)\.$/, /^  IF p_was IS NOT NULL AND r\.status <> p_was THEN$/, /^    RETURN jsonb_build_object\('ok', false, 'error', 'STALE_READ', 'id', p_id, 'status', r\.status\);$/,
      /^    UPDATE settled_parts SET status = 'rejected', reviewed_at = now\(\), review_note = p_note WHERE id = p_id;$/, /^    RETURN jsonb_build_object\('ok', true, 'id', p_id, 'status', 'rejected', 'was', r\.status\);$/,
      /^  SELECT r\.(older|newer)_fingerprint IS DISTINCT FROM content_fingerprint_of\(content\)$/, /^    INTO v_(old|new)_edited FROM thoughts WHERE id = r\.(older|newer)_id;$/,
      /^  UPDATE settled_parts SET status = 'accepted', reviewed_at = now\(\), review_note = p_note WHERE id = p_id;$/, /^  RETURN jsonb_build_object\('ok', true, 'id', p_id, 'status', 'accepted', 'was', r\.status\);$/];
    const unsaid = dropped.filter((l) => !REWRITTEN.some((re) => re.test(l)));
    assert(fnIn(partsFile).length > 100 && dropped.length > 0 && unsaid.length === 0,
      `the body is the parts' file's but for the lines this file rewrites: of that function's ${fnIn(partsFile).length} lines ${dropped.length} are not here, each one of those (${unsaid.map((l) => l.trim().slice(0, 50)).join(" | ") || "none unsaid"})`);

    // A pair, and the parts the rows below decide.
    type T = { id: string; fingerprint: string };
    const cap = async (content: string, at: number) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r;
    const O = await cap("[155] the plan: ship the importer by Friday; the count stands at 40; the review is open; the door is red", 60);
    const N = await cap("[155] the importer shipped on Thursday; the count is 52 now; the review closed; the door is blue now", 61);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = $1::uuid`, [O.id]);
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer", prompt_version: 6 });
    // A part judged at the texts as they stand when it is made.
    const made = async (statement: string, shown: string, word = "implements") => {
      const r = (await one<{ r: { action: string; id: string } }>(`SELECT record_settled_part($1::uuid, $2::uuid, 'older', $3, $4, $5, 'a reason', 'consolidate:stub+writer@p4d6',
          (SELECT content_fingerprint_of(content) FROM thoughts WHERE id = $1::uuid), (SELECT content_fingerprint_of(content) FROM thoughts WHERE id = $2::uuid), $6::jsonb) AS r`, [O.id, N.id, statement, shown, word, RECIPE])).r;
      if (r.action !== "recorded") throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    const agId = (await one<{ id: string }>(`INSERT INTO ob1_agents (label, kind) VALUES ('[155] agent key', 'agent') RETURNING canonical_agent_id::text AS id`)).id;
    const WHO = { name: "[155] a reviewer", via: "test" };
    type Rev = { ok: boolean; error?: string; id?: string; status?: string; was?: string; was_at?: string | null; reviewed_at?: string | null; forced?: boolean; older_edited?: boolean; newer_edited?: boolean };
    // A decision as SQL sends it: the actor as given (undefined: the argument left out), then p_force, p_was, p_was_at.
    const review = async (id: string, decision: string, actor: unknown, o: { force?: boolean | null; note?: string | null; was?: string | null; wasAt?: string | null } = {}) =>
      (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, $2, $3, $4::jsonb, $5, $6, $7::timestamptz) AS r`, [id, decision, o.note ?? "a note", actor === undefined || actor === null ? null : JSON.stringify(actor), o.force ?? false, o.was ?? null, o.wasAt ?? null])).r;
    type Row = { status: string; at: string | null; by: string | null; agent: string | null; forced: boolean | null; ofp: string | null; nfp: string | null; jofp: string; jnfp: string };
    const row = async (id: string) => one<Row>(`SELECT status, reviewed_at::text AS at, reviewed_by AS by, reviewed_by_agent_id::text AS agent, accepted_forced AS forced, accepted_older_fingerprint AS ofp, accepted_newer_fingerprint AS nfp,
        older_fingerprint AS jofp, newer_fingerprint AS jnfp FROM settled_parts WHERE id = $1::uuid`, [id]);
    const p1 = await made("ship the importer by Friday", "the importer shipped on Thursday");

    // An actor is required: none, one that is no object, one that names nobody. Refused as a value before anything is
    // read, so the id of no part answers it too, and the session's envelope does not stand in.
    const GONE = "00000000-0000-4000-8000-000000000152";
    // Review pass 2: the extent of the name rule's class. One code point of each run it holds, which the listing's
    // rule (one-line.ts's visibleIn: no separator and none of Unicode's "other" classes) reads as nothing; and the
    // character after each run, with a variation selector, a filler and a blank pattern, which it reads as a name.
    const UNSEEN = [0x1, 0x1f, 0x7f, 0x85, 0x9f, 0x600, 0x605, 0x61c, 0x6dd, 0x70f, 0x890, 0x891, 0x8e2, 0x1680, 0x180e, 0x2000, 0x200f, 0x2028, 0x202f, 0x205f, 0x206f, 0x3000, 0xe000, 0xf8ff, 0xfff9, 0xfffb,
      0x110bd, 0x110cd, 0x13430, 0x1343f, 0x1bca0, 0x1bca3, 0x1d173, 0x1d17a, 0xe0001, 0xe0020, 0xe007f, 0xf0000, 0xffffd, 0x100000, 0x10fffd];
    const SEEN = [0x606, 0x61d, 0x6de, 0x710, 0x898, 0x8e3, 0x1681, 0x180f, 0x2010, 0x2030, 0x2070, 0x3001, 0xf900, 0xfffc, 0xfffd, 0x110be, 0x13440, 0x1bc9f, 0x1d17b, 0xe0100, 0x3164, 0x2800];
    const noActor: [string, unknown][] = [["none", undefined], ["a JSON null", "null-literal"], ["a string", "a reviewer"], ["an array", ["a reviewer"]], ["a number", 7], ["an empty object", {}], ["a blank name", { name: "  " }],
      ["an agent id that is none", { agent_id: "not-a-uuid" }], ["a blank name and an agent id that is none", { name: "", agent_id: "152" }],
      // Review pass 1: a name is one a reader will see. Each of these passed the check, which trimmed spaces alone and
      // read any JSON value as its text, and was stamped as the reviewer; the listing reads each as nobody.
      ["a tab for a name", { name: "\t" }], ["a line break for a name", { name: "\r\n" }], ["a zero-width space for a name", { name: String.fromCharCode(0x200b) }],
      ["a no-break space for a name", { name: String.fromCharCode(0xa0) }], ["a byte-order mark for a name", { name: String.fromCharCode(0xfeff) }], ["an escape for a name", { name: String.fromCharCode(0x1b) }],
      ["a soft hyphen and a word joiner for a name", { name: String.fromCharCode(0xad, 0x2060) }],
      ["an object for a name", { name: {} }], ["an array for a name", { name: [] }], ["false for a name", { name: false }], ["a number for a name", { name: 0 }],
      // Review pass 2: the private-use characters and the format characters outside the zero-width runs were in no run of the class, U+1680 was a space
      // only by the database's ctype, and with the class cut to five characters every row of this section passed.
      ...UNSEEN.map((cp): [string, unknown] => [`U+${cp.toString(16).toUpperCase()} for a name`, { name: String.fromCodePoint(cp) }]),
      // …and an agent id is the whole value (review pass 1: with the pattern's anchors dropped every row passed, and such a decision named nobody).
      ["an agent id inside other text", { agent_id: `x${agId}y` }], ["an agent id and more", { agent_id: `${agId} ` }]];
    const actorMisses: string[] = [];
    for (const [what, actor] of noActor) {
      const r = actor === "null-literal"
        ? (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'accept', 'a note', 'null'::jsonb) AS r`, [p1])).r
        : await review(p1, "accept", actor);
      if (r.ok !== false || r.error !== "ACTOR_REQUIRED" || Object.keys(r).sort().join() !== "error,id,ok") actorMisses.push(`${what}: ${JSON.stringify(r)}`);
    }
    const unread = await review(GONE, "reject", undefined);
    await db.exec(`SELECT set_config('ob1.actor', '{"name": "[155] the session"}', false)`);
    const sessionAlone = await review(p1, "accept", undefined);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const afterNone = await row(p1);
    assert(actorMisses.length === 0 && unread.ok === false && unread.error === "ACTOR_REQUIRED" && sessionAlone.ok === false && sessionAlone.error === "ACTOR_REQUIRED" && afterNone.status === "pending" && afterNone.by === null,
      `a decision with no actor that names a reviewer is refused ACTOR_REQUIRED, ${noActor.length} shapes, before anything is read (the id of no part answers it too), and the session's envelope does not stand in; the part is left pending (${actorMisses.join(" | ") || "all refused"}; no part: ${unread.error}; the session's: ${sessionAlone.error})`);
    // A name alone names a reviewer, and so does an agent id alone: the stamp reads either.
    const byName = await review(p1, "accept", WHO, { was: "pending" });
    const named = await row(p1);
    const p1b = await made("the review is open", "the review closed", "resolves");
    const byAgent = await review(p1b, "reject", { agent_id: agId });
    const byAgentRow = await row(p1b);
    const p1d = await made("the count stands at 40; the review is open", "the count is 52 now; the review closed", "updates");
    const byAgentUnseenName = await review(p1d, "reject", { name: "\t", agent_id: agId });
    // Review pass 2: such a name is not handed to the stamp, which writes a name as its text ({} as "{}", 0 as "0").
    const unseenNameRow = await row(p1d);
    const byAgentObjectName = await review(p1b, "accept", { name: {}, agent_id: agId });
    const objectNameRow = await row(p1b);
    // …and the class refuses no name a reader sees: each gets past it, to the answer for the id of no part.
    const seenRefused: string[] = [];
    for (const cp of SEEN) {
      const r = await review(GONE, "reject", { name: String.fromCodePoint(cp) });
      if (r.error !== "NOT_FOUND") seenRefused.push(`U+${cp.toString(16).toUpperCase()}: ${r.error}`);
    }
    const byOneLetter = await review(p1d, "accept", { name: `${String.fromCharCode(0x200b)}a${String.fromCharCode(0x200b)}` });
    // Two decisions in one transaction each name their own reviewer: the first's envelope does not stamp the second.
    const p1c = await made("the door is red", "the door is blue now", "revises");
    const inOne = await db.transaction(async (tx) => {
      const a = (await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'reject', 'the first', $2::jsonb) AS r`, [p1c, JSON.stringify({ name: "[155] the first" })])).rows[0].r;
      const b = (await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'accept', 'no actor of its own') AS r`, [p1c])).rows[0].r;
      const c = (await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'accept', 'the second', $2::jsonb) AS r`, [p1c, JSON.stringify({ name: "[155] the second" })])).rows[0].r;
      return { a, b, c };
    });
    const inOneRow = await row(p1c);
    assert(byName.ok === true && named.by === WHO.name && named.agent === null && byAgent.ok === true && byAgentRow.by === null && byAgentRow.agent === agId
        && inOne.a.ok === true && inOne.b.ok === false && inOne.b.error === "ACTOR_REQUIRED" && inOne.c.ok === true && inOneRow.by === "[155] the second"
        && byAgentUnseenName.ok === true && byOneLetter.ok === true
        && unseenNameRow.by === null && unseenNameRow.agent === agId && byAgentObjectName.ok === true && objectNameRow.by === null && objectNameRow.agent === agId && seenRefused.length === 0
        && UNSEEN.every((cp) => !visibleIn(String.fromCodePoint(cp))) && SEEN.every((cp) => visibleIn(String.fromCodePoint(cp))),
      `a name alone names a reviewer and an agent id alone does: the row holds what the envelope gave, a name that shows nothing or is no string passing beside an agent id and stamped as no name, and one visible letter being a name, as is each of ${SEEN.length} characters beside the ${UNSEEN.length} the rule reads as nothing, the listing's own rule reading both lists the same way (${seenRefused.join(", ") || "none refused"}); in one transaction a second decision that gives no actor is refused, not stamped with the first's, and one that gives its own is that reviewer's (${named.by}; agent ${byAgentRow.agent === agId}; ${inOne.b.error}; ${inOneRow.by})`);
    // Review pass 3: the class's whole extent. The two lists above ask 63 code points, and a class that also took
    // the Latin-1 and the Cyrillic letters passed every row here and on Postgres, refusing a name anyone can read.
    // The class is read from the function's source and asked of every code point in one statement: what it strips
    // is these runs and no other, and the listing's rule sees none of them. (Not asked: that it holds every code
    // point the listing reads as nothing. It holds each one assigned, as counted against Unicode 17, and of the
    // unassigned U+2065 alone; a row for that would fail on the runtime's next Unicode.)
    const NAME_RUNS = "1-20 7f-a0 ad 600-605 61c 6dd 70f 890-891 8e2 1680 180e 2000-200f 2028-202f 205f-206f 3000 e000-f8ff feff fff9-fffb 110bd 110cd 13430-1343f 1bca0-1bca3 1d173-1d17a e0001 e0020-e007f f0000-ffffd 100000-10fffd";
    const nameClass = /regexp_replace\(p_actor->>'name', '(\[[^']+\])', '', 'g'\)/.exec((await one<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'review_settled_part' AND pronargs = 7`)).src)?.[1] ?? "";
    const strippedRuns = await q<{ lo: number; hi: number }>(`WITH hit AS (SELECT cp FROM generate_series(1, 1114111) cp WHERE cp NOT BETWEEN 55296 AND 57343 AND regexp_replace(chr(cp), $1, '', 'g') = ''),
           grp AS (SELECT cp, cp - row_number() OVER (ORDER BY cp) AS g FROM hit)
      SELECT min(cp)::int AS lo, max(cp)::int AS hi FROM grp GROUP BY g ORDER BY 1`, [nameClass]);
    let strippedCount = 0, strippedSeen = 0;
    for (const r of strippedRuns) for (let cp = r.lo; cp <= r.hi; cp++) { strippedCount++; if (visibleIn(String.fromCodePoint(cp))) strippedSeen++; }
    const runsText = strippedRuns.map((r) => (r.lo === r.hi ? r.lo.toString(16) : `${r.lo.toString(16)}-${r.hi.toString(16)}`)).join(" ");
    assert(nameClass.startsWith("[") && runsText === NAME_RUNS && strippedCount === 137722 && strippedSeen === 0,
      `the name rule's class, read from the function and asked of every code point, strips ${strippedRuns.length} runs and no other, ${strippedCount} code points, and none of them is a character the listing's rule sees (${strippedSeen} seen; ${runsText === NAME_RUNS ? "the runs as written" : runsText.slice(0, 200)})`);

    // What an accept records: unmoved texts, not forced, each fingerprint the judged one. The reply says so, and when.
    assert(byName.status === "accepted" && byName.was === "pending" && byName.was_at === null && byName.forced === false && typeof byName.reviewed_at === "string"
        && Object.keys(byName).sort().join() === "forced,id,ok,reviewed_at,status,was,was_at" && named.forced === false && named.ofp === named.jofp && named.nfp === named.jnfp && named.ofp === O.fingerprint,
      `an accept of texts that have not moved records that it was not forced and each text's fingerprint, the judged ones; the reply gives the status and time it replaced and its own (${Object.keys(byName).sort().join()}; forced ${named.forced})`);
    // A reject clears the three, and its reply carries no forced; an accept again records them again.
    const undone = await review(p1, "reject", WHO, { was: "accepted", wasAt: named.at });
    const cleared = await row(p1);
    const redone = await review(p1, "accept", WHO, { was: "rejected", wasAt: cleared.at });
    const again = await row(p1);
    assert(undone.ok === true && undone.was === "accepted" && Object.keys(undone).sort().join() === "id,ok,reviewed_at,status,was,was_at" && cleared.status === "rejected" && cleared.forced === null && cleared.ofp === null && cleared.nfp === null
        && redone.ok === true && again.forced === false && again.ofp === O.fingerprint && again.nfp === N.fingerprint,
      `a reject of an accepted part clears what the accept recorded, and its reply names no forced; accepted again, the three are recorded again (${cleared.forced}/${cleared.ofp}/${cleared.nfp}; then ${again.forced})`);

    // p_was is the decision read. A decided status needs its time, an undecided one takes none, a time alone is no
    // read: each refused by the function's own message, which echoes neither.
    const noTime = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, 'accepted')`, [p1, JSON.stringify(WHO)]);
    const noTimeRej = await refused(`SELECT review_settled_part($1::uuid, 'accept', NULL, $2::jsonb, false, 'rejected')`, [p1, JSON.stringify(WHO)]);
    const timeOnPending = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, 'pending', '2026-01-02 03:04:05.678+00')`, [p1, JSON.stringify(WHO)]);
    const timeOnStale = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, 'stale', '2026-01-02 03:04:05.678+00')`, [p1, JSON.stringify(WHO)]);
    const timeAlone = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, NULL, '2026-01-02 03:04:05.678+00')`, [p1, JSON.stringify(WHO)]);
    const NEEDS = /^22023: review_settled_part: a p_was of accepted or rejected needs p_was_at, the reviewed_at of the decision the caller read$/, GOES = /^22023: review_settled_part: p_was_at goes with a p_was of accepted or rejected: it is the reviewed_at of the decision the caller read$/;
    assert(NEEDS.test(noTime) && NEEDS.test(noTimeRej) && GOES.test(timeOnPending) && GOES.test(timeOnStale) && GOES.test(timeAlone) && ![timeOnPending, timeOnStale, timeAlone].some((m) => m.includes("03:04")) && (await row(p1)).at === again.at,
      `a decided p_was with no time, and a time with an undecided p_was or with none, are each refused in the function's own words, the time not echoed, and decide nothing (${noTime.slice(7, 60)}… ; ${timeAlone.slice(7, 60)}…)`);

    // A decision made in between is a stale read whatever status it left: the first reader's accepted, then a reject
    // and an accept by others, and the first reader's reject, on a row accepted again, is refused and told the row's.
    const p2 = await made("the count stands at 40", "the count is 52 now", "updates");
    const firstAccept = await review(p2, "accept", WHO, { was: "pending" });
    const readAt = (await row(p2)).at;
    const between1 = await review(p2, "reject", { name: "[155] another" }, { was: "accepted", wasAt: readAt });
    const between2 = await review(p2, "accept", { name: "[155] another" }, { was: "rejected", wasAt: (await row(p2)).at });
    const nowRow = await row(p2);
    const late = await review(p2, "reject", WHO, { was: "accepted", wasAt: readAt });
    const afterLate = await row(p2);
    const onTime = await review(p2, "reject", WHO, { was: "accepted", wasAt: nowRow.at });
    // The status still decides alone where it differs, and a caller that says nothing decides the row as it stands.
    const wrongStatus = await review(p2, "accept", WHO, { was: "pending" });
    const unsaid2 = await review(p2, "accept", WHO);
    // …and where the times agree, neither row having one: a part a rebuild set stale is not decided as the pending
    // part its reader saw, and is decided as stale.
    const p2s = await made("the plan: ship the importer", "the importer shipped", "implements");
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [p2s]);
    const asPending = await review(p2s, "reject", WHO, { was: "pending" });
    const asStale = await review(p2s, "reject", WHO, { was: "stale" });
    assert(firstAccept.ok === true && between1.ok === true && between2.ok === true && nowRow.status === "accepted" && nowRow.at !== readAt
        && late.ok === false && late.error === "STALE_READ" && late.status === "accepted" && Object.keys(late).sort().join() === "error,id,ok,reviewed_at,status" && afterLate.at === nowRow.at && afterLate.by === "[155] another"
        && new Date(String(late.reviewed_at)).getTime() === new Date(String(nowRow.at).replace(" ", "T").replace(/\+00$/, "Z")).getTime()
        && onTime.ok === true && onTime.was === "accepted" && wrongStatus.ok === false && wrongStatus.error === "STALE_READ" && wrongStatus.status === "rejected" && unsaid2.ok === true && unsaid2.was === "rejected"
        && asPending.ok === false && asPending.error === "STALE_READ" && asPending.status === "stale" && asPending.reviewed_at === null && asStale.ok === true && asStale.was === "stale" && asStale.was_at === null,
      `a decision made in between is seen though it left the status as read: the first reader's reject of a part accepted, rejected and accepted again is STALE_READ with the row's status and time, the row as the last reviewer left it; the reader of that decision is taken; another status is refused as before, a part set stale, which like a pending one has no time, among them, and no p_was decides the row as it stands (${late.error} at ${late.reviewed_at}; ${wrongStatus.error} ${wrongStatus.status}; stale read as pending: ${asPending.error} ${asPending.status}; ${unsaid2.was})`);

    // The time is compared to the millisecond: a row decided under the parts' file keeps its microseconds, and a
    // reader that had it in a client's Date, which holds milliseconds, is on the row as read; a millisecond off is not.
    await db.query(`UPDATE settled_parts SET reviewed_at = '2026-11-20 10:11:12.345678+00' WHERE id = $1::uuid`, [p2]);
    const offByOne = await review(p2, "reject", WHO, { was: "accepted", wasAt: "2026-11-20 10:11:12.346+00" });
    const toTheMs = await review(p2, "reject", WHO, { was: "accepted", wasAt: new Date("2026-11-20T10:11:12.345Z").toISOString() });
    const msRow = await row(p2);
    // Review pass 1: the caller's time is cut to the millisecond as the row's is. A caller that gives the row's time
    // whole, as SQL's text or the function's own refusal has it, is on the row as read, and so is one whose time
    // holds other microseconds of that millisecond. (Every row gave a time already in milliseconds, and the cut of
    // the caller's side could be dropped with no row failing.)
    await db.query(`UPDATE settled_parts SET reviewed_at = '2026-11-20 10:11:12.345678+00' WHERE id = $1::uuid`, [p2]);
    const givenWhole = await review(p2, "accept", WHO, { was: "rejected", wasAt: "2026-11-20 10:11:12.345678+00" });
    await db.query(`UPDATE settled_parts SET reviewed_at = '2026-11-20 10:11:12.345678+00' WHERE id = $1::uuid`, [p2]);
    const otherMicros = await review(p2, "reject", WHO, { was: "accepted", wasAt: "2026-11-20 10:11:12.345999+00" });
    assert(givenWhole.ok === true && otherMicros.ok === true && offByOne.ok === false && offByOne.error === "STALE_READ" && toTheMs.ok === true && toTheMs.was_at === "2026-11-20T10:11:12.345678+00:00" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,3})?\+00$/.test(String(msRow.at)),
      `a reviewed_at with microseconds is matched by its milliseconds, as a client's Date holds it, as the same time given whole and as another microsecond of that millisecond, and not by the next millisecond; the decision made on it is stamped to the millisecond (${offByOne.error}; ${toTheMs.ok}; ${msRow.at})`);

    // Two decisions on one row never share a time: in one transaction, where now() does not move, each is a
    // millisecond after the last; and a row whose last decision is ahead of the clock is decided a millisecond on.
    const p3 = await made("the plan", "shipped on Thursday");
    const trio = await db.transaction(async (tx) => {
      const out: Rev[] = [];
      for (const d of ["accept", "reject", "accept"]) out.push((await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, $2, 'in one transaction', $3::jsonb) AS r`, [p3, d, JSON.stringify(WHO)])).rows[0].r);
      return out;
    });
    const ms = trio.map((r) => new Date(String(r.reviewed_at)).getTime());
    const rowMs = async (id: string) => Number((await one<{ ms: string }>(`SELECT (extract(epoch FROM reviewed_at) * 1000)::bigint::text AS ms FROM settled_parts WHERE id = $1::uuid`, [id])).ms);
    const trioRowMs = await rowMs(p3);
    await db.query(`UPDATE settled_parts SET reviewed_at = now() + interval '1 hour' WHERE id = $1::uuid`, [p3]);
    const ahead = (await row(p3)).at;
    const afterAhead = await review(p3, "reject", WHO);
    const aheadMs = new Date(String(afterAhead.was_at)).getTime();
    assert(trio.every((r) => r.ok === true) && ms[1] === ms[0] + 1 && ms[2] === ms[1] + 1 && trio[1].was_at === trio[0].reviewed_at && trio[2].was_at === trio[1].reviewed_at
        && afterAhead.ok === true && new Date(String(afterAhead.reviewed_at)).getTime() === Math.floor(aheadMs) + 1 && ahead !== null
        && trioRowMs === ms[2] && (await rowMs(p3)) === Math.floor(aheadMs) + 1,
      `three decisions on one part in one transaction are a millisecond apart, each reply's was_at the one before's reviewed_at; a part whose last decision is ahead of the clock is decided one millisecond after it; and the row holds the time each reply gave, an accept's and a reject's (${ms[1] - ms[0]}, ${ms[2] - ms[1]}; ${new Date(String(afterAhead.reviewed_at)).getTime() - aheadMs} ms on; row ${trioRowMs - ms[2]} and ${(await rowMs(p3)) - aheadMs} from the replies)`);

    // Review pass 1: a last time that is not finite, written by hand, is stepped over. The next decision takes the
    // clock's, and the one after it a later time: after `infinity` every decision was at `infinity`, and a reader of
    // the first was let through on the third.
    await db.query(`UPDATE settled_parts SET reviewed_at = 'infinity' WHERE id = $1::uuid`, [p3]);
    const afterInfinity = await review(p3, "accept", WHO);
    const afterThat = await review(p3, "reject", WHO);
    const [infMs, thenMs] = [new Date(String(afterInfinity.reviewed_at)).getTime(), new Date(String(afterThat.reviewed_at)).getTime()];
    assert(afterInfinity.ok === true && afterInfinity.was_at === "infinity" && Number.isFinite(infMs) && Math.abs(infMs - Date.now()) < 60_000 && afterThat.ok === true && thenMs > infMs,
      `a part whose last decision's time is infinity, written by hand, is decided at the clock's time, and again at a later one (${afterInfinity.was_at} then ${afterInfinity.reviewed_at} then ${afterThat.reviewed_at})`);

    // A forced accept: a text moved, the accept refused, then forced; the row says it was forced and holds the moved
    // text's fingerprint as it now is beside the judged one. p_force of texts that have not moved forces nothing.
    const p4 = await made("the review is open; the door is red", "the review closed; the door is blue now", "resolves");
    const p5 = await made("the door", "is blue now", "revises");
    const beforeEdit = await review(p5, "accept", WHO, { force: true });
    const unforced = await row(p5);
    const movedText = "[155] the importer shipped on Thursday; the count is 53 now; the review closed; the door is blue now";
    await db.query(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`, [N.id, movedText]);
    const nowFp = (await one<{ f: string }>(`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = $1::uuid`, [N.id])).f;
    const refusedEdit = await review(p4, "accept", WHO);
    const forcedAccept = await review(p4, "accept", WHO, { force: true });
    const forcedRow = await row(p4);
    assert(beforeEdit.ok === true && beforeEdit.forced === false && unforced.forced === false && refusedEdit.ok === false && refusedEdit.error === "EDITED_SINCE" && refusedEdit.newer_edited === true
        && forcedAccept.ok === true && forcedAccept.forced === true && forcedRow.forced === true && forcedRow.ofp === forcedRow.jofp && forcedRow.nfp === nowFp && forcedRow.nfp !== forcedRow.jnfp,
      `p_force of texts that have not moved forces nothing, and the row says not forced; over a moved text an accept is refused, and forced it is recorded forced, with the moved text's fingerprint as it stands beside the judged one (${beforeEdit.forced}; ${refusedEdit.error}; forced ${forcedRow.forced}, newer moved ${forcedRow.nfp !== forcedRow.jnfp})`);

    // The CHECK: the three together or none, and only on an accepted row. A row accepted by hand, as one accepted
    // before this file was, holds none and stands.
    const p6 = await made("by Friday", "on Thursday");
    const oneAlone = await refused(`UPDATE settled_parts SET accepted_forced = false WHERE id = $1::uuid`, [p6]);
    const onPending = await refused(`UPDATE settled_parts SET accepted_forced = false, accepted_older_fingerprint = 'a', accepted_newer_fingerprint = 'b' WHERE id = $1::uuid`, [p6]);
    const blankFp = await refused(`UPDATE settled_parts SET accepted_older_fingerprint = '' WHERE id = $1::uuid`, [p4]);
    const byHand = await refused(`UPDATE settled_parts SET status = 'accepted', reviewed_at = now() WHERE id = $1::uuid`, [p6]);
    const byHandRow = await row(p6);
    // …and on that accepted row, each fingerprint alone, and the flag with one fingerprint, are refused as the flag alone is.
    const olderAlone = await refused(`UPDATE settled_parts SET accepted_older_fingerprint = 'a' WHERE id = $1::uuid`, [p6]);
    const newerAlone = await refused(`UPDATE settled_parts SET accepted_newer_fingerprint = 'b' WHERE id = $1::uuid`, [p6]);
    const noOlder = await refused(`UPDATE settled_parts SET accepted_forced = false, accepted_newer_fingerprint = 'b' WHERE id = $1::uuid`, [p6]);
    const noNewer = await refused(`UPDATE settled_parts SET accepted_forced = false, accepted_older_fingerprint = 'a' WHERE id = $1::uuid`, [p6]);
    const CHECKED = /^23514: .*settled_parts_accept_record/;
    assert(CHECKED.test(oneAlone) && CHECKED.test(onPending) && CHECKED.test(blankFp) && byHand === "" && byHandRow.status === "accepted" && byHandRow.forced === null
        && CHECKED.test(olderAlone) && CHECKED.test(newerAlone) && CHECKED.test(noOlder) && CHECKED.test(noNewer) && (await row(p6)).ofp === null,
      `one of the three alone, on a pending part and on an accepted one, two without the third, the three on a part that is not accepted, and a blank fingerprint are each refused by the CHECK; a part accepted with none recorded, as one accepted before this file, stands (${oneAlone.slice(0, 40)}; by hand: ${byHandRow.status}, forced ${byHandRow.forced})`);

    // Review pass 1: a status moved off accepted by hand takes the accept's record with it, as 151's stamp clears the
    // reviewer's columns. 151 lets a role holding UPDATE move a part's status, and the CHECK alone refused that move
    // on a row this file's accept wrote. A write that leaves the status accepted, or does not name it, keeps the record.
    const clearTrigger = await q<{ def: string; c: string | null }>(`SELECT pg_get_triggerdef(t.oid) AS def, obj_description(t.tgfoid, 'pg_proc') AS c FROM pg_trigger t WHERE t.tgrelid = 'settled_parts'::regclass AND t.tgname = 'settled_parts_clear_accept_record'`);
    const p5Before = await row(p5), p4Before = await row(p4), p1Before = await row(p1);
    const handBack = await refused(`UPDATE settled_parts SET status = 'pending', reviewed_at = NULL WHERE id = $1::uuid`, [p5]);
    const handReject = await refused(`UPDATE settled_parts SET status = 'rejected', reviewed_at = now() WHERE id = $1::uuid`, [p4]);
    const handNote = await refused(`UPDATE settled_parts SET review_note = 'a note by hand' WHERE id = $1::uuid`, [p1]);
    const handSame = await refused(`UPDATE settled_parts SET status = 'accepted' WHERE id = $1::uuid`, [p1]);
    const [p5Back, p4Rejected, p1Kept] = [await row(p5), await row(p4), await row(p1)];
    assert(clearTrigger.length === 1 && /BEFORE UPDATE OF status ON .*settled_parts FOR EACH ROW EXECUTE FUNCTION ob1_clear_part_accept_record\(\)/.test(clearTrigger[0].def) && new RegExp(`Migration ${NUM} / SMD-4446`).test(clearTrigger[0].c ?? "")
        && p5Before.forced === false && p4Before.forced === true && p1Before.forced === false
        && handBack === "" && p5Back.status === "pending" && p5Back.at === null && p5Back.forced === null && p5Back.ofp === null && p5Back.nfp === null
        && handReject === "" && p4Rejected.status === "rejected" && p4Rejected.forced === null && p4Rejected.ofp === null && p4Rejected.nfp === null
        && handNote === "" && handSame === "" && p1Kept.status === "accepted" && p1Kept.forced === false && p1Kept.ofp === p1Before.ofp && p1Kept.nfp === p1Before.nfp,
      `a status moved off accepted by hand, back to pending or to rejected, is taken and clears what the accept recorded, by one trigger on the status; a write by hand that leaves the part accepted keeps it (${handBack || "taken"}: ${p5Back.status}, forced ${p5Back.forced}; ${handReject || "taken"}: ${p4Rejected.status}, forced ${p4Rejected.forced}; kept: forced ${p1Kept.forced})`);

    // The grants are carried across the change of arguments (166's helpers): a role granted the six-argument form,
    // which the parts' file applied again puts back, holds the new one once this file is applied over it, and PUBLIC,
    // revoked there, gains nothing; the form is recorded as this file's.
    await db.exec(`DROP ROLE IF EXISTS ob1_t152_decider; CREATE ROLE ob1_t152_decider NOLOGIN`);
    await db.exec(`DROP FUNCTION ${SIG}`);
    await reapply(partsFile.slice(0, 4));
    await db.exec(`REVOKE ALL ON FUNCTION ${OLD} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${OLD} TO ob1_t152_decider`);
    const snap = async () => JSON.stringify(await q(`SELECT id::text AS id, status, reviewed_at::text AS at, reviewed_by, accepted_forced, accepted_older_fingerprint, accepted_newer_fingerprint FROM settled_parts ORDER BY id`));
    const beforeApply = await snap();
    const applied = await reapply(NUM);
    const can = async (role: string) => (await one<{ y: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS y`, [role, SIG])).y;
    const recorded = await q<{ m: number }>(`SELECT migration AS m FROM ob1_function_forms WHERE function_name = 'review_settled_part'`);
    assert(applied === file && (await functionsNamed("review_settled_part")) === 1 && (await can("ob1_t152_decider")) === true && (await can("public")) === false && recorded.length === 1 && recorded[0].m === Number(NUM) && (await snap()) === beforeApply,
      `over the six-argument form, this file leaves one function, the new form, with that form's grants: a role granted there holds it and PUBLIC, revoked there, does not; the form is recorded as ${NUM}'s, and no part moved (${await functionsNamed("review_settled_part")} form; decider ${await can("ob1_t152_decider")}, PUBLIC ${await can("public")}; ${recorded.map((r) => r.m).join()})`);
    // Applied again, it is a no-op: the columns, the CHECK and every part as they were, the grants kept.
    const again2 = await reapply(NUM);
    const checks = (await q(`SELECT 1 FROM pg_constraint WHERE conrelid = 'settled_parts'::regclass AND conname = 'settled_parts_accept_record'`)).length;
    const clearTriggers = (await q(`SELECT 1 FROM pg_trigger WHERE tgrelid = 'settled_parts'::regclass AND tgname = 'settled_parts_clear_accept_record'`)).length;
    assert(again2 === file && (await snap()) === beforeApply && checks === 1 && clearTriggers === 1 && (await functionsNamed("review_settled_part")) === 1 && (await can("ob1_t152_decider")) === true && (await can("public")) === false,
      `${NUM} applied again is a no-op: every part as it was, one CHECK, one function, its grants kept (${checks} check; decider ${await can("ob1_t152_decider")})`);
    await db.exec(`GRANT EXECUTE ON FUNCTION ${SIG} TO PUBLIC; REVOKE ALL ON FUNCTION ${SIG} FROM ob1_t152_decider; DROP ROLE ob1_t152_decider`);
    // The parts' file applied again alone leaves two forms, and a call of six arguments or fewer is then ambiguous,
    // as this file's header says; this file over it leaves one.
    await reapply(partsFile.slice(0, 4));
    const twoForms = await functionsNamed("review_settled_part");
    const ambiguous = await refused(`SELECT review_settled_part($1::uuid, 'reject', 'a note', $2::jsonb)`, [p6, JSON.stringify(WHO)]);
    const ambiguousSix = await refused(`SELECT review_settled_part($1::uuid, 'reject'::text, 'a note'::text, NULL::jsonb, false, 'accepted'::text)`, [p6]);
    const sevenSaid = (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'reject', 'a note', NULL, false, 'pending', NULL) AS r`, [p6])).r;
    const stillAccepted = (await row(p6)).status;
    await restoreShipped("review_settled_part");
    const NOT_UNIQUE = /^42725: function review_settled_part\(.*\) is not unique/;
    assert(twoForms === 2 && NOT_UNIQUE.test(ambiguous) && NOT_UNIQUE.test(ambiguousSix) && sevenSaid.ok === false && sevenSaid.error === "ACTOR_REQUIRED" && stillAccepted === "accepted" && (await functionsNamed("review_settled_part")) === 1,
      `the parts' file applied again alone puts its six-argument form back beside this one: a call of four arguments, and one of six with each typed, is refused as not unique, so that file's body, which asks no actor, decides nothing, and a call of seven reaches this file's; this file over it leaves one form (${twoForms} forms; ${ambiguousSix.slice(0, 90)}; seven: ${sevenSaid.error})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`).catch(() => {});
    await restoreShipped("record_settled_part", "review_settled_part").catch(() => {});
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[155]%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label = '[155] agent key'`).catch(() => {});
    await db.exec(`DROP ROLE IF EXISTS ob1_t152_decider`).catch(() => {});
  }
}

console.log("\n[156] Migration 172: priority override findings — on an unsettled item whose winner is a source's statement, an agent-tier maker's newest at another level (one apart is enough) is an override finding, naming the agents' statements and the source's; equal levels, an inferred statement, an operator's statement and a settled item raise none; the scan finds it, and set_priority by an agent key opens it at once, its reply naming it, the same call again none new; a statement at the source's level, or the agent's clear, moots it inline, and an operator's clear reopens it, as an agent's level crossing back within the window does; an operator accepting with a level makes its statement the winner (the decided finding accepted, not moot) and a later disagree is raised; a reject holds it back while its levels stand and a new level raises it again; a role without the findings' grants still sets a priority, opening nothing; a capture key's reply names none; the scan and the step write alike; the shape; a re-apply a no-op (SMD-5390)");
{
  type J = Record<string, unknown>;
  type Over = { id: string; status: string; step: string } | null;
  type Ans = { outcome: string; code?: string | null; assertion?: { id: string } | null; override_finding?: Over; winner?: { id: string; tier: number; level: number } | null };
  type Finding = { id: string; kind: string; item_kind: string; item_key: string; status: string; assertion_ids: string[]; evidence: J; moot_at: string | null; refreshed_at: string };
  const file = files.find((f) => f.endsWith("_priority_override_findings.sql")) ?? "no _priority_override_findings.sql";
  // Sections before re-apply 138's writers ([125]) and 142's scan and decision ([128]), which 172 carries: the shipped
  // bodies put back for this section.
  await restoreShipped("assert_priority", "clear_priority", "ob1_priority_review", "review_priority_finding");
  try {
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[156] op', 'operator'), ('[156] bot', 'agent'), ('[156] bot2', 'agent'), ('[156] cap', 'agent')`);
    await db.query(`SELECT declare_priority_source('[156] src')`);
    const idOf = async (label: string) => (await db.query<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).rows[0].id;
    const OP = { name: "[156] op", agent_id: await idOf("[156] op"), scope: "write" };
    const BOT = { name: "[156] bot", agent_id: await idOf("[156] bot"), scope: "write" };
    const BOT2 = { name: "[156] bot2", agent_id: await idOf("[156] bot2"), scope: "write" };
    const SRC = { name: "[156] src", agent_id: await idOf("[156] src"), scope: "write" };
    const CAP = { name: "[156] cap", agent_id: await idOf("[156] cap"), scope: "capture" };
    const thought = async (content: string, by = "[156] op", agentId: string | null = null) => {
      let id = "";
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: by, ...(agentId ? { agent_id: agentId } : {}) })]);
        id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
      });
      return id;
    };
    const say = async (key: string, level: number, actor: object, o: { inferred?: boolean; kind?: string; reason?: string } = {}) =>
      (await db.query<{ r: Ans }>(`SELECT assert_priority($1, $2, $3, NULL, NULL, NULL, NULL, $6, $4, $5::jsonb) AS r`,
        [o.kind ?? "thought", key, level, o.inferred ?? false, JSON.stringify(actor), o.reason ?? null])).rows[0].r;
    const clear = async (key: string, actor: object) =>
      (await db.query<{ r: Ans }>(`SELECT clear_priority('thought', $1, $2::jsonb) AS r`, [key, JSON.stringify(actor)])).rows[0].r;
    // Raw statements, as a row written before 172 or by hand leaves them: no step runs.
    const raw = async (kind: string, key: string, level: number, who: "agent" | "source" | "inferred") =>
      (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, inferred, maker_name, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
         VALUES ($1, $2, $3, $4, $5, 'agent', $6, 'write', $7, $8, clock_timestamp()) RETURNING id::text`,
        [kind, key, level, who === "inferred", `[156] raw ${who}`, who === "source" ? "ingested" : "agent", who === "source", who === "source" ? 2 : who === "agent" ? 3 : 4])).rows[0].id;
    const review = async () => (await db.query<{ r: J }>(`SELECT ob1_priority_review(60, now()) AS r`)).rows[0].r;
    const findings = async (key: string, kind = "override") =>
      (await db.query<Finding>(`SELECT id::text, kind, item_kind, item_key, status, assertion_ids::text[], evidence, moot_at::text, refreshed_at::text
         FROM priority_findings WHERE item_key = $1 AND kind = $2 ORDER BY found_at, id`, [key, kind])).rows;
    const pending = async (key: string, kind = "override") => (await findings(key, kind)).find((f) => f.status === "pending");
    const decide = async (id: string, decision: string, o: { level?: number; clear?: boolean } = {}) =>
      (await db.query<{ r: J }>(`SELECT review_priority_finding($1::uuid, $2, $3, NULL, $4, NULL, $5::jsonb) AS r`,
        [id, decision, o.level ?? null, o.clear ?? false, JSON.stringify(OP)])).rows[0].r;

    // The shape: the CHECK admits override, one CHECK on kind; three functions new and four replaced, each naming 172.
    const checks = (await db.query<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint
       WHERE conrelid = 'priority_findings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\\mkind\\M'`)).rows;
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ILIKE '%migration 172 / SMD-5390%' ORDER BY 1`)).rows.map((r) => r.n);
    const tableNote = (await db.query<{ c: string }>(`SELECT obj_description('priority_findings'::regclass, 'pg_class') AS c`)).rows[0].c;
    assert(checks.length === 1 && checks[0].n === "priority_findings_kind_check" && /'override'/.test(checks[0].d) && /'stale'/.test(checks[0].d)
        && JSON.stringify(named) === JSON.stringify(["assert_priority", "clear_priority", "ob1_priority_finding_put", "ob1_priority_override_found", "ob1_priority_override_step", "ob1_priority_review", "review_priority_finding"])
        && /override \(on an unsettled item the source''s statement wins|override \(on an unsettled item the source's statement wins/.test(tableNote),
      `the kind's one CHECK admits override beside 142's four; three new functions and four replaced name 172; the table's comment says the kind (${checks.map((c) => c.d).join(" | ")}; ${named.join(", ")})`);

    // The scan alone (statements written raw, no step): a source's 3 against an agent's 2 is an override; an agent at the
    // source's level, an inferred statement two below, and an operator's word beside a differing agent raise none.
    const oneT = await thought("[156] a note an agent puts one below its source");
    const srcOne = await raw("thought", oneT, 3, "source");
    const botOne = await raw("thought", oneT, 2, "agent");
    const eqT = await thought("[156] a note an agent and its source agree on");
    await raw("thought", eqT, 3, "source");
    await raw("thought", eqT, 3, "agent");
    const infT = await thought("[156] a note an inference puts below its source");
    await raw("thought", infT, 3, "source");
    await raw("thought", infT, 1, "inferred");
    const opT = await thought("[156] a note the operator has stated on");
    await raw("thought", opT, 3, "source");
    await raw("thought", opT, 1, "agent");
    await say(opT, 2, OP);
    const scan1 = await review();
    const one = await pending(oneT);
    assert(!!one && one.item_kind === "thought" && JSON.stringify(one.assertion_ids) === JSON.stringify([botOne, srcOne])
        && JSON.stringify((one.evidence.agents as J[]).map((a) => [a.id, a.level])) === JSON.stringify([[botOne, 2]])
        && (one.evidence.source as J).id === srcOne && (one.evidence.source as J).level === 3 && typeof (one.evidence.source as J).asserted_at === "string",
      `the scan finds an agent's 2 under its source's 3, one level apart: one pending override naming the agent's statement and the source's (${JSON.stringify(scan1)})`);
    assert((await findings(eqT)).length === 0 && (await findings(infT)).length === 0 && (await findings(opT)).length === 0,
      `equal levels, an inferred statement two below, and an item the operator stated on (its word the winner) raise no override`);

    // A settled item raises none: an open item, done, with a source's 3 and an agent's 1 on it.
    const itemR = (await db.query<{ r: J }>(`SELECT open_item('[156] ship the fix', NULL, NULL, NULL, NULL, false, $1::jsonb) AS r`, [JSON.stringify(OP)])).rows[0].r;
    const itemId = String((itemR.item as J).id);
    await raw("item", itemId, 3, "source");
    await raw("item", itemId, 1, "agent");
    await review();
    const beforeDone = !!(await pending(itemId));
    await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [itemId, JSON.stringify(OP)]);
    await review();
    const doneRows = await findings(itemId);
    // …and the writers' step reads it settled too: an agent's statement on the done item opens nothing.
    const onDone = await say(itemId, 2, BOT, { kind: "item" });
    assert(beforeDone && doneRows.every((f) => f.status !== "pending") && doneRows.some((f) => f.status === "moot")
        && onDone.outcome === "asserted" && onDone.override_finding === null && !(await pending(itemId)),
      `an open item's override, the item done since: no pending override, the one it had moot; an agent's statement on it then opens none (${doneRows.map((f) => f.status).join(", ")}; ${JSON.stringify(onDone.override_finding)})`);

    // set_priority by an agent key opens it at once, the reply naming it; the same call again opens no second.
    const liveT = await thought("[156] a note an agent states below its source");
    await say(liveT, 3, SRC);
    const first = await say(liveT, 2, BOT);
    const live = await pending(liveT);
    const again = await say(liveT, 2, BOT);
    const liveRows = await findings(liveT);
    assert(first.outcome === "asserted" && first.override_finding?.step === "found" && first.override_finding.status === "pending" && first.override_finding.id === live?.id
        && JSON.stringify(live?.assertion_ids) === JSON.stringify([first.assertion!.id, (await db.query<{ id: string }>(`SELECT id::text FROM priority_assertions WHERE item_key = $1 AND tier = 2`, [liveT])).rows[0].id])
        && again.outcome === "unchanged" && again.override_finding?.step === "unchanged" && again.override_finding.id === live?.id
        && liveRows.length === 1,
      `an agent key's set_priority under its source opens one pending override at once, its reply naming it; the same call again is unchanged, naming it, and opens no second (${JSON.stringify(first.override_finding)} → ${JSON.stringify(again.override_finding)}, ${liveRows.length})`);
    // The scan and the step write alike: the scan after it refreshes nothing (its statements, evidence and window the same).
    const scan2 = await review();
    const liveAfter = await pending(liveT);
    assert(liveAfter?.id === live?.id && liveAfter?.refreshed_at === live?.refreshed_at && JSON.stringify(liveAfter?.evidence) === JSON.stringify(live?.evidence),
      `the scan after the step finds the same finding and rewrites nothing: the two write alike (${JSON.stringify(scan2)})`);
    // A second agent at another level joins it: refreshed, both agents named, oldest first.
    const second = await say(liveT, 1, BOT2);
    const both = await pending(liveT);
    assert(second.override_finding?.step === "refreshed" && both?.id === live?.id && (both?.evidence.agents as J[]).length === 2
        && JSON.stringify((both?.evidence.agents as J[]).map((a) => a.maker)) === JSON.stringify(["[156] bot", "[156] bot2"]) && both?.assertion_ids.length === 3,
      `a second agent's 1 refreshes the same finding, both agents named, oldest first, and the source's (${JSON.stringify(second.override_finding)})`);
    // Each agent coming to the source's level, or clearing: the last one moots it inline.
    const agree = await say(liveT, 3, BOT);
    const stillOne = await pending(liveT);
    const gone = await clear(liveT, BOT2);
    const mooted = (await findings(liveT)).find((f) => f.id === live?.id);
    assert(agree.override_finding?.step === "refreshed" && (stillOne?.evidence.agents as J[]).length === 1
        && gone.outcome === "cleared" && gone.override_finding?.step === "moot" && gone.override_finding.id === live?.id && mooted?.status === "moot" && mooted.moot_at !== null,
      `an agent's new statement at the source's level leaves one agent named; the other's clear moots the finding inline, its reply naming it (${JSON.stringify(agree.override_finding)}, ${JSON.stringify(gone.override_finding)})`);
    // A statement at the source's level moots it inline too, from set_priority.
    const mootT = await thought("[156] a note an agent comes round on");
    await say(mootT, 3, SRC);
    const opened = await say(mootT, 1, BOT);
    const roundOn = await say(mootT, 3, BOT);
    assert(opened.override_finding?.step === "found" && roundOn.override_finding?.step === "moot" && roundOn.override_finding.id === opened.override_finding.id
        && (await findings(mootT))[0]?.status === "moot",
      `a new agent statement at the source's level moots its finding inline (${JSON.stringify(roundOn.override_finding)})`);
    // Review pass 3, the maintainer's choice: a level flapping across the source's reopens the item's one moot finding
    // within the window, the same id and found_at, one row for the item; a moot one past the window is left to the
    // scan's prune, and a new row is written.
    const foundAt = async (id: string) => (await db.query<{ f: string }>(`SELECT found_at::text AS f FROM priority_findings WHERE id = $1::uuid`, [id])).rows[0].f;
    const firstFound = await foundAt(opened.override_finding!.id);
    const flapped = await say(mootT, 1, BOT);
    const flapRows = await findings(mootT);
    assert(flapped.override_finding?.step === "reopened" && flapped.override_finding.id === opened.override_finding!.id && flapped.override_finding.status === "pending"
        && flapRows.length === 1 && flapRows[0].status === "pending" && flapRows[0].moot_at === null && (await foundAt(flapped.override_finding.id)) === firstFound
        && JSON.stringify(flapRows[0].assertion_ids) === JSON.stringify([flapped.assertion!.id, (await db.query<{ id: string }>(`SELECT id::text FROM priority_assertions WHERE item_key = $1 AND tier = 2 AND closed_at IS NULL`, [mootT])).rows[0].id]),
      `the agent's level crossing the source's again reopens the same finding: pending, the same id and found_at, its statements the new ones, one row for the item (${JSON.stringify(flapped.override_finding)}, ${flapRows.length})`);
    const scanFlap = await review();
    await say(mootT, 3, BOT);
    await db.query(`UPDATE priority_findings SET moot_at = now() - interval '61 days' WHERE id = $1::uuid`, [opened.override_finding!.id]);
    const pastWindow = await say(mootT, 2, BOT);
    assert((scanFlap.found as number) === 0 && pastWindow.override_finding?.step === "found" && pastWindow.override_finding.id !== opened.override_finding!.id
        && (await findings(mootT)).length === 2,
      `a moot finding past the window is not reopened: a new row is written (${JSON.stringify(pastWindow.override_finding)})`);
    // The operator's word moots the agent's override (its word the winner); its clear, leaving the source the
    // winner over the differing agent again, reopens the same finding.
    const opClearT = await thought("[156] a note the operator steps back from");
    await say(opClearT, 3, SRC);
    const quiet = await say(opClearT, 1, BOT);
    const opWord = await say(opClearT, 2, OP);
    const opGone = await clear(opClearT, OP);
    assert(quiet.override_finding?.step === "found" && opWord.override_finding?.step === "moot" && opGone.override_finding?.step === "reopened"
        && opGone.override_finding.id === quiet.override_finding.id && !!(await pending(opClearT)),
      `the operator stating moots the agent's override (its word the winner), and its clear opens it again, the same finding, the source the winner again (${JSON.stringify(opWord.override_finding)}, ${JSON.stringify(opGone.override_finding)})`);

    // An operator accepting with a level: its statement the winner, the finding accepted (not moot, though its writer's
    // step mooted it on the way); a later disagree (the operator's 1 against the source's 3) is raised, not held back.
    const accT = await thought("[156] a note the operator decides on");
    await say(accT, 3, SRC);
    const accOpen = await say(accT, 1, BOT);
    const acc = await decide(accOpen.override_finding!.id, "accept", { level: 1 });
    const accRow = (await findings(accT)).find((f) => f.id === accOpen.override_finding!.id);
    // Review pass 1: the writer's step named this finding moot; the answer returned and the one stored do not say so.
    const accStored = (await db.query<{ o: J | null }>(`SELECT outcome AS o FROM priority_findings WHERE id = $1::uuid`, [accOpen.override_finding!.id])).rows[0].o;
    const winner = (await db.query<{ tier: number; level: number; maker_name: string }>(`SELECT tier, level, maker_name FROM ob1_priority_winner('thought', $1)`, [accT])).rows[0];
    await review();
    assert(acc.ok === true && acc.status === "accepted" && accRow?.status === "accepted" && accRow.moot_at === null && winner.tier === 1 && winner.level === 1 && winner.maker_name === "[156] op"
        && !(await pending(accT)) && !!(await pending(accT, "disagree")),
      `accepting the override with level 1 makes the operator's statement the winner, the finding accepted and not moot; a disagree (1 against the source's 3) follows (${JSON.stringify(acc).slice(0, 120)})`);
    assert((acc.answer as J).outcome === "asserted" && "override_finding" in (acc.answer as J) && (acc.answer as J).override_finding === null
        && accStored?.outcome === "asserted" && accStored.override_finding === null,
      `the accept's answer, returned and stored, does not name the accepted finding moot (${JSON.stringify((acc.answer as J).override_finding)}, ${JSON.stringify(accStored?.override_finding)})`);
    // An accepted override is held back by its levels too: the operator's clear brings the source back as the winner over
    // the same agent's same level, which raises nothing, nor does that level said again; the agent's new level does.
    const accBack = await clear(accT, OP);
    const accSame = await say(accT, 1, BOT, { reason: "[156] still low, said again" });
    const accNew = await say(accT, 2, BOT);
    assert(accBack.override_finding?.step === "suppressed" && accBack.override_finding.status === "accepted" && accSame.outcome === "asserted" && accSame.override_finding?.step === "suppressed"
        && accNew.override_finding?.step === "found",
      `an accepted override: the operator's clear, and the agent's same level with a new reason, raise nothing; the agent's new level does (${JSON.stringify(accBack.override_finding)}, ${JSON.stringify(accSame.override_finding)}, ${JSON.stringify(accNew.override_finding)})`);

    // A reject holds it back while its levels stand: the scan and the same call raise none; a new level raises it.
    const rejT = await thought("[156] a note the operator leaves to its source");
    await say(rejT, 3, SRC);
    const rejOpen = await say(rejT, 2, BOT);
    const rej = await decide(rejOpen.override_finding!.id, "reject");
    const scan3 = await review();
    const restate = await say(rejT, 2, BOT);
    // Held back by its levels (the maintainer, review pass 1): the agent's same level with a new reason, a new
    // statement, raises nothing, the scan after it neither.
    const reworded = await say(rejT, 2, BOT, { reason: "[156] medium, and here is why" });
    const scan4 = await review();
    const held = !(await pending(rejT));
    const fresh = await say(rejT, 1, BOT);
    assert(rej.ok === true && (scan3.suppressed as number) >= 1 && restate.outcome === "unchanged" && restate.override_finding?.step === "suppressed"
        && restate.override_finding.id === rejOpen.override_finding!.id && restate.override_finding.status === "rejected"
        && reworded.outcome === "asserted" && reworded.override_finding?.step === "suppressed" && (scan4.suppressed as number) >= 1 && held
        && fresh.override_finding?.step === "found" && fresh.override_finding.id !== rejOpen.override_finding!.id,
      `a rejected override is held back while its levels stand — the scan, the same call (naming the decision), the agent's same level with a new reason — and the agent's new level raises it again (${JSON.stringify(reworded.override_finding)}, ${JSON.stringify(fresh.override_finding)})`);
    // …and the source's new level raises it again, the agent's unchanged.
    const srcT = await thought("[156] a note whose source moves after a reject");
    await say(srcT, 3, SRC);
    const srcOpen = await say(srcT, 1, BOT);
    await decide(srcOpen.override_finding!.id, "reject");
    // The source's same level in a new statement (board-sync re-stating Linear's level with a new reason or due time)
    // raises nothing: the hold reads its level, not its statement (review pass 2).
    const srcSame = await say(srcT, 3, SRC, { reason: "[156] the board's same level, said again" });
    const srcMoved = await say(srcT, 4, SRC);
    assert(srcSame.outcome === "asserted" && srcSame.override_finding?.step === "suppressed" && srcSame.override_finding.status === "rejected"
        && srcMoved.outcome === "asserted" && srcMoved.override_finding?.step === "found" && srcMoved.override_finding.id !== srcOpen.override_finding!.id,
      `a rejected override is held back by the source's same level in a new statement, and raised again by the source's new level (${JSON.stringify(srcSame.override_finding)}, ${JSON.stringify(srcMoved.override_finding)})`);
    // …and another agent's level raises it again, the first agent's unchanged.
    const twoT = await thought("[156] a note a second agent states on after a reject");
    await say(twoT, 3, SRC);
    const twoOpen = await say(twoT, 1, BOT);
    await decide(twoOpen.override_finding!.id, "reject");
    const twoNew = await say(twoT, 1, BOT2);
    assert(twoNew.override_finding?.step === "found", `a rejected override is raised again by an agent not in the decision (${JSON.stringify(twoNew.override_finding)})`);

    // The other kinds keep 142's rule through the shared write: a rejected disagree is held back while its statements
    // stand, and the operator's new statement raises it again.
    const disT = await thought("[156] a note the operator and its source disagree on");
    await say(disT, 3, SRC);
    await say(disT, 1, OP);
    await review();
    const disOpen = await pending(disT, "disagree");
    if (disOpen) await decide(disOpen.id, "reject");
    await review();
    const disHeld = !(await pending(disT, "disagree"));
    await say(disT, 0, OP);
    await review();
    assert(!!disOpen && disHeld && !!(await pending(disT, "disagree")),
      `a rejected disagree is held back by its statements, 142's rule, through the shared write; the operator's new statement raises it again`);

    // Review pass 1: the step keeps the pending finding's own window, which a scan with another wrote, and so rewrites
    // nothing a statement did not move.
    const winT = await thought("[156] a note scanned with a thirty-day window");
    await say(winT, 3, SRC);
    await say(winT, 1, BOT);
    await db.query(`SELECT ob1_priority_review(30, now())`);
    const win30 = await pending(winT);
    const winSame = await say(winT, 1, BOT);
    const winAfter = await pending(winT);
    const windowOf = async (id: string) => (await db.query<{ w: number }>(`SELECT window_days AS w FROM priority_findings WHERE id = $1::uuid`, [id])).rows[0].w;
    const winDays = win30 ? await windowOf(win30.id) : -1;
    await review();
    assert(!!win30 && winDays === 30 && winSame.override_finding?.step === "unchanged" && winSame.override_finding.id === win30.id && winAfter?.refreshed_at === win30.refreshed_at,
      `a scan with a 30-day window, then the agent's same statement: the step keeps the scan's window and rewrites nothing (${JSON.stringify(winSame.override_finding)})`);

    // The reply's key on every answer: null for a refusal, an inferred statement, a write with nothing to say.
    const roT = await thought("[156] a note a read key tries");
    const refused = await say(roT, 2, { ...BOT, scope: "read" });
    const inferred = await say(infT, 1, BOT, { inferred: true });
    const plain = await say(roT, 2, BOT);
    const noneCleared = await clear(roT, BOT2);
    assert(refused.outcome === "refused" && "override_finding" in refused && refused.override_finding === null && inferred.outcome === "asserted" && inferred.override_finding === null
        && plain.override_finding === null && "override_finding" in plain && noneCleared.outcome === "nothing_to_clear" && noneCleared.override_finding === null && (await findings(infT)).length === 0,
      `override_finding is on every answer, null for a refusal, an inferred statement two below, a write with no source and a clear that closed nothing`);

    // A capture key's own thought: the finding opens (the operator's business), the reply names none, as the winner.
    const capT = await thought("[156] a note a capture key captured", "[156] cap", CAP.agent_id);
    await raw("thought", capT, 3, "source");
    const capSay = await say(capT, 1, CAP);
    assert(capSay.outcome === "asserted" && capSay.override_finding === null && capSay.winner === null && !!(await pending(capT)),
      `a capture key's statement under a source opens the finding, and its reply names none, as it names no winner (${capSay.outcome}, ${JSON.stringify(capSay.override_finding)})`);

    // A role that may set a priority but holds no INSERT on the findings: its statement lands, nothing is opened, nothing raised.
    const ROLE = "ob1_test_155_no_findings";
    await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
    for (const st of [`GRANT USAGE ON SCHEMA public TO ${ROLE}`, ...grantStatements(ROLE, { groups: ["capture", "priority"] }), `REVOKE INSERT ON priority_findings FROM ${ROLE}`]) await db.exec(st);
    const roleT = await thought("[156] a note a role without the findings' writes states on");
    await say(roleT, 3, SRC);
    let roleSay = "" as Ans | string;
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${ROLE}`);
        roleSay = (await tx.query<{ r: Ans }>(`SELECT assert_priority('thought', $1, 1, p_actor => $2::jsonb) AS r`, [roleT, JSON.stringify(BOT)])).rows[0].r;
      });
    } catch (e) { roleSay = `raised: ${(e as Error).message.split("\n")[0]}`; }
    const roleRows = await findings(roleT);
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    await review();
    assert(typeof roleSay === "object" && roleSay.outcome === "asserted" && roleSay.override_finding === null && roleRows.length === 0 && !!(await pending(roleT)),
      `a role holding SELECT and UPDATE but no INSERT on priority_findings sets its priority, no finding opened and nothing raised; the scan finds it after (${typeof roleSay === "string" ? roleSay : JSON.stringify(roleSay.override_finding)})`);

    // A re-apply is a no-op: the findings as they were, the one CHECK, each function's body the same.
    const snapshot = async () => JSON.stringify((await db.query(`SELECT id, kind, status, assertion_ids, evidence, moot_at FROM priority_findings ORDER BY id`)).rows);
    const bodies = async () => JSON.stringify((await db.query(`SELECT proname, md5(prosrc) AS h FROM pg_proc WHERE proname = ANY($1::text[]) ORDER BY 1`,
      [["assert_priority", "clear_priority", "ob1_priority_finding_put", "ob1_priority_override_found", "ob1_priority_override_step", "ob1_priority_review", "review_priority_finding"]])).rows);
    const [snap, body] = [await snapshot(), await bodies()];
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    const checksAfter = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'priority_findings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\\mkind\\M'`)).rows[0].n;
    assert(reapplied === file && (await snapshot()) === snap && (await bodies()) === body && checksAfter === 1,
      `a re-apply is a no-op: every finding as it was, one CHECK on the kind, the seven bodies the same (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

console.log("\n[157] Migration 173: support records for derived thoughts (SMD-3896) — applied over a brain holding derived_from, no stored row changes and every derived_from element listed through thought_support_entries in no set, coverage unknown, and support_of reading it unknown, listed, not judged (a superseded source among them listed, not fallen); record_support writes a support facet naming each source at its version, its relation and its set, and support_of reads it one level deep: a summary of A and B as two sets stays supported with A deleted or superseded, and as one set does not; a moved source still counts, and so does one on the thought's own supersedes chain, while one superseded by another falls, moved or not; a thought with no record reads none and coverage unknown, a complete record whose every set fell unsupported; a self-reference refused by name, through the writer and on a raw insert; a cycle stored and read each way; SOURCE_NOT_FOUND (forgotten said), SOURCE_MOVED, THOUGHT_MOVED, THOUGHT_NOT_FOUND, FORGOTTEN, BAD_RECORD as values; a source already superseded accepted, the reply saying the state, what fell (never a contradicting source) and whether the thought moved; a second record replaces the first, an identical one is unchanged, a raw rewrite refused, one standing per thought; the writer the key's; support_dependents both origins, the support side through its GIN index; the view reads a thought with a record through it alone; the support group's grants; each comment; 169 by hand refuses the kind and the restore brings it back; a re-apply a no-op");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_support_records.sql")) ?? "no NNN_support_records.sql";
  type Rec = { ok: boolean; error?: string; id?: string; replaced?: string | null; unchanged?: boolean; entries?: number; sets?: number; reason?: string;
               sources?: { source_id: string; forgotten?: boolean; fingerprint?: string; now?: string }[]; fingerprint?: string; now?: string; forgotten_at?: string;
               state?: string; fallen?: { source_id: string; source_state: string; superseded_by?: string }[]; thought_moved?: boolean | null };
  type Entry = { source_id: string; relation: string; set: number | null; source_state: string };
  type Of = { thought_id: string; origin: string; state: string; coverage: string; thought_moved: boolean | null; entries: Entry[];
              sets: { set: number; standing: boolean; entries: number }[]; facet_id: string | null; writer: Record<string, unknown> | null;
              recipe: Record<string, unknown> | null; written_at: string | null } | { forgotten: true } | null;
  const thought = async (content: string, extra: Record<string, unknown> = {}) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, NULL::vector) AS r`, [`[157] ${content}`, JSON.stringify({ metadata: { source: "test" }, ...extra })])).rows[0].r.id;
  const rec = async (id: string, record: unknown) =>
    (await db.query<{ r: Rec }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [id, JSON.stringify(record)])).rows[0].r;
  const of = async (id: string) => (await db.query<{ r: Of }>(`SELECT support_of($1::uuid) AS r`, [id])).rows[0].r;
  const read = async (id: string) => { const r = await of(id); if (!r || "forgotten" in r) throw new Error(`support_of(${id}) read ${JSON.stringify(r)}`); return r; };
  const setsOf = (r: { sets: { set: number; standing: boolean; entries: number }[] }) => r.sets.map((x) => `${x.set}:${x.standing ? "stands" : "fell"}:${x.entries}`).join(" ");
  const states = async (id: string) => (await read(id)).entries.map((e) => `${e.set ?? "-"}:${e.source_state}`).join(" ");
  const fp = async (id: string) => (await db.query<{ f: string }>(`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].f;
  const edit = async (id: string, content: string) =>
    db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [id, `[157] ${content}`]);
  const raw = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "taken"; } catch (e) { return `refused: ${(e as Error).message.split("\n")[0]}`; } };
  const e = (source_id: string, relation: string, set: number | null) => ({ source_id, relation, set });
  const standing = async (id: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'support' AND superseded_by IS NULL AND valid_until IS NULL`, [id])).rows[0].n;
  const comment = async (sig: string) => (await db.query<{ c: string | null }>(`SELECT obj_description($1::regprocedure, 'pg_proc') AS c`, [sig])).rows[0].c ?? "";
  try {
    await restoreShipped("thought_facets_validate", "record_support", "support_of", "support_dependents");

    // Applied over a brain holding derived_from: the file's objects taken away and 169's validator put back, the rows
    // read, the file applied, the rows read again.
    const d1 = await thought("a first report"), d2 = await thought("a second report");
    const child = await thought("a digest of both reports", { derived_from: [d1, d2.toUpperCase()] });
    await db.exec(`DROP VIEW thought_support_entries; DROP FUNCTION support_dependents(uuid, integer); DROP FUNCTION support_of(uuid); DROP FUNCTION record_support(uuid, jsonb);
                   DROP INDEX thought_facets_support_active_uniq; DROP INDEX thought_facets_support_sources_idx`);
    await reapply("169");
    const snap = async () => (await db.query<{ t: string; f: string }>(
      `SELECT (SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t.id), '')) FROM thoughts t) AS t,
              (SELECT md5(COALESCE(string_agg(f::text, '|' ORDER BY f.id), '')) FROM thought_facets f) AS f`)).rows[0];
    const before = await snap();
    const applied = await reapply(file.slice(0, 4));
    const after = await snap();
    const unread = (await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM thoughts t CROSS JOIN LATERAL jsonb_array_elements_text(t.derived_from) x
        WHERE jsonb_typeof(t.derived_from) = 'array'
          AND NOT EXISTS (SELECT 1 FROM thought_support_entries v WHERE v.thought_id = t.id AND v.source_id = lower(x)::uuid
                            AND v.origin = 'derived_from' AND v.relation = 'derived_from' AND v.set_no IS NULL AND v.coverage = 'unknown'
                            AND v.facet_id IS NULL AND v.source_fingerprint IS NULL)`)).rows[0].n;
    const childRows = (await db.query<{ s: string }>(`SELECT origin || '/' || relation || '/' || COALESCE(set_no::text, '-') || '/' || coverage AS s FROM thought_support_entries WHERE thought_id = $1::uuid ORDER BY source_id`, [child])).rows.map((r) => r.s);
    const childOf = await read(child);
    // Review pass 3, the maintainer's decision (2026-12-18): a thought known only through derived_from is listed, not
    // judged — state unknown, no set, each entry with its state (standing: a derived_from entry has no version to
    // have moved from).
    assert(applied === file && before.t === after.t && before.f === after.f && unread === 0
        && JSON.stringify(childRows) === JSON.stringify(["derived_from/derived_from/-/unknown", "derived_from/derived_from/-/unknown"])
        && childOf.origin === "derived_from" && childOf.coverage === "unknown" && childOf.state === "unknown" && childOf.thought_moved === null
        && childOf.sets.length === 0 && (await states(child)) === "-:standing -:standing" && childOf.facet_id === null,
      `applied over a brain holding derived_from, no row of thoughts or thought_facets changes, and every derived_from element is listed through the view in no set, coverage unknown; support_of lists the same, each source standing, and reads it unknown, not judged (${JSON.stringify(childRows)} | ${childOf.origin}, ${childOf.state}, ${await states(child)}, ${JSON.stringify(childOf.sets)})`);
    // A derived_from whose one source is superseded: listed, the source superseded, the thought unknown — not
    // unsupported — and set_no null in the view and in support_dependents.
    const dfSrc = await thought("a source a derived_from names, superseded since"), dfNote = await thought("a note derived from it", { derived_from: [dfSrc] });
    await thought("the source's correction, after the note", { supersedes: dfSrc });
    const dfOf = await read(dfNote);
    const dfView = (await db.query<{ s: string }>(`SELECT origin || '/' || relation || '/' || COALESCE(set_no::text, '-') AS s FROM thought_support_entries WHERE thought_id = $1::uuid`, [dfNote])).rows.map((r) => r.s);
    const dfDeps = (await db.query<{ s: string }>(`SELECT origin || '/' || relation || '/' || COALESCE(set_no::text, '-') AS s FROM support_dependents($1::uuid) WHERE thought_id = $2::uuid`, [dfSrc, dfNote])).rows.map((r) => r.s);
    assert(dfOf.origin === "derived_from" && dfOf.state === "unknown" && dfOf.sets.length === 0 && (await states(dfNote)) === "-:superseded"
        && JSON.stringify(dfView) === JSON.stringify(["derived_from/derived_from/-"]) && JSON.stringify(dfDeps) === JSON.stringify(["derived_from/derived_from/-"]),
      `a derived_from whose one source is superseded is listed, not judged: state unknown, not unsupported, the source listed superseded, no set; the view and support_dependents give set_no null (${dfOf.state}, ${await states(dfNote)} | ${JSON.stringify(dfView)} | ${JSON.stringify(dfDeps)})`);

    // The ticket's Verify: a summary of A and B as two sets, either suffices.
    const a = await thought("report A"), b = await thought("report B");
    const s = await thought("a summary of A and B");
    const written = await rec(s, { entries: [e(a, "summarises", 1), e(b, "summarises", 2)], coverage: "complete" });
    const fresh = await read(s);
    assert(written.ok && written.entries === 2 && written.sets === 2 && written.replaced === null
        && written.state === "supported" && JSON.stringify(written.fallen) === "[]"
        && fresh.origin === "support" && fresh.state === "supported" && fresh.coverage === "complete" && fresh.thought_moved === false
        && fresh.facet_id === written.id && fresh.entries.every((x) => x.source_state === "standing"),
      `record_support writes a two-set record and support_of reads it standing (${JSON.stringify(written)} | ${JSON.stringify({ state: fresh.state, entries: fresh.entries })})`);
    await db.query(`SELECT delete_thought($1::uuid)`, [a]);
    const aGone = await read(s);
    assert(aGone.state === "supported" && setsOf(aGone) === "1:fell:1 2:stands:1"
        && (await states(s)) === "1:gone 2:standing",
      `A deleted: set 2 still stands, so the summary reads supported, A's entry gone (${await states(s)} | ${setsOf(aGone)})`);
    // The same with A superseded rather than deleted.
    const a2 = await thought("report A, first text"), b2 = await thought("report B, first text");
    const s2 = await thought("a summary of the first texts");
    await rec(s2, { entries: [e(a2, "summarises", 1), e(b2, "summarises", 2)], coverage: "complete" });
    await thought("report A, its correction", { supersedes: a2 });
    const aSuperseded = await read(s2);
    // Review pass 1: the sets said, and a one-set record whose source is superseded reads unsupported.
    const a5 = await thought("report A, alone"), s5 = await thought("a note resting on A alone");
    await rec(s5, { entries: [e(a5, "supports", 1)], coverage: "complete" });
    await thought("report A, alone, its correction", { supersedes: a5 });
    const aloneSuperseded = await read(s5);
    assert(aSuperseded.state === "supported" && (await states(s2)) === "1:superseded 2:standing" && setsOf(aSuperseded) === "1:fell:1 2:stands:1"
        && aloneSuperseded.state === "unsupported" && setsOf(aloneSuperseded) === "1:fell:1" && (await states(s5)) === "1:superseded",
      `A superseded: set 1 fell and set 2 still stands, the summary supported, A's entry superseded; a record whose one set is A alone reads unsupported (${await states(s2)} | ${setsOf(aSuperseded)} | ${aloneSuperseded.state}, ${setsOf(aloneSuperseded)})`);
    // Review pass 2, the maintainer's decision (2026-12-17): a source already superseded at the write is accepted — the
    // record says what its writer used — and the reply says so: the state support_of reads at once, and each fallen
    // source with its successor. Sent again, the unchanged reply says the same.
    const sa = await thought("a source superseded before any record names it"), sb = await thought("a source standing beside it");
    const saNext = await thought("the source's correction", { supersedes: sa });
    const onOld = await thought("a note written from the superseded text alone"), onBoth = await thought("a note written from either text");
    const oldOnly = { entries: [e(sa, "supports", 1)], coverage: "complete" };
    const wOld = await rec(onOld, oldOnly);
    const wOldAgain = await rec(onOld, oldOnly);
    const wBoth = await rec(onBoth, { entries: [e(sa, "supports", 1), e(sb, "supports", 2), { source_id: sa, relation: "contradicts" }], coverage: "complete" });
    const fallenSaid = JSON.stringify([{ source_id: sa, source_state: "superseded", superseded_by: saNext }]);
    assert(wOld.ok === true && wOld.replaced === null && wOld.state === "unsupported" && JSON.stringify(wOld.fallen) === fallenSaid && (await read(onOld)).state === "unsupported"
        && wOldAgain.ok === true && wOldAgain.unchanged === true && wOldAgain.state === "unsupported" && JSON.stringify(wOldAgain.fallen) === fallenSaid
        && wBoth.ok === true && wBoth.state === "supported" && JSON.stringify(wBoth.fallen) === fallenSaid,
      `a source already superseded is accepted and said: the one-set record lands reading unsupported, its reply naming the source and its successor; sent again, the unchanged reply says the same; a two-set record beside a standing source reads supported and names the fallen one, its contradicting entry of the same source not listed (${JSON.stringify({ wOld, wOldAgain: { state: wOldAgain.state, fallen: wOldAgain.fallen }, wBoth: { state: wBoth.state, fallen: wBoth.fallen } })})`);
    // Review pass 3: a contradicting source makes no set stand or fall, so a superseded one is not listed as fallen; and
    // every success says whether the thought moved, read from the same support_of. A true thought_moved needs a content
    // edit committing while the write runs (KEY SHARE does not wait it out): an explicit old fingerprint is
    // THOUGHT_MOVED, and a record re-sent after an edit is a replacement at the new one. That race needs a second
    // connection, which a brain here has not, so test-live [6l] holds it (review pass 4); here the field is asserted present
    // and false, on a fresh write and an unchanged one.
    const onAgainst = await thought("a note a superseded source contradicts");
    const wAgainst = await rec(onAgainst, { entries: [{ source_id: sa, relation: "contradicts" }], coverage: "complete" });
    assert(wAgainst.ok === true && wAgainst.state === "none" && JSON.stringify(wAgainst.fallen) === "[]"
        && wOld.thought_moved === false && wOldAgain.thought_moved === false && wAgainst.thought_moved === false,
      `a superseded source that contradicts the thought is in no set and is not listed as fallen (state none); each reply, fresh and unchanged, carries thought_moved false (${JSON.stringify({ wAgainst, moved: [wOld.thought_moved, wOldAgain.thought_moved] })})`);
    // Review pass 3, the main session's call: a source superseded by the thought itself (a merge: v2 supersedes v1 and
    // rests on it) is superseded_here and counts — its content lives on in v2 — so v2 reads supported and nothing fell;
    // the same v1 under another thought falls, named superseded by the projection's newest successor (v2b, written
    // after v2). It is the thought's own supersedes that says it, not that newest successor: a v3 superseding v1 later
    // leaves v2's reading as it was. A derived_from on v1 lists it superseded_here too.
    const v1 = await thought("v1, a text merged into v2");
    const v2 = await thought("v2, which supersedes v1 and rests on it", { supersedes: v1 });
    const onV1 = await thought("a note resting on v1, by another hand");
    const v2d = await thought("v2b, which supersedes v1 and derives from it", { supersedes: v1, derived_from: [v1] });
    const wV2 = await rec(v2, { entries: [e(v1, "summarises", 1)], coverage: "complete" });
    const wOnV1 = await rec(onV1, { entries: [e(v1, "supports", 1)], coverage: "complete" });
    const ofV2d = await read(v2d);
    await thought("v3, a later supersession of v1", { supersedes: v1 });
    const ofV2Later = await read(v2);
    const v3 = (await db.query<{ n: string }>(`SELECT new_id::text AS n FROM ob1_superseded_by WHERE old_id = $1::uuid`, [v1])).rows[0]?.n;
    assert(wV2.ok === true && wV2.state === "supported" && JSON.stringify(wV2.fallen) === "[]"
        && wOnV1.ok === true && wOnV1.state === "unsupported" && JSON.stringify(wOnV1.fallen) === JSON.stringify([{ source_id: v1, source_state: "superseded", superseded_by: v2d }])
        && ofV2d.state === "unknown" && (await states(v2d)) === "-:superseded_here"
        && v3 !== v2 && ofV2Later.state === "supported" && (await states(v2)) === "1:superseded_here" && ofV2Later.sets[0].standing === true,
      `a source the thought itself supersedes reads superseded_here and counts: the merge reads supported, nothing fallen, and still after a later supersession of the same source; another thought resting on it falls; a derived_from lists it superseded_here (${JSON.stringify({ wV2: [wV2.state, wV2.fallen], wOnV1: [wOnV1.state, wOnV1.fallen], v2d: await states(v2d), later: [ofV2Later.state, await states(v2)] })})`);
    // Review pass 4: a source on the thought's own supersedes chain, two steps back, is superseded_here too. c3
    // supersedes c2, which supersedes c1; c3 resting on {c1, c2} as one set reads both superseded_here and stands. A
    // second successor of c1, cx beside c2, leaves c3's reading as it was; a thought whose own chain is elsewhere (cz
    // supersedes cu) resting on c1 falls, c1 superseded.
    const c1 = await thought("c1, the first of a chain");
    const c2 = await thought("c2, which supersedes c1", { supersedes: c1 });
    const c3 = await thought("c3, which supersedes c2 and rests on c1 and c2", { supersedes: c2 });
    const wC3 = await rec(c3, { entries: [e(c1, "summarises", 1), e(c2, "summarises", 1)], coverage: "complete" });
    await thought("cx, a second successor of c1 beside c2", { supersedes: c1 });
    const ofC3 = await read(c3);
    const cu = await thought("cu, a thought on another chain");
    const cz = await thought("cz, which supersedes cu and rests on c1", { supersedes: cu });
    const wCz = await rec(cz, { entries: [e(c1, "supports", 1)], coverage: "complete" });
    assert(wC3.ok === true && wC3.state === "supported" && JSON.stringify(wC3.fallen) === "[]"
        && ofC3.state === "supported" && (await states(c3)) === "1:superseded_here 1:superseded_here" && setsOf(ofC3) === "1:stands:2"
        && wCz.ok === true && wCz.state === "unsupported" && (await states(cz)) === "1:superseded" && wCz.fallen?.length === 1 && wCz.fallen[0].source_id === c1,
      `a source two steps back on the thought's own supersedes chain reads superseded_here and counts: c3 on {c1, c2} stands, before and after a second successor of c1 elsewhere; a thought whose own chain is elsewhere, resting on c1, falls (${JSON.stringify({ wC3: [wC3.state, wC3.fallen], c3: await states(c3), cz: [wCz.state, await states(cz), wCz.fallen] })})`);
    // Review pass 4: a superseded source named in two numbered sets is listed once in fallen.
    const fA = await thought("F, a source in two sets"), fB = await thought("F, a second source of set 1"), fC = await thought("F, a second source of set 2");
    const fNote = await thought("F, a note on {A, B} or {A, C}");
    const fANext = await thought("F, the source's successor", { supersedes: fA });
    const wTwoSets = await rec(fNote, { entries: [e(fA, "supports", 1), e(fB, "supports", 1), e(fA, "supports", 2), e(fC, "supports", 2)], coverage: "complete" });
    assert(wTwoSets.ok === true && wTwoSets.state === "unsupported"
        && JSON.stringify(wTwoSets.fallen) === JSON.stringify([{ source_id: fA, source_state: "superseded", superseded_by: fANext }]),
      `a superseded source named in two numbered sets makes both fall and is listed once in fallen (${JSON.stringify(wTwoSets)})`);
    // One set {A, B}: losing A loses it.
    const a3 = await thought("report A, joint"), b3 = await thought("report B, joint");
    const s3 = await thought("a conclusion needing both");
    await rec(s3, { entries: [e(a3, "supports", 1), e(b3, "assumes", 1)], coverage: "complete" });
    await db.query(`SELECT delete_thought($1::uuid)`, [a3]);
    const oneSet = await read(s3);
    assert(oneSet.state === "unsupported" && setsOf(oneSet) === "1:fell:2" && (await states(s3)) === "1:gone 1:standing",
      `recorded as one set {A, B}, A deleted reads unsupported (${await states(s3)})`);

    // A moved source still counts; a thought edited since its record says so.
    const m = await thought("a source that will be edited"), sm = await thought("a note resting on it");
    await rec(sm, { entries: [e(m, "supports", 1)], coverage: "unknown" });
    await edit(m, "a source, edited since");
    await edit(sm, "a note resting on it, edited since");
    const moved = await read(sm);
    assert(moved.state === "supported" && (await states(sm)) === "1:moved" && moved.sets[0].standing === true && moved.thought_moved === true && moved.coverage === "unknown",
      `a source edited since the record reads moved and still counts; the thought edited since reads thought_moved (${await states(sm)}, ${moved.thought_moved})`);
    // Review pass 3: moved and then superseded by another thought, a source falls — superseded is read before moved.
    const m9 = await thought("a source edited, then superseded"), s9 = await thought("a note resting on it alone");
    await rec(s9, { entries: [e(m9, "supports", 1)], coverage: "complete" });
    await edit(m9, "a source edited, then superseded, edited");
    await thought("the edited source's successor", { supersedes: m9 });
    const movedThenSuperseded = await read(s9);
    assert(movedThenSuperseded.state === "unsupported" && (await states(s9)) === "1:superseded",
      `a source edited and then superseded by another thought reads superseded, not moved, and the one-set thought unsupported (${movedThenSuperseded.state}, ${await states(s9)})`);

    // No record: none, coverage unknown. A complete record every set of which fell: unsupported, not none.
    const bare = await read(await thought("a first-hand note, or one whose sources nobody recorded"));
    const f1 = await thought("source one of two"), f2 = await thought("source two of two"), sf = await thought("a note on two sources, both gone");
    await rec(sf, { entries: [e(f1, "supports", 1), e(f2, "supports", 2)], coverage: "complete" });
    await db.query(`DELETE FROM thoughts WHERE id = ANY($1::uuid[])`, [[f1, f2]]);
    const fell = await read(sf);
    const onlyAgainst = await thought("a note only contradicted"), against = await thought("the contradicting note");
    await rec(onlyAgainst, { entries: [{ source_id: against, relation: "contradicts" }], coverage: "complete" });
    const contradicted = await read(onlyAgainst);
    assert(bare.origin === "none" && bare.coverage === "unknown" && bare.state === "none" && bare.entries.length === 0 && bare.sets.length === 0 && bare.thought_moved === null
        && fell.state === "unsupported" && fell.coverage === "complete"
        && contradicted.state === "none" && contradicted.sets.length === 0 && contradicted.entries[0].set === null && contradicted.entries[0].relation === "contradicts",
      `no record reads none with coverage unknown; a complete record whose every set fell reads unsupported, never none; a record of contradicting sources alone has no set and reads none (${bare.state}/${bare.coverage} | ${fell.state} | ${contradicted.state})`);

    // A self-reference refused by name, through the writer and on a raw insert.
    const self = await rec(s, { entries: [e(b, "supports", 1), e(s.toUpperCase(), "supports", 2)], coverage: "unknown" });
    const rawSelf = await raw(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'support', jsonb_build_object('entries', jsonb_build_array(jsonb_build_object('source_id', $1::text, 'source_fingerprint', 'x', 'relation', 'supports', 'set', 1)), 'coverage', 'unknown', 'fingerprint', 'x', 'writer', '{}'::jsonb))`, [sm]);
    assert(self.ok === false && self.error === "SELF_REFERENCE" && self.id === s && /self-reference/.test(rawSelf) && /^refused: a support record does not name its own thought as a source: entry 1 is a self-reference/.test(rawSelf),
      `a self-reference is refused by name: SELF_REFERENCE with the id from the writer, and the validator's check_violation on a raw insert (${JSON.stringify(self)} | ${rawSelf.slice(0, 120)})`);

    // A cycle: stored both ways and read once each way.
    const x = await thought("X, which rests on Y"), y = await thought("Y, which rests on X");
    const xy = await rec(x, { entries: [e(y, "supports", 1)], coverage: "complete" }), yx = await rec(y, { entries: [e(x, "supports", 1)], coverage: "complete" });
    const [ofX, ofY] = [await read(x), await read(y)];
    assert(xy.ok && yx.ok && ofX.state === "supported" && ofY.state === "supported" && ofX.entries[0].source_id === y && ofY.entries[0].source_id === x,
      `a cycle A on B, B on A is stored, and support_of answers on each, one level deep (${ofX.state}, ${ofY.state})`);

    // Review pass 1: a source forgotten after the record was written reads forgotten, not gone, and its set falls.
    const fz = await thought("a source forgotten after the record"), fk = await thought("a source kept beside it"), fn = await thought("a note on the forgotten and the kept");
    await rec(fn, { entries: [e(fz, "supports", 1), e(fk, "supports", 2)], coverage: "complete" });
    await db.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [fz, JSON.stringify({ name: "[157] operator", scope: "write" })]);
    const ofForgottenSource = await read(fn);
    assert((await states(fn)) === "1:forgotten 2:standing" && setsOf(ofForgottenSource) === "1:fell:1 2:stands:1" && ofForgottenSource.state === "supported",
      `a source forgotten after the write reads forgotten (139's ledger), and its set fell (${await states(fn)} | ${setsOf(ofForgottenSource)})`);

    // Review pass 1: a derived_from naming the thought itself (032's update_thought admits one) is no support of it —
    // left out of support_of, the view and support_dependents.
    const selfSrc = await thought("a source beside a self-reference"), selfD = await thought("a note whose derived_from names itself and one other");
    const selfOnly = await thought("a note whose derived_from names itself alone");
    const provenance = async (id: string, ids: string[]) =>
      (await db.query<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, p_provenance => jsonb_build_object('derived_from', $2::jsonb)) AS r`, [id, JSON.stringify(ids)])).rows[0].r;
    const setSelf = [await provenance(selfD, [selfD.toUpperCase(), selfSrc]), await provenance(selfOnly, [selfOnly])];
    const [ofSelfD, ofSelfOnly] = [await read(selfD), await read(selfOnly)];
    const selfView = (await db.query<{ s: string }>(`SELECT source_id::text AS s FROM thought_support_entries WHERE thought_id = ANY($1::uuid[]) ORDER BY 1`, [[selfD, selfOnly]])).rows.map((r) => r.s);
    const selfDeps = (await db.query<{ t: string }>(`SELECT thought_id::text AS t FROM support_dependents($1::uuid) UNION ALL SELECT thought_id::text FROM support_dependents($2::uuid)`, [selfD, selfOnly])).rows.map((r) => r.t);
    assert(setSelf.every((r) => r.ok === true)
        && ofSelfD.origin === "derived_from" && ofSelfD.entries.map((x) => x.source_id).join() === selfSrc && ofSelfD.state === "unknown"
        && ofSelfOnly.origin === "none" && ofSelfOnly.state === "none" && ofSelfOnly.entries.length === 0
        && JSON.stringify(selfView) === JSON.stringify([selfSrc]) && selfDeps.length === 0,
      `a derived_from element naming the thought itself is left out: support_of reads the other source alone (or, with nothing left, origin none), the view holds no self row, and support_dependents lists no thought as its own dependent (${JSON.stringify({ d: ofSelfD.entries, only: ofSelfOnly.state, selfView, selfDeps })})`);

    // Review pass 2: a derived_from written raw, past validate_derived_from (025's CHECK holds the array, not its
    // elements). An element that is not a thought id is left out by every reader and makes none of them throw,
    // whatever order the planner evaluates in; one holding non-ids alone reads origin none; one naming a source twice,
    // in two spellings, reads it once. Each read caught alone, and the raw values cleared after.
    const ndSrc = await thought("a source a raw derived_from names");
    const ndMixed = await thought("a note whose raw derived_from holds a non-id beside a source");
    const ndNone = await thought("a note whose raw derived_from holds non-ids alone");
    const ndTwice = await thought("a note whose raw derived_from names one source twice");
    const caught = async <T>(f: () => Promise<T>): Promise<T | string> => { try { return await f(); } catch (err) { return `threw: ${(err as Error).message.split("\n")[0]}`; } };
    let ndRead: Record<string, unknown> = {};
    try {
      await db.query(`UPDATE thoughts SET derived_from = CASE id WHEN $1::uuid THEN jsonb_build_array('not-a-uuid', $4::text, 5)
                                                                  WHEN $2::uuid THEN jsonb_build_array('not-a-uuid', 'nor-this')
                                                                  ELSE jsonb_build_array($4::text, upper($4::text)) END
                       WHERE id IN ($1::uuid, $2::uuid, $3::uuid)`, [ndMixed, ndNone, ndTwice, ndSrc]);
      const view = (id: string) => caught(async () => (await db.query<{ s: string }>(`SELECT source_id::text AS s FROM thought_support_entries WHERE thought_id = $1::uuid`, [id])).rows.map((r) => r.s));
      const ofNd = (id: string) => caught(async () => { const r = await read(id); return { origin: r.origin, state: r.state, ids: r.entries.map((x) => x.source_id), sets: setsOf(r) }; });
      ndRead = {
        viewAll: await caught(async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_support_entries`)).rows[0].n > 0),
        viewMixed: await view(ndMixed), viewNone: await view(ndNone), viewTwice: await view(ndTwice),
        ofMixed: await ofNd(ndMixed), ofNone: await ofNd(ndNone), ofTwice: await ofNd(ndTwice),
        deps: await caught(async () => (await db.query<{ t: string }>(`SELECT thought_id::text AS t FROM support_dependents($1::uuid) ORDER BY 1`, [ndSrc])).rows.map((r) => r.t)),
      };
    } finally {
      await db.query(`UPDATE thoughts SET derived_from = NULL WHERE id IN ($1::uuid, $2::uuid, $3::uuid)`, [ndMixed, ndNone, ndTwice]);
    }
    assert(ndRead.viewAll === true
        && JSON.stringify(ndRead.viewMixed) === JSON.stringify([ndSrc]) && JSON.stringify(ndRead.viewNone) === "[]"
        && JSON.stringify(ndRead.ofMixed) === JSON.stringify({ origin: "derived_from", state: "unknown", ids: [ndSrc], sets: "" })
        && JSON.stringify(ndRead.ofNone) === JSON.stringify({ origin: "none", state: "none", ids: [], sets: "" })
        && JSON.stringify(ndRead.deps) === JSON.stringify([ndMixed, ndTwice].sort()),
      `a raw derived_from element that is not a thought id is left out, and no reader throws on it: the view (every row, and the thought's), support_of and support_dependents read the source beside it alone, and non-ids alone read origin none, state none — never unknown — with no row (${JSON.stringify(ndRead)})`);
    assert(JSON.stringify(ndRead.viewTwice) === JSON.stringify([ndSrc]) && JSON.stringify(ndRead.ofTwice) === JSON.stringify({ origin: "derived_from", state: "unknown", ids: [ndSrc], sets: "" }),
      `a raw derived_from naming one source twice, in two spellings, reads it once: one row in the view, one entry in support_of (${JSON.stringify({ view: ndRead.viewTwice, of: ndRead.ofTwice })})`);

    // The refusals as values.
    const src = await thought("a source read before its edit"), tgt = await thought("a note on it");
    const readFp = await fp(src);
    await edit(src, "a source read before its edit, edited after");
    const srcMoved = await rec(tgt, { entries: [{ source_id: src, source_fingerprint: readFp, relation: "supports", set: 1 }], coverage: "unknown" });
    const nowhere = "00000000-0000-4000-8000-000000000157";
    const notFound = await rec(tgt, { entries: [e(nowhere, "supports", 1), e(src, "supports", 2)], coverage: "unknown" });
    const thoughtMoved = await rec(tgt, { entries: [e(src, "supports", 1)], coverage: "unknown", fingerprint: "not the thought's" });
    const noThought = await rec(nowhere, { entries: [e(src, "supports", 1)], coverage: "unknown" });
    const forgottenSrc = await thought("a source to forget"), forgottenNote = await thought("a note to forget");
    const forgetActor = JSON.stringify({ name: "[157] operator", scope: "write" });
    await db.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [forgottenSrc, forgetActor]);
    await db.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [forgottenNote, forgetActor]);
    const srcForgotten = await rec(tgt, { entries: [e(forgottenSrc, "supports", 1)], coverage: "unknown" });
    const noteForgotten = await rec(forgottenNote, { entries: [e(src, "supports", 1)], coverage: "unknown" });
    const ofForgotten = await of(forgottenNote), ofNowhere = await of(nowhere);
    const bad = [
      await rec(tgt, { entries: [e(src, "mentions", 1)], coverage: "unknown" }),
      await rec(tgt, { entries: [{ source_id: src, relation: "supports" }], coverage: "unknown" }),
      await rec(tgt, { entries: [e(src, "supports", 1), e(src, "assumes", 1)], coverage: "unknown" }),
      await rec(tgt, { entries: [e(src, "supports", 1)], coverage: "partial" }),
      await rec(tgt, { entries: [e(src, "supports", 1)], coverage: "unknown", extra: true }),
      await rec(tgt, { entries: [], coverage: "unknown" }),
      await rec(tgt, { entries: [e(src, "supports", 1)], coverage: "unknown", recipe: { model: "m" } }),
      await rec(tgt, { entries: [e(src, "contradicts", 1)], coverage: "unknown" }),
      // Review pass 2: a contradicting entry with a numbered set beside the same source's supports entry is the
      // validator's set rule, not a source named twice.
      await rec(tgt, { entries: [e(src, "supports", 1), e(src, "contradicts", 1)], coverage: "unknown" }),
      // Review pass 3: a relation none of the five, twice in one set, is the validator's relation rule, not a source
      // named twice.
      await rec(tgt, { entries: [e(src, "bogus", 1), e(src, "bogus", 1)], coverage: "unknown" }),
      // Review pass 4: the relation is compared as written, so an upper-case one, twice, is the validator's relation
      // rule too.
      await rec(tgt, { entries: [e(src, "SUPPORTS", 1), e(src, "SUPPORTS", 1)], coverage: "unknown" }),
    ];
    // Review pass 3: a source_id that is not a thought id is BAD_RECORD from the shape check, a value, before any cast
    // to uuid could throw.
    const notAnId = await caught(() => rec(tgt, { entries: [e("not-a-thought-id", "supports", 1)], coverage: "unknown" }));
    assert(srcMoved.error === "SOURCE_MOVED" && srcMoved.sources?.length === 1 && srcMoved.sources[0].source_id === src && srcMoved.sources[0].fingerprint === readFp && srcMoved.sources[0].now === await fp(src)
        && notFound.error === "SOURCE_NOT_FOUND" && notFound.sources?.map((x) => `${x.source_id}:${x.forgotten}`).join() === `${nowhere}:false`
        && thoughtMoved.error === "THOUGHT_MOVED" && thoughtMoved.fingerprint === "not the thought's" && thoughtMoved.now === await fp(tgt)
        && noThought.error === "THOUGHT_NOT_FOUND" && noThought.id === nowhere
        && srcForgotten.error === "SOURCE_NOT_FOUND" && srcForgotten.sources?.map((x) => `${x.source_id}:${x.forgotten}`).join() === `${forgottenSrc}:true`
        && noteForgotten.error === "FORGOTTEN" && typeof noteForgotten.forgotten_at === "string"
        && JSON.stringify(ofForgotten) === JSON.stringify({ forgotten: true }) && ofNowhere === null && (await standing(tgt)) === 0,
      `the refusals are values, and write nothing: SOURCE_MOVED naming the source, the fingerprint read and the one now; SOURCE_NOT_FOUND naming each source, forgotten said; THOUGHT_MOVED; THOUGHT_NOT_FOUND; FORGOTTEN; support_of reads a forgotten thought {forgotten: true} and an unknown one null (${JSON.stringify([srcMoved.error, notFound.error, thoughtMoved.error, noThought.error, srcForgotten.error, noteForgotten.error, ofForgotten, ofNowhere])})`);
    assert(bad.every((r) => r.ok === false && r.error === "BAD_RECORD")
        && /relation supports, assumes, summarises, contradicts or derived_from, got 'mentions'/.test(bad[0].reason ?? "")
        && /exactly source_id, source_fingerprint, relation and set/.test(bad[1].reason ?? "")
        && /a source is named once in a set: entry 2 names .* again in set 1/.test(bad[2].reason ?? "")
        && /coverage is complete .* or unknown, got 'partial'/.test(bad[3].reason ?? "")
        && /holds entries, coverage, fingerprint, writer and recipe alone, got extra/.test(bad[4].reason ?? "")
        && /entries must be an array of 1 to 200 sources/.test(bad[5].reason ?? "")
        && /recipe, where a model wrote it, is exactly \{model, prompt_version\}/.test(bad[6].reason ?? "")
        && /a contradicting source belongs to no set/.test(bad[7].reason ?? "")
        && /^a contradicting source belongs to no set: entry 2's set must be null, got 1$/.test(bad[8].reason ?? "")
        && /^a support record's entry 1 has relation supports, assumes, summarises, contradicts or derived_from, got 'bogus'$/.test(bad[9].reason ?? "")
        && /^a support record's entry 1 has relation supports, assumes, summarises, contradicts or derived_from, got 'SUPPORTS'$/.test(bad[10].reason ?? "")
        && typeof notAnId === "object" && notAnId.error === "BAD_RECORD" && /naming its source by a thought id \(source_id\)/.test(notAnId.reason ?? "")
        && (await standing(tgt)) === 0,
      `a malformed record is BAD_RECORD with the rule it broke as its reason, a value, nothing written (${bad.map((r) => r.reason?.slice(0, 50)).join(" | ")} | ${JSON.stringify(notAnId)})`);

    // Replacement: a second record supersedes the first, kept as history; the same record again writes nothing.
    const r1 = await thought("a first source of R"), r2 = await thought("a second source of R"), rr = await thought("R, recorded twice");
    const first = await rec(rr, { entries: [e(r1, "supports", 1)], coverage: "unknown" });
    const second = await rec(rr, { entries: [e(r1, "supports", 1), e(r2, "supports", 2)], coverage: "complete", recipe: { model: "m-1", prompt_version: "p-1" } });
    const same = await rec(rr, { entries: [e(r2.toUpperCase(), "supports", 2), { source_id: r1, source_fingerprint: await fp(r1), relation: "supports", set: 1.0 }], coverage: "complete", recipe: { model: "m-1", prompt_version: "p-1" } });
    const old = (await db.query<{ superseded_by: string | null; closed: boolean }>(`SELECT superseded_by::text AS superseded_by, valid_until IS NOT NULL AS closed FROM thought_facets WHERE id = $1::uuid`, [first.id])).rows[0];
    const ofR = await read(rr);
    assert(first.ok && second.ok && second.replaced === first.id && second.sets === 2 && old.superseded_by === second.id && old.closed
        && same.ok && same.unchanged === true && same.id === second.id && (await standing(rr)) === 1
        && ofR.facet_id === second.id && JSON.stringify(ofR.recipe) === JSON.stringify({ model: "m-1", prompt_version: "p-1" }),
      `a second record replaces the first (closed, superseded_by the new one, kept), one stands, and the same record again — another spelling, another order — writes nothing (${JSON.stringify({ first: first.id, second, same, old })})`);
    const rewrite = await raw(`UPDATE thought_facets SET payload = jsonb_set(payload, '{coverage}', '"unknown"') WHERE id = $1::uuid`, [second.id]);
    const reopen = await raw(`UPDATE thought_facets SET valid_until = NULL, superseded_by = NULL WHERE id = $1::uuid`, [first.id]);
    const twin = await raw(`INSERT INTO thought_facets (thought_id, kind, payload) SELECT thought_id, kind, payload FROM thought_facets WHERE id = $1::uuid`, [second.id]);
    assert(/^refused: a support record is never edited/.test(rewrite) && /^refused: a support record is never edited/.test(reopen) && /thought_facets_support_active_uniq/.test(twin),
      `a raw rewrite of a record's entries or coverage is refused, and so is re-opening a replaced one; a second standing record is refused by the unique index (${rewrite.slice(0, 70)} | ${reopen.slice(0, 70)} | ${twin.slice(0, 90)})`);
    // The replacement deleted by hand: the foreign key clears the pointer on the old row, which stays closed.
    const dropNew = await raw(`DELETE FROM thought_facets WHERE id = $1::uuid`, [second.id]);
    const cleared = (await db.query<{ p: string | null }>(`SELECT superseded_by::text AS p FROM thought_facets WHERE id = $1::uuid`, [first.id])).rows[0].p;
    const none = await read(rr);
    assert(dropNew === "taken" && cleared === null && none.origin === "none",
      `the replacing record deleted by hand: the foreign key clears superseded_by on the old row (admitted), which stays closed, so none stands (${dropNew}, ${cleared}, ${none.origin})`);

    // Review pass 1: the unchanged comparison reads every field. From a standing record, each change alone replaces
    // it: coverage, the thought's fingerprint (the thought edited), the recipe changed, removed and added, an entry
    // dropped and one added. A key more is BAD_RECORD; so is a source named twice in a set, with a record standing or none.
    const u1 = await thought("U, a first source"), u2 = await thought("U, a second source"), uu = await thought("U, recorded field by field");
    const uBase = { entries: [e(u1, "supports", 1), e(u2, "supports", 2)], recipe: { model: "m-1", prompt_version: "p-1" } };
    let uLast = await rec(uu, { ...uBase, coverage: "complete" });
    const uStep = async (record: unknown) => {
      const r = await rec(uu, record);
      const said = r.ok && r.unchanged !== true && r.replaced === uLast.id ? "replaced" : `not replaced: ${JSON.stringify(r)}`;
      if (r.ok && r.unchanged !== true) uLast = r;
      return said;
    };
    const uSteps = [await uStep({ ...uBase, coverage: "unknown" })];
    await edit(uu, "U, recorded field by field, edited since");
    uSteps.push(await uStep({ ...uBase, coverage: "unknown" }));
    uSteps.push(await uStep({ ...uBase, coverage: "unknown", recipe: { model: "m-2", prompt_version: "p-1" } }));
    uSteps.push(await uStep({ entries: uBase.entries, coverage: "unknown" }));
    uSteps.push(await uStep({ ...uBase, coverage: "unknown" }));
    uSteps.push(await uStep({ ...uBase, coverage: "unknown", entries: [e(u1, "supports", 1)] }));
    uSteps.push(await uStep({ ...uBase, coverage: "unknown" }));
    const uAgain = await rec(uu, { ...uBase, coverage: "unknown" });
    const uExtra = await rec(uu, { ...uBase, coverage: "unknown", extra: true });
    const uDup = await rec(uu, { ...uBase, coverage: "unknown", entries: [e(u1, "supports", 1), e(u1.toUpperCase(), "supports", 1.0)] });
    const uFresh = await thought("U, never recorded");
    const uDupFresh = await rec(uFresh, { entries: [e(u1, "supports", 1), e(u1, "supports", 1)], coverage: "unknown" });
    assert(uSteps.every((x) => x === "replaced") && uAgain.unchanged === true && uAgain.id === uLast.id
        && uDup.error === "BAD_RECORD" && new RegExp(`^a source is named once in a set: entry 2 names ${u1} again in set 1$`).test(uDup.reason ?? "")
        && uDupFresh.error === "BAD_RECORD" && /a source is named once in a set: entry 2 names/.test(uDupFresh.reason ?? "")
        && uExtra.error === "BAD_RECORD" && /holds entries, coverage, fingerprint, writer and recipe alone, got extra/.test(uExtra.reason ?? "")
        && (await standing(uu)) === 1 && (await standing(uFresh)) === 0,
      `each field alone replaces the standing record — coverage, the thought's fingerprint, the recipe changed, removed and added, an entry dropped, one added — and only the same record again is unchanged; the same with a key more is BAD_RECORD, not unchanged; a source twice in a set is BAD_RECORD with a record standing and with none (${JSON.stringify(uSteps)} | ${uExtra.reason} | ${uDup.reason} | ${uDupFresh.reason})`);
    // Review pass 2: the duplicate check's own keys, each against a standing record that a missed duplicate would
    // answer unchanged. The record sent as JSON text, so a set written 1.0 reaches the database as 1.0
    // (JSON.stringify writes 1): [A/1, A/1.0] over [A/1, B/2] is A twice in set 1. A contradicting source twice —
    // set null, or the key left out — over [A contradicts, B/1] is A twice in no set; and so on a thought with none.
    const recText = async (id: string, text: string) => (await db.query<{ r: Rec }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [id, text])).rows[0].r;
    const kA = await thought("K, a source named twice"), kB = await thought("K, a source beside it");
    const kNumbered = await thought("K, a note whose record has numbered sets"), kAgainst = await thought("K, a note whose record has a contradicting source");
    const kFresh = await thought("K, a note never recorded");
    await rec(kNumbered, { entries: [e(kA, "supports", 1), e(kB, "supports", 2)], coverage: "unknown" });
    await rec(kAgainst, { entries: [{ source_id: kA, relation: "contradicts" }, e(kB, "supports", 1)], coverage: "unknown" });
    const twiceIn = (n: string) => new RegExp(`^a source is named once in a set: entry 2 names ${kA} again in ${n}$`);
    const kDup: [string, Rec, RegExp][] = [
      ["1 and 1.0 over numbered sets", await recText(kNumbered, `{"entries": [{"source_id": "${kA}", "relation": "supports", "set": 1}, {"source_id": "${kA}", "relation": "supports", "set": 1.0}], "coverage": "unknown"}`), twiceIn("set 1")],
      ["contradicts with set null, twice, over a record standing", await rec(kAgainst, { entries: [e(kA, "contradicts", null), e(kA, "contradicts", null)], coverage: "unknown" }), twiceIn("no set")],
      ["contradicts with no set key, twice, over a record standing", await rec(kAgainst, { entries: [{ source_id: kA, relation: "contradicts" }, { source_id: kA, relation: "contradicts" }], coverage: "unknown" }), twiceIn("no set")],
      ["contradicts with set null, twice, with none standing", await rec(kFresh, { entries: [e(kA, "contradicts", null), e(kA, "contradicts", null)], coverage: "unknown" }), twiceIn("no set")],
      ["contradicts with no set key, twice, with none standing", await rec(kFresh, { entries: [{ source_id: kA, relation: "contradicts" }, { source_id: kA, relation: "contradicts" }], coverage: "unknown" }), twiceIn("no set")],
    ];
    assert(kDup.every(([, r, want]) => r.ok === false && r.error === "BAD_RECORD" && want.test(r.reason ?? "")) && (await standing(kFresh)) === 0,
      `a source twice in a set is BAD_RECORD, never unchanged: 1 and 1.0 are one set, and a contradicting source with set null or none is in no set twice, with a record standing or none (${JSON.stringify(kDup.filter(([, r, want]) => !want.test(r.reason ?? "")).map(([k, r]) => `${k}: ${JSON.stringify(r)}`))})`);

    // Review pass 4: the duplicate check reads each of the five relations. For each, a note's standing record [A, B]
    // in that relation (sets 1 and 2; none for contradicts), then [A, A] in it (set 1; none for contradicts), which a
    // missed duplicate would answer unchanged.
    const relDup: [string, Rec][] = [];
    for (const rel of ["supports", "assumes", "summarises", "contradicts", "derived_from"]) {
      const note = await thought(`K, a note whose record is in relation ${rel}`);
      const set = (n: number) => (rel === "contradicts" ? null : n);
      const standingRec = await rec(note, { entries: [e(kA, rel, set(1)), e(kB, rel, set(2))], coverage: "unknown" });
      relDup.push([rel, standingRec.ok ? await rec(note, { entries: [e(kA, rel, set(1)), e(kA, rel, set(1))], coverage: "unknown" }) : standingRec]);
    }
    assert(relDup.every(([rel, r]) => r.ok === false && r.error === "BAD_RECORD" && twiceIn(rel === "contradicts" ? "no set" : "set 1").test(r.reason ?? "")),
      `a source twice in a set is BAD_RECORD in each of the five relations, over a standing record in that relation, never unchanged (${JSON.stringify(relDup.filter(([rel, r]) => !twiceIn(rel === "contradicts" ? "no set" : "set 1").test(r.reason ?? "")))})`);

    // The boyscout's read: the duplicate check compares only entries whose relation and set the validator
    // accepts. An entry it refuses, sent twice, answers the validator's reason for it, the one it answers sent
    // once, never "named once in a set". One row for the rule, where passes 2 and 3 each pinned one case.
    const malformed: [string, object][] = [
      ["supports with no set key", { source_id: kA, relation: "supports" }],
      ["supports with set null", e(kA, "supports", null)],
      ["supports in set 1.5", e(kA, "supports", 1.5)],
      ["supports in set 0", e(kA, "supports", 0)],
      ["supports in set 201", e(kA, "supports", 201)],
      ["contradicts in set 1", e(kA, "contradicts", 1)],
      ["a relation none of the five", e(kA, "bogus", 1)],
      ["SUPPORTS", e(kA, "SUPPORTS", 1)],
    ];
    const malformedReasons: [string, string | undefined, string | undefined][] = [];
    for (const [label, entry] of malformed) {
      const once = await rec(kFresh, { entries: [entry], coverage: "unknown" });
      const twice = await rec(kFresh, { entries: [entry, entry], coverage: "unknown" });
      malformedReasons.push([label, once.error === "BAD_RECORD" ? once.reason : `not refused: ${JSON.stringify(once)}`, twice.error === "BAD_RECORD" ? twice.reason : `not refused: ${JSON.stringify(twice)}`]);
    }
    assert(malformedReasons.every(([, once, twice]) => once !== undefined && !/^not refused/.test(once) && once === twice && !/named once in a set/.test(twice ?? "")) && (await standing(kFresh)) === 0,
      `an entry the validator refuses, sent twice, answers the validator's reason, the same as sent once, never "named once in a set" (${JSON.stringify(malformedReasons.filter(([, once, twice]) => once !== twice || /named once/.test(twice ?? "")))})`);

    // Review pass 1: a replaced record leaves the view and the reverse lookup. W's first record names P and Q, its
    // second Q alone: the view holds the second record's row only, P has no dependent W, and Q has one.
    const wQ = await thought("Q, kept across a replacement"), wP = await thought("P, dropped by a replacement"), ww = await thought("W, recorded twice");
    await rec(ww, { entries: [e(wP, "supports", 1), e(wQ, "supports", 2)], coverage: "unknown" });
    const w2 = await rec(ww, { entries: [e(wQ, "supports", 1)], coverage: "unknown" });
    const wView = (await db.query<{ s: string }>(`SELECT facet_id || '/' || source_id || '/' || set_no AS s FROM thought_support_entries WHERE thought_id = $1::uuid`, [ww])).rows.map((r) => r.s);
    const wOnP = (await db.query(`SELECT * FROM support_dependents($1::uuid) WHERE thought_id = $2::uuid`, [wP, ww])).rows.length;
    const wOnQ = (await db.query<{ facet_id: string; set_no: number }>(`SELECT facet_id::text AS facet_id, set_no FROM support_dependents($1::uuid) WHERE thought_id = $2::uuid`, [wQ, ww])).rows;
    assert(JSON.stringify(wView) === JSON.stringify([`${w2.id}/${wQ}/1`]) && wOnP === 0 && wOnQ.length === 1 && wOnQ[0].facet_id === w2.id && wOnQ[0].set_no === 1,
      `a replaced record leaves the view and support_dependents: the new record's row alone, no dependent through the dropped source, the kept source's dependent listed once (${JSON.stringify({ wView, wOnP, wOnQ })})`);
    // Review pass 2: a thought with a derived_from whose record was replaced, the replacing record then deleted by hand
    // — the old row stays closed, its pointer cleared — has no active record, so it reads through its derived_from
    // again: in the view and in support_of.
    const zSrc = await thought("Z's derived_from source"), zRec = await thought("Z's recorded source");
    const zz = await thought("Z, whose records are gone", { derived_from: [zSrc] });
    await rec(zz, { entries: [e(zRec, "supports", 1)], coverage: "unknown" });
    const zSecond = await rec(zz, { entries: [e(zRec, "supports", 1)], coverage: "complete" });
    await db.query(`DELETE FROM thought_facets WHERE id = $1::uuid`, [zSecond.id]);
    const zView = (await db.query<{ s: string }>(`SELECT origin || '/' || source_id AS s FROM thought_support_entries WHERE thought_id = $1::uuid`, [zz])).rows.map((r) => r.s);
    const zOf = await read(zz);
    const zRows = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'support' AND valid_until IS NOT NULL AND superseded_by IS NULL`, [zz])).rows[0].n;
    assert(zRows === 1 && JSON.stringify(zView) === JSON.stringify([`derived_from/${zSrc}`])
        && zOf.origin === "derived_from" && zOf.state === "unknown" && zOf.entries.map((x) => x.source_id).join() === zSrc && zOf.facet_id === null,
      `a closed record with nothing standing after it leaves the thought to its derived_from: the view and support_of read it origin derived_from (${JSON.stringify({ zRows, zView, origin: zOf.origin })})`);

    // Review pass 1: the UPDATEs the validator admits, each guard tried alone, in a transaction rolled back. G's
    // history: g1 closed with its pointer cleared (its replacement deleted by hand), g3 closed and naming g4, g4 closed
    // and naming g5, g5 standing; H's h1 stands; a citation on G.
    const attempt = async (sql: string, params: unknown[] = [], before?: [string, unknown[]]) => {
      let out = "taken";
      try { await db.transaction(async (tx) => { if (before) await tx.query(before[0], before[1]); await tx.query(sql, params); await tx.rollback(); }); }
      catch (err) { out = `refused: ${(err as Error).message.split("\n")[0]}`; }
      return out;
    };
    const gA = await thought("G's first source"), gB = await thought("G's second source"), gg = await thought("G, recorded five times"), hh = await thought("H, recorded once");
    const g1 = await rec(gg, { entries: [e(gA, "supports", 1)], coverage: "unknown" });
    const g2 = await rec(gg, { entries: [e(gA, "supports", 1), e(gB, "supports", 2)], coverage: "unknown" });
    await db.query(`DELETE FROM thought_facets WHERE id = $1::uuid`, [g2.id]);
    const g3 = await rec(gg, { entries: [e(gA, "supports", 1)], coverage: "complete" });
    const g4 = await rec(gg, { entries: [e(gB, "supports", 1)], coverage: "complete" });
    const g5 = await rec(gg, { entries: [e(gA, "supports", 1), e(gB, "supports", 2)], coverage: "unknown" });
    const h1 = await rec(hh, { entries: [e(gA, "supports", 1)], coverage: "unknown" });
    const gCite = (await db.query<{ id: string }>(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'citation', jsonb_build_object('text', 'G rests on its first source', 'stance', 'stated', 'source_id', $2::text)) RETURNING id::text`, [gg, gA])).rows[0].id;
    const upd = (set: string, id: string | undefined, ...params: unknown[]) => attempt(`UPDATE thought_facets SET ${set} WHERE id = $1::uuid`, [id, ...params]);
    const guards: [string, string][] = [
      ["a close in the future", await upd(`valid_until = now() + interval '1 hour'`, g5.id)],
      ["a close of a closed record", await upd(`valid_until = now() - interval '1 minute'`, g3.id)],
      ["a close that also names a replacement", await upd(`valid_until = now(), superseded_by = $2::uuid`, g5.id, g4.id)],
      ["a replacement on another thought", await upd(`superseded_by = $2::uuid`, g1.id, h1.id)],
      ["a citation named as the replacement", await upd(`superseded_by = $2::uuid`, g1.id, gCite)],
      ["a closed record named as the replacement", await upd(`superseded_by = $2::uuid`, g1.id, g3.id)],
      // Review pass 2: closed and pointing at nothing (g5 closed first, in the same transaction).
      ["a closed record pointing at nothing named as the replacement",
        await attempt(`UPDATE thought_facets SET superseded_by = $2::uuid WHERE id = $1::uuid`, [g1.id, g5.id], [`UPDATE thought_facets SET valid_until = now() WHERE id = $1::uuid`, [g5.id]])],
      ["a replacement named on a standing record", await upd(`superseded_by = id`, g5.id)],
      ["a replacement re-pointed", await upd(`superseded_by = $2::uuid`, g3.id, g5.id)],
      ["a name that also moves the close", await upd(`superseded_by = $2::uuid, valid_until = now() - interval '1 minute'`, g1.id, g5.id)],
      ["the pointer cleared while its record stands", await upd(`superseded_by = NULL`, g4.id)],
      ["a payload rewritten with a close", await upd(`valid_until = now(), payload = jsonb_set(payload, '{coverage}', '"complete"')`, g5.id)],
      ["a record moved to another thought with a close", await upd(`valid_until = now(), thought_id = $2::uuid`, g5.id, hh)],
      ["created_at moved with a close", await upd(`valid_until = now(), created_at = created_at - interval '1 day'`, g5.id)],
      ["the id changed with a close", await upd(`valid_until = now(), id = gen_random_uuid()`, h1.id)],
    ];
    const admitted = [await upd(`superseded_by = $2::uuid`, g1.id, g5.id), await upd(`valid_until = now()`, g5.id)];
    assert(guards.every(([, r]) => /^refused: a support record is never edited/.test(r)) && admitted.every((r) => r === "taken"),
      `each UPDATE outside the admitted three is refused, one guard at a time — ${guards.map(([k]) => k).join(", ")} — and the admitted forms still pass: a closed record naming the record standing on its thought, and a close (${JSON.stringify([...guards.filter(([, r]) => !/never edited/.test(r)), admitted])})`);

    // Review pass 1: the set rules. A supports entry with no set, a set of 1.5, 0 or 201: each refused. A set written
    // 1.0 is stored as 1 and read.
    const setSrc = await thought("a source for the set rules"), setNote = await thought("a note for the set rules");
    const setBad = [null, 1.5, 0, 201].map((set) => ({ entries: [e(setSrc, "supports", set)], coverage: "unknown" }));
    const setRefused: Rec[] = [];
    for (const r of setBad) setRefused.push(await rec(setNote, r));
    const setOne = await recText(setNote, `{"entries": [{"source_id": "${setSrc}", "relation": "supports", "set": 1.0}], "coverage": "unknown"}`);
    const setStored = (await db.query<{ s: string }>(`SELECT payload #>> '{entries,0,set}' AS s FROM thought_facets WHERE id = $1::uuid`, [setOne.id])).rows[0]?.s;
    const setRead = await read(setNote);
    assert(setRefused.every((r) => r.error === "BAD_RECORD" && /belongs to a set: a whole number from 1 to 200/.test(r.reason ?? ""))
        && setOne.ok === true && setStored === "1" && setsOf(setRead) === "1:stands:1",
      `a supports entry's set is a whole number from 1 to 200: null, 1.5, 0 and 201 refused; 1.0 is stored as 1 and read (${setRefused.map((r) => r.reason?.slice(-12)).join(" | ")} | ${setStored} | ${setsOf(setRead)})`);

    // Review pass 1: the validator's rules on a raw INSERT, each refused by its own message.
    const rawNote = await thought("a note raw inserts try"), rawSrc = await thought("a source raw inserts name");
    const rawEntry = { source_id: rawSrc, source_fingerprint: "f", relation: "supports", set: 1 };
    const rawBase = { entries: [rawEntry], coverage: "unknown", fingerprint: "f", writer: {} };
    const insert = (payload: unknown, validUntil: string | null = null) =>
      raw(`INSERT INTO thought_facets (thought_id, kind, payload, valid_until) VALUES ($1::uuid, 'support', $2::jsonb, $3::timestamptz)`, [rawNote, JSON.stringify(payload), validUntil]);
    const many = Array.from({ length: 201 }, (_, i) => ({ ...rawEntry, source_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const rawRules: [string, string, RegExp][] = [
      ["201 entries", await insert({ ...rawBase, entries: many }), /entries are an array of 1 to 200 sources, got 201$/],
      ["no entry", await insert({ ...rawBase, entries: [] }), /entries are an array of 1 to 200 sources, got 0$/],
      ["entries an object", await insert({ ...rawBase, entries: {} }), /entries are an array of 1 to 200 sources, got object$/],
      ["an extra key in an entry", await insert({ ...rawBase, entries: [{ ...rawEntry, weight: 1 }] }), /entry 1 must be an object with exactly source_id, source_fingerprint, relation and set, got relation, set, source_fingerprint, source_id, weight$/],
      ["an entry not an object", await insert({ ...rawBase, entries: ["x"] }), /entry 1 must be an object with exactly source_id, source_fingerprint, relation and set, got a string$/],
      ["source_id not a uuid", await insert({ ...rawBase, entries: [{ ...rawEntry, source_id: "nope" }] }), /entry 1 names its source by a thought id, got 'nope'$/],
      ["source_id not a string", await insert({ ...rawBase, entries: [{ ...rawEntry, source_id: 5 }] }), /entry 1 names its source by a thought id, got '5'$/],
      ["an empty source_fingerprint", await insert({ ...rawBase, entries: [{ ...rawEntry, source_fingerprint: " " }] }), /entry 1 names the source's version it read: source_fingerprint, a non-empty string$/],
      ["a duplicate differing in case", await insert({ ...rawBase, entries: [rawEntry, { ...rawEntry, source_id: rawSrc.toUpperCase() }] }), new RegExp(`a source is named once in a set: entry 2 names ${rawSrc} again in set 1$`)],
      ["an empty fingerprint", await insert({ ...rawBase, fingerprint: "" }), /names the version of its thought it was written against: fingerprint, a non-empty string$/],
      ["writer not an object", await insert({ ...rawBase, writer: "me" }), /names its writer: writer, an object/],
      ["a recipe with an extra key", await insert({ ...rawBase, recipe: { model: "m", prompt_version: "p", temperature: 0 } }), /recipe, where a model wrote it, is exactly \{model, prompt_version\}/],
      ["a recipe with an empty model", await insert({ ...rawBase, recipe: { model: "", prompt_version: "p" } }), /recipe, where a model wrote it, is exactly \{model, prompt_version\}/],
      ["a recipe a string", await insert({ ...rawBase, recipe: "m" }), /recipe, where a model wrote it, is exactly \{model, prompt_version\}/],
      ["valid_until set at insert", await insert(rawBase, new Date(Date.now() - 60_000).toISOString()), /a support record is written standing/],
    ];
    const rawUpper = await insert({ ...rawBase, entries: [{ ...rawEntry, source_id: rawSrc.toUpperCase() }] });
    const rawStored = (await db.query<{ s: string }>(`SELECT payload #>> '{entries,0,source_id}' AS s FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'support'`, [rawNote])).rows.map((r) => r.s);
    const rawFound = (await db.query(`SELECT * FROM support_dependents($1::uuid) WHERE thought_id = $2::uuid`, [rawSrc, rawNote])).rows.length;
    assert(rawRules.every(([, got, want]) => got.startsWith("refused: ") && want.test(got))
        && rawUpper === "taken" && JSON.stringify(rawStored) === JSON.stringify([rawSrc]) && rawFound === 1,
      `each rule refuses a raw insert by its own message — ${rawRules.map(([k]) => k).join(", ")} — and an upper-case source_id is stored lower-case, which support_dependents finds (${JSON.stringify(rawRules.filter(([, got, want]) => !want.test(got)).map(([k, got]) => `${k}: ${got.slice(0, 120)}`))} | ${rawUpper} | ${JSON.stringify(rawStored)} | ${rawFound})`);

    // Review pass 1: record_support's small cases. recipe: null is dropped and the write lands; a numeric
    // source_fingerprint or fingerprint, or a record that is not an object, is BAD_RECORD by its own reason; the reply
    // counts distinct sets.
    const sc1 = await thought("a first small-case source"), sc2 = await thought("a second small-case source"), sc3 = await thought("a third small-case source");
    const scNote = await thought("a note for the small cases"), scOther = await thought("a second note for the small cases");
    const scNull = await rec(scNote, { entries: [e(sc1, "supports", 1)], coverage: "unknown", recipe: null });
    const scKeys = (await db.query<{ k: string }>(`SELECT string_agg(k, ',' ORDER BY k) AS k FROM thought_facets f, jsonb_object_keys(f.payload) k WHERE f.id = $1::uuid`, [scNull.id])).rows[0]?.k;
    const scSourceFp = await rec(scOther, { entries: [{ source_id: sc1, source_fingerprint: 5, relation: "supports", set: 1 }], coverage: "unknown" });
    const scFp = await rec(scOther, { entries: [e(sc1, "supports", 1)], coverage: "unknown", fingerprint: 5 });
    const scArray = await rec(scOther, [e(sc1, "supports", 1)]);
    const scSets = await rec(scOther, { entries: [e(sc1, "supports", 1), e(sc2, "assumes", 1), e(sc3, "supports", 2)], coverage: "unknown" });
    assert(scNull.ok === true && scKeys === "coverage,entries,fingerprint,writer"
        && scSourceFp.error === "BAD_RECORD" && /its source_fingerprint a string where given/.test(scSourceFp.reason ?? "")
        && scFp.error === "BAD_RECORD" && scFp.reason === "fingerprint must be a string where given"
        && scArray.error === "BAD_RECORD" && scArray.reason === "the record must be a JSON object"
        && scSets.ok === true && scSets.entries === 3 && scSets.sets === 2,
      `recipe: null is dropped and the write lands; a numeric source_fingerprint, a numeric fingerprint and an array for the record are BAD_RECORD by their reasons; the reply counts two sets over three entries (${JSON.stringify({ scKeys, a: scSourceFp.reason, b: scFp.reason, c: scArray.reason, sets: scSets.sets })})`);
    // Review pass 3: the reply counts sets as stored — sent as JSON text, set 1 and set 1.0 are one set, as support_of
    // reads them. And an empty fingerprint or source_fingerprint is read as omitted and stamped from the thought now,
    // not refused as moved or malformed.
    const scOneSet = await thought("a note whose two sources share set 1 and 1.0");
    const scText = await recText(scOneSet, `{"entries": [{"source_id": "${sc1}", "relation": "supports", "set": 1}, {"source_id": "${sc2}", "relation": "supports", "set": 1.0}], "coverage": "unknown"}`);
    const scTextOf = await read(scOneSet);
    const scEmptyNote = await thought("a note sent an empty fingerprint"), scEmptySrcNote = await thought("a note sent an empty source_fingerprint");
    const scEmptyFp = await rec(scEmptyNote, { entries: [e(sc1, "supports", 1)], coverage: "unknown", fingerprint: "" });
    const scEmptySrcFp = await rec(scEmptySrcNote, { entries: [{ source_id: sc1, source_fingerprint: "", relation: "supports", set: 1 }], coverage: "unknown" });
    const stamped = async (id: string | undefined) => (await db.query<{ f: string; s: string }>(`SELECT payload->>'fingerprint' AS f, payload #>> '{entries,0,source_fingerprint}' AS s FROM thought_facets WHERE id = $1::uuid`, [id])).rows[0];
    const [stEmptyFp, stEmptySrcFp] = [await stamped(scEmptyFp.id), await stamped(scEmptySrcFp.id)];
    assert(scText.ok === true && scText.entries === 2 && scText.sets === 1 && setsOf(scTextOf) === "1:stands:2"
        && scEmptyFp.ok === true && stEmptyFp?.f === await fp(scEmptyNote) && stEmptyFp?.s === await fp(sc1)
        && scEmptySrcFp.ok === true && stEmptySrcFp?.f === await fp(scEmptySrcNote) && stEmptySrcFp?.s === await fp(sc1),
      `the reply counts sets from the row as stored: 1 and 1.0 sent as JSON text are one set, as support_of reads them; an empty fingerprint and an empty source_fingerprint are each stamped from the thought now, not THOUGHT_MOVED, SOURCE_MOVED or BAD_RECORD (${JSON.stringify({ sets: scText.sets, of: setsOf(scTextOf), emptyFp: scEmptyFp.error ?? stEmptyFp, emptySrcFp: scEmptySrcFp.error ?? stEmptySrcFp })})`);

    // The writer is the key's: ob1.actor's, never the payload's.
    let byKey: Rec | null = null;
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[157] a writing key", scope: "write" })]);
      byKey = (await tx.query<{ r: Rec }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [rr, JSON.stringify({ entries: [e(r1, "derived_from", 1)], coverage: "unknown", writer: { name: "forged" } })])).rows[0].r;
    });
    const writer = (await read(rr)).writer;
    const anonymous = (await read(s)).writer;
    assert((byKey as Rec | null)?.ok === true && writer?.name === "[157] a writing key" && writer?.scope === "write" && JSON.stringify(anonymous) === "{}",
      `the writer is stamped from ob1.actor and the payload's writer is ignored; with no envelope the writer is empty (${JSON.stringify(writer)} | ${JSON.stringify(anonymous)})`);

    // support_dependents: both origins, in a stated order, the limit clamped.
    const p = await thought("P, a much-used source");
    const onP = await thought("a note resting on P twice over");
    await rec(onP, { entries: [e(p, "supports", 1), { source_id: p, relation: "contradicts" }, e(b, "supports", 2)], coverage: "unknown" });
    const childP = await thought("a digest derived from P", { derived_from: [p] });
    const recordedChild = await thought("a digest derived from P, with a record of its own", { derived_from: [p] });
    await rec(recordedChild, { entries: [e(b, "summarises", 1)], coverage: "complete" });
    type Dep = { thought_id: string; origin: string; relation: string; set_no: number | null; facet_id: string | null };
    const deps = (await db.query<Dep>(`SELECT * FROM support_dependents($1::uuid)`, [p])).rows;
    const want = [
      ...[{ thought_id: onP, origin: "support", relation: "supports", set_no: 1 }, { thought_id: onP, origin: "support", relation: "contradicts", set_no: null }].map((r) => ({ ...r, k: onP })),
      { thought_id: childP, origin: "derived_from", relation: "derived_from", set_no: null, k: childP },
    ].sort((u, v) => (u.k < v.k ? -1 : u.k > v.k ? 1 : 0)).map(({ k: _k, ...r }) => r);
    const got = deps.map(({ facet_id: _f, ...r }) => r);
    const one1 = (await db.query(`SELECT * FROM support_dependents($1::uuid, 0)`, [p])).rows.length;
    const facetOf = deps.find((r) => r.origin === "support")?.facet_id;
    assert(JSON.stringify(got) === JSON.stringify(want) && facetOf === (await read(onP)).facet_id && deps.find((r) => r.origin === "derived_from")?.facet_id === null && one1 === 1,
      `support_dependents gives each entry of an active record naming P and each derived_from child with no record of its own, by thought then set, the limit clamped to at least one (${JSON.stringify(got)})`);
    // Review pass 2: the limit's default and its ceiling, on 2,200 rows: eleven records each naming one source in 200
    // sets (a row an entry), planted in a transaction rolled back after. A null limit reads the default, 500; a limit
    // of 5,000 is clamped to 2,000.
    let clamps: number[] = [];
    await db.transaction(async (tx) => {
      const src = (await tx.query<{ r: { id: string } }>(`SELECT upsert_thought('[157] a source two thousand entries name', '{"metadata":{"source":"test"}}'::jsonb, NULL::vector) AS r`)).rows[0].r.id;
      await tx.query(`INSERT INTO thoughts (content, content_fingerprint) SELECT '[157] clamp ' || g, content_fingerprint_of('[157] clamp ' || g) FROM generate_series(1, 11) g`);
      await tx.query(`INSERT INTO thought_facets (thought_id, kind, payload)
                      SELECT t.id, 'support', jsonb_build_object('entries', (SELECT jsonb_agg(jsonb_build_object('source_id', $1::text, 'source_fingerprint', 'f', 'relation', 'supports', 'set', n)) FROM generate_series(1, 200) n),
                                                                 'coverage', 'unknown', 'fingerprint', 'f', 'writer', '{}'::jsonb)
                        FROM thoughts t WHERE t.content LIKE '[157] clamp %'`, [src]);
      clamps = [
        (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM support_dependents($1::uuid, NULL)`, [src])).rows[0].n,
        (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM support_dependents($1::uuid, 5000)`, [src])).rows[0].n,
        (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_support_entries WHERE source_id = $1::uuid`, [src])).rows[0].n,
      ];
      await tx.rollback();
    });
    assert(JSON.stringify(clamps) === JSON.stringify([500, 2000, 2200]),
      `support_dependents with a null limit reads its default, 500, and a limit of 5,000 is clamped to 2,000, of the 2,200 rows the view holds (${JSON.stringify(clamps)})`);
    // The plan, on a table large enough to choose between them: three hundred records naming another source, planted
    // and analysed in a transaction rolled back after, so no row and no statistic outlives it. A GIN index answers a
    // bitmap scan alone; a sequential scan is kept off, as the suite's other plan rows keep it.
    let viaIndex = "";
    await db.transaction(async (tx) => {
      await tx.query(`INSERT INTO thoughts (content, content_fingerprint) SELECT '[157] filler ' || g, content_fingerprint_of('[157] filler ' || g) FROM generate_series(1, 300) g`);
      await tx.query(`INSERT INTO thought_facets (thought_id, kind, payload)
                      SELECT t.id, 'support', jsonb_build_object('entries', jsonb_build_array(jsonb_build_object('source_id', $1::text, 'source_fingerprint', 'f', 'relation', 'supports', 'set', 1)),
                                                                 'coverage', 'unknown', 'fingerprint', 'f', 'writer', '{}'::jsonb)
                        FROM thoughts t WHERE t.content LIKE '[157] filler %'`, [b]);
      await tx.exec(`ANALYZE thought_facets; ANALYZE thoughts; SET LOCAL enable_seqscan = off`);
      viaIndex = (await tx.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) SELECT * FROM support_dependents($1::uuid)`, [p])).rows.map((r) => r["QUERY PLAN"]).join(" | ");
      await tx.rollback();
    });
    const planted = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thoughts WHERE content LIKE '[157] filler %'`)).rows[0].n;
    assert(/Bitmap Index Scan on thought_facets_support_sources_idx/.test(viaIndex) && /Bitmap Index Scan on idx_thoughts_derived_from/.test(viaIndex) && planted === 0,
      `support_dependents reads the support side through thought_facets_support_sources_idx and the derived_from side through idx_thoughts_derived_from; the planted rows rolled back (${planted} left | ${viaIndex})`);
    // The view reads a thought with an active record through it alone, its derived_from left aside.
    const viewed = (await db.query<{ s: string }>(`SELECT origin || '/' || relation || '/' || set_no || '/' || coverage AS s FROM thought_support_entries WHERE thought_id = $1::uuid`, [recordedChild])).rows.map((r) => r.s);
    assert(JSON.stringify(viewed) === JSON.stringify(["support/summarises/1/complete"]),
      `a thought with an active support record reads through the view by it alone, not its derived_from too (${JSON.stringify(viewed)})`);
    // Review pass 1: support_of reads the same — the record wins over derived_from, with its state and coverage.
    const ofRecorded = await read(recordedChild);
    assert(ofRecorded.origin === "support" && ofRecorded.coverage === "complete" && ofRecorded.state === "supported"
        && ofRecorded.entries.map((x) => `${x.source_id}/${x.relation}`).join() === `${b}/summarises`,
      `support_of reads a thought with both a derived_from and an active record through the record: origin support, its coverage and state (${ofRecorded.origin}, ${ofRecorded.coverage}, ${ofRecorded.state})`);

    // The support group: with capture beside it, a role writes, reads and looks up; without it, refused naming the table.
    const ROLE = "ob1_test_support";
    await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
    for (const st of [`GRANT USAGE ON SCHEMA public TO ${ROLE}`, ...grantStatements(ROLE, { groups: ["capture", "support"] })]) await db.exec(st);
    const asRole = async (body: (tx: { query: typeof db.query }) => Promise<unknown>) => {
      try { let r: unknown; await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${ROLE}`); r = await body(tx as never); }); return { code: "", r }; }
      catch (err) { return { code: String((err as { code?: string }).code ?? "?"), message: (err as Error).message.split("\n")[0] }; }
    };
    const roleNote = await thought("a note a role records");
    const roleUse = await asRole(async (tx) => {
      const w = (await tx.query<{ r: Rec }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [roleNote, JSON.stringify({ entries: [e(b, "supports", 1)], coverage: "unknown" })])).rows[0].r;
      const o = (await tx.query<{ r: { state: string } }>(`SELECT support_of($1::uuid) AS r`, [roleNote])).rows[0].r;
      const n = (await tx.query(`SELECT * FROM support_dependents($1::uuid)`, [b])).rows.length;
      const v = (await tx.query(`SELECT * FROM thought_support_entries WHERE thought_id = $1::uuid`, [roleNote])).rows.length;
      return `${w.ok},${o.state},${n > 0},${v}`;
    });
    await db.exec(`REVOKE ALL ON thought_support_entries FROM ${ROLE}; REVOKE INSERT ON thought_facets FROM ${ROLE}`);
    const roleNoView = await asRole((tx) => tx.query(`SELECT * FROM thought_support_entries LIMIT 1`));
    const roleNoWrite = await asRole((tx) => tx.query(`SELECT record_support($1::uuid, $2::jsonb)`, [roleNote, JSON.stringify({ entries: [e(a2, "supports", 1)], coverage: "unknown" })]));
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    assert(roleUse.code === "" && roleUse.r === "true,supported,true,1"
        && roleNoView.code === "42501" && /permission denied for view thought_support_entries/.test(roleNoView.message ?? "")
        && roleNoWrite.code === "42501" && /permission denied for table thought_facets/.test(roleNoWrite.message ?? ""),
      `a role granted capture and support writes a record, reads it, looks up its dependents and reads the view; without the group's grants it is refused naming the view or the table (${JSON.stringify(roleUse)} | ${roleNoView.message?.slice(0, 60)} | ${roleNoWrite.message?.slice(0, 60)})`);

    // The comments: each function and the view name 173; the validator's names the kind and every file that wrote it.
    const validatorComment = await comment("thought_facets_validate()");
    const unregistered = await raw(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'procedure', '{}')`, [s]);
    const viewComment = (await db.query<{ c: string | null }>(`SELECT obj_description('thought_support_entries'::regclass, 'pg_class') AS c`)).rows[0].c ?? "";
    const tableComment = (await db.query<{ c: string | null }>(TABLE_COMMENT_SQL, ["thought_facets"])).rows[0].c ?? "";
    assert(/For a support record \(173, SMD-3896\)/.test(validatorComment) && /Migrations 042, 053, 084, 102, 111, 120, 134, 169, 173\./.test(validatorComment)
        && [await comment("record_support(uuid, jsonb)"), await comment("support_of(uuid)"), await comment("support_dependents(uuid, integer)"), viewComment].every((c) => /Migration 173 \/ SMD-3896/.test(c))
        && /six kinds registered/.test(tableComment) && /support \(173\)/.test(tableComment) && /^refused: thought_facets\.kind 'procedure' is not a registered facet kind/.test(unregistered),
      `the validator's comment names the support kind and 173 after 169, each new function and the view name 173, the table's names six kinds, and a kind outside them is still refused (${validatorComment.slice(-80)})`);

    // 169 by hand puts back a validator that refuses the kind; the restore brings it back.
    await reapply("169");
    const under169 = await rec(roleNote, { entries: [e(a2, "supports", 1)], coverage: "unknown" });
    const restored = await restoreShipped("thought_facets_validate");
    const after169 = await rec(roleNote, { entries: [e(a2, "supports", 1)], coverage: "unknown" });
    assert(under169.error === "BAD_RECORD" && /thought_facets\.kind 'support' is not a registered facet kind/.test(under169.reason ?? "") && after169.ok === true,
      `169 applied by hand refuses every support record (its validator has no such kind); the restore admits it again (${under169.reason?.slice(0, 80)} | ${restored} | ${after169.ok})`);

    // Refused up front, by name, on a schema that lacks what the file needs: here 068's projection and 134's lock, which
    // the carried validator calls.
    await db.exec(`ALTER TABLE ob1_superseded_by RENAME TO ob1_superseded_by_157; ALTER FUNCTION ob1_deliverable_lock(uuid) RENAME TO ob1_deliverable_lock_157`);
    let refusedUp = "";
    try { await reapply(file.slice(0, 4)); refusedUp = "applied"; } catch (err) { refusedUp = (err as Error).message; }
    await db.exec(`ALTER TABLE ob1_superseded_by_157 RENAME TO ob1_superseded_by; ALTER FUNCTION ob1_deliverable_lock_157(uuid) RENAME TO ob1_deliverable_lock`);
    assert(new RegExp(`^migration ${file.slice(0, 3)} needs 068 \\(ob1_superseded_by\\), 134 \\(ob1_deliverable_lock\\); this schema lacks it`).test(refusedUp),
      `on a schema without 068's projection and 134's lock the file is refused up front, naming both (${refusedUp.slice(0, 120)})`);

    // A re-apply is a no-op: the records as they were, one body of each function, the view's rows the same.
    const rows = async () => (await db.query<{ h: string }>(`SELECT md5(COALESCE(string_agg(f::text, '|' ORDER BY f.id), '') || (SELECT COALESCE(string_agg(v::text, '|' ORDER BY v::text), '') FROM thought_support_entries v)) AS h FROM thought_facets f WHERE kind = 'support'`)).rows[0].h;
    const was = await rows();
    let again: string;
    try { again = await reapply(file.slice(0, 4)); } catch (err) { again = `threw: ${(err as Error).message}`; }
    assert(again === file && (await rows()) === was && (await functionsNamed("record_support")) === 1 && (await functionsNamed("support_of")) === 1
        && (await functionsNamed("support_dependents")) === 1 && (await functionsNamed("thought_facets_validate")) === 1,
      `a re-apply of 173 is a no-op: every record and the view's rows as they were, one body of each (${again.slice(0, 80)})`);
  } catch (err) {
    assert(false, `the section ran to its end (it threw: ${(err as Error).message.slice(0, 300)})`);
  } finally {
    // Every support record goes with its thought: a later re-apply of an older validator would refuse the kind.
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[157]%'`).catch(() => {});
    const left = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_facets WHERE kind = 'support'`)).rows[0].n;
    assert(left === 0, `the section leaves no support record behind (${left})`);
  }
}

console.log("\n[158] Migration 174: ticket approvals — the two tables and eleven functions commented naming 174, and four refusing triggers; an operator key approves a ticket's text as board-sync copied it, the hashes sha256 of the text as UTF-8 (a null description as the empty string), the decider stamped from the envelope; the same approval again unchanged, another replacing it, closed_by naming the new row; a pinned hash in any case taken, one the copy does not match refused naming the title or the description; an agent key refused until the operator names it a decider; a capture-only key, an envelope stating no write scope and a key with no agent id refused whatever their kind, and an operator holding no key not revoked; no copy, another media type, a copy that is not JSON or holds no string title refused; a declared decider's approval not live once the declaration is withdrawn and live again once it is declared again, and an agent's once it holds no key not revoked, one of two keys revoked leaving it live; matches_copy false once the copy changes; the text, the policy, or the decider's declaration, kind or name, each changed alone, a new approval; a withdrawal of the caller's own, an operator's of every open one, nothing to withdraw; the listing across tickets; append-only but for a window's close; the raises; one ticket's read holding its open approvals and its newest 100 closed; the listing's page of 1000 and its cursor; a re-apply keeping every row (SMD-5000)");
{
  type J = Record<string, unknown>;
  type Approval = { id: string; seq: number; issue: string; title_sha256: string; description_sha256: string; text_copied_at: string; linear_updated_at: string | null; policy: string | null; reasons: string | null; decider: { name: string; agent_id: string; kind: string | null; declared: boolean }; closed_at: string | null; close_reason: string | null; closed_by: string | null; withdrawn_by: { name: string } | null; live?: boolean; not_live?: string[] | null; matches_copy?: boolean | null };
  type Ans = { outcome: string; code?: string; message?: string; problem?: string; kind?: string | null; agent_id?: string; differs?: string[]; approval?: Approval; replaced?: string | null; copy?: J; withdrawn?: Approval[] };
  type Read = { issue: string | null; copy: J | null; approvals: Approval[]; truncated?: boolean; next_before_seq?: number | null; history_truncated?: boolean; closed_more?: number };
  const file = files.find((f) => f.endsWith("_ticket_approvals.sql")) ?? "no _ticket_approvals.sql";
  const hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
  const raised = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "no raise"; } catch (e) { return (e as Error).message; } };
  try {
    // 174's own rule: 176 holds an agent decider to trusted text ([160]), and this section's tickets have no
    // provenance, so 174's approve_ticket and ob1_approval_read are put back for it and 176's after it.
    await reapply(file);
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[158] op', 'operator'), ('[158] op2', 'operator'), ('[158] bot', 'agent'), ('[158] cap', 'operator'), ('[158] unclassified', NULL), ('[158] keyless', 'operator')`);
    const idOf = async (label: string) => (await db.query<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).rows[0].id;
    const key = async (label: string, n = 1) => { await db.query(`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES ($1, $2::uuid)`, [hex(`[158] ${label} ${n}`), await idOf(label)]); };
    for (const l of ["[158] op", "[158] op2", "[158] bot", "[158] cap", "[158] unclassified"]) await key(l);
    // The server states `write` for a write key's approval (PR 1b); an envelope stating none is a read key's.
    const OP = { name: "[158] op", agent_id: await idOf("[158] op"), scope: "write" };
    const OP2 = { name: "[158] op2", agent_id: await idOf("[158] op2"), scope: "write" };
    const BOT = { name: "[158] bot", agent_id: await idOf("[158] bot"), scope: "write" };
    const CAP = { name: "[158] cap", agent_id: await idOf("[158] cap"), scope: "capture" };
    const NOBODY = { name: "[158] unregistered", scope: "write" };
    const thought = async (content: string) => {
      let id = "";
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[158] op" })]);
        id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
      });
      return id;
    };
    const LINEAR = "application/vnd.linear.issue+json";
    const ticket = async (issue: string, canonical: string, media = LINEAR) => {
      const t = await thought(`${issue} — [158] a ticket`);
      await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, $4)`, [t, issue, canonical, media]);
    };
    const A = { identifier: "SMD-9101", title: "Make the café's wait time ✓", description: "## Problem\n\nSee <issue id=\"x\">SMD-1</issue>.\n", updatedAt: "2026-12-17T10:00:00.000Z" };
    await ticket("SMD-9101", JSON.stringify(A));
    await ticket("SMD-9102", JSON.stringify({ identifier: "SMD-9102", title: "No description", description: null, updatedAt: "2026-12-17T11:00:00.000Z" }));
    await ticket("SMD-9103", "## a markdown copy", "text/markdown");
    await ticket("SMD-9104", "{not json");
    await ticket("SMD-9105", JSON.stringify({ identifier: "SMD-9105", title: 7 }));
    const approve = async (actor: object | null, o: { issue?: string; policy?: string; reasons?: string; t?: string; d?: string } = {}) =>
      (await db.query<{ r: Ans }>(`SELECT approve_ticket($1, $2, $3, $4, $5, $6::jsonb) AS r`,
        [o.issue ?? "smd-9101", o.policy ?? null, o.reasons ?? null, o.t ?? null, o.d ?? null, actor ? JSON.stringify(actor) : null])).rows[0].r;
    const withdraw = async (actor: object, issue = "SMD-9101") => (await db.query<{ r: Ans }>(`SELECT withdraw_ticket_approval($1, $2::jsonb) AS r`, [issue, JSON.stringify(actor)])).rows[0].r;
    const read = async (issue: string | null, before: number | null = null) => (await db.query<{ r: Read }>(`SELECT ticket_approvals($1, $2) AS r`, [issue, before])).rows[0].r;

    // The shape: two tables, each commented naming 174, each with its two refusing triggers; eleven functions naming 174.
    const notes = (await db.query<{ t: string; c: string | null }>(`SELECT t, obj_description(to_regclass(t), 'pg_class') AS c FROM unnest(ARRAY['ticket_approvals', 'approval_deciders']) t`)).rows;
    const triggers = (await db.query<{ n: string }>(`SELECT tgname AS n FROM pg_trigger WHERE tgrelid IN ('ticket_approvals'::regclass, 'approval_deciders'::regclass) AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r.n);
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ILIKE '%migration 174 / SMD-5000%' ORDER BY 1`)).rows.map((r) => r.n);
    assert(notes.every((n) => /Migration 174 \/ SMD-5000/.test(n.c ?? ""))
        && JSON.stringify(triggers) === JSON.stringify(["approval_deciders_append_only", "approval_deciders_no_truncate", "ticket_approvals_append_only", "ticket_approvals_no_truncate"])
        && JSON.stringify(named) === JSON.stringify(["approve_ticket", "declare_approval_decider", "ob1_approval_actor", "ob1_approval_begin", "ob1_approval_copy", "ob1_approval_json", "ob1_approval_not_live", "ob1_approval_read", "ob1_approvals_guard", "ticket_approvals", "withdraw_ticket_approval"]),
      `two tables commented naming 174, four refusing triggers, eleven functions naming 174 (${triggers.join(", ")}; ${named.join(", ")})`);

    // An operator key approves: the copy's text hashed as UTF-8, the ticket key upper-cased, the decider from the envelope.
    // A pin in upper case is the same hash.
    const first = await approve(OP, { reasons: "small,\tand clear", t: hex(A.title).toUpperCase(), d: hex(A.description) });
    const ap = first.approval!;
    assert(first.outcome === "approved" && ap.issue === "SMD-9101" && ap.title_sha256 === hex(A.title) && ap.description_sha256 === hex(A.description)
        && ap.reasons === "small, and clear" && ap.decider.name === OP.name && ap.decider.agent_id === OP.agent_id && ap.decider.kind === "operator" && ap.decider.declared === false
        && first.replaced === null && first.copy!.linear_updated_at === A.updatedAt
        && ap.text_copied_at === first.copy!.copied_at && ap.linear_updated_at === A.updatedAt,
      `an operator key's approval: the title and description hashed as sha256 of their UTF-8 (a non-ASCII title too), a pin in upper case taken, the key upper-cased, the reasons cleaned, the decider stamped, nothing replaced, the copy's time and the issue's updatedAt stored (${JSON.stringify(first).slice(0, 300)})`);
    const nullDesc = await approve(OP, { issue: "SMD-9102" });
    assert(nullDesc.outcome === "approved" && nullDesc.approval!.description_sha256 === hex(""),
      `a description Linear holds as null hashes as the empty string (${nullDesc.approval?.description_sha256})`);

    // The same approval again writes nothing; other reasons replace it, the closed row naming its replacement.
    const again = await approve(OP, { reasons: "small, and clear" });
    const other = await approve(OP, { reasons: "re-read", policy: "  docs  only " });
    const closed = (await read("SMD-9101")).approvals.find((a) => a.id === ap.id)!;
    assert(again.outcome === "unchanged" && again.approval!.id === ap.id
        && other.outcome === "approved" && other.replaced === ap.id && other.approval!.policy === "docs only"
        && closed.close_reason === "replaced" && closed.closed_by === other.approval!.id && closed.live === false && JSON.stringify(closed.not_live) === JSON.stringify(["replaced"]),
      `the same approval again is unchanged; another replaces it, its policy cleaned, the old row closed naming the new and not live (replaced) (${again.outcome}, ${other.outcome}, ${closed.close_reason})`);

    // A pin the copy does not match is refused, naming which text; nothing is written.
    const before = (await read("SMD-9101")).approvals.length;
    const pinT = await approve(OP2, { t: hex("another title") });
    const pinBoth = await approve(OP2, { t: hex("x"), d: hex("y") });
    assert(pinT.outcome === "refused" && pinT.code === "TEXT_DIFFERS" && JSON.stringify(pinT.differs) === JSON.stringify(["title"]) && / the title you pinned is not /.test(pinT.message ?? "")
        && pinBoth.code === "TEXT_DIFFERS" && JSON.stringify(pinBoth.differs) === JSON.stringify(["title", "description"]) && / the title and the description you pinned are not /.test(pinBoth.message ?? "")
        && (await read("SMD-9101")).approvals.length === before,
      `a pinned title the copy does not match is refused naming the title, both naming both; nothing written (${pinT.message} | ${pinBoth.message})`);

    // Who may approve: an agent key not declared; a capture-only key, an operator key's envelope stating no scope (a read
    // key's, as the server sends one) or the read scope, and a withdrawal stating none; a key the registry does not know;
    // an unclassified agent whose key is named as an operator's label (its kind read by its agent id alone, as the live
    // rule reads it); an operator whose agent holds no key.
    const bot = await approve(BOT);
    const cap = await approve(CAP);
    const noScope = await approve({ name: OP.name, agent_id: OP.agent_id });
    const readScope = await approve({ ...OP, scope: "read" });
    const nobody = await approve(NOBODY);
    const byName = await approve({ name: OP.name, agent_id: await idOf("[158] unclassified"), scope: "write" });
    const noScopeOut = await withdraw({ name: OP.name, agent_id: OP.agent_id });
    const keyless = await approve({ name: "[158] keyless", agent_id: await idOf("[158] keyless"), scope: "write" });
    // A decider whose every key is revoked: refused as one with none, then its key restored for what follows.
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE key_hash = $1`, [hex("[158] [158] op2 1")]);
    const revokedOut = await approve(OP2);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = NULL WHERE key_hash = $1`, [hex("[158] [158] op2 1")]);
    assert(bot.code === "NOT_A_DECIDER" && bot.kind === "agent" && bot.agent_id === BOT.agent_id && byName.kind === null && cap.code === "READ_ONLY_KEY" && noScope.code === "READ_ONLY_KEY" && readScope.code === "READ_ONLY_KEY" && /states no write scope/.test(noScope.message ?? "")
        && nobody.code === "APPROVAL_UNATTRIBUTED" && byName.code === "NOT_A_DECIDER" && noScopeOut.code === "READ_ONLY_KEY"
        && keyless.code === "NO_ACTIVE_KEY" && /holds no key that is not revoked/.test(keyless.message ?? "") && revokedOut.code === "NO_ACTIVE_KEY"
        && /\(agent [0-9a-f-]{36}, of kind none\) is not a decider/.test(byName.message ?? "") && (await read("SMD-9101")).approvals.length === before,
      `an undeclared agent key is not a decider, the refusal carrying its kind and agent id; a capture-only key and an envelope stating no write scope are refused READ_ONLY_KEY, a withdrawal too; a key with no agent id is unattributed; an unclassified agent under an operator's name is not a decider, of kind null; an operator whose agent holds no key, or only revoked ones, is refused NO_ACTIVE_KEY; the by-name refusal names the agent and its kind; nothing written (${bot.code}, ${cap.code}, ${noScope.code}, ${readScope.code}, ${nobody.code}, ${byName.code}, ${noScopeOut.code}, ${keyless.code}, ${revokedOut.code})`);

    // No copy, another media type, a copy that is not JSON, one with no string title.
    const copies = await Promise.all(["SMD-9100", "SMD-9103", "SMD-9104", "SMD-9105"].map((issue) => approve(OP, { issue })));
    assert(copies.every((c) => c.outcome === "refused" && c.code === "NO_BOARD_COPY") && JSON.stringify(copies.map((c) => c.problem)) === JSON.stringify(["no_copy", "media_type", "not_json", "shape"])
        && (await read("SMD-9103")).copy?.problem_code === "media_type"
        && /holds no copy/.test(copies[0].message ?? "") && /is text\/markdown, not the issue's JSON/.test(copies[1].message ?? "") && /is not JSON/.test(copies[2].message ?? "") && /no string title/.test(copies[3].message ?? ""),
      `no copy, a markdown copy, one that is not JSON and one with no string title are each refused NO_BOARD_COPY, saying which in its problem and message, and the read's copy names its problem_code (${copies.map((c) => c.message).join(" | ")})`);

    // The operator names the agent a decider: it approves, declared. Withdrawn, its approval is not live.
    const declared = (await db.query<{ r: J }>(`SELECT declare_approval_decider('[158] bot') AS r`)).rows[0].r;
    const botOk = await approve(BOT, { policy: "docs-only" });
    const liveThen = (await read("SMD-9101")).approvals.find((a) => a.id === botOk.approval?.id);
    await db.query(`SELECT declare_approval_decider('[158] bot', false)`);
    const liveAfter = (await read("SMD-9101")).approvals.find((a) => a.id === botOk.approval?.id);
    const refusedAfter = await approve(BOT, { policy: "another" });
    // A withdrawal suspends: declared again, the open approval is live again; withdrawn again for what follows.
    await db.query(`SELECT declare_approval_decider('[158] bot')`);
    const revived = (await read("SMD-9101")).approvals.find((a) => a.id === botOk.approval?.id);
    await db.query(`SELECT declare_approval_decider('[158] bot', false)`);
    assert(revived?.live === true && revived.closed_at === null, `a declaration withdrawn suspends the key's open approval, and a later one revives it (${revived?.live})`);
    assert(declared.ok === true && botOk.outcome === "approved" && botOk.approval!.decider.declared === true && botOk.approval!.decider.kind === "agent"
        && liveThen?.live === true && liveThen.not_live === null && liveAfter?.live === false && JSON.stringify(liveAfter.not_live) === JSON.stringify(["not_a_decider"])
        && refusedAfter.code === "NOT_A_DECIDER",
      `a declared agent approves; its declaration withdrawn, the approval is not live (not_a_decider) and it approves no more (${JSON.stringify(liveAfter?.not_live)}, ${refusedAfter.code})`);

    // Keys: one of two revoked leaves the agent's approval live; both revoked, it is not (no_active_key).
    await key("[158] op", 2);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE key_hash = $1`, [hex("[158] [158] op 1")]);
    const oneRevoked = (await read("SMD-9101")).approvals.find((a) => a.id === other.approval!.id);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE key_hash = $1`, [hex("[158] [158] op 2")]);
    const allRevoked = (await read("SMD-9101")).approvals.find((a) => a.id === other.approval!.id);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = NULL WHERE key_hash = $1`, [hex("[158] [158] op 2")]);
    assert(oneRevoked?.live === true && allRevoked?.live === false && JSON.stringify(allRevoked.not_live) === JSON.stringify(["no_active_key"]),
      `one of an agent's two keys revoked leaves its approval live; every key revoked, it is not (no_active_key) (${oneRevoked?.live}, ${JSON.stringify(allRevoked?.not_live)})`);

    // The copy changes (board-sync copies an edit): the approval stays live and no longer matches the copy.
    const edited = { ...A, description: A.description + "\nOne more line.\n" };
    await db.query(`UPDATE thought_sources SET canonical = $1 WHERE system = 'linear' AND identity = 'SMD-9101'`, [JSON.stringify(edited)]);
    const afterEdit = await read("SMD-9101");
    const stillOp = afterEdit.approvals.find((a) => a.id === other.approval!.id);
    assert(stillOp?.live === true && stillOp.matches_copy === false && afterEdit.copy?.description_sha256 === hex(edited.description) && afterEdit.copy?.title_sha256 === hex(A.title),
      `once the copy changes the approval is live and matches_copy is false; the read's copy carries the new description's hash (${stillOp?.matches_copy})`);

    // What makes "the same approval again": each of the text, the policy, and the decider's declaration, kind and name,
    // changed alone, writes a new approval replacing the last.
    const reCopy = await approve(OP, { reasons: "re-read", policy: "docs only" });
    const rePolicy = await approve(OP, { reasons: "re-read", policy: "docs and tests" });
    const op2First = await approve(OP2);
    await db.query(`SELECT declare_approval_decider('[158] op2')`);
    const reDeclared = await approve(OP2);
    await db.query(`UPDATE ob1_agents SET kind = 'agent' WHERE label = '[158] op2'`);
    const reKind = await approve(OP2);
    // Renamed with its kind left as the last approval stamped it, so the name is all that differs.
    await db.query(`UPDATE ob1_agents SET label = '[158] op2 renamed' WHERE label = '[158] op2'`);
    const reName = await approve({ ...OP2, name: "[158] op2 renamed" });
    await db.query(`UPDATE ob1_agents SET label = '[158] op2', kind = 'operator' WHERE label = '[158] op2 renamed'`);
    await db.query(`SELECT declare_approval_decider('[158] op2', false)`);
    assert(reCopy.outcome === "approved" && reCopy.replaced === other.approval!.id && reCopy.approval!.description_sha256 === hex(edited.description)
        && rePolicy.outcome === "approved" && rePolicy.replaced === reCopy.approval!.id && rePolicy.approval!.policy === "docs and tests"
        && op2First.outcome === "approved" && reDeclared.replaced === op2First.approval!.id && reDeclared.approval!.decider.declared === true
        && reKind.replaced === reDeclared.approval!.id && reKind.approval!.decider.kind === "agent"
        && reName.replaced === reKind.approval!.id && reName.approval!.decider.name === "[158] op2 renamed",
      `the same decider, policy and reasons once the copy changed approve the new text, replacing the old; the policy alone, the decider's declaration, its kind and its name each write a new approval (${reCopy.outcome}, ${rePolicy.outcome}, ${reDeclared.outcome}, ${reKind.outcome}, ${reName.outcome})`);

    // Withdrawals: an agent key closes its own alone, though no longer a decider; an operator key every open one on the
    // ticket; then nothing is left; a key with no agent id is refused.
    const op2Ok = await approve(OP2);
    const own = await withdraw(BOT);
    const all = await withdraw(OP2);
    const none = await withdraw(OP);
    const unattributed = await withdraw(NOBODY);
    const open = (await read("SMD-9101")).approvals.filter((a) => a.closed_at === null);
    assert(op2Ok.outcome === "approved" && own.outcome === "withdrawn" && own.withdrawn!.length === 1 && own.withdrawn![0].id === botOk.approval!.id && own.withdrawn![0].withdrawn_by?.name === BOT.name
        && all.outcome === "withdrawn" && JSON.stringify(all.withdrawn!.map((a) => a.id).sort()) === JSON.stringify([rePolicy.approval!.id, op2Ok.approval!.id].sort())
        && all.withdrawn!.every((a) => a.close_reason === "withdrawn" && a.withdrawn_by?.name === OP2.name)
        && none.outcome === "nothing_to_withdraw" && /holds no open approval by anyone/.test(none.message ?? "") && unattributed.code === "APPROVAL_UNATTRIBUTED" && open.length === 0,
      `an agent key withdraws its own alone; an operator key every open one, another operator's included, each naming who withdrew it; then nothing to withdraw; a key with no agent id refused (${own.withdrawn?.length}, ${all.withdrawn?.length}, ${none.outcome}, ${unattributed.code})`);

    // The listing across tickets: the open approvals, the newest first, each read against its own ticket's copy.
    const listed = await read(null);
    const mine = listed.approvals.filter((a) => a.issue.startsWith("SMD-91"));
    assert(listed.issue === null && listed.copy === null && listed.truncated === false && listed.next_before_seq === null && mine.length === 1 && mine[0].issue === "SMD-9102" && mine[0].matches_copy === true && mine[0].live === true,
      `with no ticket, the open approvals on every ticket, each matched against its own copy and live, the page not truncated and naming no next (${JSON.stringify(mine.map((a) => [a.issue, a.matches_copy]))})`);

    // Append-only but for closing a window: a closed row is not reopened or edited, nothing is deleted, a declaration's label is held.
    const refusals = await Promise.all([
      raised(`UPDATE ticket_approvals SET reasons = 'edited' WHERE issue = 'SMD-9102'`),
      raised(`UPDATE ticket_approvals SET closed_at = NULL, close_reason = NULL WHERE id = $1::uuid`, [ap.id]),
      raised(`DELETE FROM ticket_approvals WHERE issue = 'SMD-9101'`),
      raised(`UPDATE approval_deciders SET label = 'renamed' WHERE label = '[158] bot'`),
      raised(`DELETE FROM approval_deciders WHERE label = '[158] bot'`),
      raised(`TRUNCATE ticket_approvals`),
      raised(`TRUNCATE approval_deciders`)]);
    assert(refusals.slice(0, 2).every((r) => /ticket_approvals is append-only: a row changes only to close its window, once/.test(r))
        && /ticket_approvals is append-only: DELETE refused/.test(refusals[2]) && /approval_deciders is append-only: a row changes only/.test(refusals[3]) && /approval_deciders is append-only: DELETE refused/.test(refusals[4])
        && /ticket_approvals is append-only: TRUNCATE refused/.test(refusals[5]) && /approval_deciders is append-only: TRUNCATE refused/.test(refusals[6]),
      `an edit, a reopening, a delete and a truncate of the approvals, and an edit, a delete and a truncate of the declarations, are refused (${refusals.map((r) => r.slice(0, 50)).join(" | ")})`);

    // The raises: a malformed key or pin, an envelope naming nobody, a transaction above READ COMMITTED.
    const badKey = await raised(`SELECT approve_ticket('SMD-01', p_actor => $1::jsonb)`, [JSON.stringify(OP)]);
    const badPin = await raised(`SELECT approve_ticket('SMD-9102', p_title_sha256 => 'abc', p_actor => $1::jsonb)`, [JSON.stringify(OP)]);
    const noActor = await raised(`SELECT approve_ticket('SMD-9102')`);
    let repeatable = "no raise";
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
        await tx.query(`SELECT withdraw_ticket_approval('SMD-9102', $1::jsonb)`, [JSON.stringify(OP)]);
      });
    } catch (e) { repeatable = (e as Error).message; }
    assert(/not a ticket key: 'SMD-01'/.test(badKey) && /a pinned hash is sha256 as 64 hexadecimal digits/.test(badPin) && /approve_ticket needs a decider: no actor envelope names one/.test(noActor)
        && /withdraw_ticket_approval must run under READ COMMITTED; this transaction is REPEATABLE READ/.test(repeatable),
      `a malformed key, a malformed pin, no envelope and a transaction above READ COMMITTED each raise (${badKey.slice(0, 40)} | ${badPin.slice(0, 40)} | ${noActor.slice(0, 40)} | ${repeatable.slice(0, 60)})`);

    // One ticket's read holds its open approvals and the newest 100 closed, counting the rest: a decider's re-approvals
    // grow the history without bound, and all of it in one jsonb would fail the read.
    await db.query(`INSERT INTO ticket_approvals (issue, title_sha256, description_sha256, text_copied_at, decider_name, decider_agent_id, decider_kind, decider_declared, approved_at, closed_at, close_reason, withdrawn_by_name, withdrawn_by_agent_id)
       SELECT 'SMD-9102', repeat('1', 64), repeat('1', 64), now(), '[158] op2', $1::uuid, 'operator', false, now(), now(), 'withdrawn', '[158] op2', $1::uuid FROM generate_series(1, 105)`, [OP2.agent_id]);
    const history = await read("SMD-9102");
    const newestClosed = (await db.query<{ id: string }>(`SELECT id::text FROM ticket_approvals WHERE issue = 'SMD-9102' AND closed_at IS NOT NULL ORDER BY seq DESC LIMIT 100`)).rows.map((r) => r.id);
    const openOnes = history.approvals.filter((a) => a.closed_at === null);
    assert(history.history_truncated === true && history.truncated === undefined && history.closed_more === 5 && openOnes.length === 1 && openOnes[0].id === nullDesc.approval!.id
        && history.approvals.length === 101 && JSON.stringify(history.approvals.filter((a) => a.closed_at !== null).map((a) => a.id).sort()) === JSON.stringify(newestClosed.sort()),
      `one ticket's read holds its open approval and its newest 100 closed ones, saying history_truncated (not the listing's truncated) and counting the 5 older left out (${history.approvals.length}, ${history.closed_more})`);

    // The listing across tickets stops at 1000 open approvals and says more are open.
    await db.query(`INSERT INTO ticket_approvals (issue, title_sha256, description_sha256, text_copied_at, decider_name, decider_agent_id, decider_kind, decider_declared, approved_at)
       SELECT 'TRX-' || g, repeat('0', 64), repeat('0', 64), now(), '[158] op2', $1::uuid, 'operator', false, now() FROM generate_series(1, 1001) g`, [OP2.agent_id]);
    const many = await read(null);
    const page2 = await read(null, many.next_before_seq ?? null);
    const ids1 = new Set(many.approvals.map((a) => a.id));
    let pagedOne = "no raise";
    try { await read("SMD-9102", 5); } catch (e) { pagedOne = (e as Error).message; }
    assert(many.next_before_seq === many.approvals[999].seq && page2.truncated === false && page2.next_before_seq === null
        && page2.approvals.some((a) => a.issue === "TRX-1") && page2.approvals.every((a) => !ids1.has(a.id) && a.seq < many.next_before_seq!)
        && /p_before_seq pages the listing across tickets/.test(pagedOne),
      `a truncated listing names the seq that reads its next page, and that page holds the rest, older, none twice; a ticket's own read refuses a cursor (${many.next_before_seq}, ${page2.approvals.length}, ${pagedOne.slice(0, 60)})`);
    assert(many.truncated === true && many.approvals.length === 1000 && many.approvals[0].issue === "TRX-1001" && many.approvals[999].issue === "TRX-2",
      `the listing across tickets holds 1000 open approvals, the newest first, and says more are open (${many.truncated}, ${many.approvals.length}, ${many.approvals[0]?.issue})`);

    // A re-apply keeps every row and both declarations' history.
    const snapshot = async () => JSON.stringify((await db.query(`SELECT a.*, (SELECT json_agg(d ORDER BY d.declared_at) FROM approval_deciders d) AS d FROM ticket_approvals a ORDER BY a.seq`)).rows);
    const snap = await snapshot();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await snapshot()) === snap, `a re-apply keeps every approval and declaration as it was (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
  await restoreShipped("approve_ticket", "ob1_approval_read");
}

console.log("\n[159] Migration 175: a pending proposal set stale on request — rejudge_supersession_proposal moves the status alone, under the supersession lock: the verdict, the judge key and both fingerprints as judged, a note left as it was, no lineage mark and no claim queued; the pair a candidate again, for the pass to replace the row or settle it; a second request writes nothing; a decided row, a person's or the pass's own, refused as a value and left as it was; a stale row at its texts accepted without force; a role without UPDATE on the table refused by it (SMD-4446 PR 4)");
{
  const file = files.find((f) => f.endsWith("_rejudge_proposal.sql")) ?? "no _rejudge_proposal.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const SIG = "rejudge_supersession_proposal(uuid)";
  const ACTOR = { name: "[159] a reviewer", via: "test" };
  const PASS_ACTOR = { name: "consolidator", via: "consolidate", session: "consolidate:stub+writer@p4d6" };
  const V5 = "consolidate:stub+writer@p4d5", V6 = "consolidate:stub+writer@p4d6", EXTRACT = "extract:stub@p1";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("rebuild_derived", "settle_supersession_proposal", "record_supersession_proposal", "review_supersession_proposal", "consolidation_candidates");
  await reapply(file);
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[159]%'`);

  try {
    // The shape: one function of one argument, not SECURITY DEFINER, its comment naming this file; in the body its
    // two sentinels, the judgement read as the request finds it before either lock, and the supersession lock before
    // the row's; the status column's comment naming the function once.
    const forms = await q<{ a: string; d: boolean }>(`SELECT pg_get_function_identity_arguments(oid) AS a, prosecdef AS d FROM pg_proc WHERE proname = 'rejudge_supersession_proposal'`);
    const body = await src(SIG);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const statusComment = async () => (await one<{ c: string | null }>(COLUMN_COMMENT_SQL, ["supersession_proposals", "status"])).c ?? "";
    const lockAt = body.indexOf("pg_advisory_xact_lock(hashtext('ob1:supersession-review'))"), readAt = body.indexOf("FOR UPDATE");
    assert(forms.length === 1 && forms[0].a === "p_id uuid" && forms[0].d === false && new RegExp(`Migration ${NUM} / SMD-4446`).test(comment)
        && /ob1:a-rejudge-asks-and-decides-nothing/.test(body) && /ob1:a-rejudge-is-of-the-row-as-asked/.test(body) && lockAt > 0 && readAt > lockAt
        && body.indexOf("SELECT status, judged_at INTO v_seen, v_seen_at") > 0 && body.indexOf("SELECT status, judged_at INTO v_seen, v_seen_at") < lockAt
        && (await statusComment()).split("rejudge_supersession_proposal").length === 2 && /067/.test(await statusComment()),
      `one rejudge_supersession_proposal(uuid), not SECURITY DEFINER, its comment naming ${NUM}; the body holds its two sentinels, reads the judgement as the request finds it, its status and its time, before either lock, and takes the supersession lock before it locks the row; the status column's comment keeps 067's words and names the function once (${forms.map((f) => f.a).join(" | ")}; lock at ${lockAt}, read at ${readAt})`);

    // The fixture: two pairs sharing an entity, each older thought three days older; a pending proposal on each,
    // written by an earlier pass at the texts as they stand.
    type T = { id: string; fingerprint: string };
    const cap = async (content: string, at: number) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: EMBEDDING_MODEL }), unit(at)])).r;
    const rte = async (id: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT record_thought_entities($1::uuid, $2::text, '[{"name": "The Quay Importer", "type": "project", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL::text, NULL::uuid, '{"deterministic": false, "model": "stub"}'::jsonb) AS r`, [id, EXTRACT])).r;
    const pair = async (older: string, newer: string, at: number) => {
      const O = await cap(older, at), N = await cap(newer, at + 1);
      await db.query(`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = $1::uuid`, [O.id]);
      if (!(await rte(O.id)).ok || !(await rte(N.id)).ok) throw new Error("the extractions did not stand");
      return { O, N };
    };
    const propose = async (o: T, n: T, key = V5) =>
      (await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.91, 'the newer one says the importer shipped', 0.8, $3::text, NULL, $4::text, $5::text, '{"deterministic": false, "model": "stub-writer"}'::jsonb) AS id`, [o.id, n.id, key, o.fingerprint, n.fingerprint])).id;
    type Row = { status: string; verdict: string; confidence: string; reason: string | null; key: string; at: string; ofp: string | null; nfp: string | null; reviewed: string | null; note: string | null; by: string | null };
    const row = async (id: string) => one<Row>(`SELECT status, verdict, confidence::text AS confidence, reason, judge_key AS key, judged_at::text AS at, older_fingerprint AS ofp, newer_fingerprint AS nfp,
        reviewed_at::text AS reviewed, review_note AS note, reviewed_by AS by FROM supersession_proposals WHERE id = $1::uuid`, [id]);
    const lineage = async (id: string) => JSON.stringify(await q(`SELECT produced_by, input_fingerprints, recipe, stale_since, stale_reason FROM derivations WHERE artifact_kind = 'proposal' AND artifact_id = $1::uuid ORDER BY produced_by`, [id]));
    const claims = async (...ids: string[]) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_work_claims WHERE thought_id = ANY($1::uuid[]) AND work_type LIKE 'consolidate:%'`, [ids])).n;
    // Whether a pair is a candidate: its older thought among its newer one's. (The section's pairs share an entity.)
    const isCand = async (p: { O: T; N: T }) => (await q<{ o: string }>(`SELECT older_id::text AS o FROM consolidation_candidates($1::uuid, 50, 0)`, [p.N.id])).some((c) => c.o === p.O.id);
    const listed = async (status: string, id: string) => (await q(`SELECT 1 FROM list_supersession_proposals($1::text, 50) WHERE id = $2::uuid`, [status, id])).length === 1;
    type Ans = { ok: boolean; error?: string; action?: string; id?: string; was?: string; status?: string; newer_id?: string };
    const rejudge = async (id: string | null) => (await one<{ r: Ans }>(`SELECT rejudge_supersession_proposal($1::uuid) AS r`, [id])).r;
    // A value as JSON, an object's keys in order: jsonb hands an answer's back in its own.
    const J = (v: unknown) => JSON.stringify(v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v);

    const a = await pair("[159] the plan: ship the quay importer by Friday, and the count stands at 40", "[159] the quay importer shipped on Thursday, and the count is 52 now", 70);
    const pid = (await propose(a.O, a.N))!;
    // A second pending proposal, on another pair, standing by: a request for one row moves no other.
    const by = await pair("[159] the quay importer's log is kept for a week", "[159] the quay importer's log is kept for a month since June", 78);
    const pidBy = (await propose(by.O, by.N))!;
    const byBefore = await row(pidBy);
    // A note on the pending row, as only a hand puts one there: the request leaves it (review pass 1: it cleared it, where it says the status alone moves).
    await db.query(`UPDATE supersession_proposals SET review_note = 'a note put there by hand' WHERE id = $1::uuid`, [pid]);
    const before = await row(pid), lineageBefore = await lineage(pid);
    assert(!!pid && before.status === "pending" && !(await isCand(a)) && JSON.parse(lineageBefore).length === 1,
      `the fixture: a pending proposal under ${V5} with its one lineage row, and its pair no candidate while it stands (${before.status}; a candidate: ${await isCand(a)})`);

    // What is no request: no id raises, and an id of no proposal is a value.
    const noId = await refused(`SELECT rejudge_supersession_proposal(NULL::uuid)`);
    const none = await rejudge("00000000-0000-4000-8000-000000000158");
    assert(/rejudge_supersession_proposal: the proposal's id is required/.test(noId) && J(none) === J({ ok: false, error: "NOT_FOUND", id: "00000000-0000-4000-8000-000000000158" }) && (await row(pid)).status === "pending",
      `no id raises, and an id of no proposal answers NOT_FOUND with that id alone; the proposal is untouched (${noId.slice(0, 70)}; ${J(none)})`);

    // The request: the status alone moves.
    const asked = await rejudge(pid);
    const after = await row(pid);
    assert(J(asked) === J({ ok: true, action: "requested", id: pid, was: "pending", newer_id: a.N.id }) && after.status === "stale"
        && J({ ...after, status: "pending" }) === J(before) && after.reviewed === null && after.note === "a note put there by hand" && after.by === null && after.key === V5 && after.ofp === a.O.fingerprint && after.nfp === a.N.fingerprint,
      `a pending proposal is set stale, the answer naming its newer thought: the verdict, the confidence, the reason, the judge key, the time judged and both fingerprints as they were, a note put there by hand too, and no reviewer or time (${J(asked)}; ${after.status} under ${after.key})`);
    assert((await lineage(pid)) === lineageBefore && (await claims(a.O.id, a.N.id)) === 0,
      `its lineage row is as it was, no mark on it, and no claim is queued for either thought: the pass pools a stale row's thought itself (${await claims(a.O.id, a.N.id)} claim(s))`);
    assert(byBefore.status === "pending" && J(await row(pidBy)) === J(byBefore) && !(await isCand(by)),
      `the other pending proposal is as it was, its pair still held: the request moves the one row it names (${(await row(pidBy)).status})`);
    assert((await isCand(a)) && (await listed("stale", pid)) && !(await listed("pending", pid)),
      `the pair is a candidate again, and the listing shows the row under stale and no longer under pending (a candidate: ${await isCand(a)})`);

    // Asked again: the request stands, and nothing is written.
    const snap = async () => J(await q(`SELECT *, xmin::text AS x FROM supersession_proposals WHERE id = $1::uuid`, [pid]));
    const stood = await snap();
    const again = await rejudge(pid);
    assert(J(again) === J({ ok: true, action: "stands", id: pid, was: "stale", newer_id: a.N.id }) && (await snap()) === stood,
      `asked again of a stale row, the request stands: the row is not written a second time (${J(again)})`);

    // A stale row at the texts it was judged at is accepted without force: the accept reads the fingerprints, not the status.
    const b = await pair("[159] the review of the quay importer is open, and the door is red", "[159] the review of the quay importer closed on Monday, and the door is blue now", 72);
    const pidB = (await propose(b.O, b.N))!;
    await rejudge(pidB);
    const accepted = (await one<{ r: { ok: boolean; error?: string } }>(`SELECT review_supersession_proposal($1::uuid, 'accept', 'read both', NULL, $2::jsonb, false) AS r`, [pidB, J(ACTOR)])).r;
    const acceptedRow = await row(pidB);
    const ofAccepted = await rejudge(pidB);
    const pointer = (await one<{ s: string | null }>(`SELECT supersedes::text AS s FROM thoughts WHERE id = $1::uuid`, [b.N.id])).s;
    assert(accepted.ok === true && acceptedRow.status === "accepted" && J(ofAccepted) === J({ ok: false, error: "NOT_PENDING", id: pidB, status: "accepted" }) && J(await row(pidB)) === J(acceptedRow) && pointer === b.O.id,
      `a row set stale on request, its texts unmoved, is accepted without force; an accepted row is refused NOT_PENDING with its status, the row and the pointer it wrote as they were (${J(accepted).slice(0, 80)}; ${J(ofAccepted)})`);

    // The pass's two answers to the request. A conflict found again replaces the row in place, pending under the
    // pass's key (063), and that row may be asked of again; anything else settles it (067), and the pass's own
    // rejection is refused as a person's is.
    const replaced = await propose(a.O, a.N, V6);
    const afterReplace = await row(pid);
    const askedOfReplaced = await rejudge(pid);
    assert(replaced === pid && afterReplace.status === "pending" && afterReplace.key === V6 && askedOfReplaced.ok === true && askedOfReplaced.action === "requested" && (await row(pid)).key === V6,
      `the pass's replacement takes the stale row's place under its own key, pending, and that row is set stale on request in its turn (${afterReplace.status} under ${afterReplace.key}; ${J(askedOfReplaced)})`);
    const note = `${PASS_SETTLED_PREFIX} judged again on request — related at ${V6}`;
    const settled = (await one<{ r: { ok: boolean; error?: string } }>(`SELECT settle_supersession_proposal($1::uuid, $2::text, $3::jsonb, $4::text, $5::text, $6::text, '{"deterministic": false, "model": "stub-writer", "settled": "related"}'::jsonb, NULL::uuid) AS r`,
      [pid, note, J(PASS_ACTOR), V6, a.O.fingerprint, a.N.fingerprint])).r;
    const settledRow = await row(pid);
    const ofSettled = await rejudge(pid);
    assert(settled.ok === true && settledRow.status === "rejected" && settledRow.note === note && J(ofSettled) === J({ ok: false, error: "NOT_PENDING", id: pid, status: "rejected" }) && J(await row(pid)) === J(settledRow) && !(await isCand(a)),
      `the pass settles the stale row with its own note, and its rejection is refused NOT_PENDING and left as it was, the pair held (${J(settled).slice(0, 60)}; ${J(ofSettled)})`);
    const c = await pair("[159] the quay importer reads forty rows a second", "[159] the quay importer reads four hundred rows a second since the rewrite", 74);
    const pidC = (await propose(c.O, c.N))!;
    const personal = (await one<{ r: { ok: boolean } }>(`SELECT review_supersession_proposal($1::uuid, 'reject', 'both stand', NULL, $2::jsonb, false) AS r`, [pidC, J(ACTOR)])).r;
    const personalRow = await row(pidC);
    const ofPersonal = await rejudge(pidC);
    assert(personal.ok === true && J(ofPersonal) === J({ ok: false, error: "NOT_PENDING", id: pidC, status: "rejected" }) && J(await row(pidC)) === J(personalRow) && personalRow.note === "both stand",
      `a person's rejection is refused the same way, the row, its note and its reviewer as they were (${J(ofPersonal)})`);

    // Who may ask: the function runs as its caller, and the table decides. A role that may read the proposals and
    // not write them is refused by the table; one that holds UPDATE too is answered.
    const d = await pair("[159] the quay importer's owner is the platform team", "[159] the quay importer moved to the data team in March", 76);
    const pidD = (await propose(d.O, d.N))!;
    const ROLE = "ob1_159_reader";
    await db.exec(`DROP ROLE IF EXISTS ${ROLE}; CREATE ROLE ${ROLE}; GRANT SELECT ON supersession_proposals TO ${ROLE}`);
    const as = async (): Promise<string> => {
      try {
        let r: Ans | undefined;
        await db.transaction(async (tx) => {
          await tx.exec(`SET LOCAL ROLE ${ROLE}`);
          r = (await tx.query<{ r: Ans }>(`SELECT rejudge_supersession_proposal($1::uuid) AS r`, [pidD])).rows[0].r;
        });
        return J(r);
      } catch (e) { return `raised ${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
    };
    const readOnly = await as();
    const stillPending = (await row(pidD)).status;
    await db.exec(`GRANT UPDATE ON supersession_proposals TO ${ROLE}`);
    const writer = await as();
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    assert(/^raised 42501: permission denied for table supersession_proposals/.test(readOnly) && stillPending === "pending" && writer === J({ ok: true, action: "requested", id: pidD, was: "pending", newer_id: d.N.id }) && (await row(pidD)).status === "stale",
      `a role that holds SELECT alone on the proposals is refused by the table, the row left pending; with UPDATE too it is answered and the row is stale (${readOnly.slice(0, 80)}; ${writer})`);

    // A re-apply is a no-op: the rows, the body and the comment as they were.
    const rows = async () => J(await q(`SELECT id, status, judge_key, review_note FROM supersession_proposals WHERE id = ANY($1::uuid[]) ORDER BY id`, [[pid, pidB, pidC, pidD]]));
    const [rowsBefore, bodyBefore, commentBefore] = [await rows(), await src(SIG), await statusComment()];
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await rows()) === rowsBefore && (await src(SIG)) === bodyBefore && (await statusComment()) === commentBefore && (await functionsNamed("rejudge_supersession_proposal")) === 1,
      `a re-apply is a no-op: the four proposals, the function's body and the status column's comment as they were, one form (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[159]%'`).catch(() => undefined);
  }
}

console.log("\n[160] Migration 176: ticket text provenance — the table commented naming 176, its two refusing triggers, eleven new functions and 174's two carried naming 176; a record stamped from the envelope, its text read from board-sync's copy or named by the writer's two hashes; the sources cleaned (kinds folded, refs spelt one way, a repeat kept once, other keys dropped) and a malformed list raised; the class: unknown with no record, trusted by an operator's record citing nothing whatever another record says, by sources when every one is trusted (an operator-trust thought; a commit and a pull request listed unchecked; a cited ticket whose text is trusted, its unchecked carried), outside when any record is (an agent- or ingested-trust thought, a thought not found, a malformed sha or number, another kind, an agent citing nothing, an importer's or an unclassified writer, a cited ticket not trusted, no copy, or one a cited ticket cites); a writer holding no key not revoked counted only when it finds the text outside; a writer's kind, and a decider's for its approvals, the lower of the kind it held when it wrote or approved and the kind now; the same record again unchanged, another replacing it; a withdrawal of the writer's own, an operator's of any, nothing to withdraw; the refusals and the raises; approve_ticket refusing an agent decider on text not trusted (UNTRUSTED_TEXT), an operator approving any, an agent's outcomes carrying the class and an operator's none; an agent's approval not live (untrusted_text) once its text's record is withdrawn and live again once it is recorded again, an operator's live; the read; append-only but for a window's close; a re-apply keeping every row (SMD-5001)");
{
  type J = Record<string, unknown>;
  type Src = { kind: string; ref: string };
  type Cls = { class: string; by: string | null; records: number | null; why: string; outside: (J & { why: string; ref?: string; writer?: string })[]; unchecked: Src[] };
  type Rec = { id: string; seq: number; issue: string; title_sha256: string; description_sha256: string; text_from: string; sources: Src[]; note: string | null; writer: { name: string; agent_id: string; kind: string | null }; closed_at: string | null; close_reason: string | null; closed_by: string | null; withdrawn_by: { name: string } | null; this_text?: boolean };
  type Ans = { outcome: string; code?: string; message?: string; problem?: string; record?: Rec | null; replaced?: string | null; text?: { title_sha256: string; description_sha256: string; from: string }; class?: Cls; provenance?: Cls; approval?: J };
  type Read = { issue: string; copy: J; text: { title_sha256: string; description_sha256: string; from: string } | null; class: Cls | null; records: Rec[]; history_truncated: boolean; more: number };
  const file = files.find((f) => /^\d{3}_ticket_text_provenance\.sql$/.test(f)) ?? "no _ticket_text_provenance.sql";
  const hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
  const raised = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "no raise"; } catch (e) { return (e as Error).message; } };
  const J = (v: unknown) => JSON.stringify(v);
  // jsonb keeps an object's keys in its own order: a list of sources compared as {kind, ref}.
  const S = (v: Src[] | null | undefined) => J((v ?? []).map((x) => ({ kind: x.kind, ref: x.ref })));
  try {
    await reapply(file);
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[160] op', 'operator'), ('[160] bot', 'agent'), ('[160] bot2', 'agent'), ('[160] imp', 'ingested'), ('[160] unclassified', NULL), ('[160] gone', 'agent'), ('[160] op2', 'operator'), ('[160] gone2', 'agent'), ('[160] op3', 'operator')`);
    const idOf = async (label: string) => (await db.query<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).rows[0].id;
    const key = async (label: string) => { await db.query(`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES ($1, $2::uuid)`, [hex(`[160] key ${label}`), await idOf(label)]); };
    for (const l of ["[160] op", "[160] bot", "[160] bot2", "[160] imp", "[160] unclassified", "[160] gone", "[160] op2", "[160] gone2", "[160] op3"]) await key(l);
    const as = async (label: string, scope = "write") => ({ name: label, agent_id: await idOf(label), scope });
    const OP = await as("[160] op"), BOT = await as("[160] bot"), BOT2 = await as("[160] bot2"), IMP = await as("[160] imp");
    const UNCL = await as("[160] unclassified"), GONE = await as("[160] gone"), OP2 = await as("[160] op2"), GONE2 = await as("[160] gone2"), OP3 = await as("[160] op3");
    await db.query(`SELECT declare_approval_decider('[160] bot')`);

    const thought = async (content: string, actor: object) => {
      let id = "";
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J(actor)]);
        id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
      });
      return id;
    };
    const trustOf = async (id: string) => (await db.query<{ t: string | null }>(`SELECT metadata->>'trust' AS t FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].t;
    const texts = new Map<string, { title: string; description: string | null }>();
    const ticket = async (issue: string, title: string, description: string | null = null) => {
      const t = await thought(`${issue} — [160] a ticket`, OP);
      texts.set(issue, { title, description });
      await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'application/vnd.linear.issue+json')`,
        [t, issue, J({ identifier: issue, title, description, updatedAt: "2026-12-19T10:00:00.000Z" })]);
    };
    const hashes = (issue: string) => { const x = texts.get(issue)!; return { t: hex(x.title), d: hex(x.description ?? "") }; };
    const record = async (actor: object | null, issue: string, sources: unknown, o: { note?: string; t?: string; d?: string } = {}) =>
      (await db.query<{ r: Ans }>(`SELECT record_ticket_text($1, $2::jsonb, $3, $4, $5, $6::jsonb) AS r`,
        [issue, sources === undefined ? null : J(sources), o.note ?? null, o.t ?? null, o.d ?? null, actor ? J(actor) : null])).rows[0].r;
    const klass = async (issue: string) => { const h = hashes(issue); return (await db.query<{ r: Cls }>(`SELECT ob1_text_class($1, $2, $3) AS r`, [issue, h.t, h.d])).rows[0].r; };
    const approve = async (actor: object, issue: string, pin: { t?: string; d?: string } = {}) => (await db.query<{ r: Ans }>(`SELECT approve_ticket($1, p_title_sha256 => $3, p_description_sha256 => $4, p_actor => $2::jsonb) AS r`, [issue, J(actor), pin.t ?? null, pin.d ?? null])).rows[0].r;
    const withdraw = async (actor: object, id: string) => (await db.query<{ r: Ans }>(`SELECT withdraw_ticket_text($1::uuid, $2::jsonb) AS r`, [id, J(actor)])).rows[0].r;
    const read = async (issue: string, t: string | null = null, d: string | null = null) => (await db.query<{ r: Read }>(`SELECT ticket_text_provenance($1, $2, $3) AS r`, [issue, t, d])).rows[0].r;
    const approvalBy = async (issue: string, decider: { name: string }) => (await db.query<{ r: { approvals: (J & { live: boolean; not_live: string[] | null; text_class: string | null; text_unchecked: Src[] | null; decider: { name: string } })[] } }>(`SELECT ticket_approvals($1) AS r`, [issue])).rows[0].r.approvals.find((a) => a.decider.name === decider.name)!;

    // The shape: the table commented naming 176, its two refusing triggers, eleven new functions and 174's two carried, each naming 176.
    const tableNote = (await db.query<{ c: string | null }>(`SELECT obj_description('ticket_text_provenance'::regclass, 'pg_class') AS c`)).rows[0].c ?? "";
    const triggers = (await db.query<{ n: string }>(`SELECT tgname AS n FROM pg_trigger WHERE tgrelid = 'ticket_text_provenance'::regclass AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r.n);
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ILIKE '%176 / SMD-5001%' ORDER BY 1`)).rows.map((r) => r.n);
    assert(/Migration 176 \/ SMD-5001/.test(tableNote)
        && J(triggers) === J(["ticket_text_provenance_append_only", "ticket_text_provenance_no_truncate"])
        && J(named) === J(["approve_ticket", "ob1_approval_read", "ob1_text_class", "ob1_text_pins", "ob1_text_provenance_guard", "ob1_text_record_json", "ob1_text_source_class", "ob1_text_sources", "ob1_text_writer_kind", "ob1_text_writer_named", "record_ticket_text", "ticket_text_provenance", "withdraw_ticket_text"]),
      `the table commented naming 176, two refusing triggers, eleven new functions and 174's two carried naming 176 (${triggers.join(", ")}; ${named.join(", ")})`);

    const opThought = await thought("[160] the maintainer's note", OP);
    const botThought = await thought("[160] an agent's summary", BOT);
    const impThought = await thought("[160] an importer's copy", IMP);
    assert(await trustOf(opThought) === "operator" && await trustOf(botThought) === "agent" && await trustOf(impThought) === "ingested",
      `the fixture's thoughts carry operator, agent and ingested trust (${await trustOf(opThought)}, ${await trustOf(botThought)}, ${await trustOf(impThought)})`);

    await ticket("SMD-9201", "Trusted by a maintainer's thought", "From the note.");
    await ticket("SMD-9202", "No record", null);
    await ticket("SMD-9203", "From an agent's summary", "x");
    await ticket("SMD-9204", "From GitHub", "y");
    await ticket("SMD-9205", "Cites a trusted ticket", "z");
    await ticket("SMD-9206", "Cites an unknown ticket", "w");
    await ticket("SMD-9207", "Vouched", "v");
    await ticket("SMD-9208", "Two writers", "u");
    await ticket("SMD-9209", "Writers of other kinds", "s");

    // Unknown: no record, the agent decider refused naming why; an operator approves it, the class carried.
    const unknown = await klass("SMD-9202");
    const botOnUnknown = await approve(BOT, "SMD-9202");
    const opOnUnknown = await approve(OP, "SMD-9202");
    assert(unknown.class === "unknown" && unknown.records === 0 && /no provenance record/.test(unknown.why)
        && botOnUnknown.outcome === "refused" && botOnUnknown.code === "UNTRUSTED_TEXT" && botOnUnknown.provenance!.class === "unknown"
        && /SMD-9202: its text is unknown \(no provenance record for this text\): only an operator key approves text that is not trusted/.test(botOnUnknown.message ?? "")
        && opOnUnknown.outcome === "approved" && opOnUnknown.provenance === null,
      `with no record the text is unknown: an agent decider is refused UNTRUSTED_TEXT naming why, the class carried; an operator approves it, reading no provenance (${botOnUnknown.code}, ${botOnUnknown.message?.slice(0, 80)}, ${opOnUnknown.outcome})`);

    // A record from the copy: the writer stamped from the envelope, the sources cleaned; trusted by an operator-trust thought.
    const r1 = await record(BOT, "smd-9201", [{ kind: " Thought ", ref: opThought, extra: 1 }, { kind: "thought", ref: ` ${opThought}\t` }], { note: "filed\tfrom the note" });
    const h1 = hashes("SMD-9201");
    assert(r1.outcome === "recorded" && r1.record!.issue === "SMD-9201" && r1.record!.text_from === "copy" && r1.text!.from === "copy"
        && r1.record!.title_sha256 === h1.t && r1.record!.description_sha256 === h1.d
        && S(r1.record!.sources) === J([{ kind: "thought", ref: opThought }]) && r1.record!.note === "filed from the note"
        && r1.record!.writer.name === BOT.name && r1.record!.writer.agent_id === BOT.agent_id && r1.record!.writer.kind === "agent"
        && r1.class!.class === "trusted" && r1.class!.by === "sources" && r1.class!.records === 1 && J(r1.class!.unchecked) === "[]",
      `a record of the copied text, stamped from the envelope, its sources folded and a repeat kept once, trusted by an operator-trust thought (${S(r1.record?.sources)}, ${r1.class?.class})`);
    const botOnTrusted = await approve(BOT, "SMD-9201");
    assert(botOnTrusted.outcome === "approved" && botOnTrusted.provenance!.class === "trusted",
      `an agent decider approves trusted text, the class carried (${botOnTrusted.outcome}, ${botOnTrusted.code})`);
    // 174's rules hold under the bodies 176 ships ([158] runs 174's own): a key not declared is no decider, a pin the copy
    // does not match is refused, the same approval again is unchanged, carrying the class, and a withdrawn declaration
    // leaves the approval not live for that alone while its text is trusted.
    const undeclared = await approve(BOT2, "SMD-9201");
    const badPin = await approve(BOT, "SMD-9201", { t: hex("another title") });
    const sameAgain = await approve(BOT, "SMD-9201");
    await db.query(`SELECT declare_approval_decider('[160] bot', false)`);
    const undeclaredRead = await approvalBy("SMD-9201", BOT);
    await db.query(`SELECT declare_approval_decider('[160] bot')`);
    assert(undeclared.code === "NOT_A_DECIDER" && badPin.code === "TEXT_DIFFERS" && sameAgain.outcome === "unchanged" && sameAgain.provenance!.class === "trusted"
        && J(undeclaredRead.not_live) === J(["not_a_decider"]) && undeclaredRead.text_class === "trusted",
      `under 176's bodies an undeclared key is NOT_A_DECIDER, a pin the copy does not match TEXT_DIFFERS, the same approval unchanged with the class, and a withdrawn declaration not live for that alone (${undeclared.code}, ${badPin.code}, ${sameAgain.outcome}, ${J(undeclaredRead.not_live)})`);

    // The same record again is unchanged; another by the same writer replaces it, naming the new row.
    const again = await record(BOT, "SMD-9201", [{ kind: "thought", ref: opThought }], { note: "filed from the note" });
    const r1b = await record(BOT, "SMD-9201", [{ kind: "thought", ref: opThought }], { note: "filed again" });
    const closed1 = (await db.query<{ close_reason: string; closed_by: string }>(`SELECT close_reason, closed_by::text FROM ticket_text_provenance WHERE id = $1::uuid`, [r1.record!.id])).rows[0];
    assert(again.outcome === "unchanged" && again.record!.id === r1.record!.id && r1b.outcome === "recorded" && r1b.replaced === r1.record!.id
        && closed1.close_reason === "replaced" && closed1.closed_by === r1b.record!.id,
      `the same record again is unchanged; another note replaces it, closed_by naming the new row (${again.outcome}, ${r1b.outcome}, ${closed1.close_reason})`);

    // Outside: an agent-trust thought, an ingested one, a thought not found, a malformed id; the decider refused naming the source.
    await record(BOT, "SMD-9203", [{ kind: "thought", ref: opThought }, { kind: "thought", ref: botThought }, { kind: "thought", ref: impThought },
      { kind: "thought", ref: "00000000-0000-4000-8000-000000000160" }, { kind: "thought", ref: "not-an-id" }]);
    const out3 = await klass("SMD-9203");
    const botOnOutside = await approve(BOT, "SMD-9203");
    const whys3 = out3.outside.map((o) => o.why);
    assert(out3.class === "outside" && out3.by === "sources" && J(whys3) === J(["a thought of agent trust", "a thought of ingested trust", "no such thought", "not a thought id"])
        && out3.why === `${botThought}: a thought of agent trust`
        && botOnOutside.code === "UNTRUSTED_TEXT" && new RegExp(`its text is outside \\(${botThought}: a thought of agent trust\\)`).test(botOnOutside.message ?? ""),
      `an agent-trust, an ingested-trust, a missing and a malformed thought are outside, and the decider is refused naming the first (${whys3.join(" | ")}; ${botOnOutside.message?.slice(0, 100)})`);
    // The same writer, text and note with other sources is a new record, replacing the old: the sources are compared.
    const first3 = (await read("SMD-9203")).records.find((r) => r.closed_at === null)!;
    const resourced = await record(BOT, "SMD-9203", [{ kind: "thought", ref: opThought }]);
    assert(resourced.outcome === "recorded" && resourced.replaced === first3.id && resourced.class!.class === "trusted",
      `the same writer, text and note with other sources replaces the record, and the text is classed by the new sources (${resourced.outcome}, ${resourced.class?.class})`);

    // GitHub sources: trusted, listed unchecked for the runner; a malformed sha or number, and another kind, outside.
    const gh = await record(BOT, "SMD-9204", [{ kind: "pr", ref: "1167" }, { kind: "pr", ref: "owner/repo#12" }, { kind: "commit", ref: "605899F11" }, { kind: "thought", ref: opThought }]);
    assert(gh.class!.class === "trusted" && S(gh.class!.unchecked) === J([{ kind: "pr", ref: "1167" }, { kind: "pr", ref: "owner/repo#12" }, { kind: "commit", ref: "605899f11" }])
        && /the GitHub ones for the runner to check/.test(gh.class!.why),
      `pull requests and a commit count toward trusted, each listed unchecked (${J(gh.class?.unchecked)})`);
    const badGh = await record(BOT2, "SMD-9204", [{ kind: "pr", ref: "#0" }, { kind: "pr", ref: "owner/repo12" }, { kind: "commit", ref: "xyz1234" }, { kind: "url", ref: "https://example.com/x" }, { kind: "comment", ref: "pr 12, by someone" }]);
    assert(badGh.class!.class === "outside" && J(badGh.class!.outside.map((o) => o.why)) === J(["not a pull request number", "not a pull request number", "not a commit sha", "a source of kind url counts as outside", "a source of kind comment counts as outside"]),
      `a malformed number or sha, a URL and a comment are outside, and taint the text another record made trusted (${J(badGh.class?.outside.map((o) => o.why))})`);
    await withdraw(BOT2, badGh.record!.id);
    const ghApproved = await approve(BOT, "SMD-9204");
    const ghRead = await approvalBy("SMD-9204", BOT);
    assert(ghApproved.outcome === "approved" && ghRead.live === true && S(ghRead.text_unchecked) === S(gh.class!.unchecked)
        && (await approvalBy("SMD-9202", OP)).text_unchecked === null,
      `an agent's approval of text resting on GitHub sources reads live, naming them for the runner to check; an operator's names none (${S(ghRead.text_unchecked)})`);
    // The outside list stops at ten.
    await ticket("SMD-9218", "Many outside sources", "m");
    const many = await record(BOT, "SMD-9218", Array.from({ length: 12 }, (_, i) => ({ kind: "url", ref: `https://example.com/${i}` })));
    assert(many.class!.class === "outside" && many.class!.outside.length === 10 && many.class!.outside[9].ref === "https://example.com/9",
      `the outside list holds the first ten (${many.class?.outside.length})`);

    // A cited ticket: trusted when its text is, carrying its unchecked; outside when not; a ticket it cites in turn outside.
    const cites = await record(BOT, "SMD-9205", [{ kind: "ticket", ref: "smd-9204" }]);
    const citesUnknown = await record(BOT, "SMD-9206", [{ kind: "ticket", ref: "SMD-9202" }, { kind: "ticket", ref: "SMD-9299" }, { kind: "ticket", ref: "SMD-0" }]);
    assert(cites.class!.class === "trusted" && S(cites.class!.unchecked) === S(gh.class!.unchecked)
        && citesUnknown.class!.class === "outside"
        && J(citesUnknown.class!.outside.map((o) => o.why)) === J(["ticket SMD-9202's text is unknown", "ticket SMD-9299: board-sync holds no copy of this ticket", "not a ticket key"]),
      `a cited ticket whose text is trusted is trusted, its unchecked carried; an unknown one, one with no copy and a malformed key outside (${J(citesUnknown.class?.outside.map((o) => o.why))})`);
    for (const [i, n] of [["9211", "9212"], ["9212", "9201"]] as const) {
      await ticket(`SMD-${i}`, `Chain ${i}`, "c");
      await record(BOT, `SMD-${i}`, [{ kind: "ticket", ref: `SMD-${n}` }]);
    }
    const deep = await klass("SMD-9211"), shallow = await klass("SMD-9212");
    await ticket("SMD-9215", "Cites itself", "loop");
    const self = await record(BOT, "SMD-9215", [{ kind: "ticket", ref: "SMD-9215" }]);
    assert(shallow.class === "trusted" && deep.class === "outside" && /ticket SMD-9212's text is outside/.test(deep.why)
        && self.class!.class === "outside",
      `a ticket citing a ticket whose text is trusted by its own sources is trusted, one citing that one outside; a ticket citing itself outside (${shallow.class}, ${deep.why}, ${self.class?.class})`);

    // An agent citing nothing is outside; the operator citing nothing vouches, and that stands whatever another record says.
    const bare = await record(BOT, "SMD-9207", []);
    const bareClass = await klass("SMD-9207");
    const vouch = await record(OP, "SMD-9207", null);
    const opCites = await record(OP, "SMD-9208", [{ kind: "url", ref: "https://example.com" }]);
    assert(bareClass.class === "outside" && bareClass.outside[0].why === "an agent's text citing no source" && bare.outcome === "recorded"
        && vouch.class!.class === "trusted" && vouch.class!.by === "operator" && /the operator key \[160\] op vouched for this text/.test(vouch.class!.why)
        && (await approve(BOT, "SMD-9207")).outcome === "approved"
        && opCites.class!.class === "outside",
      `an agent citing nothing is outside; an operator's record citing nothing makes it trusted over the agent's, and the decider approves; an operator citing a URL is outside (${bareClass.class}, ${vouch.class?.by}, ${opCites.class?.class})`);

    // Taint: of two agents' records one outside makes the text outside.
    await record(BOT2, "SMD-9208", [{ kind: "thought", ref: opThought }]);
    await withdraw(OP, opCites.record!.id);
    const oneClean = await klass("SMD-9208");
    await record(BOT, "SMD-9208", [{ kind: "thought", ref: botThought }]);
    const tainted = await klass("SMD-9208");
    assert(oneClean.class === "trusted" && tainted.class === "outside" && tainted.records === 2,
      `of two agents' records one outside makes the text outside (${oneClean.class}, ${tainted.class}, ${tainted.records})`);

    // Writers of other kinds: an importer's and an unclassified key's records are outside; a writer holding no key not revoked counts for nothing.
    await record(IMP, "SMD-9209", [{ kind: "thought", ref: opThought }]);
    const byImporter = await klass("SMD-9209");
    await withdraw(OP, (await read("SMD-9209")).records[0].id);
    await record(UNCL, "SMD-9209", [{ kind: "thought", ref: opThought }]);
    const byUnclassified = await klass("SMD-9209");
    await withdraw(OP, (await read("SMD-9209")).records.find((r) => r.closed_at === null)!.id);
    await record(GONE, "SMD-9209", [{ kind: "thought", ref: opThought }]);
    const beforeRevoke = await klass("SMD-9209");
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE canonical_agent_id = $1::uuid`, [GONE.agent_id]);
    const afterRevoke = await klass("SMD-9209");
    const goneRecords = await record(GONE, "SMD-9209", [{ kind: "thought", ref: opThought }], { note: "again" });
    assert(byImporter.class === "outside" && byImporter.outside[0].why === "written by a key of ingested kind"
        && byUnclassified.class === "outside" && byUnclassified.outside[0].why === "written by a key of no kind"
        && beforeRevoke.class === "trusted" && afterRevoke.class === "unknown" && goneRecords.code === "NO_ACTIVE_KEY",
      `an importer's and an unclassified key's records are outside; a writer whose every key is revoked counts for nothing and may not record (${byImporter.outside[0]?.why}, ${byUnclassified.outside[0]?.why}, ${beforeRevoke.class} → ${afterRevoke.class}, ${goneRecords.code})`);

    // Kind now: an operator key reclassified as an agent vouches no more, and its approval of text not trusted is not live.
    await ticket("SMD-9216", "Vouched by an operator reclassified", "k");
    const vouched2 = await record(OP2, "SMD-9216", []);
    const op2Approved = await approve(OP2, "SMD-9202");
    await db.query(`UPDATE ob1_agents SET kind = 'agent' WHERE canonical_agent_id = $1::uuid`, [OP2.agent_id]);
    const reclassed = await klass("SMD-9216");
    const op2Read = await approvalBy("SMD-9202", OP2);
    assert(vouched2.class!.by === "operator" && op2Approved.outcome === "approved"
        && reclassed.class === "outside" && reclassed.outside[0].why === "an agent's text citing no source"
        && J(op2Read.not_live) === J(["not_a_decider", "untrusted_text"]) && op2Read.text_class === "unknown",
      `kind is read now: an operator key reclassified as an agent no longer vouches, and its approval of unknown text is not live for both (${reclassed.class}, ${J(op2Read.not_live)})`);
    // A retired writer's outside record still taints: revoking its keys takes the trust its records gave, not their taint.
    await ticket("SMD-9219", "A retired writer found it outside", "r");
    await record(GONE2, "SMD-9219", [{ kind: "comment", ref: "a reviewer's comment" }]);
    await record(BOT, "SMD-9219", [{ kind: "thought", ref: opThought }]);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE canonical_agent_id = $1::uuid`, [GONE2.agent_id]);
    const retiredTaint = await klass("SMD-9219");
    assert(retiredTaint.class === "outside" && retiredTaint.records === 2 && retiredTaint.outside[0].writer === GONE2.name,
      `a writer whose every key is revoked still taints the text with what it found outside (${retiredTaint.class}, ${retiredTaint.records})`);
    // A key reclassified up leaves its earlier records at the kind they were written under, as 073 leaves its
    // thoughts' trust: an agent's record citing nothing stays outside once the key is made an operator, and an
    // unclassified key's record stays outside once the key is made an agent (review pass 2).
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[160] promoted', 'agent'), ('[160] late', NULL)`);
    for (const l of ["[160] promoted", "[160] late"]) await key(l);
    const PROMOTED = await as("[160] promoted"), LATE = await as("[160] late");
    await ticket("SMD-9221", "Recorded before its writer was promoted", "p");
    await record(PROMOTED, "SMD-9221", []);
    await ticket("SMD-9222", "Recorded before its writer was classified", "l");
    await record(LATE, "SMD-9222", [{ kind: "thought", ref: opThought }]);
    await db.query(`UPDATE ob1_agents SET kind = 'operator' WHERE canonical_agent_id = $1::uuid`, [PROMOTED.agent_id]);
    await db.query(`UPDATE ob1_agents SET kind = 'agent' WHERE canonical_agent_id = $1::uuid`, [LATE.agent_id]);
    const promoted = await klass("SMD-9221"), classified = await klass("SMD-9222");
    const promotedAgain = await record(PROMOTED, "SMD-9221", [], { note: "vouched as an operator" });
    assert(promoted.class === "outside" && promoted.outside[0].why === "an agent's text citing no source"
        && classified.class === "outside" && classified.outside[0].why === "written by a key of no kind"
        && promotedAgain.class!.class === "trusted" && promotedAgain.class!.by === "operator",
      `a key reclassified up leaves its earlier records at the kind they were written under; its record written after counts at the new kind (${promoted.class}, ${classified.class}, ${promotedAgain.class?.by})`);
    // A source given two ways is one: a ticket key's case, a sha's case, a pull request's bare #.
    await ticket("SMD-9223", "Sources spelt two ways", "s");
    const spelt = await record(BOT, "SMD-9223", [{ kind: "ticket", ref: "smd-9201" }, { kind: "ticket", ref: "SMD-9201" }, { kind: "commit", ref: "ABC1234" },
      { kind: "commit", ref: "abc1234" }, { kind: "pr", ref: "#12" }, { kind: "pr", ref: "12" }, { kind: "pr", ref: "Owner/Repo#7" }, { kind: "pr", ref: "owner/repo#7" }, { kind: "thought", ref: opThought.toUpperCase() }, { kind: "thought", ref: opThought }]);
    assert(S(spelt.record!.sources) === J([{ kind: "ticket", ref: "SMD-9201" }, { kind: "commit", ref: "abc1234" }, { kind: "pr", ref: "12" }, { kind: "pr", ref: "owner/repo#7" }, { kind: "thought", ref: opThought }])
        && S(spelt.class!.unchecked) === J([{ kind: "commit", ref: "abc1234" }, { kind: "pr", ref: "12" }, { kind: "pr", ref: "owner/repo#7" }]),
      `a source given two ways is kept once, spelt one way, and listed unchecked once (${S(spelt.record?.sources)})`);
    // A record of the copy's text says when it was copied and the Linear time it held; one of a named text, neither.
    const fromCopy = await record(BOT2, "SMD-9223", [{ kind: "thought", ref: opThought }]);
    const namedText = await record(BOT2, "SMD-9223", [{ kind: "thought", ref: opThought }], { t: hex("named"), d: hex("") });
    assert(typeof (fromCopy.text as J).copied_at === "string" && (fromCopy.text as J).linear_updated_at === "2026-12-19T10:00:00.000Z"
        && (namedText.text as J).copied_at === null && (namedText.text as J).linear_updated_at === null,
      `a record of the copy's text gives when it was copied and the Linear time it held; one of a named text gives neither (${J(fromCopy.text)})`);
    // A text named by its hashes on a session's first call: the record reads the copy on every path, since PL/pgSQL
    // types an unassigned record's field when it plans the reply's expression (review pass 3).
    await db.exec(`DISCARD PLANS`);
    const firstPinned = await record(BOT2, "SMD-9223", [{ kind: "thought", ref: opThought }], { t: hex("planned afresh"), d: hex("") });
    assert(firstPinned.outcome === "recorded" && (firstPinned.text as J).from === "writer",
      `a record of a text named by its hashes lands as a session's first call, its plans discarded (${firstPinned.outcome})`);
    // A decider reclassified up leaves the approvals it gave before held to provenance, as a writer's records are.
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[160] riser', 'agent')`);
    await key("[160] riser");
    const RISER = await as("[160] riser");
    await db.query(`SELECT declare_approval_decider('[160] riser')`);
    await ticket("SMD-9224", "Approved by a decider since promoted", "u");
    const riserRecord = await record(BOT, "SMD-9224", [{ kind: "thought", ref: opThought }]);
    const riserApproved = await approve(RISER, "SMD-9224");
    await db.query(`UPDATE ob1_agents SET kind = 'operator' WHERE canonical_agent_id = $1::uuid`, [RISER.agent_id]);
    await withdraw(BOT, riserRecord.record!.id);
    const riserRead = await approvalBy("SMD-9224", RISER);
    assert(riserApproved.outcome === "approved" && riserRead.live === false && J(riserRead.not_live) === J(["untrusted_text"]) && riserRead.text_class === "unknown",
      `a decider reclassified up leaves the approval it gave as an agent held to provenance: its text's record withdrawn, it is not live (${J(riserRead.not_live)})`);
    // An operator whose every key is revoked vouches no more.
    await ticket("SMD-9220", "Vouched by an operator since revoked", "q");
    const vouched3 = await record(OP3, "SMD-9220", []);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE canonical_agent_id = $1::uuid`, [OP3.agent_id]);
    const revokedVouch = await klass("SMD-9220");
    assert(vouched3.class!.by === "operator" && revokedVouch.class === "unknown",
      `an operator's vouch counts no more once its every key is revoked (${vouched3.class?.by}, ${revokedVouch.class})`);

    // The live rule: an agent's approval is not live once its text's record is withdrawn, and live again once it is recorded again.
    const liveBefore = await approvalBy("SMD-9201", BOT);
    const withdrawn = await withdraw(OP, r1b.record!.id);
    const liveAfter = await approvalBy("SMD-9201", BOT);
    const opApproval = await approvalBy("SMD-9202", OP);
    await record(BOT, "SMD-9201", [{ kind: "thought", ref: opThought }]);
    const liveAgain = await approvalBy("SMD-9201", BOT);
    assert(liveBefore.live === true && liveBefore.text_class === "trusted"
        && withdrawn.outcome === "withdrawn" && withdrawn.record!.withdrawn_by!.name === OP.name
        && liveAfter.live === false && J(liveAfter.not_live) === J(["untrusted_text"]) && liveAfter.text_class === "unknown"
        && opApproval.live === true && opApproval.not_live === null && opApproval.text_class === null
        && liveAgain.live === true && liveAgain.not_live === null,
      `an agent's approval is not live (untrusted_text) once its text's record is withdrawn and live again once recorded again; an operator's approval of unknown text is live, reading no class (${liveAfter.not_live}, ${opApproval.live}, ${liveAgain.live})`);

    // A text named by the writer: no copy needed, text_from writer; the class of that text, not the copy's.
    const written = { t: hex("A ticket just filed"), d: hex("") };
    const pinned = await record(BOT, "SMD-9290", [{ kind: "thought", ref: opThought }], { t: written.t.toUpperCase(), d: written.d });
    const noCopy = await record(BOT, "SMD-9291", [{ kind: "thought", ref: opThought }]);
    const pinnedRead = await read("SMD-9290", written.t, written.d), unpinnedRead = await read("SMD-9290");
    assert(pinned.outcome === "recorded" && pinned.record!.text_from === "writer" && pinned.record!.title_sha256 === written.t && pinned.class!.class === "trusted"
        && noCopy.code === "NO_BOARD_COPY" && noCopy.problem === "no_copy" && /name the text you wrote by its two hashes/.test(noCopy.message ?? "")
        && pinnedRead.class!.class === "trusted" && pinnedRead.text!.from === "pinned" && pinnedRead.records.length === 1 && pinnedRead.records[0].this_text === true
        && unpinnedRead.class === null && unpinnedRead.text === null && (unpinnedRead.copy as J).problem_code === "no_copy",
      `a text named by its two hashes is recorded before board-sync copies it; with neither and no copy refused; the read classes a pinned text, and with no pin and no copy none (${pinned.record?.text_from}, ${noCopy.code}, ${unpinnedRead.class})`);

    // The read: the ticket's records, open and closed, each saying whether it is of the text read.
    const r9201 = await read("SMD-9201");
    assert(r9201.class!.class === "trusted" && r9201.text!.from === "copy" && r9201.records.length === 3
        && r9201.records.filter((r) => r.closed_at === null).length === 1 && r9201.records.every((r) => r.this_text === true)
        && r9201.history_truncated === false && r9201.more === 0,
      `one ticket's read holds its open and closed records, each of the text read (${r9201.records.length}, ${r9201.records.map((r) => r.close_reason).join(",")})`);
    const otherText = await record(BOT2, "SMD-9201", [{ kind: "thought", ref: opThought }], { t: hex("an older title"), d: hex("") });
    const withOther = await read("SMD-9201");
    assert(withOther.records.length === 4 && withOther.records.find((r) => r.id === otherText.record!.id)!.this_text === false
        && withOther.records.filter((r) => r.this_text).length === 3,
      `a record of another text of the ticket reads this_text false (${withOther.records.map((r) => r.this_text).join(",")})`);
    // The read is bounded: the text's open records whole, and the newest 100 of the rest, the others counted.
    for (let i = 0; i < 102; i++) await record(BOT, "SMD-9217", [], { t: hex(`a text ${i}`), d: hex("") });
    const bounded = await read("SMD-9217"), boundedPinned = await read("SMD-9217", hex("a text 0"), hex(""));
    assert(bounded.class === null && bounded.records.length === 100 && bounded.history_truncated === true && bounded.more === 2
        && bounded.records.every((r) => r.this_text === false)
        && bounded.records[0].title_sha256 === hex("a text 2")
        && boundedPinned.records.length === 101 && boundedPinned.records[0].title_sha256 === hex("a text 0") && boundedPinned.records[0].this_text === true && boundedPinned.more === 1,
      `a ticket's read holds the text's open records whole and the newest 100 of the rest, counting those left out (${bounded.records.length}, ${bounded.more}; ${boundedPinned.records.length}, ${boundedPinned.more})`);

    // Refusals, recording and withdrawing: no agent id, a scope other than write (read, capture).
    const unattributed = await record({ name: "[160] unregistered", scope: "write" }, "SMD-9201", []);
    const readOnly = await record({ ...BOT, scope: "read" }, "SMD-9201", []);
    const capture = await record({ ...OP, scope: "capture" }, "SMD-9201", []);
    const wUnattributed = await withdraw({ name: "[160] unregistered", scope: "write" }, r1.record!.id);
    const wReadOnly = await withdraw({ ...OP, scope: "read" }, r1.record!.id);
    assert(unattributed.code === "PROVENANCE_UNATTRIBUTED" && readOnly.code === "READ_ONLY_KEY" && capture.code === "READ_ONLY_KEY"
        && wUnattributed.code === "PROVENANCE_UNATTRIBUTED" && wReadOnly.code === "READ_ONLY_KEY",
      `a key with no agent id and one not stating write are refused, recording and withdrawing (${unattributed.code}, ${readOnly.code}, ${capture.code}, ${wUnattributed.code}, ${wReadOnly.code})`);

    // A withdrawal: another agent's record not withdrawn; nothing to withdraw once closed.
    const open9204 = (await read("SMD-9204")).records.find((r) => r.closed_at === null && r.writer.name === BOT.name)!;
    const notMine = await withdraw(BOT2, open9204.id);
    const mine = await withdraw(BOT, open9204.id);
    const twice = await withdraw(OP, open9204.id);
    assert(notMine.outcome === "nothing_to_withdraw" && /written by the key \[160\] bot2/.test(notMine.message ?? "")
        && mine.outcome === "withdrawn" && mine.record!.close_reason === "withdrawn" && mine.record!.withdrawn_by!.name === BOT.name
        && twice.outcome === "nothing_to_withdraw",
      `an agent withdraws its own record and not another's; a closed record has nothing to withdraw (${notMine.outcome}, ${mine.outcome}, ${twice.outcome})`);

    // The raises: malformed sources, one hash alone, a malformed hash, a long note, no envelope, a null id, REPEATABLE READ.
    const bad = async (sources: string, extra = "") => raised(`SELECT record_ticket_text('SMD-9201', $1::jsonb${extra}, p_actor => $2::jsonb)`, [sources, J(BOT)]);
    const notArray = await bad(`{"kind": "thought"}`);
    const tooMany = await bad(J(Array.from({ length: 51 }, (_, i) => ({ kind: "pr", ref: String(i + 1) }))));
    const badKind = await bad(J([{ kind: "Pull Request", ref: "1" }]));
    const noRef = await bad(J([{ kind: "pr", ref: " \t" }]));
    const noKind = await bad(J([{ ref: "1" }]));
    const oneHash = await raised(`SELECT record_ticket_text('SMD-9201', p_title_sha256 => $1, p_actor => $2::jsonb)`, [written.t, J(BOT)]);
    const badHash = await raised(`SELECT record_ticket_text('SMD-9201', p_title_sha256 => 'abc', p_description_sha256 => 'def', p_actor => $1::jsonb)`, [J(BOT)]);
    const longNote = await raised(`SELECT record_ticket_text('SMD-9201', p_note => $1, p_actor => $2::jsonb)`, ["n".repeat(501), J(BOT)]);
    const noActor = await raised(`SELECT record_ticket_text('SMD-9201')`);
    const nullId = await raised(`SELECT withdraw_ticket_text(NULL, $1::jsonb)`, [J(OP)]);
    let repeatable = "no raise";
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
        await tx.query(`SELECT record_ticket_text('SMD-9201', p_actor => $1::jsonb)`, [J(BOT)]);
      });
    } catch (e) { repeatable = (e as Error).message; }
    assert(/sources must be a JSON array of \{kind, ref\}, not a object/.test(notArray) && /at most 50 sources; these are 51/.test(tooMany)
        && /a source's kind is a word of at most 30 letters and underscores/.test(badKind) && /a source of kind pr names no ref/.test(noRef)
        && /each source is an object with a string kind and a string ref/.test(noKind)
        && /record_ticket_text: name a text by both its hashes or neither/.test(oneHash) && /record_ticket_text: a hash is sha256 as 64 hexadecimal digits/.test(badHash)
        && /a note is at most 500 characters; this one has 501/.test(longNote) && /record_ticket_text needs a writer: no actor envelope names one/.test(noActor)
        && /withdraw_ticket_text: name the record by its id/.test(nullId)
        && /record_ticket_text must run under READ COMMITTED; this transaction is REPEATABLE READ/.test(repeatable),
      `malformed sources, one hash alone, a malformed hash, a long note, no envelope, a null id and REPEATABLE READ each raise (${[notArray, tooMany, badKind, noRef, noKind, oneHash, badHash, longNote, noActor, nullId, repeatable].map((m) => m.slice(0, 30)).join(" | ")})`);

    // Append-only: another column changed, a delete and a truncate refused; a closed window not closed again.
    const anyRow = (await read("SMD-9201")).records[0].id;
    const editNote = await raised(`UPDATE ticket_text_provenance SET note = 'edited' WHERE id = $1::uuid`, [anyRow]);
    const reclose = await raised(`UPDATE ticket_text_provenance SET closed_at = now(), close_reason = 'withdrawn', withdrawn_by_name = 'x' WHERE id = $1::uuid`, [r1.record!.id]);
    const openRow = (await read("SMD-9201")).records.find((r) => r.closed_at === null)!.id;
    const closeAndEdit = await raised(`UPDATE ticket_text_provenance SET closed_at = now(), close_reason = 'withdrawn', withdrawn_by_name = 'x', note = 'edited' WHERE id = $1::uuid`, [openRow]);
    const del = await raised(`DELETE FROM ticket_text_provenance WHERE id = $1::uuid`, [anyRow]);
    const trunc = await raised(`TRUNCATE ticket_text_provenance`);
    assert(/a row changes only to close its window, once/.test(editNote) && /a row changes only to close its window, once/.test(reclose)
        && /a row changes only to close its window, once/.test(closeAndEdit)
        && /DELETE refused/.test(del) && /TRUNCATE refused/.test(trunc),
      `a column changed, a closed window closed again, an open one closed with another column changed, a delete and a truncate are refused (${editNote.slice(0, 50)} | ${del.slice(0, 50)} | ${trunc.slice(0, 50)})`);

    // A re-apply keeps every row.
    const snapshot = async () => J((await db.query(`SELECT * FROM ticket_text_provenance ORDER BY seq`)).rows);
    const snap = await snapshot();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await snapshot()) === snap && (await klass("SMD-9201")).class === "trusted",
      `a re-apply keeps every record as it was (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

console.log("\n[161] Migration 177: what correcting a thought touches (SMD-3897) — thought_impact_walk walks down every recorded dependency of a thought with a walk-global seen set (sentinel ob1:impact-walk-bounded): a support record's entry, a citation and derived_from followed, a thought with a record read through it alone; the open items raised from every thought listed, any status; the root's judged relations and thread edges, either side, listed once and never followed; each lineage row once, a legacy one said; an exact entry's version replaced, current or earlier; a mention not reported; thought_impact orders the rows action-first (live items, settled items, thoughts, relations, artifacts), pages them by a cursor that repeats nothing, says a cut by the depth bound (the deepest thoughts' items still listed) and by the work bound, reads a cycle once, names what a role cannot read, answers NULL, forgotten and BAD_CURSOR as values, the same twice; each comment; a re-apply a no-op");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_thought_impact.sql")) ?? "no NNN_thought_impact.sql";
  type Entry = { class: string; depth: number; id: string; rests_on: string; via: string; relation: string | null; set: number | null; exact: boolean;
                 fingerprint: string | null; version: string | null; record_id: string | null; legacy: boolean | null; produced_by: string | null; key: string };
  type Report = { thought_id: string; fingerprint: string; replaced: string | null; max_depth: number; work_cap: number; complete: boolean; cut: string;
                  reached_depth: number; visited: number; rows: number; counts: Record<string, number>; unread: string[]; entries: Entry[]; next: string | null };
  const WALK = "thought_impact_walk(uuid, text, integer, integer)", REPORT = "thought_impact(uuid, text, integer, integer, text, integer)";
  const thought = async (content: string, extra: Record<string, unknown> = {}) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, NULL::vector) AS r`, [`[161] ${content}`, JSON.stringify({ metadata: { source: "test" }, ...extra })])).rows[0].r.id;
  const fp = async (id: string) => (await db.query<{ f: string }>(`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].f;
  const support = async (id: string, entries: { source_id: string; relation: string; set: number | null }[]) => {
    const r = (await db.query<{ r: { ok: boolean; error?: string } }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [id, JSON.stringify({ entries, coverage: "complete" })])).rows[0].r;
    if (!r.ok) throw new Error(`record_support(${id}) answered ${JSON.stringify(r)}`);
  };
  const impact = async (id: string, o: { fp?: string | null; depth?: number | null; cap?: number | null; after?: string | null; limit?: number | null } = {}) =>
    (await db.query<{ r: Report | null }>(`SELECT thought_impact($1::uuid, $2, $3, $4, $5, $6) AS r`, [id, o.fp ?? null, o.depth ?? null, o.cap ?? null, o.after ?? null, o.limit ?? null])).rows[0].r;
  const report = async (id: string, o: Parameters<typeof impact>[1] = {}) => { const r = await impact(id, o); if (!r || !("entries" in r)) throw new Error(`thought_impact(${id}) answered ${JSON.stringify(r)}`); return r; };
  const line = (e: Entry) => `${e.class}:${e.depth}:${e.via}`;
  const J = (x: unknown) => JSON.stringify(x);
  // A judged relation (or, given its judge and key, a thread edge) from one thought to another: the facet's id.
  const relate = async (from: string, target: string, relation: string, judged: Record<string, unknown> = { judge_key: "[161]" }) =>
    (await one<{ id: string }>(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'relation', $2::jsonb) RETURNING id::text`, [from, J({ relation, target, ...judged })])).id;
  const closeFacet = (id: string) => db.query(`UPDATE thought_facets SET valid_until = now() WHERE id = $1::uuid`, [id]);
  // A lineage row, each input at its fingerprint now.
  const derive = async (kind: string, artifact: string, inputs: string[], pass: string, recipe: Record<string, unknown> = { deterministic: false }) => {
    const fps: string[] = [];
    for (const input of inputs) fps.push(await fp(input));
    await one(`SELECT ob1_record_derivation($1, $2::uuid, $3::uuid[], $4::text[], $5, $6::jsonb) AS r`, [kind, artifact, inputs, fps, pass, J(recipe)]);
  };
  // A statement run as another role, in a transaction of its own: its rows; and its answer, or what it raised.
  const asRole = async <T extends Record<string, unknown>>(role: string, sql: string, params: unknown[] = []) => {
    let rows: T[] = [];
    await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${role}`); rows = (await tx.query<T>(sql, params)).rows; });
    return rows;
  };
  const answerAs = async (role: string, sql: string, params: unknown[] = []): Promise<unknown> => {
    try { return (await asRole<{ r: unknown }>(role, sql, params))[0].r; } catch (e) { return `raised: ${(e as Error).message.split("\n")[0]}`; }
  };
  try {
    await restoreShipped("thought_impact_walk", "thought_impact");
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[161] op', 'operator')`);
    const OP = { name: "[161] op", agent_id: (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[161] op'`)).id, scope: "write" };

    // The shape: two functions, STABLE, commented naming the file, the walk carrying its sentinel.
    const shape = await q<{ n: string; v: string; c: string | null }>(
      `SELECT p.oid::regprocedure::text AS n, p.provolatile::text AS v, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.proname IN ('thought_impact_walk', 'thought_impact') ORDER BY 1`);
    const jitOff = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('thought_impact_walk', 'thought_impact') AND proconfig @> ARRAY['jit=off']`))[0].n;
    assert(shape.length === 2 && shape.every((r) => r.v === "s" && /Migration 177 \/ SMD-3897\.$/.test(r.c ?? "")) && (await src(WALK)).includes("ob1:impact-walk-bounded") && jitOff === 2,
      `two functions, each STABLE, run with jit off and commented naming migration 177, the walk carrying ob1:impact-walk-bounded (${shape.map((r) => `${r.n} ${r.v}`).join("; ")})`);

    // The fixture: a root R; a summary S resting on R and on Q through a support record (which also carries a
    // derived_from naming R: the record replaces it); a note C citing R; a digest D derived from R, and D2 derived
    // from D; open items raised from R, live and settled, and an open one from D; a chunk set of R's and a legacy
    // metadata row; a judged relation from N to R and one from R to an older O; a note M naming R's id in its text alone.
    const R = await thought("the root claim"), Q = await thought("a second source");
    const S = await thought("a summary of the root and the second source", { derived_from: [R] });
    await support(S, [{ source_id: R, relation: "summarises", set: 1 }, { source_id: Q, relation: "summarises", set: 1 }]);
    const C = await thought("a note citing the root");
    await one(`SELECT record_citation($1::uuid, $2::uuid, 'the root says so', 'stated') AS r`, [C, R]);
    const D = await thought("a digest of the root", { derived_from: [R] });
    const D2 = await thought("a digest of the digest", { derived_from: [D] });
    const M = await thought(`a note that names ${R} and nothing more`);
    const N = await thought("a newer note on the root's subject"), O = await thought("an older note the root follows");
    for (const [on, target, word] of [[N, R, "related"], [R, O, "evolves"]] as const)
      await relate(on, target, word);
    const fR = await fp(R);
    // What the root's own side holds and is no context: a closed related facet naming O2 and a distinct verdict on O3.
    const O2 = await thought("a note the root was once judged related to"), O3 = await thought("a note the root was judged apart from");
    await closeFacet(await relate(R, O2, "related"));
    await relate(R, O3, "distinct");
    // A relation's lineage row, as record_thought_relation writes one (its inputs the older and the newer): the
    // relation is listed, the row never as an artifact. And a proposal fed by Q and R, the root its second input.
    const nRel = (await one<{ id: string }>(`SELECT id::text FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'relation'`, [N])).id;
    await derive("relation", nRel, [R, N], "[161] judge");
    const qrow = "00000000-0000-4000-8000-0000000e0161";
    await derive("proposal", qrow, [Q, R], "[161] consolidate");
    await derive("chunks", R, [R], "[161] capture", { deterministic: true, count: 1 });
    await derive("metadata", R, [R], "[161] metadata", { deterministic: true, legacy: true });
    const item = async (text: string, origin: string, proposed = false) => String((((await one<{ r: Record<string, unknown> }>(`SELECT open_item($1, NULL, NULL, $2::uuid, NULL, $4::boolean, $3::jsonb) AS r`, [`[161] ${text}`, origin, J(OP), proposed])).r).item as Record<string, unknown>).id);
    const itemR = await item("check the root again", R), itemDone = await item("the root's settled task", R), itemD = await item("the digest's follow-up", D);
    const itemDropped = await item("the root's dropped task", R);
    const itemProposed = await item("a task the root suggests", R, true);
    await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [itemDone, J(OP)]);
    await db.query(`SELECT set_item_status($1, 'dropped', NULL, $2::jsonb)`, [itemDropped, J(OP)]);
    // What no longer stands names R and is not reported: X's first record (replaced by one naming Q alone), a closed
    // citation of C2's, a closed relation of N2's, and N3's distinct verdict (a pair judged unrelated, 102).
    const X = await thought("a thought that once rested on the root"), C2 = await thought("a note whose citation of the root was withdrawn");
    await support(X, [{ source_id: R, relation: "supports", set: 1 }]);
    await support(X, [{ source_id: Q, relation: "supports", set: 1 }]);
    await closeFacet((await one<{ r: { id: string } }>(`SELECT record_citation($1::uuid, $2::uuid, 'once said', 'stated') AS r`, [C2, R])).r.id);
    const N2 = await thought("a note once judged related to the root"), N3 = await thought("a note judged apart from the root");
    await closeFacet(await relate(N2, R, "related"));
    await relate(N3, R, "distinct");
    // A lineage row whose artifact is another thought, L: a thought row, exact, followed.
    const L = await thought("a thought a pass derived from the root");
    await derive("section", L, [R], "[161] writer");
    // A lineage row fed by C and D, both at depth 1: listed once, at depth 2, on the lower of the two.
    const twin = "00000000-0000-4000-8000-0000000b0161";
    await derive("proposal", twin, [C, D], "[161] consolidate");
    // A lineage row fed by R and by D, which the walk reaches at two levels: listed once, on R.
    const pair = "00000000-0000-4000-8000-0000000a0161";
    await derive("proposal", pair, [R, D], "[161] consolidate");

    const all = await report(R);
    const ids = (cls: string) => all.entries.filter((e) => e.class === cls).map((e) => `${e.id}:${e.via}`);
    const classes = all.entries.map((e) => e.class);
    const firstOf = (c: string) => classes.indexOf(c), lastOf = (c: string) => classes.lastIndexOf(c);
    const byKey = [...all.entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((e) => e.key);
    assert(all.complete === true && all.cut === "none" && all.unread.length === 0 && all.next === null && all.rows === all.entries.length && all.reached_depth === 2 && all.visited === 6
        && all.fingerprint === fR && all.thought_id === R,
      `the walk from the root is complete, uncut, nothing unread, one page, two levels deep, six thoughts visited with the root (${J({ complete: all.complete, cut: all.cut, unread: all.unread, rows: all.rows, reached: all.reached_depth, visited: all.visited })})`);
    const byId = (a: string, b: string) => (a < b ? -1 : 1);
    const expectItems = [...[`${itemR}:open:1`, `${itemProposed}:proposed:1`].sort(byId), `${itemD}:open:2`, ...[`${itemDone}:done:1`, `${itemDropped}:dropped:1`].sort(byId)];
    assert(J(all.entries.filter((e) => e.class === "item").map((e) => `${e.id}:${e.relation}:${e.depth}`)) === J(expectItems),
      `the items come first, live (open and proposed) before settled (done and dropped), each by depth then id: the root's two live items, the digest's at its depth plus one, then the root's settled two (${J(ids("item"))})`);
    const thoughts = all.entries.filter((e) => e.class === "thought");
    const expectThoughts = [[C, "citation", 1], [D, "derived_from", 1], [S, "support", 1], [L, "section", 1], [D2, "derived_from", 2]] as const;
    assert(J(thoughts.map((e) => `${e.id}:${e.via}:${e.depth}`).sort()) === J(expectThoughts.map(([id, via, d]) => `${id}:${via}:${d}`).sort())
        && thoughts.every((e) => e.rests_on === (e.id === D2 ? D : R)) && !all.entries.some((e) => e.id === M) && !all.entries.some((e) => e.id === Q)
        && thoughts.filter((e) => e.depth === 1).map((e) => e.id).join() === [C, D, S, L].sort().join() && ![X, C2].some((id) => all.entries.some((e) => e.id === id)),
      `the thoughts: C by its citation, D by derived_from, S by its support record alone (not again by its derived_from) and L by a lineage row whose artifact it is, at depth 1 in id order; D2 through D at depth 2; M, which names the root only in its text, Q, a fellow source, X, whose record naming the root was replaced, and C2, whose citation was closed, not reported (${J(thoughts.map(line))})`);
    const sE = thoughts.find((e) => e.id === S)!, cE = thoughts.find((e) => e.id === C)!, dE = thoughts.find((e) => e.id === D)!, lE = thoughts.find((e) => e.id === L)!;
    assert(sE.exact === true && sE.relation === "summarises" && sE.set === 1 && sE.fingerprint === fR && sE.version === "current" && cE.exact === false && cE.relation === "stated"
        && cE.version === null && dE.exact === false && dE.fingerprint === null && dE.version === null
        && lE.exact === true && lE.fingerprint === fR && lE.version === "current" && lE.produced_by === "[161] writer" && !!lE.record_id,
      `S's entry is exact, summarises in set 1, at the root's fingerprint, current; L's lineage row exact and current, its pass and row named; C's citation and D's derived_from are loose, with no version (${J([sE, cE, dE].map((e) => [e.via, e.exact, e.relation, e.set, e.version]))})`);
    const rels = all.entries.filter((e) => e.class === "relation");
    assert(J(rels.map((e) => `${e.id}:${e.via}:${e.relation}:${e.depth}`).sort()) === J([`${N}:related:newer:1`, `${O}:evolves:older:1`].sort()) && !all.entries.some((e) => e.class === "thought" && (e.id === N || e.id === O)) && ![N2, N3].some((id) => all.entries.some((e) => e.id === id)),
      `the root's two relations are listed at depth 1, N newer and related, O older and evolved from, and neither is walked; N2's closed relation and N3's distinct verdict are not listed (${J(rels.map(line))})`);
    const arts = all.entries.filter((e) => e.class === "artifact");
    const chunks = arts.find((e) => e.via === "chunks" && e.id === R), meta = arts.find((e) => e.via === "metadata" && e.id === R && e.produced_by === "[161] metadata");
    assert(!!chunks && chunks.exact && chunks.version === "current" && chunks.legacy === false && chunks.produced_by === "[161] capture" && !!meta && meta.legacy === true
        && all.counts.legacy === arts.filter((e) => e.legacy).length && all.counts.legacy >= 1 && new Set(arts.map((e) => e.record_id)).size === arts.length
        && J(arts.filter((e) => e.id === pair).map((e) => `${e.via}:${e.rests_on}:${e.depth}`)) === J([`proposal:${R}:1`])
        && J(arts.filter((e) => e.id === twin).map((e) => `${e.via}:${e.rests_on}:${e.depth}`)) === J([`proposal:${[C, D].sort()[0]}:2`])
        && !arts.some((e) => e.id === L),
      `the root's chunk set is listed exact and current, the backfilled metadata row legacy and counted apart, each lineage row once: the proposal fed by R and D on R alone, at depth 1, and the one fed by C and D, both at depth 1, on the lower of the two at depth 2; L's row, whose artifact is a thought, a thought row and not an artifact (${J(arts.map((e) => `${e.via}:${e.produced_by}:${e.legacy}`))})`);
    assert(lastOf("item") < firstOf("thought") && lastOf("thought") < firstOf("relation") && lastOf("relation") < firstOf("artifact") && J(all.entries.map((e) => e.key)) === J(byKey)
        && J(Object.entries(all.counts).sort()) === J(Object.entries({ items: 5, live_items: 3, thoughts: 5, relations: 2, artifacts: arts.length, legacy: all.counts.legacy }).sort()),
      `ordered action-first, items, thoughts, relations, artifacts, by key, and counted by class (${J(all.counts)})`);
    // What each row names: S's record, C's citation, each item, each relation's facet and the root it rests on; the
    // proposal fed by Q and R on R at R's fingerprint; no relation's lineage row and nothing the root's own side holds
    // closed or judged apart.
    const facetOf = async (thought: string, kind: string) => (await q<{ id: string }>(`SELECT id::text FROM thought_facets WHERE thought_id = $1::uuid AND kind = $2 AND valid_until IS NULL ORDER BY id`, [thought, kind])).map((r) => r.id);
    const rEO = (await q<{ id: string }>(`SELECT id::text FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'relation' AND payload->>'target' = $2`, [R, O])).map((r) => r.id);
    const qE = arts.find((e) => e.id === qrow);
    assert(sE.record_id === (await facetOf(S, "support"))[0] && cE.record_id === (await facetOf(C, "citation"))[0]
        && all.entries.filter((e) => e.class === "item").every((e) => e.record_id === e.id && e.rests_on === (e.id === itemD ? D : R))
        && J(rels.map((e) => e.record_id).sort()) === J([nRel, ...rEO].sort()) && rels.every((e) => e.rests_on === R)
        && qE?.rests_on === R && qE?.fingerprint === fR && qE?.version === "current"
        && !arts.some((e) => e.via === "relation") && ![O2, O3].some((id) => all.entries.some((e) => e.id === id)),
      `each row names its record (S's record, C's citation, each item, each relation's facet) and what it rests on; the proposal fed by Q and R is listed on R at R's fingerprint, not Q's; a relation's lineage row is no artifact; the root's closed relation and its distinct verdict are not listed (${J({ q: qE?.fingerprint === fR, relRows: arts.filter((e) => e.via === "relation").length })})`);

    // A version asked about: the root's own fingerprint passed as the one replaced reads replaced; once the root is
    // edited, an entry still at the old fingerprint reads earlier, and replaced again when the old one is asked about.
    const asked = await report(R, { fp: fR });
    await db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [R, "[161] the root claim, corrected"]);
    const [moved, movedAsked] = [await report(R), await report(R, { fp: fR })];
    const v = (r: Report, id: string, via: string) => r.entries.find((e) => e.id === id && e.via === via)?.version;
    assert(asked.replaced === fR && v(asked, S, "support") === "replaced" && v(asked, R, "chunks") === "replaced" && moved.fingerprint !== fR && v(moved, S, "support") === "earlier"
        && v(moved, R, "chunks") === "earlier" && v(movedAsked, S, "support") === "replaced" && v(moved, D2, "derived_from") === null,
      `the version: replaced at the fingerprint asked about, earlier once the root moved, replaced again when the old one is asked, none on a loose entry (${J([v(asked, S, "support"), v(moved, S, "support"), v(movedAsked, S, "support")])})`);

    // The same rows give the same report.
    assert(J(await report(R)) === J(moved), "two reports on the same rows are identical");

    // Paging: two entries a page, followed to the end, is the one page's entries in order, none repeated.
    const pages: Entry[] = [];
    let after: string | null = null, turns = 0;
    do { const p = await report(R, { limit: 2, after }); pages.push(...p.entries); after = p.next; turns++; } while (after !== null && turns < 50);
    const firstPage = await report(R, { limit: 2 });
    const misshapen = await impact(R, { after: `9${moved.entries[0].key.slice(1)}` });
    assert(J(pages.map((e) => e.key)) === J(moved.entries.map((e) => e.key)) && new Set(pages.map((e) => e.key)).size === pages.length && turns === Math.ceil(moved.entries.length / 2)
        && firstPage.rows === moved.rows && J(firstPage.counts) === J(moved.counts) && J(misshapen) === J({ ok: false, error: "BAD_CURSOR" }),
      `paged two at a time, the ${turns} pages give the whole report's ${moved.entries.length} entries in its order, none twice, the last page's next null; a page's rows and counts are the whole walk's; a key whose class field is out of range is BAD_CURSOR`);

    // The depth bound: one level lists D and not D2, says the cut, and still lists the item raised from D.
    const shallow = await report(R, { depth: 1 });
    assert(shallow.cut === "depth" && shallow.complete === false && shallow.max_depth === 1 && shallow.reached_depth === 1 && shallow.entries.some((e) => e.id === D) && !shallow.entries.some((e) => e.id === D2)
        && shallow.entries.some((e) => e.id === itemD && e.depth === 2),
      `at depth 1 the walk lists D, not D2, says it was cut by the depth bound, and still lists the item raised from D (${J({ cut: shallow.cut, reached: shallow.reached_depth })})`);
    // A work cut outranks a depth cut: at depth 1 with room for level 1 and one row more, the probe past the bound
    // finds D2 (a depth cut) and the deepest thoughts' item and proposal row overflow the room: work.
    const both = await report(R, { depth: 1, cap: shallow.entries.filter((e) => e.depth === 1).length + 1 });
    assert(both.cut === "work" && both.complete === false && both.rows === shallow.entries.filter((e) => e.depth === 1).length + 1,
      `cut by both bounds at once, the report says work, which outranks depth (${both.cut})`);
    // A thought with nothing resting on it is complete at depth 1: its walk ends at level 1, before any probe past the
    // bound (the A-B cycle at depth 1, below, is the walk that probes past the bound and finds nothing new).
    const leaf = await report(D2, { depth: 1 });
    assert(leaf.cut === "none" && leaf.complete === true, `a thought with no dependent is complete at depth 1 (${leaf.cut})`);

    // The work bound: three rows, the cut said; the rows emitted are the first three of the level's fixed order.
    const capped = await report(R, { cap: 3 });
    const walkRows = await q<{ c: string; id: string }>(`SELECT dependent_class AS c, dependent_id::text AS id FROM thought_impact_walk($1::uuid, NULL, 5, 3)`, [R]);
    assert(capped.cut === "work" && capped.complete === false && capped.rows === 3 && capped.work_cap === 3 && walkRows.length === 4 && walkRows.slice(0, 3).every((r) => r.c === "thought") && walkRows[3].c === "walk"
        && capped.reached_depth === 1 && capped.visited === 1,
      `at a work bound of three rows the walk emits three, thoughts first, then its walk row, and the report says it was cut by the work bound at depth 1, the root alone walked to a level's end (${J(walkRows.map((r) => r.c))})`);
    // The bound's edges: exactly the rows is complete, one fewer is cut; a bound that level 1 fills exactly cuts at
    // level 2 with nothing of it emitted, having reached depth 1.
    const level1 = moved.entries.filter((e) => e.depth === 1).length;
    const [exact, short, filled] = [await report(R, { cap: moved.rows }), await report(R, { cap: moved.rows - 1 }), await report(R, { cap: level1 })];
    assert(exact.complete === true && exact.cut === "none" && exact.rows === moved.rows && short.cut === "work" && short.rows === moved.rows - 1
        && filled.cut === "work" && filled.rows === level1 && filled.entries.every((e) => e.depth === 1) && filled.reached_depth === 1 && filled.visited === 1 + moved.entries.filter((e) => e.class === "thought" && e.depth === 1).length,
      `a work bound of exactly the ${moved.rows} rows is complete, one fewer is cut; one that level 1's ${level1} rows fill is cut at level 2, depth 1 reached and its thoughts walked (${J([exact.cut, short.cut, filled.cut, filled.reached_depth, filled.visited])})`);

    // One kind alone one row past the room: each probe keeps a row more than the room, so the cut is seen. P has two
    // derived_from children and nothing else, P2 two open items and nothing else; at a bound of one row each is cut,
    // and at two complete.
    const P = await thought("a parent of two digests");
    await thought("the first digest of the parent", { derived_from: [P] });
    await thought("the second digest of the parent", { derived_from: [P] });
    const P2 = await thought("a thought that raised two tasks");
    await item("the first task", P2);
    await item("the second task", P2);
    const [p1, p2, q1, q2] = [await report(P, { cap: 1 }), await report(P, { cap: 2 }), await report(P2, { cap: 1 }), await report(P2, { cap: 2 })];
    assert(p1.cut === "work" && p1.rows === 1 && p2.cut === "none" && p2.rows === 2 && q1.cut === "work" && q1.rows === 1 && q2.cut === "none" && q2.rows === 2,
      `a level whose one kind is one row past the room is cut, the thoughts' probe and the items' alike, and complete with room for both (${J([p1.cut, p2.cut, q1.cut, q2.cut])})`);

    // Every bound cuts the walk at the same rows as the walk without one: on a second root whose every probe finds two
    // rows or more (two derived_from children, a record naming the root in two sets, two lineage rows whose artifacts
    // are thoughts, two relations, three items, three lineage rows of its own, and a child with a child and an item),
    // each work bound from one row to all of them emits exactly the unbounded walk's first rows, and paging the
    // report one entry at a time gives its one page, every key distinct.
    const R2 = await thought("a second root");
    const E1 = await thought("the second root's first digest", { derived_from: [R2] });
    await thought("the second root's second digest", { derived_from: [R2] });
    await thought("a digest of the first digest", { derived_from: [E1] });
    await item("the first digest's task", E1);
    const F2 = await thought("a thought resting on the second root twice over");
    await support(F2, [{ source_id: R2, relation: "supports", set: 1 }, { source_id: R2, relation: "assumes", set: 2 }]);
    for (const n of ["first", "second"]) {
      const g = await thought(`the second root's ${n} written section`);
      await derive("section", g, [R2], `[161] writer ${n}`);
    }
    for (const word of ["related", "evolves"]) {
      const h = await thought(`a note ${word} to the second root`);
      await relate(h, R2, word);
    }
    for (const t of ["one", "two", "three"]) await item(`the second root's task ${t}`, R2);
    for (const kind of ["chunks", "entities", "metadata"])
      await derive(kind, R2, [R2], "[161] pass", { deterministic: true });
    const walkOf = async (cap: number) => (await q<{ c: string; d: number; id: string | null; par: string | null; via: string; rec: string | null; set: number | null }>(
      `SELECT dependent_class AS c, depth AS d, dependent_id::text AS id, rests_on::text AS par, via, record_id::text AS rec, set_no AS set FROM thought_impact_walk($1::uuid, NULL, 5, $2)`, [R2, cap]));
    const full = await walkOf(10000);
    const fullRows = full.filter((r) => r.c !== "walk").map((r) => J(r));
    const misses: string[] = [];
    for (let cap = 1; cap <= fullRows.length; cap++) {
      const w = await walkOf(cap);
      const rows = w.filter((r) => r.c !== "walk").map((r) => J(r)), cut = w[w.length - 1].via;
      if (J(rows) !== J(fullRows.slice(0, cap)) || cut !== (cap < fullRows.length ? "work" : "none")) misses.push(`${cap}:${cut}`);
    }
    const one2 = await report(R2);
    const paged: Entry[] = [];
    let after2: string | null = null, turns2 = 0;
    do { const p = await report(R2, { limit: 1, after: after2 }); paged.push(...p.entries); after2 = p.next; turns2++; } while (after2 !== null && turns2 < 100);
    assert(misses.length === 0 && fullRows.length >= 16 && one2.complete && J(paged.map((e) => e.key)) === J(one2.entries.map((e) => e.key)) && new Set(one2.entries.map((e) => e.key)).size === one2.entries.length
        && one2.entries.filter((e) => e.class === "thought" && e.via === "support").map((e) => e.set).sort().join() === "1,2",
      `each work bound from 1 to ${fullRows.length} emits the unbounded walk's first rows and says the cut, and paged one at a time the ${one2.entries.length} entries are the one page's, every key distinct, the record's two sets two entries (${misses.slice(0, 5).join(" ")})`);

    // A probe is cut short only when it alone holds two rows or more past the room the level began with, so each
    // probe gets a root of its own with four rows of its kind or more and nothing else: at every bound the walk emits
    // the unbounded walk's first rows, so a probe that kept the wrong rows would show.
    const prefixMisses = async (root: string) => {
      const run = async (cap: number) => (await q<{ c: string; id: string | null; par: string | null; via: string; rec: string | null; set: number | null }>(
        `SELECT dependent_class AS c, dependent_id::text AS id, rests_on::text AS par, via, record_id::text AS rec, set_no AS set FROM thought_impact_walk($1::uuid, NULL, 5, $2)`, [root, cap]));
      const whole = (await run(10000)).filter((r) => r.c !== "walk").map((r) => J(r));
      const out: string[] = [];
      for (let cap = 1; cap <= whole.length; cap++) {
        const rows = (await run(cap)).filter((r) => r.c !== "walk").map((r) => J(r));
        if (J(rows) !== J(whole.slice(0, cap))) out.push(String(cap));
      }
      return { rows: whole.length, misses: out };
    };
    const kindRoots: Record<string, string> = {};
    const four = [1, 2, 3, 4];
    kindRoots.derived_from = await thought("a root of four digests");
    for (const n of four) await thought(`digest ${n} of four`, { derived_from: [kindRoots.derived_from] });
    kindRoots.support = await thought("a root four records rest on");
    for (const n of four) await support(await thought(`record ${n} of four`), [{ source_id: kindRoots.support, relation: "supports", set: 1 }]);
    kindRoots.sets = await thought("a root one record names in four sets");
    await support(await thought("a record naming its source in four sets"), four.map((n) => ({ source_id: kindRoots.sets, relation: "supports", set: n })));
    kindRoots.citation = await thought("a root four notes cite");
    for (const n of four) await one(`SELECT record_citation($1::uuid, $2::uuid, 'cited', 'stated') AS r`, [await thought(`citing note ${n} of four`), kindRoots.citation]);
    kindRoots.lineage = await thought("a root four written thoughts come from");
    const written: string[] = [];
    for (const n of four) {
      written.push(await thought(`written thought ${n} of four`));
      await derive("section", written[n - 1], [kindRoots.lineage], `[161] writer ${n}`);
    }
    // Rows that tie on the artifact and the input: one of another kind, and three of one kind by three passes. A
    // probe keeps one row past the room, so a wrong order shows only once a tie holds three rows: reversed, a pair
    // moves each row one place, still kept.
    for (const [kind, pass] of [["part", "[161] parts"], ["section", "[161] writer again"], ["section", "[161] writer third"]])
      await derive(kind, written[0], [kindRoots.lineage], pass);
    kindRoots.item = await thought("a root that raised four tasks");
    for (const n of four) await item(`task ${n} of four`, kindRoots.item);
    kindRoots.relation = await thought("a root four notes relate to");
    const relNotes: string[] = [];
    for (const n of four) {
      relNotes.push(await thought(`related note ${n} of four`));
      await relate(relNotes[n - 1], kindRoots.relation, "related");
    }
    // Rows that tie on the other thought, the first note: three thread edges from it (three keys), which tie on the
    // word too, and the root's own related facet naming it, which pairs with the note's related one.
    for (const key of ["ticket:SMD-91611", "ticket:SMD-91612", "ticket:SMD-91613"])
      await relate(relNotes[0], kindRoots.relation, "evolves", { judge_key: "thread:v1", key });
    await relate(kindRoots.relation, relNotes[0], "related");
    // Four proposals, their ids sorting after the root's, and six rows of the root's own, which tie on the thought
    // (three of them entities rows by three passes, which tie on the kind too).
    kindRoots.artifact = await thought("a root four proposals were judged on");
    for (const n of four)
      await derive("proposal", `ffffffff-ffff-4fff-bfff-fffffffd016${n}`, [kindRoots.artifact], "[161] judge");
    for (const [kind, pass] of [["chunks", "[161] pass"], ["entities", "[161] pass"], ["entities", "[161] pass b"], ["entities", "[161] pass c"], ["metadata", "[161] pass"], ["vector", "[161] pass"]])
      await derive(kind, kindRoots.artifact, [kindRoots.artifact], pass, { deterministic: true });
    const relReport = await report(kindRoots.relation);
    const perKind: string[] = [];
    if (relReport.counts.relations !== relReport.entries.filter((e) => e.class === "relation").length || relReport.counts.relations !== 8) perKind.push(`relation counts ${relReport.counts.relations}`);
    for (const [kind, root] of Object.entries(kindRoots)) { const m = await prefixMisses(root); if (m.rows < 4 || m.misses.length) perKind.push(`${kind}: ${m.rows} rows, bounds ${m.misses.join(",") || "-"}`); }
    // The derived_from probe a role without thought_facets runs (its own statement): every bound, as that role.
    const NARROW = "ob1_161_narrow";
    await db.exec(`DROP ROLE IF EXISTS ${NARROW}; CREATE ROLE ${NARROW}; GRANT SELECT ON thoughts TO ${NARROW}`);
    const asNarrow = async (cap: number) =>
      (await asRole(NARROW, `SELECT dependent_class AS c, dependent_id::text AS id, rests_on::text AS par, via FROM thought_impact_walk($1::uuid, NULL, 5, $2) WHERE dependent_class <> 'walk'`, [kindRoots.derived_from, cap])).map((r) => J(r));
    const narrowWhole = await asNarrow(10000), narrowMisses: number[] = [];
    for (let cap = 1; cap <= narrowWhole.length; cap++) if (J(await asNarrow(cap)) !== J(narrowWhole.slice(0, cap))) narrowMisses.push(cap);
    await db.exec(`DROP OWNED BY ${NARROW}; DROP ROLE ${NARROW}`);
    if (narrowWhole.length !== 4 || narrowMisses.length) perKind.push(`derived_from without thought_facets: ${narrowWhole.length} rows, bounds ${narrowMisses.join(",") || "-"}`);
    assert(perKind.length === 0, `each probe alone, four rows of its kind or more, with rows that tie on the first keys (support, one record's four sets, citation, derived_from, and derived_from as a role without thought_facets, lineage thought, item, relation, artifact): every bound emits the unbounded walk's first rows (${perKind.join("; ")})`);

    // A chain that holds what the rows above do not (review pass 3): V; V1 resting on V by a support record, V2 on
    // V1 the same way, so an exact row at depth 2 reads its version against V1, not the root; W resting on V by a
    // record and a citation (one thought, two edges, visited once) and citing V1 as well (already seen at level 2);
    // Y a thought a backfilled lineage row of V's writes (legacy on a thought row); Dup a duplicate verdict on V; Z
    // derived from V whose record, naming another, is closed, so derived_from counts again.
    const V = await thought("a third root"), V1 = await thought("resting on the third root");
    await support(V1, [{ source_id: V, relation: "supports", set: 1 }]);
    const V2 = await thought("resting on what rests on the third root");
    await support(V2, [{ source_id: V1, relation: "supports", set: 1 }]);
    const W = await thought("resting on the third root twice over");
    await support(W, [{ source_id: V, relation: "assumes", set: 1 }]);
    await one(`SELECT record_citation($1::uuid, $2::uuid, 'per the third root', 'stated') AS r`, [W, V]);
    await one(`SELECT record_citation($1::uuid, $2::uuid, 'per its dependent', 'stated') AS r`, [W, V1]);
    const Y = await thought("a thought a backfill wrote from the third root");
    await derive("section", Y, [V], "[161] backfill", { deterministic: false, legacy: true });
    const Dup = await thought("a copy of the third root");
    await relate(Dup, V, "duplicate");
    // Z2 derived from V with an active citation (a facet that is no support record); K derived from V and V1 (a
    // diamond: found at level 1, not again at level 2); Y2 a thought a lineage row fed by Q and V writes, V its second
    // input with its own fingerprint.
    const Z2 = await thought("derived from the third root, citing another", { derived_from: [V] });
    await one(`SELECT record_citation($1::uuid, $2::uuid, 'per the second source', 'stated') AS r`, [Z2, Q]);
    const K = await thought("derived from the third root and what rests on it", { derived_from: [V, V1] });
    const Y2 = await thought("a thought written from two sources");
    await derive("section", Y2, [Q, V], "[161] two inputs");
    const Z = await thought("derived from the third root, its record withdrawn", { derived_from: [V] });
    await support(Z, [{ source_id: Q, relation: "supports", set: 1 }]);
    const zHidden = (await report(V)).entries.some((e) => e.id === Z);
    await db.query(`UPDATE thought_facets SET valid_until = now() WHERE thought_id = $1::uuid AND kind = 'support' AND valid_until IS NULL`, [Z]);
    const fV1 = await fp(V1);
    const vr = await report(V), vrAsked = await report(V, { fp: fV1 });
    const at = (r: Report, id: string, via: string) => r.entries.find((e) => e.id === id && e.via === via);
    assert(at(vr, V2, "support")?.depth === 2 && at(vr, V2, "support")?.version === "current" && at(vrAsked, V2, "support")?.version === "current"
        && vr.entries.filter((e) => e.id === W).map((e) => `${e.via}:${e.depth}`).sort().join() === "citation:1,support:1" && vr.visited === 9
        && at(vr, Z2, "derived_from")?.depth === 1 && vr.entries.filter((e) => e.id === K).map((e) => `${e.via}:${e.depth}`).join() === "derived_from:1"
        && at(vr, Y2, "section")?.fingerprint === (await fp(V)) && at(vr, Y2, "section")?.version === "current"
        && vr.counts.thoughts === vr.entries.filter((e) => e.class === "thought").length && vr.counts.thoughts > new Set(vr.entries.filter((e) => e.class === "thought").map((e) => e.id)).size
        && vr.counts.legacy === vr.entries.filter((e) => e.legacy).length && vr.counts.legacy >= 1
        && at(vr, Y, "section")?.legacy === true && at(vr, Dup, "duplicate")?.relation === "newer"
        && !zHidden && at(vr, Z, "derived_from")?.depth === 1,
      `the third root: V2's record at depth 2 reads current against V1 (and stays current when V1's fingerprint is the one asked about, which replaces the root's alone); W listed twice at depth 1 (its record and its citation), not again for its citation of V1, and walked once (visited nine: V, V1, W, Y, Z, Z2, K, Y2, V2); Z2, whose facet is a citation, listed by derived_from; K, derived from V and V1, listed once; Y2's row at V's fingerprint, its second input; counts of rows (W's two count twice; Y's legacy thought row counted); Y's row legacy; the duplicate verdict listed; Z hidden by its record and listed by derived_from once the record is closed (${J({ v2: at(vr, V2, "support")?.version, asked: at(vrAsked, V2, "support")?.version, w: vr.entries.filter((e) => e.id === W).map((e) => e.via), visited: vr.visited, zHidden })})`);

    // A cycle: A rests on B and B on A (173 allows it). Each is listed once and the walk is complete; without the
    // seen set the pair would repeat to the depth bound.
    const A = await thought("one half of a cycle"), B = await thought("the other half of a cycle");
    await support(B, [{ source_id: A, relation: "supports", set: 1 }]);
    await support(A, [{ source_id: B, relation: "supports", set: 1 }]);
    const cyc = await report(A, { depth: 10 });
    // At depth 1 the probe past the bound finds only A, already seen: no cut.
    const cycShallow = await report(A, { depth: 1 });
    assert(cyc.complete === true && cyc.cut === "none" && J(cyc.entries.filter((e) => e.class === "thought").map((e) => `${e.id}:${e.depth}`)) === J([`${B}:1`]) && cyc.visited === 2
        && cycShallow.cut === "none" && cycShallow.complete === true,
      `a cycle: from A, B listed once at depth 1, A not again, the walk complete at depth 10, and at depth 1 too, the probe past the bound finding only A, already seen (${J(cyc.entries.filter((e) => e.class === "thought").map(line))})`);

    // A role that cannot read thought_facets or open_items: those kinds left out and named, derived_from listed as it
    // stands (S, whose record cannot be read, now by its derived_from), the report incomplete.
    const ROLE = "ob1_161_reader";
    await db.exec(`DROP ROLE IF EXISTS ${ROLE}; CREATE ROLE ${ROLE}; GRANT SELECT ON thoughts, derivations TO ${ROLE}`);
    const narrow = await answerAs(ROLE, `SELECT thought_impact($1::uuid) AS r`, [R]);
    // The same role on an id that is no thought: NULL, not a refusal by the forgotten ledger it cannot read.
    const narrowGone = await answerAs(ROLE, `SELECT thought_impact('00000000-0000-4000-8000-0000000c0161'::uuid) AS r`);
    assert(narrowGone === null, `a role that cannot read thought_forgotten asking about an id that is no thought is answered NULL (${J(narrowGone)})`);
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    // A role that reads everything but derivations: lineage named unread, no artifact and no lineage thought (L).
    await db.exec(`DROP ROLE IF EXISTS ${ROLE}; CREATE ROLE ${ROLE}; GRANT SELECT ON thoughts, thought_facets, open_items, subject_repo_settings TO ${ROLE}`);
    const noLineage = await answerAs(ROLE, `SELECT thought_impact($1::uuid) AS r`, [R]);
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    const nl = noLineage as Report;
    assert(typeof noLineage !== "string" && J(nl.unread) === J(["lineage"]) && !nl.entries.some((e) => e.class === "artifact" || e.id === L) && nl.entries.some((e) => e.id === S && e.via === "support") && nl.counts.items === 5,
      `a role reading all but derivations: lineage named unread, no artifact and no lineage thought, the support record and the items read (${typeof noLineage === "string" ? noLineage : J(nl.unread)})`);
    const nr = narrow as Report;
    assert(typeof narrow !== "string" && J(nr.unread) === J(["support", "citation", "relation", "item"]) && nr.complete === false && nr.cut === "none"
        && J(nr.entries.filter((e) => e.class === "thought" && e.depth === 1).map((e) => `${e.id}:${e.via}`).sort()) === J([`${D}:derived_from`, `${S}:derived_from`, `${L}:section`].sort())
        && !nr.entries.some((e) => e.class === "item" || e.class === "relation") && nr.entries.some((e) => e.class === "artifact")
        && nr.entries.filter((e) => e.via === "derived_from").every((e) => e.exact === false && e.version === null),
      `a role reading thoughts and derivations alone: support, citation, relation and item named unread, D and S listed by derived_from and L by its lineage row, no item or relation, the artifacts listed, incomplete (${typeof narrow === "string" ? narrow : J(nr.unread)})`);

    // As values: NULL for an id that is no thought and for NULL, {forgotten: true} for a forgotten one, BAD_CURSOR.
    const gone = "00000000-0000-4000-8000-000000000161";
    const forgotten = "00000000-0000-4000-8000-000000000177";
    await db.query(`INSERT INTO thought_forgotten (thought_id, evidence) VALUES ($1::uuid, '{}'::jsonb)`, [forgotten]);
    const nullAns = (await db.query<{ r: unknown }>(`SELECT thought_impact(NULL::uuid) AS r`)).rows[0].r;
    assert((await impact(gone)) === null && nullAns === null && J(await impact(forgotten)) === J({ forgotten: true }) && J(await impact(R, { after: "not a key" })) === J({ ok: false, error: "BAD_CURSOR" })
        && (await q(`SELECT 1 FROM thought_impact_walk($1::uuid)`, [gone])).length === 0,
      "an id that is no thought and NULL answer NULL (the walk nothing), a forgotten one {forgotten: true}, a cursor that is no key BAD_CURSOR");
    // The ledger row stays: thought_forgotten is append-only (139), and its id names no thought.

    // A re-apply is a no-op: the bodies and the comments as they were, one form of each.
    const bodies = async () => J([await src(WALK), await src(REPORT),
      (await q<{ c: string | null }>(`SELECT obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.proname IN ('thought_impact_walk', 'thought_impact') ORDER BY p.oid::regprocedure::text`)).map((r) => r.c)]);
    const before = await bodies();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await bodies()) === before && (await functionsNamed("thought_impact_walk")) === 1 && (await functionsNamed("thought_impact")) === 1,
      `a re-apply is a no-op: both bodies and comments as they were, one form of each (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM open_items WHERE text LIKE '[161]%'; DELETE FROM thoughts WHERE content LIKE '[161]%'`).catch(() => undefined);
    // The lineage rows a thought's delete leaves (061 drops a thought's chunks, entities, vector and metadata rows alone).
    await db.exec(`DELETE FROM derivations WHERE produced_by LIKE '[161]%'`).catch(() => undefined);
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[161]%'`).catch(() => undefined);
  }
}

console.log("\n[162] Migration 179: a thought's valid window on its row — valid_from and valid_until on thoughts with their check, the queue, its trigger, the rule, the pass, and the audit trigger and the projector carried with the window, each commented naming 179 and holding its sentinel; a pointer set at capture, by update_thought, by a reviewer's accept and by a raw write queues the older thought and the pass closes its window at the earliest start naming it, never before its own; moved when the earliest goes, reopened when none is left — an unlink, the lapse of a capture-scoped pointer, a delete of the newer thought; the window lagging its pointer until the pass runs; each close an update event of its own whose diff is the window alone, under the caller's actor, the row's text untouched; a raw write of the window an event, a capture's window projected; a row another transaction holds queued again, never waited on; a thought deleted counted gone; the limit refused out of range; the migration queueing every thought a pointer names; a re-apply keeping every window; a re-point reopening the thought it left; a superseder's start, or the thought's own, moving the close; a close leaving updated_at, a raw write of the window moving it and a replay writing the same stamp back; the queue's INSERT and the pass's grants carried; a held row queued again at its first time; a thought's repeats taken with it; the pass marking its own events whatever its caller's actor, and giving that actor back (SMD-2011)");
{
  type Pass = { taken: number; thoughts: number; closed: number; reopened: number; moved: number; unchanged: number; gone: number; held: number; queued: number };
  const file = files.find((f) => /^\d{3}_valid_window\.sql$/.test(f)) ?? "no NNN_valid_window.sql";
  const J = (v: unknown) => JSON.stringify(v);
  const agent = async (seed: string, label: string, scope: string) => (await one<{ r: { agent_id: string } }>(`SELECT resolve_agent($1, $2, $3) AS r`, [seed.repeat(64), label, scope])).r.agent_id;
  const PASS_ACTOR = { via: "db/sleep.ts", background: "windows" };
  const pass = async (limit = 500): Promise<Pass> => {
    let r: Pass | undefined;
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J(PASS_ACTOR)]);
      r = (await tx.query<{ r: Pass }>(`SELECT ob1_close_windows($1::int) AS r`, [limit])).rows[0].r;
    });
    return r!;
  };
  /** Runs the pass until nothing is left queued, 20 times at most. */
  const drain = async () => { for (let i = 0; i < 20 && (await pass(10000)).queued > 0; i++); };
  const until = async (id: string) => (await one<{ u: string | null }>(`SELECT valid_until::text AS u FROM thoughts WHERE id = $1::uuid`, [id])).u;
  /** Whether a thought's valid_until is exactly another's start (valid_from, else created_at). */
  const closedAt = async (id: string, by: string) => (await one<{ ok: boolean }>(
    `SELECT a.valid_until IS NOT DISTINCT FROM COALESCE(b.valid_from, b.created_at) AS ok FROM thoughts a, thoughts b WHERE a.id = $1::uuid AND b.id = $2::uuid`, [id, by])).ok;
  /** Whether a thought's valid_until is its own created_at: a close held to its own start. */
  const closedAtOwnStart = async (id: string) => (await one<{ ok: boolean }>(`SELECT valid_until = created_at AS ok FROM thoughts WHERE id = $1::uuid`, [id])).ok;
  const updatedAt = async (id: string) => (await one<{ u: string }>(`SELECT updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [id])).u;
  const queued = async (id: string) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_window_queue WHERE thought_id = $1::uuid`, [id])).n;
  const lastEvent = async (id: string) => (await one<{ diff: Record<string, unknown>; actor_name: string | null; ctx: Record<string, unknown> | null; action: string }>(
    `SELECT diff, actor_name, actor_context AS ctx, action FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1`, [id]));
  const link = async (id: string, to: string | null, actor: Record<string, unknown>) =>
    one(`SELECT update_thought($1::uuid, NULL, NULL, NULL, NULL, NULL, $2::jsonb, NULL, $3::jsonb, NULL)`, [id, J(actor), J({ supersedes: to })]);
  const raised = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "no raise"; } catch (e) { return (e as Error).message; } };
  const cap = captureAs(162);
  try {
    await reapply(file.slice(0, 3));
    // What the sections before this one queued, and the re-apply's backfill, drained first.
    await drain();

    // The shape: the columns and their check, the queue, its trigger, the rule and the pass, the two bodies carried.
    const comment = async (sig: string) => (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [sig])).c ?? "";
    const cols = await q<{ c: string; t: string; n: string }>(`SELECT column_name AS c, data_type AS t, is_nullable AS n FROM information_schema.columns
      WHERE table_name = 'thoughts' AND column_name IN ('valid_from', 'valid_until') ORDER BY 1`);
    const check = (await one<{ d: string | null }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'thoughts'::regclass AND conname = 'thoughts_valid_window_check'`))?.d ?? "";
    const trg = (await one<{ d: string | null }>(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = 'thoughts_window_queue' AND tgrelid = 'thoughts'::regclass`))?.d ?? "";
    const tableNote = (await one<{ c: string | null }>(`SELECT obj_description('ob1_window_queue'::regclass, 'pg_class') AS c`)).c ?? "";
    const colNotes = await q<{ c: string | null }>(`SELECT col_description('thoughts'::regclass, attnum) AS c FROM pg_attribute WHERE attrelid = 'thoughts'::regclass AND attname IN ('valid_from', 'valid_until')`);
    const sigs = ["thoughts_queue_window()", "ob1_window_close_of(uuid)", "ob1_close_windows(integer)", "ob1_project_thought_event(uuid, vector, text, boolean)", "thoughts_write_audit()"];
    const notes = await Promise.all(sigs.map(comment));
    assert(J(cols) === J([{ c: "valid_from", t: "timestamp with time zone", n: "YES" }, { c: "valid_until", t: "timestamp with time zone", n: "YES" }])
        && /\(valid_from IS NULL\) OR \(valid_until IS NULL\) OR \(valid_from <= valid_until\)/.test(check)
        && /AFTER INSERT OR DELETE OR UPDATE OF supersedes, valid_from, created_at ON public\.thoughts FOR EACH ROW EXECUTE FUNCTION thoughts_queue_window\(\)/.test(trg)
        && /179 \/ SMD-2011/.test(tableNote) && colNotes.length === 2 && colNotes.every((r) => /179 \/ SMD-2011/.test(r.c ?? ""))
        && notes.every((n) => /179 (\/ |\()SMD-2011/.test(n)),
      `two nullable timestamptz columns, the window's check, the queue trigger on INSERT, DELETE and UPDATE OF supersedes, valid_from, created_at, and the table, columns and five functions commented naming 179 (${J(cols)}; ${check}; ${trg}; ${sigs.filter((_, i) => !/179 (\/ |\()SMD-2011/.test(notes[i])).join(", ")})`);
    assert(/ob1:window-queued-on-pointer/.test(await src("thoughts_queue_window()")) && /ob1:window-pass-waits-on-no-row/.test(await src("ob1_close_windows(integer)"))
        && /ob1:valid-window-projected/.test(await src("ob1_project_thought_event(uuid, vector, text, boolean)")) && /ob1:valid-window-in-the-diff/.test(await src("thoughts_write_audit()"))
        && /ob1:projection-checked-against-its-event/.test(await src("thoughts_write_audit()")) && /ob1:capture-event-carries-content/.test(await src("thoughts_write_audit()")),
      "each body holds its sentinel, and the audit trigger carried whole keeps 060's and 055's");

    const HOOK = { name: "hook-162", agent_id: await agent("8", "hook-162", "capture"), via: "test-door", scope: "capture" };
    const WRITER = { name: "writer-162", agent_id: await agent("9", "writer-162", "write"), via: "test-door" };
    const REVIEWER = { name: "consolidate-162", via: "consolidate", session: "job-162" };

    // A capture's pointer: queued, the window open until the pass, then closed at the newer thought's start.
    const A = await cap("[162] the deploy runs on Fridays", WRITER);
    const B = await cap("[162] the deploy runs on Tuesdays now", WRITER, A);
    const lagging = await until(A);
    const q1 = await queued(A);
    const p1 = await pass();
    assert(lagging === null && q1 === 1, `a capture naming A as supersedes queues A once, and A's window is open until the pass runs (queued ${q1}, until ${lagging})`);
    assert(p1.closed === 1 && p1.taken === 1 && p1.queued === 0 && await closedAt(A, B),
      `the pass closes A's window at B's start, the queue then empty (${J(p1)})`);
    const ev = await lastEvent(A);
    const [{ content: aText }] = await q<{ content: string }>(`SELECT content FROM thoughts WHERE id = $1::uuid`, [A]);
    assert(ev.action === "update" && J(Object.keys(ev.diff)) === J(["valid_until"]) && (ev.diff.valid_until as { before: unknown }).before === null
        && ev.actor_name === null && ev.ctx?.background === "windows" && aText === "[162] the deploy runs on Fridays",
      `…an update event of its own whose diff is the window alone, under the caller's actor (no key's name, marked background), the text untouched (${J(ev)})`);
    const again = await pass();
    assert(again.taken === 0 && again.closed + again.reopened + again.moved === 0, `a pass with nothing queued moves nothing (${J(again)})`);

    // update_thought: a later thought pointed at A leaves the close at the earliest; the earliest unlinked moves it; none left reopens it.
    const D = await cap("[162] the deploy runs on Wednesdays", WRITER);
    await link(D, A, WRITER);
    const p2 = await pass();
    assert(p2.unchanged === 1 && await closedAt(A, B), `a later thought naming A too leaves the close at the earliest start (${J(p2)})`);
    await link(B, null, WRITER);
    const p3 = await pass();
    assert(p3.moved === 1 && await closedAt(A, D), `B unlinked, the close moves to D's start (${J(p3)})`);
    await link(D, null, WRITER);
    const p4 = await pass();
    const reopenEv = await lastEvent(A);
    assert(p4.reopened === 1 && await until(A) === null && (reopenEv.diff.valid_until as { after: unknown }).after === null,
      `no pointer left, the window reopens, its event's after null (${J(p4)})`);

    // A reviewer's accept, then the lapse: the hook's pointer onto its own thought closes it; a taking lapses the pointer, reopening it.
    const W = await cap("[162] the writer's rota: weekly", WRITER);
    const C = await cap("[162] the hook's rota: daily", HOOK);
    const N = await cap("[162] the hook's next word on the rota", HOOK, C);
    const proposal = await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.9, '[162]', 0.9, 'consolidate:stub@p162') AS id`, [W, C]);
    const p5 = await pass();
    assert(p5.closed === 1 && await closedAt(C, N), `the hook's capture-scoped pointer closes C's window (${J(p5)})`);
    const accepted = await one<{ r: { ok: boolean } }>(`SELECT review_supersession_proposal($1::uuid, 'accept', NULL, NULL, $2::jsonb, false) AS r`, [proposal.id, J(REVIEWER)]);
    const nPointer = (await one<{ s: string | null }>(`SELECT supersedes::text AS s FROM thoughts WHERE id = $1::uuid`, [N])).s;
    const p6 = await pass();
    assert(accepted.r.ok === true && nPointer === null && p6.closed === 1 && p6.reopened === 1 && await until(C) === null && await closedAt(W, C),
      `the accept closes W's window at C's start, and the lapse of N's pointer reopens C's (${J(p6)}; N's pointer ${nPointer})`);

    // A raw pointer write queues too; a delete of the newer thought reopens; a pointer onto a newer thought closes at its own start.
    const E = await cap("[162] the cache holds an hour", WRITER);
    const F = await cap("[162] the cache holds a day", WRITER);
    await db.query(`UPDATE thoughts SET supersedes = $1::uuid WHERE id = $2::uuid`, [E, F]);
    const p7 = await pass();
    assert(p7.closed === 1 && await closedAt(E, F), `a raw write of a pointer queues its thought, and the pass closes it (${J(p7)})`);
    await one(`SELECT delete_thought($1::uuid, $2::jsonb, false)`, [F, J(WRITER)]);
    const p8 = await pass();
    assert(p8.reopened === 1 && await until(E) === null, `a delete of the newer thought reopens the older one's window (${J(p8)})`);
    const backOld = await cap("[162] an older note", WRITER);
    const backNew = await cap("[162] a newer note", WRITER);
    await link(backOld, backNew, WRITER);
    await pass();
    assert(await closedAtOwnStart(backNew), "a pointer onto a newer thought closes it at its own start, never before");

    // The window in the log: a raw write is an event; a capture's window is projected and held by the check.
    await db.query(`UPDATE thoughts SET valid_from = created_at - interval '1 day' WHERE id = $1::uuid`, [backOld]);
    const rawEv = await lastEvent(backOld);
    assert(J(Object.keys(rawEv.diff)) === J(["valid_from"]) && (rawEv.diff.valid_from as { before: unknown }).before === null,
      `a raw write of valid_from is an update event naming it (${J(rawEv.diff)})`);
    const rawEnd = await cap("[162] a thought whose end a raw write states", WRITER);
    await db.query(`UPDATE thoughts SET valid_until = created_at + interval '1 day' WHERE id = $1::uuid`, [rawEnd]);
    const rawEndEv = await lastEvent(rawEnd);
    assert(rawEndEv.action === "update" && J(Object.keys(rawEndEv.diff)) === J(["valid_until"]) && (rawEndEv.diff.valid_until as { before: unknown; after: unknown }).before === null
        && typeof (rawEndEv.diff.valid_until as { after: unknown }).after === "string",
      `…and so is a raw write of valid_until (${J(rawEndEv.diff)})`);
    // Review pass 2: only the window pass's own event keeps updated_at. A raw write of the window moves it (001's stamp,
    // its event's time), and a replay of that event writes the same stamp back, so a fold matches the live row.
    const rawStamp = await one<{ moved: boolean; ev: string; at: string }>(`SELECT t.updated_at = a.created_at AS moved, a.id::text AS ev, a.created_at::text AS at
        FROM thoughts t JOIN LATERAL (SELECT id, created_at FROM thought_audit WHERE thought_id = t.id ORDER BY seq DESC LIMIT 1) a ON true WHERE t.id = $1::uuid`, [rawEnd]);
    let foldStamp = "not run";
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL session_replication_role = replica`);
      await tx.query(`UPDATE thoughts SET updated_at = '2000-01-01T00:00:00Z' WHERE id = $1::uuid`, [rawEnd]);
      await tx.exec(`SET LOCAL session_replication_role = origin`);
      await tx.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [rawStamp.ev]);
      foldStamp = (await tx.query<{ ok: boolean }>(`SELECT updated_at = $2::timestamptz AS ok FROM thoughts WHERE id = $1::uuid`, [rawEnd, rawStamp.at])).rows[0].ok ? "the event's time" : "another time";
      await tx.rollback();
    });
    assert(rawStamp.moved && foldStamp === "the event's time" && /ob1:window-close-keeps-updated-at/.test(await src("ob1_project_thought_event(uuid, vector, text, boolean)")),
      `a raw write of the window moves updated_at to its event's time, and a replay of it writes the same stamp back (${rawStamp.moved} | ${foldStamp})`);
    const p9 = await pass();
    assert(p9.taken === 1 && p9.unchanged === 1
        && await closedAtOwnStart(backNew),
      `…and the naming row's start moving queues the thought it names, which the pass reads again: still closed at its own start (${J(p9)})`);
    const evId = (await one<{ id: string }>(`SELECT ob1_append_thought_event(gen_random_uuid(), 'capture', 'codex', $1::jsonb, NULL) AS id`,
      [J({ content: "[162] a captured window", metadata: { source: "codex" }, valid_from: "2026-01-01T00:00:00Z", valid_until: "2026-06-01T00:00:00Z" })])).id;
    await one(`SELECT ob1_project_thought_event($1::uuid)`, [evId]);
    const projected = await one<{ f: string; u: string }>(`SELECT t.valid_from::text AS f, t.valid_until::text AS u FROM thoughts t JOIN thought_audit a ON a.thought_id = t.id WHERE a.id = $1::uuid`, [evId]);
    assert(/^2026-01-01/.test(projected.f) && /^2026-06-01/.test(projected.u), `a capture event's window is projected onto the row (${J(projected)})`);
    // The check holds a projection to its event's window: a row written under an event's id with another window is
    // refused, an update's after and a capture's value alike.
    const projectByHand = (ev: string, tid: string, write: string) => raised(`DO $$ BEGIN PERFORM set_config('ob1.projecting', '${ev}', true); PERFORM set_config('ob1.projecting_thought', '${tid}', true);
      ${write} END $$`);
    const X = await cap("[162] a thought a hand-set projection writes", WRITER);
    const upEv = (await one<{ id: string }>(`SELECT ob1_append_thought_event($1::uuid, 'update', 'codex', $2::jsonb, NULL) AS id`,
      [X, J({ valid_until: { before: null, after: "2026-01-01T00:00:00Z" } })])).id;
    const diverged = await projectByHand(upEv, X, `UPDATE thoughts SET valid_until = '2027-01-01T00:00:00Z' WHERE id = '${X}'::uuid;`);
    const capEv = (await one<{ id: string }>(`SELECT ob1_append_thought_event(gen_random_uuid(), 'capture', 'codex', $1::jsonb, NULL) AS id`,
      [J({ content: "[162] a capture projected by hand", metadata: { source: "codex" }, valid_until: "2026-01-01T00:00:00Z" })])).id;
    const capTid = (await one<{ t: string }>(`SELECT thought_id::text AS t FROM thought_audit WHERE id = $1::uuid`, [capEv])).t;
    const capDiverged = await projectByHand(capEv, capTid, `INSERT INTO thoughts (id, content, content_fingerprint, metadata, valid_until) VALUES ('${capTid}'::uuid, '[162] a capture projected by hand', content_fingerprint_of('[162] a capture projected by hand'), '{"source": "codex"}'::jsonb, '2027-01-01T00:00:00Z');`);
    // The controls: the same hand projections, each writing its event's own window, go through.
    const upOk = (await one<{ id: string }>(`SELECT ob1_append_thought_event($1::uuid, 'update', 'codex', $2::jsonb, NULL) AS id`,
      [X, J({ valid_until: { before: null, after: "2026-01-01T00:00:00Z" } })])).id;
    const agreed = await projectByHand(upOk, X, `UPDATE thoughts SET valid_until = '2026-01-01T00:00:00Z' WHERE id = '${X}'::uuid;`);
    const capOk = (await one<{ id: string }>(`SELECT ob1_append_thought_event(gen_random_uuid(), 'capture', 'codex', $1::jsonb, NULL) AS id`,
      [J({ content: "[162] a capture projected by hand, agreeing", metadata: { source: "codex" }, valid_until: "2026-01-01T00:00:00Z" })])).id;
    const capOkTid = (await one<{ t: string }>(`SELECT thought_id::text AS t FROM thought_audit WHERE id = $1::uuid`, [capOk])).t;
    const capAgreed = await projectByHand(capOk, capOkTid, `INSERT INTO thoughts (id, content, content_fingerprint, metadata, valid_until) VALUES ('${capOkTid}'::uuid, '[162] a capture projected by hand, agreeing', content_fingerprint_of('[162] a capture projected by hand, agreeing'), '{"source": "codex"}'::jsonb, '2026-01-01T00:00:00Z');`);
    assert(/diverges from its update event/.test(diverged) && /diverges from its capture event/.test(capDiverged) && agreed === "no raise" && capAgreed === "no raise",
      `a projection that writes another window than its event's is refused, an update and a capture alike, and one writing its event's own goes through (${diverged.slice(0, 120)} | ${capDiverged.slice(0, 120)} | ${agreed.slice(0, 120)} | ${capAgreed.slice(0, 120)})`);
    assert(/window does not|valid_window_check/.test(await raised(`UPDATE thoughts SET valid_until = valid_from - interval '1 day' WHERE id = (SELECT thought_id FROM thought_audit WHERE id = $1::uuid)`, [evId])),
      "a window that ends before it begins is refused by the check");

    // Review pass 1's rows, each a mutant [162] missed: a re-point reopens the thought it left; a superseder's raw
    // created_at move and its valid_from each move the close; the thought's own start moving queues it; a thought
    // with no pointer and an open window queued is unchanged, no event; a close leaves updated_at; a replay of a
    // window event writes the window.
    const R3 = await cap("[162] a note about a different office", WRITER);
    const R1 = await cap("[162] the old office is on Elm Street", WRITER);
    const R2 = await cap("[162] the office moved to Oak Street", WRITER, R1);
    await pass();
    const r1Stamp = await updatedAt(R1);
    await link(R2, R3, WRITER);
    const pRe = await pass();
    assert(pRe.reopened === 1 && pRe.closed === 1 && await until(R1) === null && await closedAt(R3, R2),
      `a pointer re-pointed reopens the thought it left and closes the one it names (${J(pRe)})`);
    const R4 = await cap("[162] the office is on Oak Street, says the lease", WRITER, R3);
    await pass();
    await db.query(`UPDATE thoughts SET created_at = (SELECT created_at FROM thoughts WHERE id = $2::uuid) + ((SELECT created_at FROM thoughts WHERE id = $3::uuid) - (SELECT created_at FROM thoughts WHERE id = $2::uuid)) / 2 WHERE id = $1::uuid`, [R4, R3, R2]);
    const pCreated = await pass();
    assert(pCreated.moved === 1 && await closedAt(R3, R4) && !(await closedAt(R3, R2)),
      `a superseder's created_at moving before the earliest queues the thought it names, whose close moves to it (${J(pCreated)})`);
    const T1 = await cap("[162] the policy holds", WRITER);
    const T2 = await cap("[162] the policy changed", WRITER, T1);
    await db.query(`UPDATE thoughts SET valid_from = (SELECT created_at FROM thoughts WHERE id = $2::uuid) + ((SELECT created_at FROM thoughts WHERE id = $1::uuid) - (SELECT created_at FROM thoughts WHERE id = $2::uuid)) / 2 WHERE id = $1::uuid`, [T2, T1]);
    const pFrom = await pass();
    assert(pFrom.closed === 1 && await closedAt(T1, T2)
        && (await one<{ ok: boolean }>(`SELECT a.valid_until < b.created_at AS ok FROM thoughts a, thoughts b WHERE a.id = $1::uuid AND b.id = $2::uuid`, [T1, T2])).ok,
      `a superseder's valid_from, set before its created_at, is where the window closes (${J(pFrom)})`);
    const own = await cap("[162] a thought whose own start moves", WRITER);
    const ownBy = await cap("[162] its successor", WRITER, own);
    await pass();
    await db.query(`UPDATE thoughts SET created_at = (SELECT created_at FROM thoughts WHERE id = $2::uuid) + interval '1 minute' WHERE id = $1::uuid`, [own, ownBy]);
    const pOwn = await pass();
    assert(pOwn.moved === 1 && await closedAtOwnStart(own),
      `a thought's own start moving past its close queues it, and the close follows its start (${J(pOwn)})`);
    const lone = await cap("[162] a thought nothing supersedes", WRITER);
    const loneEvents = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit WHERE thought_id = $1::uuid`, [lone])).n;
    await db.query(`INSERT INTO ob1_window_queue (thought_id) VALUES ($1::uuid)`, [lone]);
    const pLone = await pass();
    assert(pLone.unchanged === 1 && pLone.closed + pLone.reopened + pLone.moved === 0
        && (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit WHERE thought_id = $1::uuid`, [lone])).n === loneEvents,
      `a queued thought with no pointer and an open window is unchanged, and no event is written (${J(pLone)})`);
    const r1Now = await updatedAt(R1);
    assert(r1Now === r1Stamp, `a window the pass moves leaves the row's updated_at where it was (${r1Stamp} → ${r1Now})`);
    const closeEv = await one<{ id: string; after: string }>(`SELECT id::text, diff->'valid_until'->>'after' AS after FROM thought_audit WHERE thought_id = $1::uuid AND diff ? 'valid_until' ORDER BY seq DESC LIMIT 1`, [T1]);
    let replayed = "not run";
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE thoughts SET valid_until = NULL WHERE id = $1::uuid`, [T1]);
      await tx.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [closeEv.id]);
      replayed = (await tx.query<{ ok: boolean }>(`SELECT valid_until = $2::timestamptz AS ok FROM thoughts WHERE id = $1::uuid`, [T1, closeEv.after])).rows[0].ok ? "rebuilt" : "not rebuilt";
      await tx.rollback();
    });
    assert(replayed === "rebuilt", `a replay of a window event writes the window back onto the row (${replayed})`);

    // The grants: a capture naming no pointer needs no INSERT on the queue; 179 carries the queue's INSERT to a role
    // inserting into thoughts, and the pass's four to a role deleting work claims.
    const GROLE = "ob1_test_179_writer", WROLE = "ob1_test_179_worker";
    await db.exec(`CREATE ROLE ${GROLE} NOLOGIN; CREATE ROLE ${WROLE} NOLOGIN`);
    for (const st of [`GRANT USAGE ON SCHEMA public TO ${GROLE}`, ...grantStatements(GROLE, { groups: ["capture"] }), ...EXTRACTION_TRIGGER_WRITES.map((w) => `GRANT ${w.privilege} ON ${w.table} TO ${GROLE}`), `GRANT SELECT ON ob1_config TO ${GROLE}`, `REVOKE ALL ON ob1_window_queue FROM ${GROLE}`]) await db.exec(st);
    const captureAsWriter = async (text: string, payload: Record<string, unknown>) => {
      try {
        await db.transaction(async (tx) => {
          await tx.exec(`SET LOCAL ROLE ${GROLE}`);
          await tx.query(`SELECT upsert_thought($1::text, $2::jsonb, NULL)`, [text, J(payload)]);
        });
        return "captured";
      } catch (e) { return `raised: ${(e as Error).message.split("\n")[0]}`; }
    };
    const plain = await captureAsWriter("[162] a capture by a role without the queue", { metadata: { source: "codex" } });
    const pointed = await captureAsWriter("[162] a pointer by a role without the queue", { metadata: { source: "codex" }, supersedes: A });
    await db.exec(`GRANT DELETE ON thought_work_claims TO ${WROLE}`);
    await reapply(file.slice(0, 3));
    const privs = await one<{ wi: boolean; wu: boolean; ki: boolean; ku: boolean; ks: boolean; kd: boolean }>(`SELECT
        has_table_privilege('${GROLE}', 'ob1_window_queue', 'INSERT') AS wi, has_table_privilege('${GROLE}', 'ob1_window_queue', 'UPDATE') AS wu,
        has_table_privilege('${WROLE}', 'ob1_window_queue', 'INSERT') AS ki, has_table_privilege('${WROLE}', 'ob1_window_queue', 'UPDATE') AS ku,
        has_table_privilege('${WROLE}', 'ob1_window_queue', 'SELECT') AS ks, has_table_privilege('${WROLE}', 'ob1_window_queue', 'DELETE') AS kd`);
    await db.exec(`DROP OWNED BY ${GROLE}; DROP ROLE ${GROLE}; DROP OWNED BY ${WROLE}; DROP ROLE ${WROLE}`);
    await drain();
    assert(plain === "captured" && /permission denied for table ob1_window_queue/.test(pointed),
      `a capture naming no pointer needs no INSERT on the queue; one naming a pointer does (${plain} | ${pointed})`);
    assert(privs.wi && !privs.wu && privs.ki && privs.ku && privs.ks && privs.kd,
      `179 carries the queue's INSERT to a role inserting into thoughts, and SELECT, INSERT, UPDATE and DELETE to one deleting work claims (${J(privs)})`);

    // A row another transaction holds is queued again, never waited on.
    const H = await cap("[162] the held thought", WRITER);
    const H2 = await cap("[162] the held thought's successor", WRITER, H);
    await db.query(`UPDATE ob1_window_queue SET queued_at = now() - interval '3 hours' WHERE thought_id = $1::uuid`, [H]);
    const name = (await one<{ d: string }>(`SELECT current_database() AS d`)).d;
    const u = new URL(process.env.DATABASE_URL ?? ""); u.pathname = `/${name}`;
    const other = new pg.Client({ connectionString: u.toString() });
    await other.connect();
    let heldPass: Pass | undefined;
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM thoughts WHERE id = $1::uuid FOR NO KEY UPDATE", [H]);
      await db.query(`SET statement_timeout = '5s'`);
      heldPass = await pass();
    } finally {
      await db.query(`RESET statement_timeout`);
      await other.query("ROLLBACK").catch(() => {});
      await other.end();
    }
    const requeuedAt = (await one<{ old: boolean }>(`SELECT min(queued_at) < now() - interval '2 hours' AS old FROM ob1_window_queue WHERE thought_id = $1::uuid`, [H])).old;
    assert(heldPass?.held === 1 && heldPass.queued === 1 && await until(H) === null && requeuedAt === true,
      `a row another transaction holds is queued again at the time it was first queued, the pass not waiting (${J(heldPass)}; kept its age ${requeuedAt})`);
    const p10 = await pass();
    assert(p10.closed === 1 && await closedAt(H, H2), `…and taken once it is free (${J(p10)})`);
    // Review pass 3: a thought's repeats behind the limit are taken with it, so a row queued after them is next; the
    // pass marks its own events, whatever actor its caller set, and gives the caller's actor back.
    const F1 = await cap("[162] a thought named a hundred times over", WRITER);
    const F2 = await cap("[162] the successor of the thought named a hundred times", WRITER, F1);
    await db.query(`INSERT INTO ob1_window_queue (thought_id) SELECT $1::uuid FROM generate_series(1, 60)`, [F1]);
    const after = await cap("[162] a thought queued behind the repeats", WRITER);
    const afterBy = await cap("[162] the one that supersedes it", WRITER, after);
    const pFlood = await pass(10);
    assert(pFlood.taken >= 61 && pFlood.queued === 1 && await closedAt(F1, F2),
      `the pass takes every row naming a thought it takes, so the row queued behind its 61 repeats is next (${J(pFlood)})`);
    const pNext = await pass(10);
    assert(pNext.closed === 1 && await closedAt(after, afterBy), `…and the next call closes it (${J(pNext)})`);
    const M1 = await cap("[162] a thought a pass run by hand closes", WRITER);
    const mStamp = await updatedAt(M1);
    await cap("[162] its successor, closed by hand", WRITER, M1);
    let byHand = { actor: "", ctx: null as Record<string, unknown> | null, stamp: "" };
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J({ name: "an operator at psql" })]);
      await tx.query(`SELECT ob1_close_windows(500)`);
      const actor = (await tx.query<{ a: string }>(`SELECT current_setting('ob1.actor', true) AS a`)).rows[0].a;
      const ev = (await tx.query<{ ctx: Record<string, unknown> | null }>(`SELECT actor_context AS ctx FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1`, [M1])).rows[0];
      const stamp = (await tx.query<{ u: string }>(`SELECT updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [M1])).rows[0].u;
      byHand = { actor, ctx: ev.ctx, stamp };
    });
    assert(byHand.ctx?.background === "windows" && byHand.stamp === mStamp && J(JSON.parse(byHand.actor)) === J({ name: "an operator at psql" })
        && /ob1:window-pass-marks-its-events/.test(await src("ob1_close_windows(integer)")),
      `a pass run under another actor still marks its events background 'windows', leaves updated_at, and gives the caller's actor back (${J(byHand)})`);
    // A thought deleted is counted gone.
    await db.query(`INSERT INTO ob1_window_queue (thought_id) VALUES (gen_random_uuid())`);
    const p11 = await pass();
    assert(p11.gone === 1, `a queued thought that is not there is counted gone (${J(p11)})`);

    // The limit, and the migration's backfill: every thought a pointer names queued; a re-apply keeps every window.
    const limits = await Promise.all([0, 10001].map((n) => raised(`SELECT ob1_close_windows($1::int)`, [n])));
    assert(limits.every((m) => /limit is a number of queued rows from 1 to 10000/.test(m)), `a limit out of range is refused (${limits.join(" | ")})`);
    const before = J(await q(`SELECT id, valid_until FROM thoughts ORDER BY id`));
    await db.exec(`DELETE FROM ob1_window_queue`);
    await reapply(file.slice(0, 3));
    const targets = await q<{ id: string }>(`SELECT DISTINCT supersedes::text AS id FROM thoughts WHERE supersedes IS NOT NULL ORDER BY 1`);
    const inQueue = await q<{ id: string }>(`SELECT DISTINCT thought_id::text AS id FROM ob1_window_queue ORDER BY 1`);
    const p12 = await pass();
    assert(targets.length > 0 && J(targets) === J(inQueue) && p12.closed + p12.reopened + p12.moved === 0 && J(await q(`SELECT id, valid_until FROM thoughts ORDER BY id`)) === before,
      `the migration queues every thought a pointer names, and on a brain already passed a re-apply moves no window (${targets.length} named, ${inQueue.length} queued; ${J(p12)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

console.log("\n[163] Migration 180: coordinator runs (SMD-5500) — two tables, commented naming the file, PUBLIC holding nothing and no group but `runs` granting either; a run opened open, its input written with its first handle live and its id the one the run's digest was taken from; a handle spent once (stamping the run's fetched_at) or replaced; what made a run never changes; an open run's input and row not deleted; closing a run deletes its input in the same statement, a run closes once and after it records only the end's report, moving forward, and the failing node's name, once; an open run past its deadline only closed; no input for a closed run; a child run an open root's, of another plugin, with its caller and class and a deadline within the parent's; a service principal alone keyless; a task's run background; a failure a code's and a name's shape; a child named before its parent, or an input before its run, in one statement refused; no time in the future or infinite, none out of order, and fetched_at a spent handle's time however written; a close and an input's write refused above READ COMMITTED; a run bound within its key's scope, a hook's bound capture and a child's no wider than its parent's; a spent run not closed unavailable; TRUNCATE refused on both; retention deleting the closed runs past it, a root with its children; a role granted the `runs` group opening, spending, closing and pruning on its own privileges; a re-apply keeping every row");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => /^\d{3}_coordinator_runs\.sql$/.test(f)) ?? "no NNN_coordinator_runs.sql";
  const NUM = file.slice(0, 3);
  const hex = (b: Buffer) => b.toString("hex");
  const sha = (b: Buffer) => createHash("sha256").update(b).digest();
  const KEY = createHash("sha256").update("[163] key", "utf8").digest("hex");
  type Run = { id: Buffer; digest: string };
  const newRun = (): Run => { const id = randomBytes(16); return { id, digest: hex(sha(id)) }; };
  // A run's row: an operation of professional-crm called with a write key, live, a minute's deadline, unless `o` says else.
  const open = (r: Run, o: Record<string, string | null> = {}) => {
    const v: Record<string, string | null> = { caller_name: "[163] caller", caller_scope: "write", caller_key_sha256: KEY, plugin: "professional-crm",
      declaration_kind: "operation", declaration: "add_contact", bound: "write", class: "live", parent: null, state: "open", ...o };
    return refused(
      `INSERT INTO coordinator_runs (id_sha256, caller_name, caller_scope, caller_key_sha256, plugin, declaration_kind, declaration, bound, class, parent_sha256, state, deadline, opened_at)
       VALUES (decode($1, 'hex'), $2, $3, $4, $5, $6, $7, $8, $9, decode($10, 'hex'), $11, ${o.deadline ?? "now() + interval '1 minute'"}, ${o.opened_at ?? "now()"})`,
      [r.digest, v.caller_name, v.caller_scope, v.caller_key_sha256, v.plugin, v.declaration_kind, v.declaration, v.bound, v.class, v.parent, v.state]);
  };
  const input = (r: Run, handle: Buffer = randomBytes(16), id: Buffer = r.id) => refused(
    `INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256) VALUES (decode($1, 'hex'), decode($2, 'hex'), $3::jsonb, decode($4, 'hex'))`,
    [r.digest, hex(id), JSON.stringify({ name: "[163] a contact" }), hex(sha(handle))]);
  const runRow = async (r: Run) => one<{ state: string; fetched_at: string | null; ended_at: string | null; closed_at: string | null; failure_node: string | null }>(
    `SELECT state, fetched_at::text, ended_at::text, closed_at::text, failure_node FROM coordinator_runs WHERE id_sha256 = decode($1, 'hex')`, [r.digest]);
  const inputs = async (r: Run) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM coordinator_run_inputs WHERE run_sha256 = decode($1, 'hex')`, [r.digest])).n;
  const run = (sql: string, r: Run) => refused(sql.replace(/\$RUN/g, `decode('${r.digest}', 'hex')`));
  const close = (r: Run, state = "succeeded", extra = "") => run(`UPDATE coordinator_runs SET state = '${state}', closed_at = greatest(now(), opened_at)${extra} WHERE id_sha256 = $RUN`, r);
  const J = (x: unknown) => JSON.stringify(x);
  const ROLES = ["ob1_163_runs", "ob1_163_others"];
  try {
    // The shape: two tables and five functions, each commented naming the file; the sentinels in the guard and the close.
    const tables = await q<{ t: string; c: string | null }>(`SELECT c.relname AS t, obj_description(c.oid, 'pg_class') AS c FROM pg_class c WHERE c.relname IN ('coordinator_runs', 'coordinator_run_inputs') AND c.relkind = 'r' ORDER BY 1`);
    const fns = await q<{ n: string; c: string | null }>(`SELECT p.oid::regprocedure::text AS n, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.proname IN ('ob1_coordinator_runs_guard', 'ob1_coordinator_run_closed', 'ob1_coordinator_run_inputs_guard', 'ob1_coordinator_run_fetched', 'prune_coordinator_runs') ORDER BY 1`);
    const triggers = (await q<{ t: string }>(`SELECT tgname AS t FROM pg_trigger WHERE tgrelid IN ('coordinator_runs'::regclass, 'coordinator_run_inputs'::regclass) AND NOT tgisinternal ORDER BY 1`)).map((r) => r.t);
    const comment = new RegExp(`Migration ${NUM} / SMD-5500\\.$`);
    assert(tables.length === 2 && tables.every((r) => comment.test(r.c ?? "")) && fns.length === 5 && fns.every((r) => comment.test(r.c ?? ""))
        && (await src("ob1_coordinator_runs_guard()")).includes("ob1:run-closes-once") && (await src("ob1_coordinator_run_closed()")).includes("ob1:run-input-goes-with-close")
        && J(triggers) === J(["coordinator_run_inputs_fetched", "coordinator_run_inputs_guard", "coordinator_run_inputs_no_truncate", "coordinator_runs_guard", "coordinator_runs_input_goes", "coordinator_runs_no_truncate"]),
      `two tables and five functions, each commented naming migration ${NUM}; the guard carrying ob1:run-closes-once and the close ob1:run-input-goes-with-close; six triggers (${tables.length} ${fns.length} ${J(triggers)})`);

    // PUBLIC holds nothing on either table, and no group but `runs` lists either; a plain --grant leaves `runs` out.
    const plainLeaves = !PLAIN_GRANT_GROUPS.includes("runs") && J(NAMED_ONLY_GRANT_GROUPS) === J(["runs"]) && PLAIN_GRANT_GROUPS.length === ROLE_GRANT_GROUPS.length - 1;
    assert(plainLeaves, `a plain --grant issues every group but runs, which --groups must name (${J(NAMED_ONLY_GRANT_GROUPS)})`);
    const publicHeld = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.relname IN ('coordinator_runs', 'coordinator_run_inputs') AND a.grantee = 0`)).n;
    const listing = Object.entries(ROLE_GRANTS).filter(([, rows]) => rows.some((g) => g.table === "coordinator_runs" || g.table === "coordinator_run_inputs")).map(([g]) => g);
    assert(publicHeld === 0 && J(listing) === J(["runs"]), `PUBLIC holds nothing on either table, and only the runs group lists them (${publicHeld}, ${J(listing)})`);

    // A run opened open; its input written with its first handle live, its id the one the digest was taken from.
    const A = newRun(), handleA = randomBytes(16);
    const opened = await open(A);
    const wrongId = await input(A, randomBytes(16), randomBytes(16));
    const noRun = await input(newRun());
    const firstSpent = await refused(`INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256, handle_spent_at) VALUES (decode($1, 'hex'), decode($2, 'hex'), '{}'::jsonb, decode($3, 'hex'), now())`, [A.digest, hex(A.id), hex(sha(randomBytes(16)))]);
    const wrote = await input(A, handleA);
    const openedClosed = await open(newRun(), { state: "succeeded" });
    assert(opened === "" && wrote === "" && /coordinator_run_inputs_id/.test(wrongId) && /an input is written for a run already opened/.test(noRun) && /written with its first handle, live/.test(firstSpent)
        && /opened open, with nothing of its end/.test(openedClosed),
      `a run opened open and its input written with its first handle live; an input whose id is not the one the run's digest was taken from refused by coordinator_run_inputs_id, one for no run refused by the guard (a foreign key's check waits for the statement's end), one with its handle spent refused, a run opened closed refused (${wrongId.slice(0, 80)} | ${noRun.slice(0, 60)} | ${openedClosed.slice(0, 60)})`);

    // A handle spent once, stamping the run's fetched_at; spent again refused; replaced by a new live one, counted.
    const spent = await run(`UPDATE coordinator_run_inputs SET handle_spent_at = now() WHERE run_sha256 = $RUN`, A);
    const fetched = (await runRow(A)).fetched_at;
    // Spent again at a time no rule but spend-once refuses (later than the first, not in the future).
    const spentTwice = await run(`UPDATE coordinator_run_inputs SET handle_spent_at = clock_timestamp() WHERE run_sha256 = $RUN`, A);
    const miscounted = await run(`UPDATE coordinator_run_inputs SET handle_sha256 = decode('${hex(sha(randomBytes(16)))}', 'hex'), handle_made_at = now(), handle_spent_at = NULL, handles_made = 3 WHERE run_sha256 = $RUN`, A);
    const replaced = await run(`UPDATE coordinator_run_inputs SET handle_sha256 = decode('${hex(sha(randomBytes(16)))}', 'hex'), handle_made_at = now(), handle_spent_at = NULL, handles_made = 2 WHERE run_sha256 = $RUN`, A);
    const spentAgain = await run(`UPDATE coordinator_run_inputs SET handle_spent_at = clock_timestamp() WHERE run_sha256 = $RUN`, A);
    const fetchedAfter = (await runRow(A)).fetched_at;
    const inputMoved = await run(`UPDATE coordinator_run_inputs SET input = '{"name": "[163] another"}'::jsonb WHERE run_sha256 = $RUN`, A);
    assert(spent === "" && fetched !== null && /changes only to spend its handle, once, or to replace it/.test(spentTwice) && /changes only to spend/.test(miscounted)
        && replaced === "" && spentAgain === "" && fetchedAfter === fetched && /input and id never change/.test(inputMoved),
      `a handle spent once stamps the run's fetched_at; spent again refused; replaced by a new live one counted 2 (3 refused), whose spend leaves fetched_at at the first; the input never changes (${spentTwice.slice(0, 60)} | ${fetched} ${fetchedAfter})`);

    // What made a run never changes; an open run's input and row are not deleted.
    const moved = await Promise.all(["caller_name = '[163] other'", "deadline = deadline + interval '1 hour'", "bound = 'read'", "fetched_at = now() + interval '1 second'"]
      .map((set) => run(`UPDATE coordinator_runs SET ${set} WHERE id_sha256 = $RUN`, A)));
    const delInput = await run(`DELETE FROM coordinator_run_inputs WHERE run_sha256 = $RUN`, A);
    const delRun = await run(`DELETE FROM coordinator_runs WHERE id_sha256 = $RUN`, A);
    assert(moved.every((m) => /what made a run never changes, its fetch time is set once, to a spent handle's/.test(m)) && /open run's input is not deleted/.test(delInput) && /open run's row is not deleted/.test(delRun),
      `the caller, the deadline, the bound and a set fetched_at never change; an open run's input and row are not deleted (${moved.map((m) => m.slice(0, 30)).join(" | ")})`);

    // Closing deletes the input in the same statement; a run closes once; after it, the end's report only forward and the node's name once.
    const closed = await close(A, "failed", ", failure_code = 'OUTPUT_SCHEMA'");
    const afterClose = await runRow(A), left = await inputs(A);
    const twice = await close(A, "succeeded");
    const ended = await run(`UPDATE coordinator_runs SET ended_at = now() WHERE id_sha256 = $RUN`, A);
    const node = await run(`UPDATE coordinator_runs SET failure_node = 'Fetch the input' WHERE id_sha256 = $RUN`, A);
    const endedAgain = await run(`UPDATE coordinator_runs SET ended_at = ended_at - interval '1 second' WHERE id_sha256 = $RUN`, A);
    const nodeAgain = await run(`UPDATE coordinator_runs SET failure_node = 'Another node' WHERE id_sha256 = $RUN`, A);
    const codeAfter = await run(`UPDATE coordinator_runs SET failure_code = 'OTHER' WHERE id_sha256 = $RUN`, A);
    const inputAfter = await input(A);
    assert(closed === "" && afterClose.state === "failed" && afterClose.closed_at !== null && left === 0 && /closes once/.test(twice) && ended === "" && node === ""
        && [endedAgain, nodeAgain, codeAfter].every((m) => /closes once/.test(m)) && /only for an open run within its deadline/.test(inputAfter),
      `closing deletes the input in the same statement (${left} left); a run closes once; after it the end's report is recorded and not moved back, the failing node's name recorded once, and nothing else; no input is written for a closed run (${twice.slice(0, 60)} | ${inputAfter.slice(0, 60)})`);

    // Past its deadline (by the clock), an open run can only be closed: a spend, a replace, an end's report alone, refused; the close takes its input.
    const P = newRun();
    await open(P, { deadline: "clock_timestamp() + interval '1500 milliseconds'" });
    const pInput = await input(P);
    await new Promise((r) => setTimeout(r, 1800));
    const pSpend = await run(`UPDATE coordinator_run_inputs SET handle_spent_at = now() WHERE run_sha256 = $RUN`, P);
    const pEnded = await run(`UPDATE coordinator_runs SET ended_at = now() WHERE id_sha256 = $RUN`, P);
    const pReplace = await run(`UPDATE coordinator_run_inputs SET handle_sha256 = decode('${hex(sha(randomBytes(16)))}', 'hex'), handles_made = 2 WHERE run_sha256 = $RUN`, P);
    const pClose = await close(P, "outcome_unknown", ", ended_at = now()");
    assert(pInput === "" && /only for an open run within its deadline/.test(pSpend) && /past its deadline can only be closed/.test(pEnded) && /only for an open run within its deadline/.test(pReplace)
        && pClose === "" && (await inputs(P)) === 0 && (await runRow(P)).ended_at !== null,
      `past its deadline an open run can only be closed: a spend, a replace and an end's report alone refused; its close (with the end's report) taking the input (${pSpend.slice(0, 60)} | ${pEnded.slice(0, 60)})`);

    // A child run: an open root's, an operation of another plugin, with its parent's caller and class and a deadline within the parent's; it closes after its parent did.
    const R = newRun(), C = newRun();
    await open(R, { deadline: "now() + interval '1 minute'" });
    const child = (o: Record<string, string | null>) => open(newRun(), { parent: R.digest, plugin: "job-hunt", deadline: "now() + interval '30 seconds'", ...o });
    const ownPlugin = await child({ plugin: "professional-crm" });
    const hookChild = await child({ declaration_kind: "hook", declaration: "events", class: "background", caller_name: "hook:job-hunt", caller_key_sha256: null, caller_scope: "capture", bound: "capture" });
    const otherCaller = await child({ caller_name: "[163] someone else" });
    const otherClass = await child({ class: "background" });
    const later = await child({ deadline: "now() + interval '2 minutes'" });
    const good = await open(C, { parent: R.digest, plugin: "job-hunt", deadline: "now() + interval '30 seconds'" });
    const grandchild = await open(newRun(), { parent: C.digest, plugin: "slack-capture", deadline: "now() + interval '20 seconds'" });
    await close(R, "succeeded");
    const ofClosed = await child({});
    const childAfter = await close(C, "succeeded");
    assert(childAfter === "" && (await runRow(C)).state === "succeeded" && [ownPlugin, hookChild].every((m) => /an operation of another plugin/.test(m)) && [otherCaller, otherClass, later].every((m) => /carries its parent's caller and class/.test(m))
        && good === "" && /cannot open another \(the depth is two\)/.test(grandchild) && /parent is open and within its deadline/.test(ofClosed),
      `a child run of its own plugin, or a hook, refused; another caller, another class or a later deadline refused; a good child opened; its own child refused (the depth is two); a child of a closed parent refused, and the good child closes after its parent did (${ownPlugin.slice(0, 50)} | ${grandchild.slice(0, 50)} | ${ofClosed.slice(0, 50)})`);

    // A service principal alone holds no key digest; a task's run is background; a failure holds a code's and a name's shape.
    const shapes = await Promise.all([
      open(newRun(), { caller_name: "hook:slack-capture", caller_scope: "capture", plugin: "slack-capture", declaration_kind: "hook", declaration: "events", bound: "capture", class: "background", caller_key_sha256: null }),
      open(newRun(), { caller_name: "hook:slack-capture", caller_scope: "capture", plugin: "slack-capture", declaration_kind: "hook", declaration: "events", bound: "capture", class: "background", caller_key_sha256: KEY }),
      open(newRun(), { caller_key_sha256: null }),
      open(newRun(), { caller_name: "task:import", caller_key_sha256: null, plugin: "import", declaration_kind: "task", declaration: "nightly", class: "live" }),
    ]);
    const F = newRun();
    await open(F);
    const failures = [await close(F, "refused"), await close(F, "failed", ", failure_code = 'not a code'"), await close(F, "succeeded", ", failure_node = 'A node'"), await close(F, "failed", ", failure_node = ' padded'")];
    assert(shapes[0] === "" && [shapes[1], shapes[2]].every((m) => /coordinator_runs_caller/.test(m)) && /coordinator_runs_class/.test(shapes[3]) && failures.every((m) => /coordinator_runs_failure/.test(m)),
      `hook:<plugin> opens keyless; with a key, or a key's name without one, refused by coordinator_runs_caller; a task's live run refused by coordinator_runs_class; a refusal with no code, a code not a code's shape, a node on a success or padded refused by coordinator_runs_failure (${[...shapes, ...failures].map((m) => m.match(/"(coordinator_runs_[a-z]+)"/)?.[1] ?? m.slice(0, 40)).join(" | ")})`);
    await close(F, "succeeded");

    // Review pass 1's attacks, each refused.
    // A multi-row INSERT naming a child before its parent: the parent must be a run already opened.
    {
      const P1 = newRun(), C1 = newRun();
      const childFirst = await refused(
        `INSERT INTO coordinator_runs (id_sha256, caller_name, caller_scope, caller_key_sha256, plugin, declaration_kind, declaration, bound, class, deadline, parent_sha256)
         VALUES (decode($1, 'hex'), '[163] caller', 'write', $3, 'professional-crm', 'operation', 'add_contact', 'write', 'live', now() + interval '1 minute', decode($2, 'hex')),
                (decode($2, 'hex'), '[163] caller', 'write', $3, 'professional-crm', 'operation', 'add_contact', 'write', 'live', now() + interval '1 minute', NULL)`, [C1.digest, P1.digest, KEY]);
      const parentFirst = await refused(
        `INSERT INTO coordinator_runs (id_sha256, caller_name, caller_scope, caller_key_sha256, plugin, declaration_kind, declaration, bound, class, deadline, parent_sha256)
         VALUES (decode($2, 'hex'), '[163] caller', 'write', $3, 'professional-crm', 'operation', 'add_contact', 'write', 'live', now() + interval '1 minute', NULL),
                (decode($1, 'hex'), '[163] caller', 'write', $3, 'job-hunt', 'operation', 'add_contact', 'write', 'live', now() + interval '30 seconds', decode($2, 'hex'))`, [C1.digest, P1.digest, KEY]);
      // A run and its input in one statement, the input first: the run must already be opened.
      const R1 = newRun();
      const cte = await refused(
        `WITH r AS (INSERT INTO coordinator_runs (id_sha256, caller_name, caller_scope, caller_key_sha256, plugin, declaration_kind, declaration, bound, class, deadline)
           VALUES (decode($1, 'hex'), '[163] caller', 'write', $2, 'professional-crm', 'operation', 'add_contact', 'write', 'live', now() + interval '1 minute') RETURNING 1)
         INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256) VALUES (decode($1, 'hex'), decode($3, 'hex'), '{}'::jsonb, decode($4, 'hex'))`,
        [R1.digest, KEY, hex(R1.id), hex(sha(randomBytes(16)))]);
      assert(/a child run's parent is a run already opened/.test(childFirst) && parentFirst === "" && /an input is written for a run already opened/.test(cte),
        `a child named before its parent in one INSERT is refused, the parent first opens both; a run's input written in the statement that opens the run is refused (${childFirst.slice(0, 70)} | ${cte.slice(0, 70)})`);
      await close({ id: C1.id, digest: C1.digest }, "succeeded");
      await close({ id: P1.id, digest: P1.digest }, "succeeded");
    }
    // Times: no run opened past its deadline or in the future; fetched_at the trigger's alone; no spend, handle, close or end in the future.
    {
      const T = newRun();
      await open(T);
      await input(T);
      const times = [
        await open(newRun(), { opened_at: "'2000-01-01'", deadline: "'2000-01-02'" }),
        await open(newRun(), { opened_at: "now() + interval '1 hour'", deadline: "now() + interval '2 hours'" }),
        await run(`UPDATE coordinator_runs SET fetched_at = now() WHERE id_sha256 = $RUN`, T),
        await run(`UPDATE coordinator_run_inputs SET handle_spent_at = now() + interval '1 hour' WHERE run_sha256 = $RUN`, T),
        await run(`UPDATE coordinator_runs SET ended_at = now() + interval '1 hour' WHERE id_sha256 = $RUN`, T),
        await run(`UPDATE coordinator_runs SET state = 'succeeded', closed_at = now() + interval '1 hour' WHERE id_sha256 = $RUN`, T),
      ];
      const fetchedNull = (await runRow(T)).fetched_at === null;
      // The end's report moves forward while the run is open, never back.
      const e1 = await run(`UPDATE coordinator_runs SET ended_at = clock_timestamp() WHERE id_sha256 = $RUN`, T);
      const e2 = await run(`UPDATE coordinator_runs SET ended_at = clock_timestamp() WHERE id_sha256 = $RUN`, T);
      const eBack = await run(`UPDATE coordinator_runs SET ended_at = ended_at - interval '1 minute' WHERE id_sha256 = $RUN`, T);
      // The input compared as text: 1 written as 1.00 is a change (T2's, below; jsonb's equality takes them as one value).
      const T2 = newRun();
      await open(T2);
      await refused(`INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256) VALUES (decode($1, 'hex'), decode($2, 'hex'), '{"n": 1}'::jsonb, decode($3, 'hex'))`, [T2.digest, hex(T2.id), hex(sha(randomBytes(16)))]);
      const numeric = await run(`UPDATE coordinator_run_inputs SET input = '{"n": 1.00}'::jsonb, handle_spent_at = now() WHERE run_sha256 = $RUN`, T2);
      assert(/opened before its deadline, and not in the future/.test(times[0]) && /opened before its deadline, and not in the future/.test(times[1])
          && /fetch time is set once, to a spent handle's/.test(times[2]) && /neither in the future/.test(times[3])
          && /not recorded in the future/.test(times[4]) && /not recorded in the future/.test(times[5]) && fetchedNull
          && e1 === "" && e2 === "" && /its end only moves forward/.test(eBack) && /input and id never change/.test(numeric),
        `a run opened past its deadline or in the future, a direct fetched_at, a spend, an end or a close in the future each refused, fetched_at still unset; the end's report moves forward and not back; an input rewritten 1 to 1.00 refused (${times.map((m) => m.slice(13, 60)).join(" | ")} | ${numeric.slice(0, 60)})`);
      await close(T, "succeeded");
      await close(T2, "succeeded");
    }
    // Under REPEATABLE READ (or SERIALIZABLE) a close and an input's write are refused: the close would miss an input committed after its snapshot.
    {
      const I = newRun();
      await open(I);
      const rr = async (sql: string) => { try { await db.transaction(async (tx) => { await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`); await tx.query(sql); }); return ""; } catch (e) { return (e as Error).message.split("\n")[0]; } };
      const rrInput = await rr(`INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256) VALUES (decode('${I.digest}', 'hex'), decode('${hex(I.id)}', 'hex'), '{}'::jsonb, decode('${hex(sha(randomBytes(16)))}', 'hex'))`);
      const rrClose = await rr(`UPDATE coordinator_runs SET state = 'failed', closed_at = now() WHERE id_sha256 = decode('${I.digest}', 'hex')`);
      assert(/written under READ COMMITTED; this transaction is REPEATABLE READ/.test(rrInput) && /closed under READ COMMITTED; this transaction is REPEATABLE READ/.test(rrClose) && (await runRow(I)).state === "open",
        `under REPEATABLE READ an input's write and a close are refused, naming READ COMMITTED (${rrInput.slice(0, 70)} | ${rrClose.slice(0, 70)})`);
      await close(I, "succeeded");
    }
    // The record's callers: a hook's or a task's run is a root of its own plugin's service principal; a keyless caller is background; a hook's run is bound capture; a child's bound no wider.
    {
      const callers = [
        await open(newRun(), { caller_name: "[163] caller", plugin: "import", declaration_kind: "task", declaration: "nightly", class: "background" }),
        await open(newRun(), { caller_name: "hook:other-plugin", caller_key_sha256: null, caller_scope: "capture", plugin: "slack-capture", declaration_kind: "hook", declaration: "events", bound: "capture", class: "background" }),
        await open(newRun(), { caller_name: "task:import", caller_key_sha256: null, plugin: "professional-crm", class: "live" }),
      ];
      const RB = newRun();
      await open(RB, { bound: "read", caller_scope: "read" });
      const wider = await open(newRun(), { parent: RB.digest, plugin: "job-hunt", bound: "write", caller_scope: "read", deadline: "now() + interval '30 seconds'" });
      const same = await open(newRun(), { parent: RB.digest, plugin: "job-hunt", bound: "read", caller_scope: "read", deadline: "now() + interval '30 seconds'" });
      const RW = newRun();
      await open(RW);
      const narrower = await open(newRun(), { parent: RW.digest, plugin: "job-hunt", bound: "capture", deadline: "now() + interval '30 seconds'" });
      const serviceOp = await open(newRun(), { caller_name: "hook:slack-capture", caller_key_sha256: null, caller_scope: "capture", plugin: "professional-crm", bound: "capture", class: "background" });
      const hookWrite = await open(newRun(), { caller_name: "hook:slack-capture", caller_key_sha256: null, caller_scope: "capture", plugin: "slack-capture", declaration_kind: "hook", declaration: "events", bound: "write", class: "background" });
      assert(/coordinator_runs_bound/.test(hookWrite), `a hook's run bound write is refused by coordinator_runs_bound: a hook's run is bound capture (${hookWrite.match(/"(coordinator_runs_[a-z]+)"/)?.[1] ?? hookWrite.slice(0, 60)})`);
      assert(callers.slice(0, 2).every((m) => /coordinator_runs_declaration/.test(m)) && /coordinator_runs_class/.test(callers[2]) && /bound is no wider than its parent's/.test(wider)
          && same === "" && narrower === "" && serviceOp === "",
        `a task opened by a key, a hook by another plugin's principal refused by coordinator_runs_declaration; a keyless live run by coordinator_runs_class; a child wider than a read parent refused, the same and narrower than write opened, a hook's handler opening another plugin's operation opened (${callers.map((m) => m.match(/"(coordinator_runs_[a-z]+)"/)?.[1] ?? m.slice(0, 40)).join(" | ")} | ${wider.slice(0, 60)})`);
      await db.exec(`UPDATE coordinator_runs SET state = 'succeeded', closed_at = now() WHERE state = 'open' AND parent_sha256 IS NOT NULL`);
    }

    // Review pass 2: fetched_at is a spent handle's time however it is written (a temporary table's trigger reaches any
    // trigger depth); an unavailable close after a spend; a keyed caller's run wider than its key; the end's report after
    // the close moving forward; infinite times; a close before the fetch; a handle made before its run opened.
    {
      const H = newRun();
      await open(H);
      await input(H);
      let forged = "";
      try {
        await db.transaction(async (tx) => {
          await tx.exec(`CREATE TEMP TABLE ob1_163_poke (x int) ON COMMIT DROP`);
          await tx.exec(`CREATE FUNCTION pg_temp.ob1_163_poke() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
            UPDATE public.coordinator_runs SET fetched_at = clock_timestamp() WHERE id_sha256 = decode('${H.digest}', 'hex'); RETURN NULL; END $f$`);
          await tx.exec(`CREATE TRIGGER ob1_163_poke AFTER INSERT ON ob1_163_poke FOR EACH ROW EXECUTE FUNCTION pg_temp.ob1_163_poke()`);
          await tx.exec(`INSERT INTO ob1_163_poke VALUES (1)`);
        });
      } catch (e) { forged = (e as Error).message.split("\n")[0]; }
      const unfetched = (await runRow(H)).fetched_at === null;
      await run(`UPDATE coordinator_run_inputs SET handle_spent_at = clock_timestamp() WHERE run_sha256 = $RUN`, H);
      const unavailable = await close(H, "unavailable");
      const unknown = await close(H, "outcome_unknown");
      // The end's report after the close: set, then forward, never back.
      const after = [await run(`UPDATE coordinator_runs SET ended_at = clock_timestamp() WHERE id_sha256 = $RUN`, H),
        await run(`UPDATE coordinator_runs SET ended_at = clock_timestamp() WHERE id_sha256 = $RUN`, H),
        await run(`UPDATE coordinator_runs SET ended_at = ended_at - interval '1 second' WHERE id_sha256 = $RUN`, H)];
      const N = newRun();
      await open(N);
      const neverFetched = await close(N, "unavailable", ", failure_code = 'UNAVAILABLE'");
      const wide = await open(newRun(), { caller_scope: "read", bound: "write" });
      const capWide = await open(newRun(), { caller_scope: "capture", bound: "read" });
      const writeNarrow = await open(newRun(), { caller_scope: "write", bound: "read" });
      const infinite = await open(newRun(), { deadline: "'infinity'" });
      const E = newRun();
      await open(E);
      const early = await refused(`INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256, handle_made_at) VALUES (decode($1, 'hex'), decode($2, 'hex'), '{}'::jsonb, decode($3, 'hex'), now() - interval '1 hour')`,
        [E.digest, hex(E.id), hex(sha(randomBytes(16)))]);
      await input(E);
      await run(`UPDATE coordinator_run_inputs SET handle_spent_at = clock_timestamp() WHERE run_sha256 = $RUN`, E);
      const beforeFetch = await run(`UPDATE coordinator_runs SET state = 'succeeded', closed_at = opened_at WHERE id_sha256 = $RUN`, E);
      await close(E, "succeeded", "");
      assert(/fetch time is set once, to a spent handle's/.test(forged) && unfetched && /closes outcome_unknown or by its answer, not unavailable/.test(unavailable) && unknown === ""
          && J(after.slice(0, 2)) === J(["", ""]) && /closes once/.test(after[2]) && neverFetched === ""
          && /coordinator_runs_bound/.test(wide) && /coordinator_runs_bound/.test(capWide) && writeNarrow === "" && /coordinator_runs_times/.test(infinite)
          && /made after the run opened/.test(early) && /coordinator_runs_times/.test(beforeFetch),
        `a fetched_at written from a temporary table's trigger refused, no handle spent; after a spend an unavailable close refused by the guard and outcome_unknown closed, one never fetched closes unavailable; after the close the end's report set and moved forward, not back; a read key's run bound write, a capture key's bound read refused by coordinator_runs_bound, a write key's bound read opened; an infinite deadline and a close before the fetch refused by coordinator_runs_times; a handle made before its run opened refused (${forged.slice(0, 50)} | ${unavailable.match(/"(coordinator_runs_[a-z]+)"/)?.[1] ?? unavailable.slice(0, 40)} | ${J(after.map((m) => m.slice(0, 20)))} | ${early.slice(0, 50)})`);
    }

    // TRUNCATE refused on both, for the owner.
    const truncs = [await refused(`TRUNCATE coordinator_run_inputs`), await refused(`TRUNCATE coordinator_runs CASCADE`)];
    assert(/^coordinator_run_inputs: a truncation is refused/.test(truncs[0]) && /^coordinator_runs: a truncation is refused/.test(truncs[1]), `TRUNCATE is refused on both tables, each by its own trigger (the runs' with CASCADE, so the inputs' would refuse too) (${truncs.map((m) => m.slice(0, 50)).join(" | ")})`);

    // Retention: runs closed more than p_days ago go, a root with its children; a root whose child closed since, open runs and recent ones stay.
    const old = "now() - interval '11 days'";
    const OLD1 = newRun(), OLD2 = newRun(), OLD2C = newRun(), OLD3 = newRun(), OLD3C = newRun();
    for (const r of [OLD1, OLD2, OLD3]) await open(r, { opened_at: old, deadline: "now() + interval '1 minute'" });
    await open(OLD2C, { parent: OLD2.digest, plugin: "job-hunt", opened_at: old, deadline: "now() + interval '30 seconds'" });
    await open(OLD3C, { parent: OLD3.digest, plugin: "job-hunt", opened_at: old, deadline: "now() + interval '30 seconds'" });
    for (const r of [OLD1, OLD2C, OLD2, OLD3]) await run(`UPDATE coordinator_runs SET state = 'succeeded', closed_at = now() - interval '10 days' WHERE id_sha256 = $RUN`, r);
    const old3cClosed = await close(OLD3C, "succeeded");
    const STILL = newRun();
    await open(STILL);
    const badDays = [await refused(`SELECT prune_coordinator_runs(0)`), await refused(`SELECT prune_coordinator_runs(NULL)`)];
    const pruned = (await one<{ n: number }>(`SELECT prune_coordinator_runs(7) AS n`)).n;
    const standing = async (r: Run) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM coordinator_runs WHERE id_sha256 = decode($1, 'hex')`, [r.digest])).n;
    const stood = await Promise.all([OLD1, OLD2, OLD2C, OLD3, OLD3C, STILL, A].map(standing));
    assert(old3cClosed === "" && badDays.every((m) => /at least 1/.test(m)) && pruned === 3 && J(stood) === J([0, 0, 0, 1, 1, 1, 1]),
      `retention deletes the runs closed more than 7 days ago, a root with its child (3); a root whose child closed since stays with it, an open run and a recent one stay; 0 and NULL days refused (${pruned} ${J(stood)})`);

    // A role granted the runs group opens, writes an input, spends, closes and prunes on its own privileges; one granted every other core group holds nothing on either table.
    for (const r of ROLES) await db.exec(`DROP ROLE IF EXISTS ${r}; CREATE ROLE ${r}; GRANT USAGE ON SCHEMA public TO ${r}`);
    for (const st of grantStatements(ROLES[0], { groups: ["runs"] })) await db.exec(st);
    const others = ROLE_GRANT_GROUPS.filter((g) => g !== "runs" && g !== "community" && g !== "recipes");
    const present = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects(others)))).filter((r) => r.present).map((r) => r.name));
    for (const st of grantStatements(ROLES[1], { groups: others, present })) await db.exec(st);
    const G = newRun();
    let asRuns = "";
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${ROLES[0]}`);
        await tx.query(`INSERT INTO coordinator_runs (id_sha256, caller_name, caller_scope, caller_key_sha256, plugin, declaration_kind, declaration, bound, class, deadline)
          VALUES (decode($1, 'hex'), '[163] caller', 'write', $2, 'professional-crm', 'operation', 'add_contact', 'write', 'live', now() + interval '1 minute')`, [G.digest, KEY]);
        await tx.query(`INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256) VALUES (decode($1, 'hex'), decode($2, 'hex'), '{}'::jsonb, decode($3, 'hex'))`, [G.digest, hex(G.id), hex(sha(randomBytes(16)))]);
        // Stamped by the clock, as the REST core must: the run and its handle were made at clock_timestamp() in this
        // transaction, after its now().
        await tx.query(`UPDATE coordinator_run_inputs SET handle_spent_at = clock_timestamp() WHERE run_sha256 = decode($1, 'hex')`, [G.digest]);
        await tx.query(`UPDATE coordinator_runs SET state = 'succeeded', closed_at = clock_timestamp() WHERE id_sha256 = decode($1, 'hex')`, [G.digest]);
        await tx.query(`SELECT prune_coordinator_runs(7)`);
      });
    } catch (e) { asRuns = (e as Error).message.split("\n")[0]; }
    const privs = async (role: string) => (await one<{ p: string }>(
      `SELECT string_agg(t || ':' || p, ',' ORDER BY t, p) AS p FROM unnest(ARRAY['coordinator_runs', 'coordinator_run_inputs']) t, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p WHERE has_table_privilege($1, t, p)`, [role])).p;
    const othersRead = await (async () => { try { let n = -1; await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${ROLES[1]}`); n = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM coordinator_run_inputs`)).rows[0].n; }); return String(n); } catch (e) { return (e as Error).message.split("\n")[0]; } })();
    assert(asRuns === "" && (await runRow(G)).fetched_at !== null && (await privs(ROLES[1])) === null && /permission denied/.test(othersRead),
      `a role granted the runs group alone opens, writes an input, spends, closes and prunes; one granted every other core group holds no privilege on either table and is refused reading the inputs (${asRuns || "ran"} | ${othersRead})`);

    // A re-apply keeps every row: an open run and its input as they were.
    const K = newRun();
    await open(K);
    await input(K);
    const snapshot = async () => J([await q(`SELECT encode(id_sha256, 'hex') AS id, state, fetched_at::text, closed_at::text FROM coordinator_runs ORDER BY seq`),
      await q(`SELECT encode(run_sha256, 'hex') AS id, input, handles_made, handle_spent_at::text FROM coordinator_run_inputs ORDER BY 1`)]);
    const before = await snapshot();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await snapshot()) === before && (await functionsNamed("prune_coordinator_runs")) === 1,
      `a re-apply keeps every run and input as it was, one form of prune_coordinator_runs (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`UPDATE coordinator_runs SET state = 'outcome_unknown', closed_at = greatest(now(), opened_at) WHERE state = 'open'`).catch(() => undefined);
    await db.exec(`DELETE FROM coordinator_runs WHERE state <> 'open'`).catch(() => undefined);
    for (const r of ROLES) await db.exec(`DROP OWNED BY ${r}; DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
  }
}

console.log("\n[164] Migration 181: forget_thought and support records (SMD-5472) — forget's answer lists in support_dependents[] the thoughts whose active support record names the forgotten thought, beside irreproducible[] (the derived_from it stripped), the entries kept and read forgotten; the support reading reads a source a forget stripped from derived_from back from the ledger: [A, B] with A forgotten lists A forgotten and B standing, as with A deleted (A gone), [X] reads origin derived_from and X forgotten, not none; the view and support_dependents alike; a thought with an active record reads through it alone; a source derived_from names again listed once; a ledger element that is no id left out; a later write of derived_from honoured, by the audit log's seq after the forget's window, another forget's own work excepted, or by inference for a forget with no window; a cached audit sequence refused; the wrapper still runs as its owner, its search_path pinned, PUBLIC refused; the ledger's indexes; each comment; a re-apply a no-op");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_forget_and_support.sql")) ?? "no NNN_forget_and_support.sql";
  type J = Record<string, unknown>;
  type Of = { origin: string; state: string; entries: { source_id: string; relation: string; set: number | null; source_state: string }[]; sets: { set: number; standing: boolean }[] };
  const ACT = JSON.stringify({ name: "[164] op" });
  const thought = async (content: string, extra: Record<string, unknown> = {}) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, NULL::vector) AS r`, [`[164] ${content}`, JSON.stringify({ metadata: { source: "test" }, ...extra })])).rows[0].r.id;
  const support = async (id: string, entries: { source_id: string; relation: string; set: number | null }[]) => {
    const r = (await db.query<{ r: { ok: boolean } }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [id, JSON.stringify({ entries, coverage: "complete" })])).rows[0].r;
    if (!r.ok) throw new Error(`record_support(${id}) answered ${JSON.stringify(r)}`);
  };
  const forget = async (id: string) => (await db.query<{ r: J }>(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [id, ACT])).rows[0].r;
  const of = async (id: string) => (await db.query<{ r: Of }>(`SELECT support_of($1::uuid) AS r`, [id])).rows[0].r;
  const read = (r: Of) => r.entries.map((e) => `${e.source_id}:${e.source_state}`).join(" ");
  const viewOf = async (id: string) => (await db.query<{ s: string }>(`SELECT source_id::text || ':' || origin || ':' || relation || ':' || COALESCE(set_no::text, '-') || ':' || coverage AS s FROM thought_support_entries WHERE thought_id = $1::uuid ORDER BY source_id`, [id])).rows.map((r) => r.s);
  const dependents = async (source: string) => (await db.query<{ s: string }>(`SELECT thought_id::text || ':' || origin AS s FROM support_dependents($1::uuid) ORDER BY 1`, [source])).rows.map((r) => r.s);
  const J_ = (x: unknown) => JSON.stringify(x);
  try {
    await restoreShipped("forget_thought", "support_of", "support_dependents");

    // The shape: the wrapper carries both markers, runs as its owner with its search_path pinned (pg_temp last) and
    // PUBLIC refused; support_of carries the ledger's marker; the index; each comment names 181.
    const w = await one<{ src: string; def: boolean; cfg: string[] | null; pub: boolean; c: string }>(
      `SELECT p.prosrc AS src, p.prosecdef AS def, p.proconfig AS cfg, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, obj_description(p.oid, 'pg_proc') AS c
         FROM pg_proc p WHERE p.oid = 'forget_thought(uuid, jsonb, boolean)'::regprocedure`);
    const path = (w.cfg ?? []).find((x) => x.startsWith("search_path=")) ?? "";
    // pg_temp last and only last: one earlier would let a caller's temp table stand in (review pass 2).
    const tempLast = (cfg: string[] | null) => { const p = (cfg ?? []).find((x) => x.startsWith("search_path="))?.slice("search_path=".length).split(", ") ?? []; return p.length > 1 && p[p.length - 1] === "pg_temp" && !p.slice(0, -1).includes("pg_temp"); };
    const idx = (await one<{ d: string | null }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'thought_forgotten_irreproducible_idx'`))?.d ?? "";
    const comments = await q<{ c: string | null }>(`SELECT obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid IN ('support_of(uuid)'::regprocedure, 'support_dependents(uuid, integer)'::regprocedure)`);
    const viewComment = (await one<{ c: string | null }>(`SELECT obj_description('thought_support_entries'::regclass, 'pg_class') AS c`)).c ?? "";
    assert(w.src.includes("ob1:forget-definer") && w.src.includes("ob1:forget-lists-support-dependents") && w.def && tempLast(w.cfg) && !w.pub
        && /support_dependents\[\]/.test(w.c) && (await src("support_of(uuid)")).includes("ob1:support-reads-forgotten-sources")
        && /USING gin \(\(\(evidence -> 'irreproducible'::text\)\)\)$/.test(idx)
        && comments.length === 2 && comments.every((r) => /181 \/ SMD-5472/.test(r.c ?? "")) && /181, SMD-5472/.test(viewComment),
      `forget_thought carries 144's marker and 181's, runs as its owner, its search_path pinned with pg_temp last (${path}), PUBLIC refused; support_of reads the ledger; the ledger's index; the comments name 181`);

    // Forget A: S rests on A by a record, F2 by derived_from. The answer lists S in support_dependents and F2 in
    // irreproducible; S's entry stays, reads forgotten and its set falls.
    const A = await thought("a source a record and a digest rest on"), B = await thought("a second source");
    const S = await thought("a summary resting on the source by its record");
    await support(S, [{ source_id: A, relation: "summarises", set: 1 }, { source_id: B, relation: "summarises", set: 2 }]);
    const F2 = await thought("a digest of the source", { derived_from: [A] });
    // S2's record once named A and was replaced by one naming B alone: not listed.
    const S2 = await thought("a summary that rested on the source once");
    await support(S2, [{ source_id: A, relation: "supports", set: 1 }]);
    await support(S2, [{ source_id: B, relation: "supports", set: 1 }]);
    const fa = await forget(A);
    const sOf = await of(S);
    assert(fa.ok === true && J_(fa.support_dependents) === J_([S]) && J_(fa.irreproducible) === J_([F2])
        && read(sOf) === `${A}:forgotten ${B}:standing` && J_(sOf.sets.map((x) => `${x.set}:${x.standing}`)) === J_(["1:false", "2:true"]) && sOf.state === "supported",
      `forgetting A lists S, whose record names it, in support_dependents (not S2, whose record naming it was replaced) and F2, whose derived_from it stripped, in irreproducible; S's entry is kept and reads forgotten, its set falls, the other stands (${J_({ dep: fa.support_dependents, irr: fa.irreproducible, s: read(sOf) })})`);

    // Forgetting reads as deleting: P derived from [Af, B], Q from [Ad, B]; Af forgotten, Ad deleted.
    const Af = await thought("a source to forget"), Ad = await thought("a source to delete");
    const P = await thought("derived from a forgotten source and another", { derived_from: [Af, B] });
    const Qd = await thought("derived from a deleted source and another", { derived_from: [Ad, B] });
    await forget(Af);
    await db.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [Ad, ACT]);
    const [pOf, qOf] = [await of(P), await of(Qd)];
    const states = (r: Of) => r.entries.map((e) => e.source_state).sort().join(",");
    assert(pOf.origin === "derived_from" && qOf.origin === "derived_from" && pOf.state === "unknown" && qOf.state === "unknown"
        && read(pOf) === `${B}:standing ${Af}:forgotten` && states(qOf) === "gone,standing"
        && J_(await viewOf(P)) === J_([`${Af}:derived_from:derived_from:-:unknown`, `${B}:derived_from:derived_from:-:unknown`].sort()),
      `[Af, B] with Af forgotten reads as [Ad, B] with Ad deleted: origin derived_from, state unknown, the lost source listed (forgotten after derived_from's own, as gone), the view alike (${read(pOf)} | ${read(qOf)})`);

    // [X] with X forgotten: derived_from is emptied, and the reading still says what was lost.
    const X = await thought("a lone source");
    const Z = await thought("derived from the lone source alone", { derived_from: [X] });
    await forget(X);
    const zOf = await of(Z);
    const zDerived = (await one<{ d: unknown }>(`SELECT derived_from AS d FROM thoughts WHERE id = $1::uuid`, [Z])).d;
    assert(zOf.origin === "derived_from" && zOf.state === "unknown" && read(zOf) === `${X}:forgotten` && J_(await dependents(X)) === J_([`${Z}:derived_from`])
        && J_(await viewOf(Z)) === J_([`${X}:derived_from:derived_from:-:unknown`]) && (zDerived === null || J_(zDerived) === "[]"),
      `[X] with X forgotten: derived_from emptied (${J_(zDerived)}), and Z reads origin derived_from, X forgotten, not none; the view lists it and support_dependents(X) lists Z`);

    // A thought with an active support record reads through it alone, the ledger not read for it; a source derived_from
    // names again is listed once; a ledger element that is no id is left out.
    const A3 = await thought("a source both read"), B3 = await thought("what the record names");
    const Wr = await thought("derived from a source, resting by its record on another", { derived_from: [A3] });
    await support(Wr, [{ source_id: B3, relation: "supports", set: 1 }]);
    const A4 = await thought("a source written back");
    const Rr = await thought("derived from a source that comes back", { derived_from: [A4] });
    const fw = await forget(A3);
    await forget(A4);
    await db.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [Rr, J_([A4])]);
    await db.query(`INSERT INTO thought_forgotten (thought_id, evidence) VALUES ($1::uuid, $2::jsonb)`, ["00000000-0000-4000-8000-000000000162", J_({ irreproducible: ["not an id", Z] })]);
    const [wOf, rOf] = [await of(Wr), await of(Rr)];
    // The whole view reads on past a ledger element that is no id (a raw ledger row): the query does not raise.
    const viewAll = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM thought_support_entries`))[0].n;
    assert(J_(fw.irreproducible) === J_([Wr]) && read(wOf) === `${B3}:standing` && wOf.origin === "support" && !(await viewOf(Wr)).some((s) => s.startsWith(A3))
        && read(rOf) === `${A4}:forgotten` && rOf.entries.length === 1 && viewAll > 0 && J_(await viewOf(Rr)) === J_([`${A4}:derived_from:derived_from:-:unknown`])
        && J_(await viewOf(Z)) === J_([`${X}:derived_from:derived_from:-:unknown`, `00000000-0000-4000-8000-000000000162:derived_from:derived_from:-:unknown`].sort()),
      `a thought with an active record reads through it alone (Wr: ${read(wOf)}); a source derived_from names again was written since, so the ledger gives no pair and derived_from lists it once, by support_of and the view (Rr: ${read(rOf)}); a ledger element that is no id is left out and the view reads on`);

    // support_dependents alike (review pass 1): Wr, which reads through its record, is not listed for A3; Rr, whose
    // derived_from names A4 again, once; the raw ledger row's non-id element left out, its child listed.
    assert(!(await dependents(A3)).some((x) => x.startsWith(Wr)) && J_(await dependents(A4)) === J_([`${Rr}:derived_from`])
        && J_(await dependents("00000000-0000-4000-8000-000000000162")) === J_([`${Z}:derived_from`]),
      `support_dependents: a thought with an active record not listed by the ledger, one derived_from names again once, a ledger element that is no id left out (${J_(await dependents(A4))})`);

    // Ledger entries go after derived_from's own, by id; two ledger rows naming one pair list it once.
    const B5 = await thought("what still stands under a twice-forgotten digest");
    const [Fa, Fb] = [await thought("one stripped source"), await thought("another stripped source")];
    const T5 = await thought("derived from two forgotten sources and one standing", { derived_from: [B5, Fa, Fb] });
    await forget(Fa); await forget(Fb);
    // Fb's strip of T5 is no later write for Fa: both stay listed. Then a second ledger row for the pair (Fa, T5) at
    // the first's forgotten_at, as a forget twice under one id could leave: the pair once.
    const t5Both = await of(T5);
    await db.query(`INSERT INTO thought_forgotten (thought_id, forgotten_at, evidence) SELECT $1::uuid, forgotten_at, $2::jsonb FROM thought_forgotten WHERE thought_id = $1::uuid ORDER BY forgotten_at LIMIT 1`, [Fa, J_({ irreproducible: [T5] })]);
    const t5 = await of(T5);
    const want5 = `${B5}:standing ${[Fa, Fb].sort().map((x) => `${x}:forgotten`).join(" ")}`;
    const pairsOf5 = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_forget_stripped($1::uuid, NULL) WHERE source = $2::uuid`, [T5, Fa]))[0].n;
    assert(read(t5Both) === want5 && read(t5) === want5 && pairsOf5 === 1 && (await viewOf(T5)).filter((x) => x.startsWith(Fa)).length === 1 && (await dependents(Fa)).filter((x) => x.startsWith(T5)).length === 1,
      `a second forget's strip is no later write: both forgotten sources listed after derived_from's own, by id; two ledger rows for one pair listed once, by support_of, the view and support_dependents (${read(t5Both)})`);

    // A later write is honoured (the maintainer, 2026-12-21): once U's derived_from is changed after the forget (here
    // cleared of what the forget left), the stripped source is no longer listed, by support_of, the view or
    // support_dependents; the forget's own strip, in its transaction, is not such a write (every row above). A write
    // that changes nothing leaves no audit event, and so is not one.
    const [Ux, Uk] = [await thought("a source a later write lets go"), await thought("a source the later write drops too")];
    const U = await thought("derived from both, its provenance cleared later", { derived_from: [Ux, Uk] });
    await forget(Ux);
    const uBefore = await of(U);
    // An edit of U's text alone is no write of its derived_from: the source stays listed.
    await db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [U, "[164] derived from both, its text edited"]);
    const uEdited = await of(U);
    const [uViewEdited, uDepEdited] = [await viewOf(U), await dependents(Ux)];
    await db.query(`UPDATE thoughts SET derived_from = NULL WHERE id = $1::uuid`, [U]);
    const uAfter = await of(U);
    assert(read(uBefore) === `${Uk}:standing ${Ux}:forgotten` && read(uEdited) === read(uBefore) && uViewEdited.some((x) => x.startsWith(Ux)) && uDepEdited.includes(`${U}:derived_from`) && uAfter.origin === "none" && J_(await viewOf(U)) === "[]" && J_(await dependents(Ux)) === "[]",
      `a later write of derived_from is honoured: before it U reads ${read(uBefore)}, and after an edit of its text alone the same; after it origin none, the view and support_dependents empty (${uAfter.origin})`);

    // "Since" is the audit log's order (seq), not created_at, a transaction's start (review pass 2): a write in the
    // forget's own transaction, after it, shares its created_at and is a later write all the same. K1 derived from [Ax,
    // C1]: forget Ax, then set [C1, C2], one transaction: C1 and C2 alone. K2 from [Ay]: forget Ay (emptied), then [C1].
    const [Ax, Ay, C1, C2] = [await thought("a source forgotten mid-transaction"), await thought("another"), await thought("a first kept source"), await thought("a second kept source")];
    const K1 = await thought("derived from a source and a kept one", { derived_from: [Ax, C1] });
    const K2 = await thought("derived from a lone source", { derived_from: [Ay] });
    await db.transaction(async (tx) => {
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [Ax, ACT]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K1, J_([C1, C2])]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [Ay, ACT]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K2, J_([C1])]);
    });
    const [k1, k2] = [await of(K1), await of(K2)];
    // Forget A3x; set K3 to [B3y, D3y] (a later write for A3x); forget B3y: B3y's strip is no write for B3y's own pair, and
    // A3x stays let go: K3 reads D3y and B3y forgotten.
    const [A3x, B3y, D3y] = [await thought("a source K3 lets go"), await thought("a source K3 takes on, then forgotten"), await thought("what K3 keeps")];
    const K3 = await thought("derived from a source, then rewritten", { derived_from: [A3x, D3y] });
    await forget(A3x);
    await db.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K3, J_([B3y, D3y])]);
    await forget(B3y);
    const k3 = await of(K3);
    assert(read(k1) === [C1, C2].map((x) => `${x}:standing`).join(" ") && read(k2) === `${C1}:standing`
        && read(k3) === `${D3y}:standing ${B3y}:forgotten` && !(await dependents(A3x)).some((x) => x.startsWith(K3)) && (await dependents(B3y)).includes(`${K3}:derived_from`),
      `a write after the forget in the forget's own transaction is a later write (by seq, not created_at): K1 ${read(k1)}, K2 ${read(k2)}; a rewrite then a second forget: K3 ${read(k3)}, A3x let go, B3y forgotten`);

    // The strip is the forget's own event (at its forgotten_at), not the last removal of the source: forget S7, write
    // it back with X7, then write X7 alone. Both writes come after the strip, so S7 is let go; taking the second write's
    // removal for the strip would keep it.
    const [S7, X7] = [await thought("a source forgotten, written back, then dropped"), await thought("what stays")];
    const K7 = await thought("derived from the source and what stays", { derived_from: [S7, X7] });
    await forget(S7);
    await db.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K7, J_([S7, X7])]);
    await db.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K7, J_([X7])]);
    const k7 = await of(K7);
    assert(read(k7) === `${X7}:standing` && !(await dependents(S7)).some((x) => x.startsWith(K7)),
      `the strip is the forget's own event, not the last removal: a source written back and dropped again by later writes is let go (${read(k7)})`);

    // Review pass 3 (each forget here has its window since review pass 4; K18 below holds K9's row by inference). (a)
    // The exemption asks that the other forget listed this child: C from [A8, B8, X8]; forget A8;
    // then, in one transaction, C's derived_from set to [X8] (dropping B8) and B8 forgotten, whose ledger row does not
    // list C. The write is a later write for A8 all the same: C reads X8 alone. (b) The strip is the forget's own,
    // inserted before its delete of the source: in one transaction, forget A9, write it back to K9 with B9, then write
    // B9 alone; and, in another, drop A10 from K10, write it back, then forget it. K9 reads B9 (both writes after the
    // strip); K10 reads B10 and A10 forgotten (the writes before it). (c) A thought deleted before its forget: the
    // strip is the last removal at its time, and the child reads it forgotten.
    const [A8, B8, X8] = [await thought("a first source of C"), await thought("a second source of C"), await thought("what C keeps")];
    const C8 = await thought("C, derived from three", { derived_from: [A8, B8, X8] });
    await forget(A8);
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [C8, J_([X8])]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [B8, ACT]);
    });
    const [A9, B9, A10, B10] = [await thought("a source forgotten, then written back"), await thought("K9's kept source"), await thought("a source dropped, written back, then forgotten"), await thought("K10's kept source")];
    const K9 = await thought("K9", { derived_from: [A9, B9] });
    const K10 = await thought("K10", { derived_from: [A10, B10] });
    await db.transaction(async (tx) => {
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [A9, ACT]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K9, J_([A9, B9])]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K9, J_([B9])]);
    });
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K10, J_([B10])]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K10, J_([A10, B10])]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [A10, ACT]);
    });
    const G11 = await thought("a source deleted, then forgotten, under a digest");
    const K11 = await thought("K11", { derived_from: [G11] });
    await db.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [G11, ACT]);
    await forget(G11);
    const [c8, k9, k10, k11] = [await of(C8), await of(K9), await of(K10), await of(K11)];
    assert(read(c8) === `${X8}:standing` && read(k9) === `${B9}:standing` && read(k10) === `${B10}:standing ${A10}:forgotten` && read(k11) === `${G11}:forgotten`
        && !(await dependents(A8)).some((x) => x.startsWith(C8)) && !(await dependents(A9)).some((x) => x.startsWith(K9)) && (await dependents(A10)).includes(`${K10}:derived_from`),
      `the exemption only for a forget that listed the child (C ${read(c8)}); the strip the forget's own, before its delete: written back and dropped after it (K9 ${read(k9)}), dropped and written back before it (K10 ${read(k10)}); a source deleted before its forget (K11 ${read(k11)})`);

    // Review pass 4: each forget records its window in the audit log, so the reading need not guess the strip.
    // (a) A delete, a forget and a rewrite of K12, one transaction: the rewrite comes after the forget's window, a later
    // write. (b) Forget A13, write it back to K13 (reinstated), forget it again, one transaction: two ledger rows at one
    // forgotten_at, each with its own window, the re-add between them; A13 reads forgotten. (c) A pair whose window is
    // gone (a forget from before 181 has none) reads the same by inference.
    const [G12, Y12] = [await thought("a source deleted then forgotten in one transaction"), await thought("what K12 is rewritten to")];
    const K12 = await thought("K12", { derived_from: [G12] });
    await db.transaction(async (tx) => {
      await tx.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [G12, ACT]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [G12, ACT]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K12, J_([Y12])]);
    });
    const [A13, B13] = [await thought("a source forgotten twice in one transaction"), await thought("K13's other source")];
    const a13text = (await one<{ c: string }>(`SELECT content AS c FROM thoughts WHERE id = $1::uuid`, [A13])).c;
    const K13 = await thought("K13", { derived_from: [A13, B13] });
    await db.transaction(async (tx) => {
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [A13, ACT]);
      await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
      await tx.query(`INSERT INTO thoughts (id, content, metadata) VALUES ($1::uuid, $2, '{"source":"test"}'::jsonb)`, [A13, a13text]);
      await tx.query(`SELECT set_config('ob1.reinstate_forgotten', '', true)`);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K13, J_([A13, B13])]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [A13, ACT]);
    });
    const windows13 = await q<{ lo: string; hi: string }>(`SELECT w.seq_lo::text AS lo, w.seq_hi::text AS hi FROM thought_forget_windows w JOIN thought_forgotten g ON g.id = w.ledger_id WHERE g.thought_id = $1::uuid ORDER BY w.seq_lo`, [A13]);
    const [k12, k13] = [await of(K12), await of(K13)];
    const pBefore = read(await of(P));
    await db.query(`DELETE FROM thought_forget_windows WHERE ledger_id IN (SELECT id FROM thought_forgotten WHERE thought_id = $1::uuid)`, [Af]);
    const pLegacy = read(await of(P));
    assert(read(k12) === `${Y12}:standing` && read(k13) === `${B13}:standing ${A13}:forgotten` && windows13.length === 2 && windows13.every((w) => BigInt(w.lo) < BigInt(w.hi))
        && BigInt(windows13[0].hi) <= BigInt(windows13[1].lo) && pLegacy === pBefore && pBefore === `${B}:standing ${Af}:forgotten`,
      `each forget's window: a delete, a forget and a rewrite in one transaction honour the rewrite (K12 ${read(k12)}); forgotten twice in one transaction, two windows, the source forgotten (K13 ${read(k13)}); a pair with no window (as before 181) reads the same by inference (${pLegacy})`);

    // Review pass 5. (a) A page re-rendered by the forget, its section on [A14, C14] deleted: the page's derived_from
    // moves twice inside the forget's window (the strip, then the re-render), its own work, so A14 reads forgotten. (b) A
    // window is the new ledger row's, not an older windowless one's: X15 forgotten, its window removed (as before 181),
    // reinstated, forgotten again: the newest ledger row has the window, the older none.
    const [A14, B14, C14] = [await thought("a page's forgotten source"), await thought("a page's standing source"), await thought("a source beside it in one section")];
    const pg = (await one<{ r: Record<string, unknown> }>(`SELECT upsert_page($1, $2) AS r`, [`[164]-page-${A14.slice(0, 8)}`, "[164] a page built on a forgotten thought"])).r;
    const P14 = String(pg.page_id ?? pg.id);
    await one(`SELECT write_page_section($1::uuid, 's1', 'one', 'generated', NULL, '{}'::jsonb, $2::uuid[]) AS r`, [P14, [A14, C14]]);
    await one(`SELECT write_page_section($1::uuid, 's2', 'two', 'generated', NULL, '{}'::jsonb, $2::uuid[]) AS r`, [P14, [B14]]);
    await forget(A14);
    const p14 = await of(P14);
    const X15 = await thought("a source forgotten before 181, reinstated, forgotten again");
    const x15text = (await one<{ c: string }>(`SELECT content AS c FROM thoughts WHERE id = $1::uuid`, [X15])).c;
    await forget(X15);
    await db.query(`DELETE FROM thought_forget_windows WHERE ledger_id IN (SELECT id FROM thought_forgotten WHERE thought_id = $1::uuid)`, [X15]);
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
      await tx.query(`INSERT INTO thoughts (id, content, metadata) VALUES ($1::uuid, $2, '{"source":"test"}'::jsonb)`, [X15, x15text]);
    });
    // An older windowless row whose id sorts first (review pass 6): a window matched by thought alone, ORDER BY id, would
    // land on it every run, not by the luck of two random ids.
    await db.query(`INSERT INTO thought_forgotten (id, thought_id, forgotten_at, evidence) VALUES ($1::uuid, $2::uuid, now() - interval '1 day', '{}'::jsonb)`,
      [`00000000-${X15.slice(9)}`, X15]);
    await forget(X15);
    const rows15 = await q<{ w: boolean }>(`SELECT EXISTS (SELECT 1 FROM thought_forget_windows w WHERE w.ledger_id = g.id) AS w FROM thought_forgotten g WHERE g.thought_id = $1::uuid ORDER BY g.forgotten_at`, [X15]);
    assert(read(p14) === `${B14}:standing ${A14}:forgotten` && J_(rows15.map((r) => r.w)) === J_([false, false, true]),
      `a page the forget re-rendered reads its forgotten source (${read(p14)}); a second forget's window is its own ledger row's, not an older windowless one's (${J_(rows15.map((r) => r.w))})`);

    // Review pass 6: a forget that records no window made after 181's (144's wrapper re-applied by hand, or the body
    // called directly; here its window row removed): its strip of K is no later write for the pair 181's forget left,
    // so A still reads forgotten beside B.
    const [A16, B16] = [await thought("a source forgotten with a window"), await thought("a source forgotten without one")];
    const K16 = await thought("derived from both", { derived_from: [A16, B16] });
    await forget(A16);
    await forget(B16);
    await db.query(`DELETE FROM thought_forget_windows WHERE ledger_id IN (SELECT id FROM thought_forgotten WHERE thought_id = $1::uuid)`, [B16]);
    const k16 = await of(K16);
    assert(read(k16).split(" ").sort().join(" ") === [`${A16}:forgotten`, `${B16}:forgotten`].sort().join(" "),
      `a windowless forget's strip, after a windowed one, is no later write for the windowed one's pair: both sources read forgotten (${read(k16)})`);

    // Review pass 6, the inference (what a brain upgraded to 181 reads for every forget before it), each forget's window
    // removed. (a) K17 from [A17, B17], both forgotten: B17's strip is no later write for A17's pair, so both read
    // forgotten. (b) K18 from [A18, B18]: in one transaction, forget A18, write it back with B18, then write B18 alone; the
    // strip is the removal before A18's delete, so both writes come after it and A18 is let go.
    const windowless = async (...ids: string[]) =>
      db.query(`DELETE FROM thought_forget_windows WHERE ledger_id IN (SELECT id FROM thought_forgotten WHERE thought_id = ANY($1::uuid[]))`, [ids]);
    const [A17, B17] = [await thought("a first source forgotten before 181"), await thought("a second one")];
    const K17 = await thought("derived from both, read by inference", { derived_from: [A17, B17] });
    await forget(A17);
    await forget(B17);
    await windowless(A17, B17);
    const [A18, B18] = [await thought("a source forgotten before 181, then written back"), await thought("K18's kept source")];
    const K18 = await thought("K18", { derived_from: [A18, B18] });
    await db.transaction(async (tx) => {
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [A18, ACT]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K18, J_([A18, B18])]);
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [K18, J_([B18])]);
    });
    await windowless(A18);
    const [k17, k18] = [await of(K17), await of(K18)];
    // (c) The window's lower bound: C19 from [A19, B19]; forget A19; then, in one transaction, C19 set to [B19, D19] and
    // B19 forgotten. The write is in B19's transaction but before B19's window, so it is a later write for A19: C19
    // reads D19 and B19 forgotten, A19 let go.
    const [A19, B19, D19] = [await thought("C19's first source"), await thought("C19's second source"), await thought("what C19 takes on")];
    const C19 = await thought("C19", { derived_from: [A19, B19] });
    await forget(A19);
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [C19, J_([B19, D19])]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [B19, ACT]);
    });
    const c19 = await of(C19);
    assert(read(k17).split(" ").sort().join(" ") === [`${A17}:forgotten`, `${B17}:forgotten`].sort().join(" ")
        && read(k18) === `${B18}:standing` && read(c19) === `${D19}:standing ${B19}:forgotten`,
      `by inference, another forget's strip is no later write (K17 ${read(k17)}) and writes after the forget in its transaction are (K18 ${read(k18)}); a write in another forget's transaction before its window is a later write (C19 ${read(c19)})`);

    // 181 refuses an audit sequence that caches values, naming the remedy that mends it (review pass 6: the generic
    // re-apply hint could not).
    const seq = (await one<{ s: string }>(`SELECT pg_get_serial_sequence('thought_audit', 'seq') AS s`)).s;
    await db.exec(`ALTER SEQUENCE ${seq} CACHE 20`);
    let cached: string;
    try { cached = await reapply(file).then(() => "applied", (e) => String((e as Error).message) + " | " + String((e as { hint?: string }).hint ?? "")); }
    finally { await db.exec(`ALTER SEQUENCE ${seq} CACHE 1`); }
    assert(/needs thought_audit\.seq's sequence to hand out one value at a time \(CACHE 1\)[^|]* caches 20 \| As the schema's owner: ALTER SEQUENCE \S+ CACHE 1; then run bun migrate\.ts again/.test(cached),
      `a cached audit sequence is refused by name (${cached.slice(0, 200)})`);

    // The helper runs as its owner, its search_path pinned, EXECUTE PUBLIC's: a role with no privilege on the audit log
    // reads support_of through it, and one with none on the ledger reads support_dependents.
    const hp = await one<{ def: boolean; cfg: string[] | null; pub: boolean; c: string }>(
      `SELECT p.prosecdef AS def, p.proconfig AS cfg, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'ob1_forget_stripped(uuid, uuid)'::regprocedure`);
    const pair = await one<{ def: boolean; cfg: string[] | null; pub: boolean }>(
      `SELECT p.prosecdef AS def, p.proconfig AS cfg, has_function_privilege('public', p.oid, 'EXECUTE') AS pub FROM pg_proc p WHERE p.oid = 'ob1_forget_pair_stands(uuid, uuid, timestamptz, uuid)'::regprocedure`);
    const ROLE = "ob1_162_reader";
    await db.exec(`DROP ROLE IF EXISTS ${ROLE}; CREATE ROLE ${ROLE}; GRANT SELECT ON thoughts, thought_facets, ob1_superseded_by, thought_forgotten, subject_repo_settings TO ${ROLE}`);
    let asReader = "";
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${ROLE}`);
        asReader = read((await tx.query<{ r: Of }>(`SELECT support_of($1::uuid) AS r`, [P])).rows[0].r);
      });
    } catch (e) { asReader = `raised: ${(e as Error).message.split("\n")[0]}`; }
    await db.exec(`REVOKE SELECT ON thought_forgotten FROM ${ROLE}`);
    let depAsReader = "";
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${ROLE}`);
        depAsReader = J_((await tx.query<{ s: string }>(`SELECT thought_id::text || ':' || origin AS s FROM support_dependents($1::uuid) ORDER BY 1`, [X])).rows.map((r) => r.s));
      });
    } catch (e) { depAsReader = `raised: ${(e as Error).message.split("\n")[0]}`; }
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    assert(hp.def && tempLast(hp.cfg) && hp.pub && !pair.def && tempLast(pair.cfg) && pair.pub && /Migration 181 \/ SMD-5472\.$/.test(hp.c)
        && asReader === `${B}:standing ${Af}:forgotten` && depAsReader === J_([`${Z}:derived_from`]),
      `ob1_forget_stripped runs as its owner, pinned, PUBLIC's; ob1_forget_pair_stands, which it calls, as its caller, pinned: a role with no audit privilege reads support_of (${asReader}), one with no ledger privilege support_dependents (${depAsReader})`);

    // A thought deleted before its forget (gone): the answer still lists the records resting on it.
    const Gd = await thought("a source deleted, then forgotten");
    const S3 = await thought("resting on the deleted source by its record");
    await support(S3, [{ source_id: Gd, relation: "supports", set: 1 }]);
    await db.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [Gd, ACT]);
    const fg = await forget(Gd);
    assert(fg.ok === true && fg.gone === true && J_(fg.support_dependents) === J_([S3]), `a thought deleted before its forget: gone, and support_dependents still lists ${S3} (${J_(fg.support_dependents)})`);

    // Answers that are no forget carry no list and record no window: NOT_FOUND, and FORGOTTEN for one forgotten already.
    const windowsBefore = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_forget_windows`)).n;
    const nf = await forget("00000000-0000-4000-8000-0000000a0162");
    const again = await forget(A);
    const windowsAfter = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_forget_windows`)).n;
    assert(nf.ok === false && nf.error === "NOT_FOUND" && !("support_dependents" in nf) && again.ok === false && again.error === "FORGOTTEN" && !("support_dependents" in again)
        && windowsAfter === windowsBefore,
      `a refusal carries no support_dependents and records no window, NOT_FOUND and FORGOTTEN alike (${J_([nf.error, again.error])})`);

    // A re-apply is a no-op: every body and setting, the view's definition, the indexes and the windows as they were.
    const HELPERS = ["forget_thought(uuid, jsonb, boolean)", "support_of(uuid)", "support_dependents(uuid, integer)", "ob1_forget_stripped(uuid, uuid)", "ob1_forget_pair_stands(uuid, uuid, timestamptz, uuid)"];
    const bodies = async () => J_([...(await Promise.all(HELPERS.map((f) => src(f)))),
      (await q<{ c: string[] | null }>(`SELECT proconfig AS c FROM pg_proc WHERE oid = ANY($1::regprocedure[]) ORDER BY oid::regprocedure::text`, [HELPERS])).map((r) => r.c),
      (await one<{ d: string }>(`SELECT pg_get_viewdef('thought_support_entries'::regclass) AS d`)).d,
      (await q<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname IN ('thought_forgotten_irreproducible_idx', 'thought_forgotten_at_idx') ORDER BY indexname`)).map((r) => r.d),
      (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_forget_windows`)).n]);
    const before = await bodies();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await bodies()) === before && (await functionsNamed("forget_thought")) === 1 && (await functionsNamed("support_of")) === 1
        && (await functionsNamed("ob1_forget_pair_stands")) === 1 && JSON.parse(before)[7].length === 2,
      `a re-apply is a no-op: the five bodies and their settings, the view, both indexes and the windows, one form of each (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[164]%'`).catch(() => undefined);
  }
}

console.log("\n[165] Migration 182: a derived_from source in no set (SMD-5645) — the validator admits a derived_from entry with set null, as a contradicting one, and nothing else in no set; record_support writes such an entry's omitted set null, compares it, reads the record state none, and says no consulted source fell a set; a source still at most once in no set; a numbered derived_from still a set; each comment; a re-apply a no-op");
{
  const file = files.find((f) => /^\d{3}_derived_from_no_set\.sql$/.test(f)) ?? "no NNN_derived_from_no_set.sql";
  const J = (v: unknown) => JSON.stringify(v);
  const thought = async (content: string) => (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, '{}'::jsonb) RETURNING id::text AS id`, [`[165] ${content}`])).id;
  type Answer = { ok: boolean; error?: string; reason?: string; state?: string; sets?: number; fallen?: { source_id: string }[]; unchanged?: boolean };
  const record = async (id: string, entries: Record<string, unknown>[], coverage = "unknown") =>
    (await one<{ r: Answer }>(`SELECT record_support($1::uuid, $2::jsonb) AS r`, [id, J({ entries, coverage })])).r;
  const stored = async (id: string) => (await one<{ p: { entries: { source_id: string; set: number | null; relation: string }[] } }>(
    `SELECT payload AS p FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'support' AND valid_until IS NULL AND superseded_by IS NULL`, [id]))?.p;
  try {
    await reapply(file.slice(0, 3));
    const a = await thought("a source"), b = await thought("another source"), d = await thought("a summary of both");
    // A derived_from entry in no set, given null and omitted: written, stored null, the record state none.
    const noSet = await record(d, [{ source_id: a, relation: "derived_from", set: null }, { source_id: b, relation: "derived_from" }]);
    const kept = await stored(d);
    const read = (await one<{ r: { state: string; sets: unknown[]; entries: { set: number | null }[] } }>(`SELECT support_of($1::uuid) AS r`, [d])).r;
    assert(noSet.ok === true && noSet.state === "none" && noSet.sets === 0 && J(kept?.entries.map((e) => e.set)) === "[null,null]"
        && read.state === "none" && read.sets.length === 0 && read.entries.every((e) => e.set === null),
      `a derived_from entry in no set, given null or omitted, is written with set null; the record reads state none, no set judged (${J({ noSet, kept: kept?.entries })})`);
    // Sent again: unchanged (the pre-check compares the entries). Twice in no set: refused, as twice in a set is.
    const again = await record(d, [{ source_id: a, relation: "derived_from", set: null }, { source_id: b, relation: "derived_from", set: null }]);
    const twice = await record(d, [{ source_id: a, relation: "derived_from", set: null }, { source_id: a.toUpperCase(), relation: "derived_from", set: null }]);
    assert(again.ok === true && again.unchanged === true && twice.ok === false && twice.error === "BAD_RECORD" && /named once in a set: entry 2 names .* again in no set/.test(twice.reason ?? ""),
      `the same record again is unchanged; one source twice in no set is refused BAD_RECORD, its reason naming the second entry (${J({ again, twice })})`);
    // Every other relation still needs a set, a contradicting source still none; a numbered derived_from is a set still.
    const supportsNoSet = await record(d, [{ source_id: a, relation: "supports", set: null }]);
    const contradictsSet = await record(d, [{ source_id: a, relation: "contradicts", set: 1 }]);
    const numbered = await record(d, [{ source_id: a, relation: "derived_from", set: 1 }]);
    assert(supportsNoSet.ok === false && /belongs to a set: a whole number from 1 to 200 \(null for contradicts and derived_from alone\)/.test(supportsNoSet.reason ?? "")
        && contradictsSet.ok === false && /a contradicting source belongs to no set/.test(contradictsSet.reason ?? "")
        && numbered.ok === true && numbered.state === "supported" && numbered.sets === 1,
      `a supports entry in no set is refused, its reason naming both relations that may be; a contradicting source in a set is refused; a derived_from source in set 1 is a set, judged (${J([supportsNoSet.reason, contradictsSet.reason, numbered.state])})`);
    // A consulted source that falls: not said to fell a set, and the record stays state none.
    const e = await thought("a summary of the first, which is then replaced");
    await record(e, [{ source_id: a, relation: "derived_from", set: null }]);
    const a2 = await thought("the source, corrected");
    await db.query(`UPDATE thoughts SET supersedes = $1::uuid WHERE id = $2::uuid`, [a, a2]);
    const afterFall = await record(e, [{ source_id: a, relation: "derived_from", set: null }]);
    assert(afterFall.ok === true && afterFall.state === "none" && J(afterFall.fallen) === "[]",
      `a derived_from source in no set that is superseded is not said to fell a set, and the record stays state none (${J(afterFall)})`);
    // The sentinel, both comments, and a re-apply that changes no stored record.
    const validatorSrc = (await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'thought_facets_validate()'::regprocedure`)).s;
    const writerSrc = (await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'record_support(uuid, jsonb)'::regprocedure`)).s;
    const vNote = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, ["thought_facets_validate()"])).c ?? "";
    const rNote = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, ["record_support(uuid, jsonb)"])).c ?? "";
    const before = J(await q(`SELECT id, payload FROM thought_facets WHERE kind = 'support' ORDER BY id`));
    await reapply(file.slice(0, 3));
    assert(/ob1:derived-from-in-no-set/.test(validatorSrc) && /ob1:derived-from-in-no-set/.test(writerSrc) && /ob1:support-facet/.test(validatorSrc) && /ob1:link-facet/.test(validatorSrc)
        && /derived_from: a source consulted, in no set, listed and not judged/.test(vNote) && /\b182\b/.test(vNote)
        && /A derived_from entry may be in no set since 182/.test(rNote)
        && J(await q(`SELECT id, payload FROM thought_facets WHERE kind = 'support' ORDER BY id`)) === before,
      `the validator and the writer carry 182's sentinel, the validator its earlier ones; both comments say a derived_from source may be in no set; a re-apply changes no stored record`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

console.log("\n[166] Migration 183: the valid window on the reads — ob1_windows_of and thought_validity carried with the window, each commented naming 183 and holding its sentinel; a thought's window from its valid_from, else its created_at, until null while open, and closed_by the earliest-starting thought whose pointer names it (ties by id), not 068's newest, null while open; the window lagging a pointer moved until the pass runs, closed_by then null; thought_validity carrying the window beside the state and moving none, its body and comment the partly settled file's but for the window; an id that is no thought with no window; a re-apply a no-op (SMD-2011)");
{
  const file = files.find((f) => /^\d{3}_window_reads\.sql$/.test(f)) ?? "no NNN_window_reads.sql";
  const NUM = file.slice(0, 3);
  const markFile = files.find((f) => f.endsWith("_partly_settled.sql")) ?? "no _partly_settled.sql";
  const J = (v: unknown) => JSON.stringify(v);
  type W = { thought_id: string; valid_from: string | null; valid_until: string | null; closed_by: string | null };
  type Win = { from: string | null; until: string | null; closed_by: string | null };
  type V = { id: string; found: boolean; validity?: { state: string; found: string; records: { kind?: string; superseded_by?: string }[]; window?: Win | null } };
  // Each time as UTC text, whatever the session's zone.
  const utc = (c: string) => `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ${c}`;
  const windows = async (ids: string[]) => q<W>(`SELECT thought_id::text, ${utc("valid_from")}, ${utc("valid_until")}, closed_by::text FROM ob1_windows_of($1::uuid[]) ORDER BY 1`, [ids]);
  const win = async (id: string) => (await windows([id]))[0];
  const read = async (ids: string[]) => (await one<{ r: { thoughts: V[] } }>(`SELECT thought_validity($1::uuid[]) AS r`, [ids])).r.thoughts;
  const drain = async () => { for (let i = 0; i < 20 && (await one<{ r: { queued: number } }>(`SELECT ob1_close_windows(10000) AS r`)).r.queued > 0; i++); };
  const at = async (id: string, created: string) => db.query(`UPDATE thoughts SET created_at = $2::timestamptz WHERE id = $1::uuid`, [id, created]);
  const cap = captureAs(166);
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  try {
    await restoreShipped("thought_validity", "ob1_close_windows");
    await drain();

    // The shape: two functions, this file the last definer of both, STABLE and SECURITY INVOKER, commented naming
    // this file, each holding its sentinel.
    const meta = await q<{ n: string; d: boolean; v: string }>(`SELECT p.proname AS n, p.prosecdef AS d, p.provolatile AS v FROM pg_proc p
      WHERE p.oid IN ('ob1_windows_of(uuid[])'::regprocedure, 'thought_validity(uuid[])'::regprocedure) ORDER BY 1`);
    const winComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, ["ob1_windows_of(uuid[])"])).c ?? "";
    const valComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, ["thought_validity(uuid[])"])).c ?? "";
    assert(definedIn(file).join() === "ob1_windows_of,thought_validity"
        && meta.length === 2 && meta.every((m) => m.d === false && m.v === "s") && (await functionsNamed("thought_validity")) === 1
        && new RegExp(`Migration ${NUM}(; \\d{3})* / SMD-2011\\.$`).test(winComment) && new RegExp(`Since migration ${NUM} \\(SMD-2011\\) validity carries window beside its state`).test(valComment)
        && /validity:\{state, found, records, settled, window\}/.test(valComment)
        && /ob1:window-closed-by-the-earliest/.test(await src("ob1_windows_of(uuid[])")) && /ob1:validity-carries-the-window/.test(await src("thought_validity(uuid[])")),
      `ob1_windows_of and thought_validity: the two functions this file defines, STABLE and SECURITY INVOKER, commented naming ${NUM}, each with its sentinel (${J(meta)}; ${lastDefinerOf("thought_validity")})`);

    // Nothing else of thought_validity moves: this file's is the partly settled file's verbatim but for the window's
    // three pieces, each taken out by its own text, a piece not found counting against the row ([150]'s rule), and
    // its comment is that file's with the key named in the answer's shape and one sentence after.
    const text = (f: string) => readFileSync(join(MIGRATIONS, f), "utf8");
    const validityIn = (f: string) => { const x = text(f); const i = x.indexOf("CREATE OR REPLACE FUNCTION thought_validity("); return i < 0 ? `no thought_validity in ${f}` : x.slice(i, x.indexOf("\n$$;\n", i)); };
    const commentIn = (f: string) => { const x = text(f); const i = x.indexOf("COMMENT ON FUNCTION thought_validity(uuid[]) IS\n"); return i < 0 ? `no comment on thought_validity in ${f}` : x.slice(i, x.indexOf("';\n", i) + 3); };
    const less = (whole: string, pieces: [string, string][]) => {
      let out = whole, found = 0;
      for (const [piece, without] of pieces) { const next = out.replace(piece, without); if (next !== out) found++; out = next; }
      return { out, found };
    };
    const PIECES: [string, string][] = [
      ["  -- The valid window (183): a found thought's, as ob1_windows_of reads it.\n  v_window    jsonb;\n", ""],
      [[
        "    -- ob1:validity-carries-the-window — a CONTRACT SENTINEL, not prose (the",
        "    -- 014 convention), read by db/test-schema.ts and by preflight's",
        "    -- validity row, which takes it for \"this body carries the window\"",
        "    -- (SMD-2011, migration 183). The thought's valid window, beside its",
        "    -- validity state as the partly settled mark is, and moving none: no",
        "    -- state, found level or record reads it. ob1_windows_of's rule, the",
        "    -- one the server's labels read, written out here so the read needs no",
        "    -- function beside thoughts (review pass 1): from (valid_from, else",
        "    -- created_at), until (NULL while open) and closed_by (the",
        "    -- earliest-starting thought whose pointer names it, ties by id).",
        "    -- test-schema holds the two to one answer. It lags the pointer until",
        "    -- sleep's window pass runs (179). Null where the row went between the",
        "    -- two reads.",
        "    SELECT jsonb_build_object('from', COALESCE(t.valid_from, t.created_at), 'until', t.valid_until,",
        "             'closed_by', CASE WHEN t.valid_until IS NULL THEN NULL",
        "                               ELSE (SELECT s.id FROM thoughts s WHERE s.supersedes = t.id",
        "                                      ORDER BY COALESCE(s.valid_from, s.created_at), s.id LIMIT 1) END)",
        "      INTO v_window FROM thoughts t WHERE t.id = v_id;",
        "", ""].join("\n"), ""],
      [", 'records', v_vrecs, 'window', v_window),", ", 'records', v_vrecs),"],
    ];
    const COMMENT_PIECES: [string, string][] = [
      ["validity:{state, found, records, settled, window}", "validity:{state, found, records, settled}"],
      [" Since migration 183 (SMD-2011) validity carries window beside its state: {from (valid_from, else created_at), until (null while open), closed_by (the earliest-starting thought whose supersedes names it; null while open)}, as ob1_windows_of reads it; null where the row went during the call. It moves no state, and lags its pointer until sleep''s window pass runs (179). The body writes the rule out and calls no function for it.';\n", "';\n"],
    ];
    const asMark = less(validityIn(file), PIECES), commentAsMark = less(commentIn(file), COMMENT_PIECES);
    assert(asMark.out === validityIn(markFile) && asMark.found === PIECES.length && commentAsMark.out === commentIn(markFile) && commentAsMark.found === COMMENT_PIECES.length,
      `this file's thought_validity is ${markFile.slice(0, 3)}'s verbatim but for the window's ${PIECES.length} pieces, each there whole, and its comment is that file's with the key named and one sentence after (${asMark.found}/${PIECES.length}, ${commentAsMark.found}/${COMMENT_PIECES.length})`);

    // The rule. A is superseded by B (a month later) and by C (two months later): open until the pass runs, then
    // closed at B's start by B, the earliest, where 068's pointer record names C, the newest. B and C stay open.
    // Review pass 1: the validity read writes ob1_windows_of's rule out, so the two are held to one answer at every
    // state below (open, closed, a stated start, a tie, a pointer cleared before the pass, reopened, closed again).
    const tsOf = (x: string | null | undefined) => (x == null ? null : new Date(x).toISOString());
    const parted: string[] = [];
    let compared = 0;
    const agree = async (state: string, ids: string[]) => {
      const rule = await windows(ids), v = await read(ids);
      for (const r of rule) {
        compared++;
        const w = v.find((t) => t.id === r.thought_id)?.validity?.window;
        if (!(tsOf(w?.from) === tsOf(r.valid_from) && tsOf(w?.until) === tsOf(r.valid_until) && (w?.closed_by ?? null) === r.closed_by)) parted.push(`${state}: ${r.thought_id} ${J(w)} against ${J(r)}`);
      }
    };
    const A = await cap("[166] the exporter ships on Friday", { name: "[166] op" });
    const B = await cap("[166] the exporter ships on Monday", { name: "[166] op" }, A);
    const C = await cap("[166] the exporter shipped on Tuesday", { name: "[166] op" }, A);
    await at(A, "2026-01-01T00:00:00Z"); await at(B, "2026-02-01T00:00:00Z"); await at(C, "2026-03-01T00:00:00Z");
    const lagging = await win(A);
    await agree("open", [A, B, C]);
    await drain();
    const [wA, wB, wC] = [await win(A), await win(B), await win(C)];
    await agree("closed", [A, B, C]);
    const vA = (await read([A]))[0];
    const pointer = vA.validity?.records.find((r) => r.kind === "pointer");
    assert(lagging.valid_until === null && lagging.closed_by === null
        && wA.valid_from === "2026-01-01T00:00:00Z" && wA.valid_until === "2026-02-01T00:00:00Z" && wA.closed_by === B
        && pointer?.superseded_by === C && wB.valid_until === null && wB.closed_by === null && wC.valid_until === null && wC.closed_by === null,
      `a thought's window opens at its capture with no stated start, closes at the pass at its earliest superseder's start, closed by that one (not 068's newest, which the pointer record names), and the superseders stay open (${J({ lagging, wA, pointer: pointer?.superseded_by === C, wB: wB.valid_until })})`);

    // A stated start (valid_from) is the window's from, and the superseder's stated start is the close; two
    // superseders starting at one time close it by the lower id.
    await db.query(`UPDATE thoughts SET valid_from = '2025-12-25T00:00:00Z' WHERE id = $1::uuid`, [A]);
    await db.query(`UPDATE thoughts SET valid_from = '2026-01-15T00:00:00Z' WHERE id = ANY($1::uuid[])`, [[B, C]]);
    await drain();
    const stated = await win(A);
    await agree("stated and tied", [A, B, C]);
    const lower = [B, C].sort()[0];
    assert(stated.valid_from === "2025-12-25T00:00:00Z" && stated.valid_until === "2026-01-15T00:00:00Z" && stated.closed_by === lower,
      `a stated start is the window's from; superseders starting together close it by the lower id (${J(stated)}; lower ${lower})`);

    // The lag: both pointers cleared, the window stays closed with no closed_by until the pass reopens it.
    await db.query(`UPDATE thoughts SET supersedes = NULL WHERE id = ANY($1::uuid[])`, [[B, C]]);
    const cleared = await win(A);
    await agree("cleared", [A, B, C]);
    await drain();
    const reopened = await win(A);
    await agree("reopened", [A, B, C]);
    assert(cleared.valid_until === "2026-01-15T00:00:00Z" && cleared.closed_by === null && reopened.valid_until === null && reopened.closed_by === null,
      `a closed window whose pointers are cleared stays closed with no closed_by until the pass reopens it (${J({ cleared, reopened })})`);

    // Closed again: B's pointer set back on A, the pass closes A's window by B; the two reads agreed at every state.
    await db.query(`UPDATE thoughts SET supersedes = $2::uuid WHERE id = $1::uuid`, [B, A]);
    await drain();
    await agree("closed again", [A, B, C]);
    assert(compared === 18 && parted.length === 0,
      `the validity read's window and ob1_windows_of's agree for every thought at every state: open, closed, a stated start with a tie, a pointer cleared before the pass, reopened, closed again (${compared} compared; ${parted.join(" | ").slice(0, 400)})`);
    // …and the validity read stands with the function gone (review pass 1: it called the function, so with that
    // dropped or closed to the role every validity and revalidate call failed, where the pages answer window: null).
    await db.exec(`ALTER FUNCTION ob1_windows_of(uuid[]) RENAME TO ob1_windows_of_away_166`);
    let without: V[] | string = "not read";
    try { without = await read([A]); } catch (e) { without = (e as Error).message; } finally { await db.exec(`ALTER FUNCTION ob1_windows_of_away_166(uuid[]) RENAME TO ob1_windows_of`); }
    assert(Array.isArray(without) && without[0].validity?.window?.closed_by === B && without[0].validity?.state === "superseded",
      `the validity read answers with its window where ob1_windows_of is gone: the rule is written out in its body (${typeof without === "string" ? without : J(without[0]?.validity?.window)})`);
    // thought_validity carries the window beside the state, the rule's own (timestamps in jsonb's form); an id that
    // is no thought has none; and nothing else of the answer moves: the partly settled file applied again answers as
    // this file does less the one key, every state the same.
    const ghost = "00000000-0000-4000-8000-0000000001a4";
    const withWindow = await read([A, B, ghost]);
    const ruleA = await win(A);
    const ts = (s: string | null | undefined) => (s == null ? null : new Date(s).toISOString());
    const wv = withWindow[0].validity?.window;
    await reapply(markFile.slice(0, 4));
    const noWindow = await read([A, B, ghost]);
    await restoreShipped("thought_validity");
    const restored = lastDefinerOf("thought_validity");
    const lessWindow = withWindow.map((t) => (t.validity ? { ...t, validity: Object.fromEntries(Object.entries(t.validity).filter(([k]) => k !== "window")) } : t));
    assert(ts(wv?.from) === ts(ruleA.valid_from) && ts(wv?.until) === ts(ruleA.valid_until) && wv?.closed_by === B && withWindow[0].validity?.state === "superseded"
        && withWindow[1].validity?.window?.until === null && withWindow[1].validity?.window?.closed_by === null && withWindow[2].found === false && withWindow[2].validity === undefined
        && J(lessWindow) === J(noWindow) && noWindow.every((t) => !t.validity || !("window" in t.validity)) && J(await read([A, B, ghost])) === J(withWindow),
      `thought_validity carries the rule's window beside the state, an id that is no thought none; ${markFile.slice(0, 3)} applied again answers as the last definer does less the one key, and the last definer puts it back (${J(wv)}; restored ${restored})`);

    // A re-apply is a no-op: the two functions, the answers the same.
    const was = J([await windows([A, B, C]), await read([A, B, C])]);
    const again = await reapply(String(lastDefinerOf("thought_validity")));
    assert((await functionsNamed("ob1_windows_of")) === 1 && (await functionsNamed("thought_validity")) === 1 && J([await windows([A, B, C]), await read([A, B, C])]) === was,
      `a re-apply is a no-op: one function of each name, the answers as they were (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    await restoreShipped("thought_validity");
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[166]%'`);
    await drain();
  }
}

console.log("\n[167] Migration 184: the grounding rule (SMD-1733) — validate_write_event refuses an event that declares stance inferred with no cites, SQLSTATE OB007 (UNGROUNDED), unless allow_ungrounded is true; allow_ungrounded a boolean, read and not returned; stated, retrieved and no stance refused nothing new; through upsert_thought (a new text and a re-capture) and update_thought alike, nothing written on a refusal; the audit row keeps the stance and the cites declared, an override's inferred row its cites empty; ob1_write_event_grounded the rule, IMMUTABLE, called from the validator's body; each comment names 184; a re-apply a no-op");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_grounding_rule.sql")) ?? "no NNN_grounding_rule.sql";
  const J_ = (x: unknown) => JSON.stringify(x);
  // The SQLSTATE, the message and the hint of a statement that raises, or "" when it does not.
  const raised = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return ""; } catch (e) { const x = e as { code?: string; message: string; hint?: string }; return `${x.code ?? "?"} ${x.message} | ${x.hint ?? ""}`; }
  };
  const event = async (e: unknown) => (await one<{ r: Record<string, unknown> | null }>(`SELECT validate_write_event($1::jsonb) AS r`, [J_(e)])).r;
  const captureSql = `SELECT (upsert_thought($1::text, $2::jsonb, NULL::vector))->>'id' AS id`;
  const editSql = `SELECT update_thought($1::uuid, $2::text, NULL::jsonb, NULL::vector, NULL::jsonb, NULL::timestamptz, '{"name": "[167] op"}'::jsonb, NULL::text, NULL::jsonb, $3::jsonb, NULL::jsonb) AS r`;
  const lastAudit = async (id: string) => one<{ stance: string | null; cites: string[] | null; n: number }>(
    `SELECT stance, cites::text[] AS cites, (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid) AS n FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1`, [id]);
  try {
    await restoreShipped("validate_write_event", "ob1_write_event_grounded");

    // The shape: the rule's function, IMMUTABLE, called from the validator's body (preflight's marker); both comments name 184.
    const g = await one<{ vol: string; c: string }>(`SELECT p.provolatile AS vol, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'ob1_write_event_grounded(jsonb, boolean)'::regprocedure`);
    const vc = (await one<{ c: string }>(`SELECT obj_description('validate_write_event(jsonb)'::regprocedure, 'pg_proc') AS c`)).c;
    assert(g.vol === "i" && /ob1_write_event_grounded\(v_out, v_allow\)/.test(await src("validate_write_event(jsonb)"))
        && /184 \/ SMD-1733/.test(g.c) && /184 \/ SMD-1733/.test(vc) && /allow_ungrounded/.test(vc) && /OB007/.test(vc),
      `ob1_write_event_grounded is IMMUTABLE and the validator calls it on its normalised event; both comments name 184 (${g.vol})`);

    // The rule, asked of the validator alone.
    const [a1, a2] = [await ownThought("a source an inference names"), await ownThought("a second source")];
    const bare = await raised(`SELECT validate_write_event($1::jsonb)`, [J_({ stance: "inferred" })]);
    const emptyCites = await raised(`SELECT validate_write_event($1::jsonb)`, [J_({ stance: "inferred", cites: [] })]);
    const falseAllow = await raised(`SELECT validate_write_event($1::jsonb)`, [J_({ stance: "inferred", allow_ungrounded: false })]);
    const badAllow = await raised(`SELECT validate_write_event($1::jsonb)`, [J_({ stance: "inferred", allow_ungrounded: "yes" })]);
    const cited = await event({ stance: "inferred", cites: [a2.toUpperCase(), a1] });
    const allowed = await event({ stance: "inferred", allow_ungrounded: true });
    const allowAlone = await event({ allow_ungrounded: true });
    const stated = await event({ stance: "stated" }), retrieved = await event({ stance: "retrieved" }), none = await event({ trust: "agent" });
    assert(/^OB007 UNGROUNDED: /.test(bare) && /\| Name the thoughts it was inferred from in event\.cites/.test(bare) && /^OB007 /.test(emptyCites) && /^OB007 /.test(falseAllow)
        && /event\.allow_ungrounded must be true or false/.test(badAllow)
        && J_(cited) === J_({ cites: [a1, a2].sort(), stance: "inferred" }) && J_(allowed) === J_({ stance: "inferred" }) && allowAlone === null
        && J_(stated) === J_({ stance: "stated" }) && J_(retrieved) === J_({ stance: "retrieved" }) && J_(none) === J_({ trust: "agent" }),
      `inferred with no cites is refused OB007 (UNGROUNDED, the hint naming the remedies), [] and allow false alike; a non-boolean allow is refused by name; cites ground it, returned canonical; allow true lets it through and is not returned, alone no event; stated, retrieved and no stance refused nothing (${bare.slice(0, 200)} | ${emptyCites.slice(0, 12)} ${falseAllow.slice(0, 12)} ${badAllow.slice(0, 60)} | ${J_(cited)} ${J_(allowed)} ${J_(allowAlone)})`);

    // Through the writers: a new text, a re-capture of a stored one and an edit, each refused whole without grounding;
    // cites or the override let a new text through, cites an edit, and the audit row keeps what the write declared.
    const before = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thoughts WHERE content LIKE '[167]%'`)).n;
    const refusedNew = await raised(captureSql, [`[167] an inference with nothing under it`, J_({ metadata: { source: "test" }, event: { stance: "inferred" } })]);
    const refusedDerived = await raised(captureSql, [`[167] a digest naming its source only in derived_from`, J_({ metadata: { source: "test" }, derived_from: [a1], event: { stance: "inferred" } })]);
    const stored = await ownThought("a text already stored");
    const storedAudits = (await lastAudit(stored)).n;
    const refusedAgain = await raised(captureSql, [`[167] a text already stored`, J_({ metadata: { source: "test" }, event: { stance: "inferred" } })]);
    const after = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thoughts WHERE content LIKE '[167]%'`)).n;
    const groundedId = (await one<{ id: string }>(captureSql, [`[167] an inference resting on two sources`, J_({ metadata: { source: "test" }, event: { stance: "inferred", cites: [a1, a2] } })])).id;
    const overId = (await one<{ id: string }>(captureSql, [`[167] an inference whose evidence is outside the brain`, J_({ metadata: { source: "test" }, event: { stance: "inferred", allow_ungrounded: true } })])).id;
    const [ga, oa] = [await lastAudit(groundedId), await lastAudit(overId)];
    assert(/^OB007 /.test(refusedNew) && /^OB007 /.test(refusedDerived) && /^OB007 /.test(refusedAgain) && after === before + 1 && (await lastAudit(stored)).n === storedAudits
        && ga.stance === "inferred" && J_(ga.cites) === J_([a1, a2].sort()) && oa.stance === "inferred" && oa.cites === null,
      `upsert_thought refuses an ungrounded inference whole — a new text, one naming its source in derived_from alone (a raw writer names it in cites), and a re-capture of a stored text, writing no row and no audit event; cites ground it, the audit row keeping both; the override's row is inferred with no cites (${refusedNew.slice(0, 60)}; rows ${before}->${after})`);

    const edited = await ownThought("a thought an edit restates");
    const editAudits = (await lastAudit(edited)).n;
    const refusedEdit = await raised(editSql, [edited, "[167] a thought an edit restates, now inferred", J_({ stance: "inferred" })]);
    const unchanged = (await one<{ c: string }>(`SELECT content AS c FROM thoughts WHERE id = $1::uuid`, [edited])).c;
    await db.query(editSql, [edited, null, J_({ stance: "inferred", cites: [a1] })]);
    const restated = await lastAudit(edited);
    assert(/^OB007 /.test(refusedEdit) && unchanged === "[167] a thought an edit restates" && restated.n === editAudits + 1 && restated.stance === "inferred" && J_(restated.cites) === J_([a1]),
      `update_thought refuses an ungrounded inference, the text left as it was; an edit that changes nothing and declares inferred with cites is recorded, an audit event with its stance and cites (${refusedEdit.slice(0, 60)}; ${restated.n - editAudits} event)`);

    // A re-apply is a no-op: both bodies, their comments and settings. A later file carries both (188, SMD-3895), so
    // this file is applied once first and the shipped bodies put back after: a no-op is this file applied twice.
    const bodies = async () => J_(await q(`SELECT p.oid::regprocedure::text AS f, p.prosrc, p.provolatile, p.proconfig, p.proacl::text AS acl, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p
                                             WHERE p.oid IN ('validate_write_event(jsonb)'::regprocedure, 'ob1_write_event_grounded(jsonb, boolean)'::regprocedure) ORDER BY 1`));
    let reapplied: string;
    try {
      await reapply(file);
      const b0 = await bodies();
      reapplied = await reapply(file);
      if ((await bodies()) !== b0) reapplied = `changed: ${reapplied}`;
    } catch (e) { reapplied = `threw: ${(e as Error).message}`; } finally { await restoreShipped("validate_write_event", "ob1_write_event_grounded"); }
    assert(reapplied === file && (await functionsNamed("validate_write_event")) === 1,
      `a re-apply is a no-op: both bodies, their volatility, settings, grants and comments (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[167]%'`).catch(() => undefined);
  }
  async function ownThought(content: string): Promise<string> {
    return (await one<{ id: string }>(`SELECT (upsert_thought($1::text, $2::jsonb, NULL::vector))->>'id' AS id`, [`[167] ${content}`, J_({ metadata: { source: "test" } })])).id;
  }
}

console.log("\n[168] Migration 185: the agent decider's rule (SMD-5605) — ob1_agent_decider_rule commented naming 185 and 176's two carried naming it; an agent's record citing an unrelated operator-trust thought makes a text trusted by its sources, and a declared agent decider is refused AGENT_DECIDER_RULE (no_operator_record), so is one on a text an agent recorded from a vouched ticket; an operator-kind key's record of the sources lets it approve, a worker agent's record beside it counting for nothing against it; the decider's own agent's record refused (decider_recorded_text, naming the record), both words at once; a vouched text approved beside the decider's agent's record, citing a trusted source or an outside one; a text not trusted refused UNTRUSTED_TEXT (the rule NULL on it); an operator approving any text; the read: not live under the rule's words once the operator's record is withdrawn or the decider's agent records, live again once each is undone; an operator-kind writer whose keys are all revoked, or reclassified down, no operator record; a record of an earlier text neither counting nor stopping it; a ticket the operator's record cites held to the same rule (review pass 1): trusted by a worker agent's record alone, or recorded by the decider's own agent, refused cited_ticket_breaks_rule naming it, vouched or recorded by an operator approved, and an approval not live once a cited ticket's vouch is withdrawn and the decider's agent's record alone keeps it trusted; review pass 2: the first 10 breaking tickets in their records' order, after the decider's clause; an approval of text turned outside not live for untrusted_text alone; two of the rule's words in the read after 174's; a citing record, once withdrawn, citing nothing; a cited ticket with no copy breaking the rule by a direct call; one class read and one rule read an approval; review pass 3: the decider's agent's outside record, withdrawn or replaced by it, still barring it, for the text and for a ticket it cites, and one the operator withdrew barring nothing; review pass 4: a closed record outside as a record (an agent citing nothing, a kindless writer) still barring, a closed record's cited ticket read by the cited-ticket test now, so a later laundering clears nothing, and a closed record citing a vouched ticket barring through a ticket that cites its text but not on it; the tidy read: a closed record's cited ticket that a worker's outside record taints still barring, and the decider's record withdrawn by another key of its own agent still barring; a re-apply a no-op");
{
  type J = Record<string, unknown>;
  type Cls = { class: string; by: string | null; why: string };
  type Ans = { outcome: string; code?: string; message?: string; rules?: string[]; records?: string[]; tickets?: string[]; provenance?: Cls | null; record?: { id: string } | null; class?: Cls; copy?: J };
  type Approval = J & { live: boolean; not_live: string[] | null; text_class: string | null; decider: { name: string } };
  const file = files.find((f) => /^\d{3}_agent_decider_rule\.sql$/.test(f)) ?? "no _agent_decider_rule.sql";
  const hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
  const J = (v: unknown) => JSON.stringify(v);
  try {
    await reapply(file);
    const labels = ["[168] op", "[168] op2", "[168] op3", "[168] op4", "[168] bot", "[168] worker"];
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[168] op', 'operator'), ('[168] op2', 'operator'), ('[168] op3', 'operator'), ('[168] op4', 'operator'), ('[168] bot', 'agent'), ('[168] worker', 'agent')`);
    const idOf = async (label: string) => (await db.query<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).rows[0].id;
    for (const l of labels) await db.query(`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES ($1, $2::uuid)`, [hex(`[168] key ${l}`), await idOf(l)]);
    const as = async (label: string) => ({ name: label, agent_id: await idOf(label), scope: "write" });
    const OP = await as("[168] op"), OP2 = await as("[168] op2"), OP3 = await as("[168] op3"), OP4 = await as("[168] op4"), BOT = await as("[168] bot"), WORKER = await as("[168] worker");
    await db.query(`SELECT declare_approval_decider('[168] bot')`);

    const thought = async (content: string, actor: object) => {
      let id = "";
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J(actor)]);
        id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
      });
      return id;
    };
    const ticket = async (issue: string, title: string) => {
      const t = await thought(`${issue} — [168] a ticket`, OP);
      await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'application/vnd.linear.issue+json')`,
        [t, issue, J({ identifier: issue, title, description: "[168]", updatedAt: "2026-12-22T10:00:00.000Z" })]);
    };
    const record = async (actor: object, issue: string, sources: unknown) =>
      (await db.query<{ r: Ans }>(`SELECT record_ticket_text($1, $2::jsonb, p_actor => $3::jsonb) AS r`, [issue, J(sources), J(actor)])).rows[0].r;
    const withdraw = async (actor: object, id: string) => (await db.query<{ r: Ans }>(`SELECT withdraw_ticket_text($1::uuid, $2::jsonb) AS r`, [id, J(actor)])).rows[0].r;
    const approve = async (actor: object, issue: string) => (await db.query<{ r: Ans }>(`SELECT approve_ticket($1, p_actor => $2::jsonb) AS r`, [issue, J(actor)])).rows[0].r;
    const approvalBy = async (issue: string, decider: { name: string }) =>
      (await db.query<{ r: { approvals: Approval[] } }>(`SELECT ticket_approvals($1) AS r`, [issue])).rows[0].r.approvals.find((a) => a.decider.name === decider.name)!;

    // The shape: the rule and its two helpers commented naming 185, and 176's two carried naming it.
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ILIKE '%185 / SMD-5605%' ORDER BY 1`)).rows.map((r) => r.n);
    assert(J(named) === J(["approve_ticket", "ob1_agent_decider_own_records", "ob1_agent_decider_rule", "ob1_agent_decider_ticket_passes", "ob1_approval_read"]),
      `the rule and its two helpers commented naming 185, and 176's approve_ticket and ob1_approval_read carried naming it (${named.join(", ")})`);

    const opThought = await thought("[168] the maintainer's note on something else", OP);
    for (const [k, title] of [["SMD-9301", "Laundered through a thought"], ["SMD-9302", "The vouched ticket"], ["SMD-9303", "Laundered through a ticket"],
      ["SMD-9304", "An operator recorded it"], ["SMD-9305", "The decider's agent recorded it"], ["SMD-9306", "Only the decider's agent"],
      ["SMD-9307", "Vouched, the decider's agent too"], ["SMD-9308", "Not trusted"], ["SMD-9309", "An operator's keys revoked"], ["SMD-9310", "An operator reclassified"]] as const) {
      await ticket(k, title);
    }

    // Laundering through a thought: a worker agent cites an operator-trust thought that does not bear on the text.
    const w1 = await record(WORKER, "SMD-9301", [{ kind: "thought", ref: opThought }]);
    const launderedThought = await approve(BOT, "SMD-9301");
    assert(w1.class!.class === "trusted" && w1.class!.by === "sources"
        && launderedThought.outcome === "refused" && launderedThought.code === "AGENT_DECIDER_RULE"
        && J(launderedThought.rules) === J(["no_operator_record"]) && J(launderedThought.records) === "[]"
        && launderedThought.provenance!.class === "trusted" && launderedThought.provenance!.by === "sources"
        && /SMD-9301: its text is trusted by its sources, but no operator key has recorded it\. Unless the operator vouched for it, an agent decider approves only text an operator key recorded with its sources, none of it recorded by its own agent, and citing no ticket whose text breaks either$/.test(launderedThought.message ?? ""),
      `Verify: an agent's record citing an unrelated operator-trust thought makes the text trusted, and the declared decider is refused AGENT_DECIDER_RULE, no_operator_record, the class carried (${launderedThought.code}, ${J(launderedThought.rules)}, ${launderedThought.message?.slice(0, 120)})`);
    assert(typeof launderedThought.copy?.title_sha256 === "string" && J(launderedThought.tickets) === "[]",
      `the refusal carries the copy it read and an empty list of cited tickets (${J(launderedThought.copy)?.slice(0, 80)}, ${J(launderedThought.tickets)})`);

    // Laundering through a ticket: the source a text the operator vouched for.
    await record(OP, "SMD-9302", []);
    const w3 = await record(WORKER, "SMD-9303", [{ kind: "ticket", ref: "SMD-9302" }]);
    const launderedTicket = await approve(BOT, "SMD-9303");
    const opOnLaundered = await approve(OP, "SMD-9303");
    assert(w3.class!.class === "trusted" && launderedTicket.code === "AGENT_DECIDER_RULE" && J(launderedTicket.rules) === J(["no_operator_record"])
        && opOnLaundered.outcome === "approved" && opOnLaundered.provenance === null && (await approvalBy("SMD-9303", OP)).live,
      `Verify: the same with a vouched ticket as the source; an operator approves it, reading no provenance, live (${launderedTicket.code}, ${J(launderedTicket.rules)}, ${opOnLaundered.outcome})`);

    // An operator-kind key's record of the sources lets the decider approve; a worker agent's record beside it counts for nothing against it.
    await record(OP2, "SMD-9304", [{ kind: "thought", ref: opThought }]);
    await record(WORKER, "SMD-9304", [{ kind: "thought", ref: opThought }]);
    const onOperatorRecord = await approve(BOT, "SMD-9304");
    const live4 = await approvalBy("SMD-9304", BOT);
    assert(onOperatorRecord.outcome === "approved" && onOperatorRecord.provenance!.by === "sources" && live4.live && live4.not_live === null,
      `an operator-kind key's record of the sources, beside a worker agent's, lets the decider approve, live (${onOperatorRecord.outcome}, ${onOperatorRecord.code}, ${J(live4.not_live)})`);

    // The decider's own agent's record, with an operator's beside it: refused, naming the record; alone: both words.
    await record(OP2, "SMD-9305", [{ kind: "thought", ref: opThought }]);
    const own5 = await record(BOT, "SMD-9305", [{ kind: "thought", ref: opThought }]);
    const selfApproval = await approve(BOT, "SMD-9305");
    const own6 = await record(BOT, "SMD-9306", [{ kind: "thought", ref: opThought }]);
    const both = await approve(BOT, "SMD-9306");
    assert(selfApproval.code === "AGENT_DECIDER_RULE" && J(selfApproval.rules) === J(["decider_recorded_text"]) && J(selfApproval.records) === J([own5.record!.id])
        && new RegExp(`but your agent recorded it \\(${own5.record!.id}\\)`).test(selfApproval.message ?? "")
        && J(both.rules) === J(["no_operator_record", "decider_recorded_text"]) && J(both.records) === J([own6.record!.id])
        && /but no operator key has recorded it, and your agent recorded it/.test(both.message ?? ""),
      `the decider's own agent's record refuses it, naming the record, an operator's beside it notwithstanding; alone, both words (${J(selfApproval.rules)}, ${J(both.rules)}, ${both.message?.slice(0, 140)})`);

    // A vouched text: approved beside the decider's agent's record, citing a trusted source or an outside one.
    await record(BOT, "SMD-9307", [{ kind: "thought", ref: opThought }]);
    await record(OP, "SMD-9307", []);
    const onVouch = await approve(BOT, "SMD-9307");
    const vouchLive = (await approvalBy("SMD-9307", BOT)).live;
    await record(BOT, "SMD-9307", [{ kind: "url", ref: "https://example.com/an-outside-page" }]);
    const onVouchOutside = await approve(BOT, "SMD-9307");
    assert(onVouch.outcome === "approved" && onVouch.provenance!.by === "operator" && vouchLive
        && (onVouchOutside.outcome === "approved" || onVouchOutside.outcome === "unchanged") && onVouchOutside.provenance!.by === "operator" && (await approvalBy("SMD-9307", BOT)).live,
      `Verify: an operator-vouched text still lets a declared agent decider approve, its own agent's record beside the vouch notwithstanding, citing a trusted source or an outside one (${onVouch.outcome}, ${onVouchOutside.outcome} ${onVouchOutside.code ?? ""})`);

    // A text not trusted: UNTRUSTED_TEXT first, the rule not read; an operator's approval reads none of it.
    await record(WORKER, "SMD-9308", [{ kind: "url", ref: "https://example.com/an-issue" }]);
    const untrusted = await approve(BOT, "SMD-9308");
    assert(untrusted.code === "UNTRUSTED_TEXT" && untrusted.rules === undefined && (await approve(OP, "SMD-9308")).outcome === "approved",
      `a text not trusted is refused UNTRUSTED_TEXT (the rule NULL on it); an operator approves it (${untrusted.code}, ${J(untrusted.rules)})`);

    // The read: not live under the rule's words once the operator's record is withdrawn, live again once it is recorded again;
    // not live once the decider's agent records, live again once it withdraws.
    const op4rec = (await db.query<{ id: string }>(`SELECT id::text FROM ticket_text_provenance WHERE issue = 'SMD-9304' AND writer_name = '[168] op2' AND closed_at IS NULL`)).rows[0].id;
    await withdraw(OP2, op4rec);
    const noOp = await approvalBy("SMD-9304", BOT);
    await record(OP2, "SMD-9304", [{ kind: "thought", ref: opThought }]);
    const opAgain = await approvalBy("SMD-9304", BOT);
    const own4 = await record(BOT, "SMD-9304", [{ kind: "thought", ref: opThought }]);
    const ownRead = await approvalBy("SMD-9304", BOT);
    await withdraw(BOT, own4.record!.id);
    const ownGone = await approvalBy("SMD-9304", BOT);
    assert(!noOp.live && J(noOp.not_live) === J(["no_operator_record"]) && noOp.text_class === "trusted" && opAgain.live
        && !ownRead.live && J(ownRead.not_live) === J(["decider_recorded_text"]) && ownGone.live,
      `the read: not live (no_operator_record) once the operator's record is withdrawn, live again once recorded again; not live (decider_recorded_text) once the decider's agent records, live again once it withdraws (${J(noOp.not_live)}, ${opAgain.live}, ${J(ownRead.not_live)}, ${ownGone.live})`);

    // An operator-kind writer whose keys are all revoked is no operator record; nor is one reclassified down to agent.
    await record(OP3, "SMD-9309", [{ kind: "thought", ref: opThought }]);
    await record(WORKER, "SMD-9309", [{ kind: "thought", ref: opThought }]);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE canonical_agent_id = $1::uuid`, [OP3.agent_id]);
    const revoked = await approve(BOT, "SMD-9309");
    await record(OP4, "SMD-9310", [{ kind: "thought", ref: opThought }]);
    await db.query(`UPDATE ob1_agents SET kind = 'agent' WHERE canonical_agent_id = $1::uuid`, [OP4.agent_id]);
    const reclassified = await approve(BOT, "SMD-9310");
    assert(revoked.code === "AGENT_DECIDER_RULE" && J(revoked.rules) === J(["no_operator_record"]) && revoked.provenance!.class === "trusted"
        && reclassified.code === "AGENT_DECIDER_RULE" && J(reclassified.rules) === J(["no_operator_record"]),
      `an operator-kind writer whose keys are all revoked, or one reclassified down to agent, is no operator record (${revoked.code} ${J(revoked.rules)}, ${reclassified.code} ${J(reclassified.rules)})`);

    // The rule reads the text approved alone: once board-sync copies an edit, a record of the earlier text, open still,
    // neither lets the decider approve (an operator's) nor stops it (its own agent's).
    await ticket("SMD-9311", "Edited: the decider's agent recorded the earlier text");
    await ticket("SMD-9312", "Edited: an operator recorded the earlier text");
    await record(BOT, "SMD-9311", [{ kind: "thought", ref: opThought }]);
    await record(OP2, "SMD-9312", [{ kind: "thought", ref: opThought }]);
    const edit = async (issue: string) => db.query(`UPDATE thought_sources SET canonical = jsonb_set(canonical::jsonb, '{title}', to_jsonb((canonical::jsonb)->>'title' || ' (edited)'))::text WHERE system = 'linear' AND identity = $1`, [issue]);
    await edit("SMD-9311");
    await edit("SMD-9312");
    await record(OP2, "SMD-9311", [{ kind: "thought", ref: opThought }]);
    await record(WORKER, "SMD-9312", [{ kind: "thought", ref: opThought }]);
    const ownEarlier = await approve(BOT, "SMD-9311");
    const opEarlier = await approve(BOT, "SMD-9312");
    assert(ownEarlier.outcome === "approved" && opEarlier.code === "AGENT_DECIDER_RULE" && J(opEarlier.rules) === J(["no_operator_record"]),
      `once an edit is copied, the decider's agent's open record of the earlier text does not stop it, and an operator's of the earlier text does not let it approve (${ownEarlier.outcome} ${ownEarlier.code ?? ""}, ${opEarlier.code} ${J(opEarlier.rules)})`);

    // A ticket the operator's record cites is held to the same rule (review pass 1, the maintainer's decision of
    // 2026-12-22): 176 classes a cited ticket by its own records, so a worker agent's, or the decider's own, made the
    // operator's record of the text trusted with no operator in between.
    for (const [k, title] of [["SMD-9313", "Cited: trusted by a worker agent alone"], ["SMD-9314", "Cites a worker-trusted ticket"],
      ["SMD-9315", "Cited: the decider's agent recorded it"], ["SMD-9316", "Cites a ticket the decider recorded"], ["SMD-9317", "Cites a vouched ticket"],
      ["SMD-9318", "Cites an operator-recorded ticket"], ["SMD-9319", "Cited: an operator recorded its sources"], ["SMD-9320", "Cited: vouched, then not"],
      ["SMD-9321", "Cites a ticket whose vouch is withdrawn"]] as const) {
      await ticket(k, title);
    }
    await record(WORKER, "SMD-9313", [{ kind: "thought", ref: opThought }]);
    await record(OP2, "SMD-9314", [{ kind: "ticket", ref: "SMD-9313" }]);
    const workerCited = await approve(BOT, "SMD-9314");
    await record(OP2, "SMD-9315", [{ kind: "thought", ref: opThought }]);
    await record(BOT, "SMD-9315", [{ kind: "thought", ref: opThought }]);
    await record(OP2, "SMD-9316", [{ kind: "ticket", ref: "SMD-9315" }]);
    const deciderCited = await approve(BOT, "SMD-9316");
    assert(workerCited.code === "AGENT_DECIDER_RULE" && J(workerCited.rules) === J(["cited_ticket_breaks_rule"]) && J(workerCited.tickets) === J(["SMD-9313"])
        && workerCited.provenance!.class === "trusted" && /a ticket it cites breaks the rule \(SMD-9313\)/.test(workerCited.message ?? "")
        && deciderCited.code === "AGENT_DECIDER_RULE" && J(deciderCited.rules) === J(["cited_ticket_breaks_rule"]) && J(deciderCited.tickets) === J(["SMD-9315"]),
      `an operator's record citing a ticket trusted by a worker agent's record alone, or one the decider's own agent recorded, is refused cited_ticket_breaks_rule, naming the ticket (${J(workerCited.rules)} ${J(workerCited.tickets)}, ${J(deciderCited.rules)} ${J(deciderCited.tickets)})`);
    await record(OP2, "SMD-9317", [{ kind: "ticket", ref: "SMD-9302" }]);
    await record(OP2, "SMD-9319", [{ kind: "thought", ref: opThought }]);
    await record(OP2, "SMD-9318", [{ kind: "ticket", ref: "SMD-9319" }]);
    const vouchedCited = await approve(BOT, "SMD-9317");
    const operatorCited = await approve(BOT, "SMD-9318");
    assert(vouchedCited.outcome === "approved" && operatorCited.outcome === "approved",
      `a cited ticket the operator vouched for, or whose sources an operator key recorded, lets the decider approve (${vouchedCited.outcome} ${vouchedCited.code ?? ""}, ${operatorCited.outcome} ${operatorCited.code ?? ""})`);
    const vouch20 = await record(OP, "SMD-9320", []);
    await record(OP2, "SMD-9321", [{ kind: "ticket", ref: "SMD-9320" }]);
    const beforeWithdraw = await approve(BOT, "SMD-9321");
    await record(BOT, "SMD-9320", [{ kind: "thought", ref: opThought }]);
    const stillLive = await approvalBy("SMD-9321", BOT);
    await withdraw(OP, vouch20.record!.id);
    const afterWithdraw = await approvalBy("SMD-9321", BOT);
    assert(beforeWithdraw.outcome === "approved" && stillLive.live && !afterWithdraw.live && J(afterWithdraw.not_live) === J(["cited_ticket_breaks_rule"]) && afterWithdraw.text_class === "trusted",
      `an approval of text citing a vouched ticket is live, still once the decider's agent records that ticket beside the vouch, and not live (cited_ticket_breaks_rule) once the vouch is withdrawn and the decider's record alone keeps it trusted (${beforeWithdraw.outcome}, ${stillLive.live}, ${J(afterWithdraw.not_live)})`);

    // A cited ticket is read only through a record the class counts: one by a writer whose keys are all revoked counts
    // for nothing (176), so the ticket it cites neither breaks the rule nor holds it.
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[168] gone', 'agent')`);
    await db.query(`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES ($1, $2::uuid)`, [hex("[168] key gone"), await idOf("[168] gone")]);
    const GONE = await as("[168] gone");
    await ticket("SMD-9322", "An operator recorded it; a revoked writer's record cites a worker-trusted ticket");
    await record(OP2, "SMD-9322", [{ kind: "thought", ref: opThought }]);
    await record(GONE, "SMD-9322", [{ kind: "ticket", ref: "SMD-9313" }]);
    await db.query(`UPDATE ob1_agent_keys SET revoked_at = now() WHERE canonical_agent_id = $1::uuid`, [GONE.agent_id]);
    const revokedCiter = await approve(BOT, "SMD-9322");
    assert(revokedCiter.outcome === "approved",
      `a ticket cited only by a record whose writer's keys are all revoked is not read, as the class does not count that record (${revokedCiter.outcome} ${revokedCiter.code ?? ""} ${J(revokedCiter.tickets ?? null)})`);

    // Review pass 2: the cited tickets a refusal names, the first 10 in the order their records were written (the key
    // within one record), and their clause after the decider's in the message.
    const many = Array.from({ length: 11 }, (_, i) => `SMD-93${31 + i}`);
    for (const k of many) { await ticket(k, `Cited: worker-trusted ${k}`); await record(WORKER, k, [{ kind: "thought", ref: opThought }]); }
    await ticket("SMD-9342", "Cites eleven worker-trusted tickets");
    await record(OP2, "SMD-9342", [{ kind: "ticket", ref: "SMD-9341" }]);
    await record(WORKER, "SMD-9342", many.slice(0, 10).map((k) => ({ kind: "ticket", ref: k })));
    const own42 = await record(BOT, "SMD-9342", [{ kind: "thought", ref: opThought }]);
    const capped = await approve(BOT, "SMD-9342");
    const order = ["SMD-9341", ...many.slice(0, 9)];
    assert(J(capped.rules) === J(["decider_recorded_text", "cited_ticket_breaks_rule"]) && J(capped.tickets) === J(order)
        && (capped.message ?? "").includes(`but your agent recorded it (${own42.record!.id}), and a ticket it cites breaks the rule (${order.join(", ")}). Unless`),
      `eleven breaking cited tickets: the first 10 named, the operator's earlier record's ticket first and the rest by key, after the decider's clause (${J(capped.tickets)})`);

    // Outside text: the rule is not read, so an agent approval of it is not live for untrusted_text alone, even where
    // no operator record stands.
    await ticket("SMD-9343", "Trusted, approved, then outside");
    const op43 = await record(OP2, "SMD-9343", [{ kind: "thought", ref: opThought }]);
    await record(WORKER, "SMD-9343", [{ kind: "thought", ref: opThought }]);
    const ok43 = await approve(BOT, "SMD-9343");
    await withdraw(OP2, op43.record!.id);
    await record(WORKER, "SMD-9343", [{ kind: "url", ref: "https://example.com/outside" }]);
    const out43 = await approvalBy("SMD-9343", BOT);
    assert(ok43.outcome === "approved" && out43.text_class === "outside" && J(out43.not_live) === J(["untrusted_text"]),
      `an approval whose text turned outside is not live for untrusted_text alone, the rule not read on it, no operator record standing (${J(out43.not_live)}, ${out43.text_class})`);

    // Two of the rule's words at once in the read, after 174's own word.
    await ticket("SMD-9344", "Two words in the read");
    const op44 = await record(OP2, "SMD-9344", [{ kind: "thought", ref: opThought }]);
    const ok44 = await approve(BOT, "SMD-9344");
    await withdraw(OP2, op44.record!.id);
    await record(BOT, "SMD-9344", [{ kind: "thought", ref: opThought }]);
    const two44 = await approvalBy("SMD-9344", BOT);
    await db.query(`SELECT declare_approval_decider('[168] bot', false)`);
    const three44 = await approvalBy("SMD-9344", BOT);
    await db.query(`SELECT declare_approval_decider('[168] bot')`);
    assert(ok44.outcome === "approved" && J(two44.not_live) === J(["no_operator_record", "decider_recorded_text"])
        && J(three44.not_live) === J(["not_a_decider", "no_operator_record", "decider_recorded_text"]),
      `the read gives two of the rule's words at once, after 174's not_a_decider (${J(two44.not_live)}, ${J(three44.not_live)})`);

    // The third word reads open records alone: a worker's record citing a breaking ticket, withdrawn, cites nothing.
    await ticket("SMD-9345", "A withdrawn record cited a worker-trusted ticket");
    await record(OP2, "SMD-9345", [{ kind: "thought", ref: opThought }]);
    const w45 = await record(WORKER, "SMD-9345", [{ kind: "ticket", ref: "SMD-9313" }]);
    const before45 = await approve(BOT, "SMD-9345");
    await withdraw(WORKER, w45.record!.id);
    const after45 = await approve(BOT, "SMD-9345");
    assert(J(before45.rules) === J(["cited_ticket_breaks_rule"]) && after45.outcome === "approved",
      `a record citing a breaking ticket refuses the decider, and once withdrawn it cites nothing (${J(before45.rules)}, ${after45.outcome})`);

    // Fail closed, by a direct call: a cited ticket with no copy breaks the rule, whatever class the caller passed.
    await ticket("SMD-9346", "Cites a ticket with no copy");
    await record(OP2, "SMD-9346", [{ kind: "ticket", ref: "SMD-9399" }]);
    const h46 = (await db.query<{ t: string; d: string }>(`SELECT title_sha256 AS t, description_sha256 AS d FROM ticket_text_provenance WHERE issue = 'SMD-9346' AND closed_at IS NULL`)).rows[0];
    const direct = (await db.query<{ r: { rules: string[]; tickets: string[] } | null }>(`SELECT ob1_agent_decider_rule('SMD-9346', $1, $2, $3::uuid, '{"class":"trusted","by":"sources"}'::jsonb) AS r`, [h46.t, h46.d, BOT.agent_id])).rows[0].r;
    assert(J(direct?.rules) === J(["cited_ticket_breaks_rule"]) && J(direct?.tickets) === J(["SMD-9399"]),
      `a cited ticket with no copy breaks the rule, fail closed, even under a class passed as trusted (${J(direct)})`);

    // The read classes each approval's text once and reads the rule once (review pass 2: unfenced, 185's read classed it
    // six times an approval and read the rule twice).
    let calls: { f: string; n: number }[] = [];
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL track_functions = 'pl'`);
      await tx.query(`SELECT ticket_approvals('SMD-9304')`);
      calls = (await tx.query<{ f: string; n: number }>(`SELECT funcname AS f, calls::int AS n FROM pg_stat_xact_user_functions WHERE funcname IN ('ob1_text_class', 'ob1_agent_decider_rule') ORDER BY 1`)).rows;
    });
    assert(J(calls) === J([{ f: "ob1_agent_decider_rule", n: 1 }, { f: "ob1_text_class", n: 1 }]),
      `one agent approval read: its text classed once and the rule read once (${J(calls)})`);

    // Review pass 3 (the maintainer's decision of 2026-12-23): a record the decider's agent wrote citing a source outside
    // and closed itself, withdrawn or replaced, still bars it; one the operator withdrew does not (nor one of trusted
    // sources it withdrew: the read's rows above). The same for a ticket the text's records cite.
    const URL = [{ kind: "url", ref: "https://example.com/outside-words" }];
    for (const [k, title] of [["SMD-9351", "The decider withdrew its own outside record"], ["SMD-9352", "The decider replaced its outside record"],
      ["SMD-9353", "The operator withdrew the decider's outside record"], ["SMD-9354", "Cited: the decider withdrew its outside record"],
      ["SMD-9355", "Cites a ticket the decider cleared"]] as const) {
      await ticket(k, title);
    }
    await record(OP2, "SMD-9351", [{ kind: "thought", ref: opThought }]);
    const out51 = await record(BOT, "SMD-9351", URL);
    const tainted = await approve(BOT, "SMD-9351");
    await withdraw(BOT, out51.record!.id);
    const cleared = await approve(BOT, "SMD-9351");
    await record(OP2, "SMD-9352", [{ kind: "thought", ref: opThought }]);
    const out52 = await record(BOT, "SMD-9352", URL);
    const clean52 = await record(BOT, "SMD-9352", [{ kind: "thought", ref: opThought }]);
    const replaced52 = await approve(BOT, "SMD-9352");
    await record(OP2, "SMD-9353", [{ kind: "thought", ref: opThought }]);
    const out53 = await record(BOT, "SMD-9353", URL);
    await withdraw(OP2, out53.record!.id);
    const byOperator = await approve(BOT, "SMD-9353");
    assert(tainted.code === "UNTRUSTED_TEXT"
        && cleared.code === "AGENT_DECIDER_RULE" && J(cleared.rules) === J(["decider_recorded_text"]) && J(cleared.records) === J([out51.record!.id])
        && replaced52.code === "AGENT_DECIDER_RULE" && J(replaced52.records) === J([out52.record!.id, clean52.record!.id])
        && byOperator.outcome === "approved",
      `the decider's agent's outside record, withdrawn by it, still bars it, naming the record; replaced by its own clean one, both named; withdrawn by the operator, it bars nothing (${tainted.code}, ${cleared.code} ${J(cleared.records)}, ${replaced52.code} ${J(replaced52.records)}, ${byOperator.outcome})`);
    await record(OP2, "SMD-9354", [{ kind: "thought", ref: opThought }]);
    const out54 = await record(BOT, "SMD-9354", URL);
    await withdraw(BOT, out54.record!.id);
    await record(OP2, "SMD-9355", [{ kind: "ticket", ref: "SMD-9354" }]);
    const citedCleared = await approve(BOT, "SMD-9355");
    assert(citedCleared.code === "AGENT_DECIDER_RULE" && J(citedCleared.rules) === J(["cited_ticket_breaks_rule"]) && J(citedCleared.tickets) === J(["SMD-9354"]),
      `a cited ticket whose outside record the decider's agent withdrew itself breaks the rule for that decider (${citedCleared.code} ${J(citedCleared.rules)} ${J(citedCleared.tickets)})`);

    // Review pass 4: a closed record counts where 176 classes it outside as a record, not only by a source: an agent's
    // record citing nothing, a decider of no kind; and its ticket sources by the cited-ticket test, read now, so a
    // ticket laundered after the withdrawal does not clear it. A closed record citing a vouched ticket bars the decider
    // through a ticket citing its text, though not as the text it approves.
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[168] nokind', NULL)`);
    await db.query(`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES ($1, $2::uuid)`, [hex("[168] key nokind"), await idOf("[168] nokind")]);
    const NOKIND = await as("[168] nokind");
    await db.query(`SELECT declare_approval_decider('[168] nokind')`);
    for (const [k, title] of [["SMD-9361", "The decider's agent cited nothing, then withdrew"], ["SMD-9362", "A decider of no kind recorded it, then withdrew"],
      ["SMD-9363", "The decider cited an unrecorded ticket, then withdrew"], ["SMD-9364", "Cited, unrecorded, laundered by the decider later"],
      ["SMD-9365", "The decider cited an unrecorded ticket, a worker laundered it"], ["SMD-9366", "Cited, unrecorded, laundered by a worker later"],
      ["SMD-9367", "The decider's closed record cites a vouched ticket"], ["SMD-9368", "Cites the ticket that closed record is on"]] as const) {
      await ticket(k, title);
    }
    await record(OP2, "SMD-9361", [{ kind: "thought", ref: opThought }]);
    const none61 = await record(BOT, "SMD-9361", []);
    const refused61 = await approve(BOT, "SMD-9361");
    await withdraw(BOT, none61.record!.id);
    const after61 = await approve(BOT, "SMD-9361");
    await record(OP2, "SMD-9362", [{ kind: "thought", ref: opThought }]);
    const kindless = await record(NOKIND, "SMD-9362", [{ kind: "thought", ref: opThought }]);
    const refused62 = await approve(NOKIND, "SMD-9362");
    await withdraw(NOKIND, kindless.record!.id);
    const after62 = await approve(NOKIND, "SMD-9362");
    assert(refused61.code === "UNTRUSTED_TEXT" && after61.code === "AGENT_DECIDER_RULE" && J(after61.rules) === J(["decider_recorded_text"]) && J(after61.records) === J([none61.record!.id])
        && refused62.code === "UNTRUSTED_TEXT" && after62.code === "AGENT_DECIDER_RULE" && J(after62.rules) === J(["decider_recorded_text"]),
      `the decider's agent's record citing nothing, and a kindless decider's own record, each outside as a record, still bar it once withdrawn by it (${refused61.code} ${after61.code} ${J(after61.rules)}, ${refused62.code} ${after62.code})`);
    await record(OP2, "SMD-9363", [{ kind: "thought", ref: opThought }]);
    const c63 = await record(BOT, "SMD-9363", [{ kind: "ticket", ref: "SMD-9364" }]);
    const refused63 = await approve(BOT, "SMD-9363");
    await withdraw(BOT, c63.record!.id);
    await record(BOT, "SMD-9364", [{ kind: "thought", ref: opThought }]);
    const laundered63 = await approve(BOT, "SMD-9363");
    await record(OP2, "SMD-9365", [{ kind: "thought", ref: opThought }]);
    const c65 = await record(BOT, "SMD-9365", [{ kind: "ticket", ref: "SMD-9366" }]);
    await withdraw(BOT, c65.record!.id);
    await record(WORKER, "SMD-9366", [{ kind: "thought", ref: opThought }]);
    const laundered65 = await approve(BOT, "SMD-9365");
    assert(refused63.code === "UNTRUSTED_TEXT" && laundered63.code === "AGENT_DECIDER_RULE" && J(laundered63.records) === J([c63.record!.id])
        && laundered65.code === "AGENT_DECIDER_RULE" && J(laundered65.rules) === J(["decider_recorded_text"]) && J(laundered65.records) === J([c65.record!.id]),
      `a withdrawn record citing a ticket no operator recorded still bars the decider once the ticket is made trusted after, by its own agent or a worker's (${laundered63.code} ${J(laundered63.records)}, ${laundered65.code} ${J(laundered65.rules)})`);
    await record(OP2, "SMD-9367", [{ kind: "thought", ref: opThought }]);
    const c67 = await record(BOT, "SMD-9367", [{ kind: "ticket", ref: "SMD-9302" }]);
    await withdraw(BOT, c67.record!.id);
    const direct67 = await approve(BOT, "SMD-9367");
    await record(OP2, "SMD-9368", [{ kind: "ticket", ref: "SMD-9367" }]);
    const viaCite = await approve(BOT, "SMD-9368");
    assert(direct67.outcome === "approved" && viaCite.code === "AGENT_DECIDER_RULE" && J(viaCite.rules) === J(["cited_ticket_breaks_rule"]) && J(viaCite.tickets) === J(["SMD-9367"]),
      `a withdrawn record citing a vouched ticket bars nothing on its own text, but bars the decider through a ticket citing that text, read one level down (${direct67.outcome} ${direct67.code ?? ""}, ${viaCite.code} ${J(viaCite.tickets)})`);

    // The tidy read: a closed record's cited ticket is read by 176's class too, so one an operator recorded and a worker's
    // outside record taints, which passes the cited-ticket test alone, still bars the decider once its record is withdrawn.
    await ticket("SMD-9369", "Cited: an operator recorded it, a worker's outside record taints it");
    await ticket("SMD-9370", "The decider cited the tainted ticket, then withdrew");
    await record(OP2, "SMD-9369", [{ kind: "thought", ref: opThought }]);
    await record(WORKER, "SMD-9369", URL);
    await record(OP2, "SMD-9370", [{ kind: "thought", ref: opThought }]);
    const c70 = await record(BOT, "SMD-9370", [{ kind: "ticket", ref: "SMD-9369" }]);
    const tainted70 = await approve(BOT, "SMD-9370");
    await withdraw(BOT, c70.record!.id);
    const after70 = await approve(BOT, "SMD-9370");
    assert(tainted70.code === "UNTRUSTED_TEXT" && after70.code === "AGENT_DECIDER_RULE" && J(after70.rules) === J(["decider_recorded_text"]) && J(after70.records) === J([c70.record!.id]),
      `a withdrawn record citing a ticket an operator recorded but a worker's outside record taints still bars the decider (${tainted70.code}, ${after70.code} ${J(after70.records)})`);

    // The decider's record withdrawn by another key of its own agent is its agent's withdrawal: still counted (the rule
    // reads agent ids, never key names).
    await db.query(`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES ($1, $2::uuid)`, [hex("[168] key bot second"), BOT.agent_id]);
    await ticket("SMD-9371", "The decider's outside record withdrawn by its agent's second key");
    await record(OP2, "SMD-9371", [{ kind: "thought", ref: opThought }]);
    const c71 = await record(BOT, "SMD-9371", URL);
    await withdraw({ name: "[168] bot second", agent_id: BOT.agent_id, scope: "write" }, c71.record!.id);
    const after71 = await approve(BOT, "SMD-9371");
    assert(after71.code === "AGENT_DECIDER_RULE" && J(after71.rules) === J(["decider_recorded_text"]) && J(after71.records) === J([c71.record!.id]),
      `the decider's outside record withdrawn by another key of its own agent still bars it (${after71.code} ${J(after71.records)})`);

    // A re-apply is a no-op: every approval reads as it did.
    const snapshot = async () => J((await db.query<{ r: unknown }>(`SELECT ticket_approvals(NULL) AS r`)).rows[0].r);
    const snap = await snapshot();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await snapshot()) === snap, `a re-apply is a no-op: every approval reads as it did (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

console.log("\n[169] Migration 187: a stated valid window (SMD-2011 PR 3) — stated_until beside the window, the rule's two functions and the nine bodies carried, each commented naming 187; a fresh capture's row taking the window its event states, a re-capture's keeping its own and saying so; an edit stating, clearing and leaving each end, valid_until set with the write and not by the pass; the window closing at the earlier of the stated end and the earliest superseder's start, whichever came first in time, and reopening to the stated end when the pointer clears; a start stated after the close moving the end with it and saying so; an end stated before a standing start refused with nothing written; closed_by and from null where neither would be true; a raw stated_until queued and applied; a passed stated end moving no validity state; the log holding the row; a re-apply a no-op");
{
  type Win = { from: string | null; from_stated: boolean; until: string | null; until_stated?: boolean; stated_until: string | null; closed_by: string | null; end_moved: boolean; end_dropped?: string | null };
  type Edit = { ok: boolean; error?: string; valid_from?: string; valid_until?: string; window?: Win; updated_at?: string };
  type Row = { f: string | null; u: string | null; s: string | null };
  const file = files.find((f) => /^\d{3}_stated_window\.sql$/.test(f)) ?? "no NNN_stated_window.sql";
  const J = (v: unknown) => JSON.stringify(v);
  const Z = (t: string | null | undefined) => (t == null ? null : new Date(t).toISOString());
  const agent = async (seed: string, label: string) => (await one<{ r: { agent_id: string } }>(`SELECT resolve_agent($1, $2, 'write') AS r`, [seed.repeat(64), label])).r.agent_id;
  const pass = async () => {
    let r: Record<string, number> = {};
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', '{"via":"db/sleep.ts","background":"windows"}', true)`);
      r = (await tx.query<{ r: Record<string, number> }>(`SELECT ob1_close_windows(10000) AS r`)).rows[0].r;
    });
    return r;
  };
  try {
    await reapply(file.slice(0, 3));
    await pass();
    const WRITER = { name: "writer-169", agent_id: await agent("a", "writer-169"), via: "test-door" };
    const cap = async (text: string, event: unknown = undefined, extra: Record<string, unknown> = {}) =>
      (await one<{ r: { id: string; existed: boolean; window?: { written: boolean } } }>(`SELECT upsert_thought($1::text, $2::jsonb, NULL) AS r`, [text, J({ actor: WRITER, ...(event === undefined ? {} : { event }), ...extra })])).r;
    const edit = async (id: string, event: unknown, prov: unknown = null, content: string | null = null) =>
      (await one<{ r: Edit }>(`SELECT update_thought($1::uuid, $4::text, NULL, NULL, NULL, NULL, $2::jsonb, NULL, $5::jsonb, $3::jsonb) AS r`, [id, J(WRITER), event === null ? null : J(event), content, prov === null ? null : J(prov)])).r;
    const row = async (id: string): Promise<Row> => {
      const r = await one<Row>(`SELECT valid_from AS f, valid_until AS u, stated_until AS s FROM thoughts WHERE id = $1::uuid`, [id]);
      return { f: Z(r.f), u: Z(r.u), s: Z(r.s) };
    };
    const created = async (id: string) => Z((await one<{ c: string }>(`SELECT created_at AS c FROM thoughts WHERE id = $1::uuid`, [id])).c);
    const read = async (id: string) => {
      const w = await one<{ f: string | null; u: string | null; c: string | null }>(`SELECT valid_from AS f, valid_until AS u, closed_by::text AS c FROM ob1_windows_of(ARRAY[$1::uuid])`, [id]);
      return { from: Z(w.f), until: Z(w.u), closed_by: w.c };
    };
    const validity = async (id: string) => (await one<{ v: { state: string; window: Win } }>(`SELECT thought_validity(ARRAY[$1::uuid])->'thoughts'->0->'validity' AS v`, [id])).v;
    const events = async (id: string) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit WHERE thought_id = $1::uuid`, [id])).n;
    const last = async (id: string) => one<{ diff: Record<string, unknown>; vf: string | null; vu: string | null }>(`SELECT diff, valid_from AS vf, valid_until AS vu FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1`, [id]);
    const T = (d: string) => `${d}T00:00:00.000Z`;

    // The shape: the column, the functions, and what each body holds.
    const sigs = ["ob1_window_close(uuid, timestamptz, timestamptz, timestamptz)", "ob1_window_close_of(uuid)", "ob1_capture_window(jsonb)", "thoughts_queue_window()", "ob1_project_thought_event(uuid, vector, text, boolean)", "thoughts_write_audit()",
      "upsert_thought(text, jsonb)", "upsert_thought(text, jsonb, vector)", "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb)", "ob1_windows_of(uuid[])", "thought_validity(uuid[])"];
    const unnamed: string[] = [];
    for (const s of sigs) if (!/\b187\b/.test((await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [s])).c ?? "")) unnamed.push(s);
    const col = await one<{ t: string; n: boolean; c: string | null }>(`SELECT format_type(atttypid, atttypmod) AS t, NOT attnotnull AS n, col_description(attrelid, attnum) AS c FROM pg_attribute WHERE attrelid = 'thoughts'::regclass AND attname = 'stated_until'`);
    assert(unnamed.length === 0 && col?.t === "timestamp with time zone" && col.n && /187 \/ SMD-2011/.test(col.c ?? ""), `stated_until is a nullable timestamptz commented naming 187, and so are the eleven functions (${J(col)}; not named: ${unnamed.join(", ") || "none"})`);
    const holds: [string, RegExp][] = [[sigs[0], /ob1:window-closes-at-the-earlier/], [sigs[4], /ob1:stated-end-projected/], [sigs[4], /ob1:valid-window-projected/], [sigs[5], /ob1:stated-end-in-the-diff/], [sigs[5], /ob1:valid-window-in-the-diff/],
      [sigs[6], /ob1:capture-states-its-window/], [sigs[7], /ob1:capture-states-its-window/], [sigs[7], /ob1:recapture-keep-leaves-the-row/], [sigs[8], /ob1:edit-states-the-window/], [sigs[8], /ob1:tags-row-settled-by-its-recipe/], [sigs[10], /ob1:validity-carries-the-window/]];
    const lacks: string[] = [];
    for (const [s, re] of holds) if (!re.test(await src(s))) lacks.push(`${s}: ${re.source}`);
    assert(lacks.length === 0, `each body holds its sentinel, and a carried one keeps the earlier files' (${lacks.join("; ") || "all"})`);

    // A fresh capture states both ends; its row, its event and the read agree, with no pass.
    const c1 = await cap("[169] the lease ran for the spring", { valid_from: "2026-03-01", valid_until: "2026-06-01T00:00:00Z" });
    const e1 = await last(c1.id);
    assert(J(await row(c1.id)) === J({ f: T("2026-03-01"), u: T("2026-06-01"), s: T("2026-06-01") }) && c1.window?.written === true && J(await read(c1.id)) === J({ from: T("2026-03-01"), until: T("2026-06-01"), closed_by: null })
        && Z(e1.vf) === T("2026-03-01") && Z(e1.vu) === T("2026-06-01") && ["valid_from", "valid_until", "stated_until"].every((k) => k in e1.diff),
      `a fresh capture's row takes the window its event states, at once, closed by no thought (${J(await row(c1.id))}, ${J(c1.window)}, ${J(e1.diff)})`);
    const c0 = await cap("[169] a capture that states nothing"), cNull = await cap("[169] a capture whose event is null at both ends", { valid_from: null, valid_until: null, stance: "stated" });
    assert(c0.window === undefined && J(await row(c0.id)) === J({ f: null, u: null, s: null }) && cNull.window === undefined && J(await row(cNull.id)) === J({ f: null, u: null, s: null }), "a capture that states no window, or nulls, has none and is answered none");
    const two = (await one<{ r: { id: string; window?: { written: boolean } } }>(`SELECT upsert_thought($1::text, $2::jsonb) AS r`, ["[169] the two-argument form states one", J({ actor: WRITER, event: { valid_until: "2026-05-01" } })])).r;
    assert(two.window?.written === true && (await row(two.id)).s === T("2026-05-01"), `the 2-argument form states one too (${J(two)})`);

    // A re-capture keeps the row's own window, the event recording what was declared.
    const again = await cap("[169] the lease ran for the spring", { valid_until: "2026-09-01" });
    const eAgain = await last(c1.id);
    assert(again.existed && again.window?.written === false && (await row(c1.id)).u === T("2026-06-01") && Z(eAgain.vu) === T("2026-09-01") && !("valid_until" in eAgain.diff), `a re-capture's row keeps its window and says so; its event records the declaration (${J(again)}, ${J(eAgain)})`);
    const nEv = await events(c1.id);
    const kept = await cap("[169] the lease ran for the spring", { valid_until: "2026-10-01" }, { recapture: "keep" });
    assert(kept.window?.written === false && (await events(c1.id)) === nEv && (await row(c1.id)).u === T("2026-06-01"), `…and under keep nothing is written at all (${J(kept)})`);

    // An edit: stated, left, cleared, each its own key.
    const a = await cap("[169] Acme is our vendor");
    const s1 = await edit(a.id, { valid_until: "2027-06-01" });
    assert(s1.ok && Z(s1.window?.until) === T("2027-06-01") && Z(s1.window?.stated_until) === T("2027-06-01") && s1.window?.closed_by === null && s1.window.from_stated === false && s1.window.end_moved === false && Z(s1.window.from) === await created(a.id),
      `an edit states an end and the window has it with the write (${J(s1.window)})`);
    const s2 = await edit(a.id, { valid_from: "2026-01-01" });
    assert(J(await row(a.id)) === J({ f: T("2026-01-01"), u: T("2027-06-01"), s: T("2027-06-01") }) && s2.window?.from_stated === true, `…a start alone leaves the end (${J(await row(a.id))})`);
    const s3 = await edit(a.id, null, null, "[169] Acme is our vendor, for now");
    assert(s3.ok && s3.window === undefined && J(await row(a.id)) === J({ f: T("2026-01-01"), u: T("2027-06-01"), s: T("2027-06-01") }), "…an edit naming neither leaves both, and is answered no window");
    const s4 = await edit(a.id, { valid_until: null });
    assert(s4.ok && s4.window?.until === null && J(await row(a.id)) === J({ f: T("2026-01-01"), u: null, s: null }), `…a null end reopens the window and leaves the start (${J(await row(a.id))})`);
    const s5 = await edit(a.id, { valid_from: null });
    assert(s5.ok && s5.window?.from_stated === false && J(await row(a.id)) === J({ f: null, u: null, s: null }), "…a null start states none");
    const nA = await events(a.id), stampA = (await edit(a.id, { valid_from: null, valid_until: null })).updated_at;
    assert((await events(a.id)) === nA && Z(stampA) === Z(s5.updated_at), "clearing what is not stated is no event and moves no updated_at");

    // Decision 1: the earlier of the two wins, whichever is stated first, and a cleared pointer reopens to the stated end.
    const b1 = await cap("[169] the office is on Main Street", { valid_until: "2099-01-01" });
    const n1 = await cap("[169] the office moved to Oak Street", { valid_from: "2026-07-01" }, { supersedes: b1.id });
    const lag = await row(b1.id);
    await pass();
    assert(lag.u === T("2099-01-01") && J(await read(b1.id)) === J({ from: await created(b1.id), until: await created(b1.id), closed_by: n1.id }) && (await row(b1.id)).s === T("2099-01-01"),
      `a superseder earlier than the stated end closes the window at the next pass, held to the thought's own start, the stated end kept (${J(await read(b1.id))})`);
    await edit(n1.id, null, { supersedes: null });
    const p1 = await pass();
    assert((await row(b1.id)).u === T("2099-01-01") && p1.moved === 1 && p1.reopened === 0 && (await read(b1.id)).closed_by === null, `the pointer cleared, it reopens to the stated end, not to open (${J(await row(b1.id))}, ${J(p1)})`);
    const b2 = await cap("[169] the printer is on floor two", { valid_from: "2026-01-01", valid_until: "2026-02-01" });
    const n2 = await cap("[169] the printer is on floor three", { valid_from: "2026-05-01" }, { supersedes: b2.id });
    const p2 = await pass();
    assert((await row(b2.id)).u === T("2026-02-01") && p2.unchanged >= 1 && p2.closed === 0 && (await read(b2.id)).closed_by === null && (await validity(b2.id)).window.closed_by === null,
      `a stated end earlier than the superseder stands, and no thought is named as its closer (${J(await read(b2.id))}, ${J(p2)})`);
    const s6 = await edit(b2.id, { valid_until: "2026-08-01" });
    assert(Z(s6.window?.until) === T("2026-05-01") && s6.window?.closed_by === n2.id && Z(s6.window.stated_until) === T("2026-08-01") && (await pass()).moved === 0, `an end restated past the superseder closes there with the write, naming it, and the pass finds it so (${J(s6.window)})`);
    const s7 = await edit(b2.id, { valid_until: "2026-05-01" });
    assert(Z(s7.window?.until) === T("2026-05-01") && s7.window?.closed_by === n2.id, `a stated end at the superseder's very start names the superseder (${J(s7.window)})`);

    // Decision 2: a start stated after the close moves the end with it. Both ends are held to the new start then, and the
    // stated one, the earlier as stated, is still what closed it: no thought is named.
    await edit(b2.id, { valid_until: "2026-04-01" });
    const s8 = await edit(b2.id, { valid_from: "2026-10-01" });
    assert(s8.ok && s8.window?.end_moved === true && Z(s8.window.from) === T("2026-10-01") && Z(s8.window.until) === T("2026-10-01") && s8.window.closed_by === null && (await row(b2.id)).s === T("2026-04-01") && (await validity(b2.id)).window.closed_by === null,
      `a start stated after the close moves the end with it, a window of no length, and says so (${J(s8.window)})`);
    const b3 = await cap("[169] the standup is at nine", { valid_from: "2026-01-01" });
    const n3 = await cap("[169] the standup is at ten", { valid_from: "2026-02-01" }, { supersedes: b3.id });
    await pass();
    const s9 = await edit(b3.id, { valid_from: "2026-03-15" });
    assert(s9.ok && s9.window?.end_moved === true && Z(s9.window.until) === T("2026-03-15") && s9.window.closed_by === n3.id && (await pass()).moved === 0, `…naming the superseder where one closed it (179's check refused this write), the pass finding it so (${J(s9.window)})`);
    const s10 = await edit(b3.id, { valid_from: "2026-01-15" });
    assert(s10.window?.end_moved === false && Z(s10.window?.until) === T("2026-02-01"), `…and a start moved back gives the superseder's start again (${J(s10.window)})`);

    // Review pass 1: the same, said before the pass has closed the window; both ends stated afresh are no move.
    const b4 = await cap("[169] the retro is on Monday", { valid_from: "2026-01-01" });
    const n4 = await cap("[169] the retro is on Tuesday", { valid_from: "2026-02-01" }, { supersedes: b4.id });
    const s11 = await edit(b4.id, { valid_from: "2026-03-15" });
    assert(s11.window?.end_moved === true && Z(s11.window.until) === T("2026-03-15") && s11.window.closed_by === n4.id, `a start stated past a superseder the pass has not taken yet says it moved the end (${J(s11.window)})`);
    const b5 = await cap("[169] the audit ran in January", { valid_from: "2026-01-01", valid_until: "2026-02-01" });
    const s12 = await edit(b5.id, { valid_from: "2026-05-01", valid_until: "2026-05-01" });
    assert(s12.window?.end_moved === false && Z(s12.window.until) === T("2026-05-01"), `both ends stated afresh at one instant are the writer's, not a move (${J(s12.window)})`);

    // …and until the pass runs, a superseder is not named as what closed a window standing at its stated end.
    const b6 = await cap("[169] the gate code is 1234", { valid_from: "2026-01-01", valid_until: "2099-09-01" });
    const n6 = await cap("[169] the gate code is 5678", { valid_from: "2026-02-01" }, { supersedes: b6.id });
    const lag6 = await read(b6.id), lagV6 = (await validity(b6.id)).window;
    await pass();
    assert(J(lag6) === J({ from: T("2026-01-01"), until: T("2099-09-01"), closed_by: null }) && lagV6.closed_by === null && lagV6.until_stated === true && J(await read(b6.id)) === J({ from: T("2026-01-01"), until: T("2026-02-01"), closed_by: n6.id }),
      `a window at its stated end names no superseder until the pass closes it there (${J(lag6)} → ${J(await read(b6.id))})`);

    // …and an end written to the column by hand stays through an edit that does not name it.
    const b7 = await cap("[169] a hand-written end");
    await db.query(`UPDATE thoughts SET valid_until = '2027-01-01Z' WHERE id = $1::uuid`, [b7.id]);
    const s13 = await edit(b7.id, { valid_from: "2026-05-01" });
    assert(Z(s13.window?.until) === T("2027-01-01") && s13.window?.end_moved === false && (await validity(b7.id)).window.until_stated === false, `a start alone leaves an end written by hand (${J(s13.window)})`);
    // Review pass 2: a start past it opens the window; moved, it stayed at the wrong start once that was put right.
    const s14 = await edit(b7.id, { valid_from: "2062-05-01" }), s14b = await edit(b7.id, { valid_from: "2026-05-01" });
    assert(s14.ok && s14.window?.until === null && s14.window.end_moved === false && Z(s14.window.end_dropped) === T("2027-01-01") && s14b.window?.until === null && s14b.window.end_dropped === null && s13.window?.end_dropped === null, `…and one past it opens the window, with no end left that nobody wrote (${J(s14.window)} ${J(s14b.window)})`);
    // The same for a pointer cleared since the last pass: open at once, as the pass would leave it.
    const b8 = await cap("[169] the desk is by the door", { valid_from: "2026-01-01" });
    const n8 = await cap("[169] the desk is by the window", { valid_from: "2026-02-01" }, { supersedes: b8.id });
    await pass();
    await edit(n8.id, null, { supersedes: null });
    const s16 = await edit(b8.id, { valid_from: "2026-03-01" });
    await pass();
    assert(s16.window?.until === null && s16.window.end_moved === false && (await row(b8.id)).u === null, `a start past the close of a pointer cleared since opens the window (${J(s16.window)})`);
    await db.query(`UPDATE thoughts SET valid_until = '2027-01-01Z' WHERE id = $1::uuid`, [b7.id]);
    const s15 = await edit(b7.id, { valid_until: null });
    assert(s15.window?.until === null, "…and a null end clears it");

    // An end stated before a standing start is refused; both ends out of order in one write raise.
    const nB3 = await events(b3.id), before = await row(b3.id);
    const bad = await edit(b3.id, { valid_until: "2025-12-31" }, null, "[169] text that must not land");
    assert(!bad.ok && bad.error === "WINDOW_ORDER" && Z(bad.valid_from) === T("2026-01-15") && Z(bad.valid_until) === T("2025-12-31") && (await events(b3.id)) === nB3 && J(await row(b3.id)) === J(before)
        && (await one<{ c: string }>(`SELECT content AS c FROM thoughts WHERE id = $1::uuid`, [b3.id])).c === "[169] the standup is at nine", `an end stated before the row's stated start is refused, nothing written (${J(bad)})`);
    const raises = await refused(`SELECT update_thought($1::uuid, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '{"valid_from":"2026-05-01","valid_until":"2026-04-01"}'::jsonb)`, [b3.id]);
    assert(!!raises, "both ends stated out of order in one edit raise, as 046's rule has them");

    // An end before the capture, no start stated: when it began is unknown, and the validity state does not move.
    const past = await cap("[169] the old vendor was Globex", { valid_until: "2020-01-01" });
    const vPast = await validity(past.id);
    assert(J(await read(past.id)) === J({ from: null, until: T("2020-01-01"), closed_by: null }) && vPast.window.from === null && vPast.window.from_stated === false && vPast.state === "unchallenged",
      `an end before the capture with no start: from is unknown, and a passed end moves no validity state (${J(await read(past.id))}, ${vPast.state})`);

    // Review pass 1: its capture's time holds no superseder back either: the earlier of the two ends is still what closes it.
    const past2 = await cap("[169] the older vendor was Initech", { valid_until: "2021-05-01" });
    const past2By = await cap("[169] the next vendor was Hooli", { valid_from: "2021-02-01" }, { supersedes: past2.id });
    await pass();
    assert(J(await read(past2.id)) === J({ from: null, until: T("2021-02-01"), closed_by: past2By.id }), `a superseder before the stated end closes it, though both are before the capture (${J(await read(past2.id))})`);

    // The two reads give one answer over every thought here, and a superseder with no date closes nothing.
    const und = await cap("[169] the badge colour is green", { valid_until: "2098-01-01" });
    const undBy = await cap("[169] the badge colour is blue", undefined, { supersedes: und.id });
    await db.query(`UPDATE thoughts SET created_at = NULL WHERE id = $1::uuid`, [undBy.id]);
    await pass();
    assert((await read(und.id)).until === T("2098-01-01") && (await read(und.id)).closed_by === null, `an undated superseder closes nothing and is not named (${J(await read(und.id))})`);
    const ids = (await q<{ id: string }>(`SELECT id::text AS id FROM thoughts WHERE content LIKE '[169]%'`)).map((r) => r.id);
    const differ: string[] = [];
    for (const id of ids) {
      const w = (await validity(id)).window, r = await read(id), f = (await row(id)).f;
      if (Z(w.from) !== r.from || Z(w.until) !== r.until || w.closed_by !== r.closed_by || w.from_stated !== (f !== null)
        || w.until_stated !== ((await row(id)).s !== null && r.closed_by === null)) differ.push(`${id}: ${J(w)} / ${J(r)}`);
    }
    assert(ids.length > 12 && differ.length === 0, `thought_validity's window is ob1_windows_of's over the section's ${ids.length} thoughts, and says which starts and ends were stated (${differ.join("; ") || "all agree"})`);

    // A raw write of the stated end is an event, is queued, and the pass applies it; so is a raw row stating one.
    const raw = await cap("[169] a raw writer's thought");
    await db.query(`UPDATE thoughts SET stated_until = '2026-04-01Z' WHERE id = $1::uuid`, [raw.id]);
    const rawEv = await last(raw.id), rawLag = (await row(raw.id)).u;
    const rawIn = (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata, stated_until, valid_until) VALUES ('[169] a raw row stating an end', '{}', '2026-04-02Z', '2026-05-02Z') RETURNING id::text AS id`)).id;
    await pass();
    assert("stated_until" in rawEv.diff && rawLag === null && (await row(raw.id)).u === T("2026-04-01") && (await row(rawIn)).u === T("2026-04-02"), `a raw stated end is an event, queued, and applied by the pass (${J(rawEv.diff)}, ${J(await row(rawIn))})`);

    // The log holds the row: each thought's window is what its events say, folded in order.
    const astray = await q<{ id: string }>(`
      SELECT t.id::text AS id FROM thoughts t
       WHERE t.content LIKE '[169]%' AND EXISTS (
         SELECT 1 FROM (VALUES ('valid_from', t.valid_from), ('valid_until', t.valid_until), ('stated_until', t.stated_until)) k(key, now)
          WHERE k.now IS DISTINCT FROM (SELECT (CASE WHEN a.action = 'capture' THEN a.diff->>k.key ELSE a.diff->k.key->>'after' END)::timestamptz
                                          FROM thought_audit a WHERE a.thought_id = t.id AND a.diff ? k.key ORDER BY a.seq DESC LIMIT 1))`);
    assert(astray.length === 0, `every window column is its last event's word (${astray.length} astray)`);
    const replay = await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit WHERE thought_id = $1::uuid`, [b2.id]);
    const live = await row(b2.id);
    await db.transaction(async (tx) => {
      const evs = (await tx.query<{ id: string }>(`SELECT id::text AS id FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq`, [b2.id])).rows;
      await tx.query(`UPDATE thoughts SET supersedes = NULL WHERE supersedes = $1::uuid`, [b2.id]);
      await tx.query(`SELECT set_config('ob1.projecting_replay', 'on', true)`);
      await tx.query(`ALTER TABLE thoughts DISABLE TRIGGER USER`);
      await tx.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [b2.id]);
      await tx.query(`ALTER TABLE thoughts ENABLE TRIGGER USER`);
      for (const e of evs) await tx.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [e.id]);
      const r = (await tx.query<Row>(`SELECT valid_from AS f, valid_until AS u, stated_until AS s FROM thoughts WHERE id = $1::uuid`, [b2.id])).rows[0];
      assert(replay.n > 3 && J({ f: Z(r.f), u: Z(r.u), s: Z(r.s) }) === J(live), `a replay of its ${replay.n} events rebuilds the window (${J(r)} / ${J(live)})`);
    });

    const snap = async () => J(await q(`SELECT id, valid_from, valid_until, stated_until FROM thoughts WHERE content LIKE '[169]%' ORDER BY id`));
    const was = await snap();
    assert((await reapply(file)) === file && (await snap()) === was, "a re-apply changes no window");
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

console.log("\n[170] Migration 188: how a thought's content was obtained (SMD-3895 PR 1) — thought_audit.acquisition, its five words held by a CHECK; validate_write_event takes acquisition and returns it, a bad word refused by name; acquisition inferred held to the grounding rule as stance inferred is (OB007 without cites, the override lets it through); ob1_append_thought_event writes it, NULL where none was declared; through upsert_thought and update_thought alike; an unchanged write declaring acquisition alone records an event with an empty diff — an edit, a re-capture through either inserting form, a raw UPDATE under the trigger — as one declaring a stance does; each comment names 188; a re-apply a no-op");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_acquisition.sql")) ?? "no NNN_acquisition.sql";
  const J_ = (x: unknown) => JSON.stringify(x);
  const raised = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return ""; } catch (e) { const x = e as { code?: string; message: string }; return `${x.code ?? "?"} ${x.message}`; }
  };
  const event = async (e: unknown) => (await one<{ r: Record<string, unknown> | null }>(`SELECT validate_write_event($1::jsonb) AS r`, [J_(e)])).r;
  const captureSql = `SELECT (upsert_thought($1::text, $2::jsonb, NULL::vector))->>'id' AS id`;
  const editSql = `SELECT update_thought($1::uuid, $2::text, NULL::jsonb, NULL::vector, NULL::jsonb, NULL::timestamptz, '{"name": "[170] op"}'::jsonb, NULL::text, NULL::jsonb, $3::jsonb, NULL::jsonb) AS r`;
  const lastAudit = async (id: string) => one<{ stance: string | null; acquisition: string | null; n: number }>(
    `SELECT stance, acquisition, (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid) AS n FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1`, [id]);
  const made = async (content: string, ev?: unknown) => (await one<{ id: string }>(captureSql, [`[170] ${content}`, J_({ metadata: { source: "test" }, ...(ev === undefined ? {} : { event: ev }) })])).id;
  try {
    await restoreShipped("validate_write_event", "ob1_write_event_grounded", "ob1_append_thought_event");

    // The shape: the column, its CHECK, its comment; the three functions name 188.
    const col = await one<{ t: string; c: string | null }>(`SELECT format_type(a.atttypid, a.atttypmod) AS t, col_description(a.attrelid, a.attnum) AS c FROM pg_attribute a WHERE a.attrelid = 'thought_audit'::regclass AND a.attname = 'acquisition' AND NOT a.attisdropped`);
    const chk = (await one<{ d: string | null }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'thought_audit_acquisition_check'`))?.d ?? "";
    const comments = await q<{ c: string | null }>(`SELECT obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid IN ('validate_write_event(jsonb)'::regprocedure, 'ob1_write_event_grounded(jsonb, boolean)'::regprocedure, 'ob1_append_thought_event(uuid, text, text, jsonb, jsonb)'::regprocedure)`);
    assert(col?.t === "text" && /188 \/ SMD-3895/.test(col.c ?? "") && /'observed'.*'reported'.*'copied'.*'inferred'.*'unknown'/.test(chk)
        && comments.length === 3 && comments.every((r) => /188/.test(r.c ?? "") && /SMD-3895/.test(r.c ?? "")),
      `thought_audit.acquisition is text, its CHECK holds the five words, its comment and the three functions' name 188 (${chk.slice(0, 120)})`);

    // The validator: each word returned; a bad one refused by name; inferred under the rule.
    const src1 = await made("an acquisition's source");
    const words = await Promise.all(["observed", "reported", "copied", "unknown"].map((w) => event({ acquisition: w })));
    const bad = await raised(`SELECT validate_write_event($1::jsonb)`, [J_({ acquisition: "heard" })]);
    const inferredBare = await raised(`SELECT validate_write_event($1::jsonb)`, [J_({ acquisition: "inferred" })]);
    const inferredCited = await event({ acquisition: "inferred", cites: [src1] });
    const inferredAllowed = await event({ acquisition: "inferred", allow_ungrounded: true });
    assert(J_(words) === J_(["observed", "reported", "copied", "unknown"].map((w) => ({ acquisition: w })))
        && /event\.acquisition must be observed, reported, copied, inferred or unknown/.test(bad)
        && /^OB007 UNGROUNDED: /.test(inferredBare) && J_(inferredCited) === J_({ cites: [src1], acquisition: "inferred" }) && J_(inferredAllowed) === J_({ acquisition: "inferred" }),
      `each of the four words is returned; a fifth is refused by name; acquisition inferred is refused OB007 with no cites and lands with them or the override (${inferredBare.slice(0, 60)})`);

    // Through the writers: a capture records it, a declaring nothing records NULL, an edit that changes the text records
    // it, an unchanged edit declaring acquisition alone records it too (188's update_thought), and the rule refuses a
    // capture whole.
    const copied = await made("a note copied from a report", { acquisition: "copied" });
    const plain = await made("a note declaring nothing");
    const [ac, ap] = [await lastAudit(copied), await lastAudit(plain)];
    const edited = await made("a note an edit observes");
    await db.query(editSql, [edited, "[170] a note an edit observes, seen first-hand", J_({ acquisition: "observed" })]);
    const ae = await lastAudit(edited);
    await db.query(editSql, [edited, null, J_({ acquisition: "reported" })]);
    const ae2 = await lastAudit(edited);
    const before = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thoughts WHERE content LIKE '[170]%'`)).n;
    const refusedCap = await raised(captureSql, [`[170] an inference by acquisition alone`, J_({ metadata: { source: "test" }, event: { acquisition: "inferred" } })]);
    const after = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thoughts WHERE content LIKE '[170]%'`)).n;
    assert(ac.acquisition === "copied" && ac.stance === null && ap.acquisition === null
        && ae.acquisition === "observed" && ae2.n === ae.n + 1 && ae2.acquisition === "reported"
        && /^OB007 /.test(refusedCap) && after === before,
      `a capture records its acquisition and one declaring nothing records NULL; an edit that changes the text records it; an unchanged edit declaring acquisition alone records it, an event of its own; acquisition inferred with nothing cited is refused whole (${J_({ ac, ap, ae, n2: ae2.n })} ${refusedCap.slice(0, 40)})`);

    // The other writers that decide whether a write changing nothing is an event (188 carries them: review pass 1): a
    // re-capture through each inserting form of upsert_thought, and a raw UPDATE that changes nothing under the trigger,
    // each declaring acquisition alone, records it with an empty diff; the same with no event records nothing.
    const again = await made("a text a re-capture restates");
    const nA = (await lastAudit(again)).n;
    await db.query(captureSql, [`[170] a text a re-capture restates`, J_({ metadata: { source: "test" }, event: { acquisition: "copied" } })]);
    const r3 = await lastAudit(again);
    await db.query(`SELECT upsert_thought($1::text, $2::jsonb)`, [`[170] a text a re-capture restates`, J_({ metadata: { source: "test" }, event: { acquisition: "unknown" } })]);
    const r2 = await lastAudit(again);
    await db.query(captureSql, [`[170] a text a re-capture restates`, J_({ metadata: { source: "test" } })]);
    const rNone = await lastAudit(again);
    const raw = await made("a row a raw writer restates");
    const nR = (await lastAudit(raw)).n;
    await db.transaction(async (tx) => {
      await tx.exec(`SELECT set_config('ob1.event', '{"acquisition": "observed"}', true)`);
      await tx.query(`UPDATE thoughts SET content = content WHERE id = $1::uuid`, [raw]);
    });
    const rr = await lastAudit(raw);
    const diffs = (await one<{ d: string }>(`SELECT string_agg(COALESCE(diff::text, 'null'), ' | ' ORDER BY seq) AS d FROM thought_audit WHERE thought_id = ANY($1::uuid[]) AND acquisition IS NOT NULL AND action = 'update'`, [[again, raw]])).d;
    assert(r3.n === nA + 1 && r3.acquisition === "copied" && r2.n === nA + 2 && r2.acquisition === "unknown" && rNone.n === nA + 2
        && rr.n === nR + 1 && rr.acquisition === "observed" && diffs === "{} | {} | {}",
      `a re-capture through upsert_thought's 3- and 2-argument forms declaring acquisition alone records it, one declaring nothing records nothing; a raw UPDATE changing nothing under ob1.event = {acquisition} records it; each an empty diff (${J_({ nA, r3, r2, rNone, nR, rr })} ${diffs})`);

    // A re-apply is a no-op: the seven bodies, the column, its CHECK and comment, each read again after.
    const SEVEN = ["validate_write_event(jsonb)", "ob1_write_event_grounded(jsonb, boolean)", "ob1_append_thought_event(uuid, text, text, jsonb, jsonb)",
      "upsert_thought(text, jsonb)", "upsert_thought(text, jsonb, vector)", "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb)", "thoughts_write_audit()"];
    const shape = async () => J_([
      await q(`SELECT p.oid::regprocedure::text AS f, p.prosrc, p.provolatile, p.proconfig, p.proacl::text AS acl, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p
                WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`, [SEVEN]),
      (await one<{ d: string | null }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'thought_audit_acquisition_check'`))?.d ?? "",
      (await one<{ c: string | null }>(`SELECT col_description('thought_audit'::regclass, a.attnum) AS c FROM pg_attribute a WHERE a.attrelid = 'thought_audit'::regclass AND a.attname = 'acquisition'`))?.c ?? null]);
    const guards = await q<{ f: string; g: boolean; c: boolean }>(`SELECT p.oid::regprocedure::text AS f, p.prosrc LIKE '%''actor_kind'', ''acquisition''], false)%' AS g, obj_description(p.oid, 'pg_proc') LIKE '%188 (SMD-3895)%' AS c FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`, [SEVEN.slice(3)]);
    const s0 = await shape();
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    assert(reapplied === file && (await shape()) === s0 && JSON.parse(s0)[0].length === 7 && guards.length === 4 && guards.every((r) => r.g && r.c)
        && (await functionsNamed("ob1_append_thought_event")) === 1 && (await functionsNamed("update_thought")) === 1 && (await functionsNamed("upsert_thought")) === 3,
      `each carried writer counts acquisition a declared event and its comment names 188; a re-apply is a no-op: the seven bodies, their settings, grants and comments, the column's CHECK and comment, read again (${reapplied.slice(0, 80)}; ${J_(guards)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[170]%'`).catch(() => undefined);
  }
}

console.log("\n[171] Migration 189: prefer_current and plan_context rank a fact that ended, and one not started yet, below current ones (SMD-5728 PR 2) — a passed end and a stated start still to come each demoted once with its reason, neither beside `superseded`; a fact ranked as superseded only once a superseder has started; an end still to come, a start that came and an open window left where they stood; the time's coming alone moves a fact, no row written; the default search moves nothing; the columns, the 7-argument form and the privileges kept; the window read by id, not over the table; refused by name without 077 or 179; a re-apply a no-op");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_ended_facts_rank_lower.sql")) ?? "no NNN_ended_facts_rank_lower.sql";
  const J_ = (x: unknown) => JSON.stringify(x);
  const SIG8 = "search_thoughts_current(vector, text, float, int, jsonb, float, float, text)", SIG7 = "search_thoughts_current(vector, text, float, int, jsonb, float, float)";
  const v = (cos: number) => { const a = new Array(EMBEDDING_DIM).fill(0); a[0] = cos; a[1] = Math.sqrt(1 - cos * cos); return `[${a.join(",")}]`; };
  const Q = v(1);
  const put = async (content: string, cos: number) =>
    (await one<{ id: string }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector)->>'id' AS id`, [`[171] ${content}`, J_({ metadata: { kind: "s171" } }), v(cos)])).id;
  type Row = { id: string; score: number; fused: number; demoted: string[] | null; window_demoted: number; window_known: number };
  const current = (n = 25) => q<Row>(`SELECT id::text AS id, score, fused, demoted, window_demoted, window_known FROM search_thoughts_current($1::vector, 'pager', 0.0::float, $2::int, '{"kind": "s171"}'::jsonb, 0.0::float, 90.0::float)`, [Q, n]);
  try {
    // Each fact in a state of its own, the ones to be demoted nearest the query.
    const ended = await put("ended in June", 0.99), notYet = await put("starts in a hundred years", 0.98), both = await put("starts and ends ahead", 0.97);
    const replaced = await put("superseded and closed", 0.96), endsLater = await put("ends in a hundred years", 0.9), began = await put("began last year", 0.89), open = await put("an open window", 0.88);
    const replacer = await put("the one that supersedes", 0.5);
    const doneEnded = await put("a finished ticket's row, ended too", 0.95);
    const set = (id: string, from: string | null, until: string | null) => db.query(`UPDATE thoughts SET valid_from = $2::timestamptz, valid_until = $3::timestamptz WHERE id = $1::uuid`, [id, from, until]);
    await set(ended, null, "2026-06-01T00:00:00Z"); await set(notYet, "2126-01-01T00:00:00Z", null); await set(both, "2126-01-01T00:00:00Z", "2127-01-01T00:00:00Z");
    await set(endsLater, null, "2126-01-01T00:00:00Z"); await set(began, "2025-01-01T00:00:00Z", null);
    await db.query(`UPDATE thoughts SET supersedes = $2::uuid WHERE id = $1::uuid`, [replacer, replaced]);
    await set(replaced, null, "2026-06-01T00:00:00Z");
    await db.query(`UPDATE thoughts SET metadata = metadata || '{"source": "linear", "issue": "SMD-17101", "status": "Done", "status_type": "completed"}'::jsonb WHERE id = $1::uuid`, [doneEnded]);
    await set(doneEnded, null, "2026-06-01T00:00:00Z");
    const rows = await current(), why = new Map(rows.map((r) => [r.id, r.demoted === null ? "-" : r.demoted.join("+")]));
    const all = [ended, notYet, both, replaced, doneEnded, endsLater, began, open, replacer];
    assert(all.map((id) => why.get(id)).join() === "expired,not started yet,not started yet,superseded,completed+expired,-,-,-,-",
      `who is demoted and why: an end that came, a stated start still to come (with an end behind it too), a superseded one by that word alone, a finished ticket's row for both; not an end still to come, a start that came, an open window (${all.map((id) => why.get(id)).join()})`);
    const firstDown = rows.findIndex((r) => r.demoted !== null);
    assert(rows.length === 9 && firstDown === 4 && rows.slice(4).every((r) => r.demoted !== null) && rows.every((r) => r.score === (r.demoted === null ? r.fused : r.fused * 0.25)) && rows[0].window_demoted === 5 && rows[0].window_known === 1,
      `every current fact first though the demoted ones match better; the weight once whatever the reasons; window_demoted counts them and window_known, a lifecycle's count, does not (${firstDown}; ${rows[0]?.window_demoted}; ${rows[0]?.window_known})`);
    // The default search: the same rows by meaning alone.
    const plain = (await q<{ id: string }>(`SELECT id::text AS id FROM search_thoughts_hybrid($1::vector, 'pager', 0.0::float, 25, '{"kind": "s171"}'::jsonb, 0.0::float, 90.0::float)`, [Q])).map((r) => r.id);
    assert(plain.slice(0, 5).join() === [ended, notYet, both, replaced, doneEnded].join(), `the default search ranks them by meaning, the ended first (${plain.length})`);

    // The time's coming alone moves a fact: an end one instant ahead of the statement, then behind it; nothing written.
    const audits = async () => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit`)).n;
    const at = async (until: string) => { await db.query(`UPDATE thoughts SET valid_from = NULL, valid_until = ${until} WHERE id = $1::uuid`, [endsLater]); return (await current()).find((r) => r.id === endsLater)?.demoted?.join() ?? "-"; };
    const edges = await db.transaction(async (tx) => {
      const read = async (until: string, from = "NULL") => { await tx.query(`UPDATE thoughts SET valid_until = ${until}, valid_from = ${from} WHERE id = $1::uuid`, [endsLater]);
        return ((await tx.query<Row>(`SELECT id::text AS id, demoted FROM search_thoughts_current($1::vector, 'pager', 0.0::float, 25, '{"kind": "s171"}'::jsonb, 0.0::float, 90.0::float)`, [Q])).rows.find((r) => r.id === endsLater)?.demoted ?? ["-"]).join(); };
      return [await read("now()"), await read("now() + interval '1 microsecond'"), await read("'infinity'"), await read("'-infinity'"), await read("NULL", "now()"), await read("NULL", "now() + interval '1 microsecond'")];
    });
    assert(edges.join() === "expired,-,-,expired,-,not started yet", `an end at the transaction's instant has come, one a microsecond on has not; infinity never comes and -infinity has; a start at that instant has come, one a microsecond on has not (${edges.join()})`);
    await at("clock_timestamp() + interval '300 milliseconds'");
    const n0 = await audits(), soon = (await current()).find((r) => r.id === endsLater)?.demoted ?? null;
    await new Promise((r) => setTimeout(r, 400));
    const then = (await current()).find((r) => r.id === endsLater)?.demoted ?? null;
    assert(soon === null && then?.join() === "expired" && (await audits()) === n0, `a fact moves on the first search after its end comes, with no row written (${J_([soon, then])})`);

    // A planned successor (review pass 1): the fact it will replace holds until it starts, so it ranks as current and the
    // successor below; both stay on a full page. Before sleep's pass and after it, and once one superseder has started.
    const planned = await put("Ben leads the rota", 0.95), successor = await put("Dee leads the rota from 2126", 0.97);
    await db.query(`UPDATE thoughts SET supersedes = $2::uuid, valid_from = '2126-01-01T00:00:00Z' WHERE id = $1::uuid`, [successor, planned]);
    for (let i = 0; i < 10; i++) await put(`an unrelated current thought ${i}`, 0.85);
    const pair = async () => { const page = await current(8); const at = (id: string) => { const i = page.findIndex((r) => r.id === id); return i < 0 ? "off" : `${i}:${page[i].demoted?.join("+") ?? "-"}`; }; return `${at(planned)} ${at(successor)}`; };
    const label = async () => (await one<{ s: string | null }>(`SELECT superseded_by::text AS s FROM node_state(ARRAY[$1]::uuid[])`, [planned])).s;
    const beforePass = await pair(), labelled = await label();
    for (let i = 0; i < 20 && (await one<{ q: number }>(`SELECT (ob1_close_windows(10000)->>'queued')::int AS q`)).q > 0; i++);
    const closesAhead = (await one<{ a: boolean }>(`SELECT valid_until = '2126-01-01T00:00:00Z' AS a FROM thoughts WHERE id = $1::uuid`, [planned])).a, afterPass = await pair();
    const second = await put("Eve leads the rota now", 0.4);
    await db.query(`UPDATE thoughts SET supersedes = $2::uuid WHERE id = $1::uuid`, [second, planned]);
    const bothWhy = (await current()).find((r) => r.id === planned)?.demoted?.join() ?? "-";
    await db.query(`UPDATE thoughts SET supersedes = NULL WHERE id = $1::uuid`, [second]);
    await db.query(`UPDATE thoughts SET valid_from = now() - interval '1 second' WHERE id = $1::uuid`, [successor]);
    const startedWhy = await (async () => { const rs = await current(); return [planned, successor].map((id) => rs.find((r) => r.id === id)?.demoted?.join() ?? "-").join(); })();
    assert(/^0:- (off|\d+:not started yet)$/.test(beforePass) && labelled === successor && closesAhead && afterPass === beforePass && bothWhy === "superseded" && startedWhy === "superseded,-",
      `a fact whose replacement starts later leads a full page as current, still labelled superseded, before sleep's pass and after it; a second superseder that has started, or the first one starting, ranks it down (${beforePass} | ${afterPass} | ${bothWhy} | ${startedWhy})`);

    // The contract: one body with the sentinel, the 7-argument wrapper still calling it, the columns and settings kept.
    const fn = await one<{ src: string; vol: string; cfg: string | null; res: string; args: string; lang: string; definer: boolean }>(
      `SELECT p.prosrc AS src, p.provolatile::text AS vol, p.proconfig::text AS cfg, pg_get_function_result(p.oid) AS res, pg_get_function_arguments(p.oid) AS args, l.lanname AS lang, p.prosecdef AS definer
         FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = '${SIG8}'::regprocedure`);
    const seven = await one<{ res: string; src: string }>(`SELECT pg_get_function_result(oid) AS res, prosrc AS src FROM pg_proc WHERE oid = '${SIG7}'::regprocedure`);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG8])).c ?? "";
    assert(/ob1:window-ranks-below-current/.test(fn.src) && fn.vol === "s" && fn.cfg === "{jit=off}" && fn.lang === "plpgsql" && !fn.definer && fn.res === seven.res && /ob1:seven-calls-eight/.test(seven.src) && (await functionsNamed("search_thoughts_current")) === 2
        && /189 \/ SMD-5728/.test(comment) && /expired or not started yet/.test(comment),
      `the 8-argument form holds the window's rule, STABLE, jit off, invoker, its columns the 7-argument form's, which still calls it; its comment names 189 (${fn.vol} ${fn.cfg} ${fn.lang})`);
    // The window's read is a lookup by id: the lateral keeps its OFFSET, which keeps the planner from joining the table whole.
    const body = fn.src.replace(/--[^\n]*/g, "");
    assert(/LEFT JOIN LATERAL \(SELECT t\.valid_from, t\.valid_until FROM thoughts t WHERE t\.id = win\.hid OFFSET 0\) v ON true/.test(body) && /CASE WHEN s\.superseded_by IS NULL THEN false\s+ELSE NOT coalesce\(\(SELECT bool_and\([^\n]*\) FROM thoughts x WHERE x\.supersedes = win\.hid\), false\) END/.test(body) && (body.match(/\bthoughts\b/g) ?? []).length === 2,
      "the window is read by a lateral lookup on the id behind OFFSET 0, and the superseders by their pointer for a superseded row alone: the body's two reads of thoughts");

    // Refused by name without what it stands on, then a re-apply a no-op.
    const refused = async (breakIt: string) => { try { await db.transaction(async (tx) => { await tx.exec(breakIt); await tx.exec(subst(readFileSync(join(MIGRATIONS, file), "utf8"))); }); return "applied"; } catch (e) { return (e as Error).message; } };
    const no077 = await refused(`ALTER FUNCTION ticket_references_settled(text, jsonb) RENAME TO s171_gone`), no179 = await refused(`ALTER TABLE thoughts RENAME COLUMN valid_until TO s171_gone`);
    assert(no077 === "migration 189 needs 077 (ticket_references_settled, search_thoughts_current); this schema lacks it" && no179 === "migration 189 needs 179 (thoughts.valid_from, thoughts.valid_until); this schema lacks it",
      `refused by name without 077's function or 179's columns (${no077} | ${no179})`);
    const shape = async () => J_(await q(`SELECT p.oid::regprocedure::text AS f, p.prosrc, p.provolatile, p.proconfig, p.proacl::text AS acl, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.proname = 'search_thoughts_current' ORDER BY 1`));
    const s0 = await shape(), answers = J_(await current());
    const reapplied = await reapply(file);
    assert(reapplied === file && (await shape()) === s0 && J_(await current()) === answers, `a re-apply is a no-op: both forms' bodies, settings, grants and comments, and the answers (${reapplied})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`UPDATE thoughts SET supersedes = NULL WHERE content LIKE '[171]%'; DELETE FROM thoughts WHERE content LIKE '[171]%'`).catch(() => undefined);
  }
}

console.log("\n[172] Migration 190: a thought's upstream entries (SMD-3895 PR 2) — thought_upstreams commented naming 190, its two refusing triggers and its nine functions; an entry's status the database's (verified for the brain's own import, written by the import path and the backfill alone; asserted for a key's word, its import entries too; unknown for a write naming no key), a caller's differing word kept as asked_status; each key's set its own (sent again kept, no longer sent closed replaced, another key's untouched, an empty list closing its own); the refusals (a shape, a self-reference, a thought entry naming no thought, a thought not there); a withdrawal of one's own, as unavailable kept listed and marked, another key's refused, an operator's of any, one closed already nothing to withdraw, a bad reason raised; the marks read now (gone, moved); the entries going with their thought; append-only but for a window's close and the cascade; the backfill of a source row without one, and a re-apply keeping every row and backfilling nothing new");
{
  const file = files.find((f) => f.endsWith("_thought_upstreams.sql")) ?? "no NNN_thought_upstreams.sql";
  const J_ = (x: unknown) => JSON.stringify(x);
  const raised = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return ""; } catch (e) { const x = e as { code?: string; message: string }; return `${x.code ?? "?"} ${x.message}`; }
  };
  type Entry = { id: string; kind: string; ref: string; version: string | null; status: string; asked_status: string | null; writer: { name: string } | null; close_reason: string | null; mark: string | null };
  type Wrote = { ok: boolean; error?: string; reason?: string; unchanged?: boolean; added?: number; closed?: number; kept?: number; entries?: Entry[] };
  const made = async (content: string) => (await one<{ id: string }>(`SELECT (upsert_thought($1::text, '{"metadata": {"source": "test"}}'::jsonb))->>'id' AS id`, [`[172] ${content}`])).id;
  // The writer is read from ob1.actor, as the server sets it for the call's own transaction.
  const wrote = async (actor: string | { name: string; agent_id: string } | null, id: string, entries: unknown): Promise<Wrote> => {
    let r: Wrote = { ok: false };
    await db.transaction(async (tx) => {
      if (actor !== null) await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J_(typeof actor === "string" ? { name: actor } : actor)]);
      r = (await tx.query<{ r: Wrote }>(`SELECT record_thought_upstreams($1::uuid, $2::jsonb) AS r`, [id, J_(entries)])).rows[0].r;
    });
    return r;
  };
  const read = async (id: string) => (await one<{ r: { found: boolean; entries: Entry[]; history: Entry[]; more: number } }>(`SELECT thought_upstreams($1::uuid) AS r`, [id])).r;
  const withdraw = async (id: string, reason: string | null, actor: string) => (await one<{ r: { outcome: string; code: string | null; entry: Entry | null } }>(`SELECT withdraw_thought_upstream($1::uuid, $2::text, $3::jsonb) AS r`, [id, reason, J_({ name: actor })])).r;
  // The import path, as the board sync and the importers call it after a source row (ingest-structure.ts).
  const importAs = async (id: string, actor: string | null = "[172] importer") => {
    let r: Wrote = { ok: false };
    await db.transaction(async (tx) => {
      if (actor !== null) await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J_({ name: actor })]);
      r = (await tx.query<{ r: Wrote }>(`SELECT record_import_upstream($1::uuid) AS r`, [id])).rows[0].r;
    });
    return r;
  };
  try {
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[172] op', 'operator'), ('[172] a', 'agent'), ('[172] b', 'agent')`);

    // The shape: the table, its comment, its triggers, the nine functions, each naming 190.
    const tc = (await one<{ c: string | null }>(`SELECT obj_description('thought_upstreams'::regclass, 'pg_class') AS c`)).c ?? "";
    const trig = (await one<{ t: string }>(`SELECT string_agg(tgname, ',' ORDER BY tgname) AS t FROM pg_trigger WHERE tgrelid = 'thought_upstreams'::regclass AND NOT tgisinternal`)).t;
    const fns = await q<{ c: string | null }>(`SELECT obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid IN ('record_thought_upstreams(uuid, jsonb)'::regprocedure, 'record_import_upstream(uuid)'::regprocedure, 'withdraw_thought_upstream(uuid, text, jsonb)'::regprocedure, 'thought_upstreams(uuid)'::regprocedure, 'ob1_upstreams_guard()'::regprocedure, 'ob1_upstream_status(boolean)'::regprocedure, 'ob1_upstream_json(thought_upstreams)'::regprocedure, 'ob1_upstream_mine(thought_upstreams, text, uuid)'::regprocedure, 'ob1_upstream_brains(thought_upstreams)'::regprocedure)`);
    assert(/Migration 190/.test(tc) && trig === "thought_upstreams_append_only,thought_upstreams_no_truncate" && fns.length === 9 && fns.every((r) => /Migration 190/.test(r.c ?? "")),
      `thought_upstreams and its nine functions are commented naming 190, with its two refusing triggers (${trig})`);

    // A key's word is asserted; the same set again unchanged; a caller's verified kept as asked; a set replacing its own
    // and leaving another key's; no key named: unknown.
    const a = await made("a note copied from a report"), b = await made("the report itself");
    const w1 = await wrote("[172] a", a, [{ kind: "url", ref: "https://example.com/r" }, { kind: "thought", ref: b.toUpperCase() }]);
    const w2 = await wrote("[172] a", a, [{ kind: "url", ref: " https://example.com/r " }, { kind: "thought", ref: b }]);
    const wb = await wrote("[172] b", a, [{ kind: "document", ref: "doc-7", version: "v2", observed_at: "2026-12-01T10:00:00Z", status: "verified" }]);
    const w3 = await wrote("[172] a", a, [{ kind: "url", ref: "https://example.com/r2" }]);
    const wn = await wrote(null, a, [{ kind: "dataset", ref: "ds-1" }]);
    const ra = await read(a);
    assert(w1.ok && w1.added === 2 && w1.entries!.every((e) => e.status === "asserted" && e.writer?.name === "[172] a") && w1.entries!.some((e) => e.kind === "thought" && e.ref === b)
        && w2.unchanged === true && w2.kept === 2 && wb.entries![0].status === "asserted" && wb.entries![0].asked_status === "verified"
        && w3.closed === 2 && w3.added === 1 && wn.entries![0].status === "unknown" && wn.entries![0].writer === null
        && ra.entries.length === 3 && ra.history.length === 2 && ra.history.every((e) => e.close_reason === "replaced"),
      `a key's entries are asserted, a thought's id lower-cased; sent again (a ref trimmed) unchanged; a caller's verified stored asserted and kept as asked; a key's new set closes its own two and adds one, another key's left; no key named: unknown (${J_({ w1: w1.added, w3: [w3.closed, w3.added], open: ra.entries.length, hist: ra.history.length })})`);

    // An import: verified by the import path alone, from the thought's own source row; a key naming that very row asserts
    // it (review pass 2). Once the canonical moves the verified entry reads moved, a key's asserted ones nothing.
    await q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/b.md', 'canon B', 'text/markdown')`, [b]);
    const h = (await one<{ h: string }>(`SELECT canonical_hash AS h FROM thought_sources WHERE thought_id = $1::uuid`, [b])).h;
    const ib = await importAs(b);
    const iv = await wrote("[172] a", b, [{ kind: "import", ref: "markdown:notes/b.md", version: h, status: "verified" }]);
    const ia = await wrote("[172] b", b, [{ kind: "import", ref: "markdown:notes/b.md", version: "0".repeat(64) }]);
    await q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/b.md', 'canon B moved', 'text/markdown')`, [b]);
    const bRead = (await read(b)).entries;
    const moved = bRead.find((e) => e.status === "verified");
    // The key's own matching import, asserted, sent again after the move: kept, no raise (review pass 2: 23505).
    const ivAgain = await wrote("[172] a", b, [{ kind: "import", ref: "markdown:notes/b.md", version: h, status: "verified" }]);
    assert(ib.added === 1 && ib.entries![0].status === "verified" && ib.entries![0].writer?.name === "[172] importer"
        && iv.entries![0].status === "asserted" && iv.entries![0].asked_status === "verified" && ia.entries![0].status === "asserted"
        && moved?.mark === "moved" && bRead.filter((e) => e.status === "asserted").every((e) => e.mark === null)
        && ivAgain.ok && ivAgain.unchanged === true && ivAgain.kept === 1,
      `the import path writes the verified entry; a key naming the thought's own source row asserts it, verified kept as asked; once the canonical moves the verified entry reads moved and the asserted ones nothing; the key's entry sent again is kept (${J_({ ib: ib.added, iv: iv.entries?.[0]?.status, moved: moved?.mark, again: ivAgain.ok ? ivAgain.kept : ivAgain.error })})`);

    // The refusals, as values.
    const refusals = [
      (await wrote("[172] a", a, [{ kind: "thought", ref: a }])).reason ?? "",
      (await wrote("[172] a", a, [{ kind: "web", ref: "x" }])).reason ?? "",
      (await wrote("[172] a", a, [{ kind: "url", ref: "x", observed_at: "now" }])).reason ?? "",
      (await wrote("[172] a", a, [{ kind: "url", ref: "x" }, { kind: "url", ref: "x" }])).reason ?? "",
      (await wrote("[172] a", a, Array.from({ length: 21 }, (_, i) => ({ kind: "url", ref: `u${i}` })))).reason ?? "",
    ];
    const missingUp = await wrote("[172] a", a, [{ kind: "thought", ref: "00000000-0000-4000-8000-000000000171" }]);
    const missingOn = await wrote("[172] a", "00000000-0000-4000-8000-000000000172", []);
    assert(/not its own upstream/.test(refusals[0]) && /kind is one of/.test(refusals[1]) && /observed_at is a day/.test(refusals[2]) && /already named/.test(refusals[3]) && /at most 20 entries/.test(refusals[4])
        && missingUp.error === "UPSTREAM_NOT_FOUND" && missingOn.error === "THOUGHT_NOT_FOUND",
      `a self-reference, an unknown kind, an observed_at of now, an entry named twice and 21 entries are refused BAD_ENTRIES by reason; a thought entry naming no thought UPSTREAM_NOT_FOUND; a thought not there THOUGHT_NOT_FOUND (${J_(refusals.map((r) => r.slice(0, 30)))})`);

    // Withdrawals: another key's refused, an operator's of any, one's own as unavailable kept listed and marked,
    // closed already nothing to withdraw, a bad reason raised.
    const open = (await read(a)).entries;
    const bs = open.find((e) => e.writer?.name === "[172] b")!, as_ = open.find((e) => e.writer?.name === "[172] a")!, ns = open.find((e) => e.writer === null)!;
    const notYours = await withdraw(bs.id, null, "[172] a");
    const own = await withdraw(as_.id, "unavailable", "[172] a");
    const byOp = await withdraw(ns.id, null, "[172] op");
    const again = await withdraw(as_.id, null, "[172] a");
    const badReason = await raised(`SELECT withdraw_thought_upstream($1::uuid, 'gone', '{"name": "[172] a"}'::jsonb)`, [bs.id]);
    const after = await read(a);
    assert(notYours.outcome === "refused" && notYours.code === "NOT_YOURS" && own.outcome === "withdrawn" && own.entry?.mark === "unavailable"
        && byOp.outcome === "withdrawn" && byOp.entry?.close_reason === "withdrawn" && again.outcome === "nothing_to_withdraw" && /withdrawn or unavailable/.test(badReason)
        && after.entries.some((e) => e.id === as_.id && e.mark === "unavailable") && after.history.some((e) => e.id === ns.id),
      `another key's entry is refused NOT_YOURS; the writer closes its own as unavailable, kept listed and marked; an operator withdraws an entry no key wrote, into the history; closed already: nothing to withdraw; a reason of neither raises (${badReason.slice(0, 60)})`);

    // A thought entry whose thought goes reads gone; a thought's own entries go with it; the guard refuses the rest.
    const c = await made("copied from the report");
    await wrote("[172] a", c, [{ kind: "thought", ref: b }]);
    await db.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [b]);
    const gone = (await read(c)).entries[0];
    const left = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_upstreams WHERE thought_id = $1::uuid`, [b])).n;
    const one1 = (await one<{ id: string }>(`SELECT id FROM thought_upstreams WHERE thought_id = $1::uuid LIMIT 1`, [a])).id;
    const guard = [
      await raised(`DELETE FROM thought_upstreams WHERE id = $1::uuid`, [one1]),
      await raised(`UPDATE thought_upstreams SET ref = 'x' WHERE id = $1::uuid`, [one1]),
      await raised(`UPDATE thought_upstreams SET closed_at = NULL, close_reason = NULL WHERE closed_at IS NOT NULL AND thought_id = $1::uuid`, [a]),
      await raised(`TRUNCATE thought_upstreams`),
    ];
    assert(gone.mark === "gone" && left === 0 && guard.every((g) => /append-only/.test(g)),
      `a thought entry whose thought was deleted reads gone; the deleted thought's own entries went with it; a direct delete, an edit, a reopening and a truncate are refused (${J_(guard.map((g) => g.slice(0, 40)))})`);

    // Review pass 1. A key's set by agent id, or by name where an entry recorded none: a key that wrote before its
    // registry row stood keeps one set.
    const late = await made("a note by a key registered later");
    await wrote("[172] late", late, [{ kind: "url", ref: "https://example.com/before" }]);
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[172] late', 'agent')`);
    const lateNext = await wrote("[172] late", late, [{ kind: "url", ref: "https://example.com/after" }]);
    // An entry the key marked unavailable stays in its set: sent again, kept as it is, no second row.
    const un = await made("a note whose page went away");
    const unFirst = await wrote("[172] a", un, [{ kind: "url", ref: "https://example.com/gone-page" }]);
    await withdraw(unFirst.entries![0].id, "unavailable", "[172] a");
    const unAgain = await wrote("[172] a", un, [{ kind: "url", ref: "https://example.com/gone-page" }, { kind: "dataset", ref: "ds-2" }]);
    const unRows = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_upstreams WHERE thought_id = $1::uuid AND ref = 'https://example.com/gone-page'`, [un])).n;
    // The keep step reads the writer: another key sending an entry the same as a's open one gets its own.
    const bSame = await wrote("[172] b", un, [{ kind: "dataset", ref: "ds-2" }]);
    // An observed_at that differs is a new entry, the old replaced.
    const obs1 = await wrote("[172] b", un, [{ kind: "dataset", ref: "ds-2", observed_at: "2026-12-02" }]);
    // Inputs the cast took or raised on: refused as values.
    const badInputs = [
      await wrote("[172] a", un, [{ kind: "url", ref: "line one\nline two" }]),
      await wrote("[172] a", un, [{ kind: "url", ref: "x", observed_at: "2026-12-29T00:00:00+99:00" }]),
      await wrote("[172] a", un, [{ kind: "url", ref: "x", observed_at: "2026-01-01 BC" }]),
      await wrote("[172] a", un, [{ kind: "url", ref: "x", observed_at: "2026-12-29T10:00:00" }]),
    ];
    // A thought that is not there is said first, whatever the entries.
    const goneFirst = await wrote("[172] a", "00000000-0000-4000-8000-000000000173", [{ kind: "web", ref: "x" }]);
    assert(lateNext.closed === 1 && lateNext.added === 1 && lateNext.entries!.length === 1
        && unAgain.ok && unAgain.kept === 1 && unAgain.added === 1 && unRows === 1 && unAgain.entries!.some((e) => e.mark === "unavailable" && e.ref === "https://example.com/gone-page")
        && bSame.added === 1 && bSame.kept === 0 && obs1.closed === 1 && obs1.added === 1
        && badInputs.every((r) => r.error === "BAD_ENTRIES") && /one line/.test(badInputs[0].reason ?? "") && badInputs.slice(1).every((r) => /a day \(YYYY-MM-DD\) or a time with its zone/.test(r.reason ?? ""))
        && goneFirst.error === "THOUGHT_NOT_FOUND",
      `a key's set holds what it wrote before its registry row stood; its unavailable entry sent again is kept, still unavailable, one row; another key's identical entry is its own; a changed observed_at replaces; a ref on two lines, a zone out of range, a BC date and a zone-less time are refused BAD_ENTRIES; a thought not there is said before the entries (${J_({ late: [lateNext.closed, lateNext.added], un: [unAgain.kept, unAgain.added, unRows], b: [bSame.added, obs1.closed], bad: badInputs.map((r) => r.error), goneFirst: goneFirst.error })})`);

    // The brain's own import, one per source (the maintainer, 2026-12-30): a backfilled entry kept by the import path,
    // replaced whoever wrote it once the canonical moves; a key's matching import its own asserted entry, which the
    // key's empty set closes, the brain's left open; of the keys only an operator closes the brain's, and neither the
    // import path nor a re-apply re-creates one an operator closed.
    const im = await made("a ticket imported before 190");
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1710', 'canon v1', 'application/json')`, [im]);
    try { await reapply(file); } catch { /* the rows below say it */ }
    const openVerified = async (id: string = im) => (await q<{ w: string | null }>(`SELECT writer_name AS w FROM thought_upstreams WHERE thought_id = $1::uuid AND closed_at IS NULL AND kind = 'import' AND status = 'verified'`, [id])).map((r) => r.w);
    const i1 = await importAs(im);
    const v1 = await openVerified();
    const h1 = (await one<{ h: string }>(`SELECT canonical_hash AS h FROM thought_sources WHERE thought_id = $1::uuid`, [im])).h;
    const keySends = await wrote("[172] a", im, [{ kind: "import", ref: "linear:SMD-1710", version: h1 }]);
    const keyEmpties = await wrote("[172] a", im, []);
    const vKey = await openVerified();
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1710', 'canon v2', 'application/json')`, [im]);
    const i2 = await importAs(im);
    const v2 = await openVerified();
    const notOp = await withdraw(i2.entries![0].id, null, "[172] importer");
    await withdraw(i2.entries![0].id, "unavailable", "[172] op");
    const i3 = await importAs(im);
    const listed = (await read(im)).entries.filter((e) => e.kind === "import");
    try { await reapply(file); } catch { /* the rows below say it */ }
    const v3 = await openVerified();
    assert(i1.ok && i1.unchanged === true && i1.kept === 1 && J_(v1) === J_(["migration 190"])
        && keySends.added === 1 && keySends.entries![0].status === "asserted" && keyEmpties.closed === 1 && J_(vKey) === J_(["migration 190"])
        && i2.closed === 1 && i2.added === 1 && J_(v2) === J_(["[172] importer"])
        && notOp.outcome === "refused" && notOp.code === "NOT_YOURS" && i3.added === 0 && i3.kept === 0 && i3.unchanged === true
        && listed.length === 1 && listed[0].mark === "unavailable" && v3.length === 0,
      `the import path keeps the backfilled entry; a key's matching import is its own asserted entry, which its empty set closes and the brain's not; the canonical moved, the import path replaces the backfill's; its writer, no operator, may not close it; an operator's unavailable mark stays, listed once, the import path and a re-apply re-creating nothing (${J_({ i1: [i1.unchanged, i1.kept], v1, keySends: [keySends.added, keySends.entries?.[0]?.status], keyEmpties: keyEmpties.closed, i2: [i2.closed, i2.added], v2, notOp: notOp.code, i3: [i3.added, i3.kept], listed: listed.map((e) => e.mark), v3 })})`);

    // A take moves the identity to another thought: the import path there closes the old holder's entry; a thought whose
    // source row is gone has its entry closed. Keys' and the brain's entries do not collide on the unique indexes
    // (review pass 2): an import entry a write naming no key made (unknown) before the source arrived, then the import
    // path naming no key either.
    const t1 = await made("a ticket's first head"), t2 = await made("a ticket's next head");
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1711', 'canon t', 'application/json')`, [t1]);
    await importAs(t1);
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1711', 'canon t', 'application/json', NULL, true)`, [t2]);
    const took = await importAs(t2);
    const oldHolder = await openVerified(t1), newHolder = await openVerified(t2);
    const lone = await made("a record whose source row goes");
    await q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/lone.md', 'canon L', 'text/markdown')`, [lone]);
    await importAs(lone);
    await db.query(`DELETE FROM thought_sources WHERE thought_id = $1::uuid`, [lone]);
    const loneGone = await importAs(lone);
    const pre = await made("a record asserted before its import");
    const hp = (await one<{ h: string }>(`SELECT encode(sha256(convert_to('canon P', 'UTF8')), 'hex') AS h`)).h;
    const early = await wrote(null, pre, [{ kind: "import", ref: "markdown:notes/pre.md", version: hp }]);
    await q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/pre.md', 'canon P', 'text/markdown')`, [pre]);
    const lateImport = await importAs(pre, null);
    assert(took.added === 1 && took.closed === 1 && oldHolder.length === 0 && newHolder.length === 1
        && loneGone.ok && loneGone.closed === 1 && (await openVerified(lone)).length === 0
        && early.ok && early.entries![0].status === "unknown" && lateImport.ok && lateImport.added === 1,
      `a take: the new holder's import closes the old holder's verified entry; no source row: the entry closed; a write naming no key and the import path naming none hold an entry each, no collision (${J_({ took: [took.added, took.closed], oldHolder, newHolder, loneGone: loneGone.ok ? loneGone.closed : loneGone.error, early: early.ok, late: lateImport.ok ? lateImport.added : lateImport.error })})`);

    // Review pass 3. A source back at an earlier hash is written again: a revert (A, B, A), a take and a take back, a
    // source row gone and back. Only an operator's close holds, for that source at that hash on that thought. kept is
    // the open entry that stood before the call: 0 on a first write.
    const rv = await made("a markdown file edited and reverted");
    const canon = async (id: string, c: string, take = false) => q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/rv.md', $2, 'text/markdown', NULL, $3)`, [id, c, take]);
    await canon(rv, "canon A");
    const rvA = await importAs(rv);
    await canon(rv, "canon B");
    await importAs(rv);
    await canon(rv, "canon A");
    const rvBack = await importAs(rv);
    const rvOpen = await openVerified(rv);
    const tb1 = await made("a head taken and taken back"), tb2 = await made("a head that took it for a while");
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1712', 'canon tb', 'application/json')`, [tb1]);
    await importAs(tb1);
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1712', 'canon tb', 'application/json', NULL, true)`, [tb2]);
    await importAs(tb2);
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1712', 'canon tb', 'application/json', NULL, true)`, [tb1]);
    const takenBack = await importAs(tb1);
    const tbOpen = [...(await openVerified(tb1)), ...(await openVerified(tb2))];
    const rs = await made("a record whose source row went and came back");
    await q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/rs.md', 'canon R', 'text/markdown')`, [rs]);
    await importAs(rs);
    await db.query(`DELETE FROM thought_sources WHERE thought_id = $1::uuid`, [rs]);
    await importAs(rs);
    await q(`SELECT record_thought_source($1::uuid, 'markdown', 'notes/rs.md', 'canon R', 'text/markdown')`, [rs]);
    const rsBack = await importAs(rs);
    try { await reapply(file); } catch { /* the rows below say it */ }
    const afterReapply = [(await openVerified(rv)).length, (await openVerified(rs)).length];
    assert(rvA.added === 1 && rvA.kept === 0 && rvBack.added === 1 && rvBack.kept === 0 && rvOpen.length === 1
        && takenBack.added === 1 && tbOpen.length === 1 && rsBack.added === 1 && (await openVerified(rs)).length === 1 && J_(afterReapply) === J_([1, 1]),
      `a source back at an earlier hash is written again: a revert, a take back, a source row gone and back, each one open verified entry, a re-apply adding none; kept 0 on a first write (${J_({ rvA: [rvA.added, rvA.kept], rvBack: rvBack.ok ? [rvBack.added, rvBack.closed] : rvBack.error, rvOpen, takenBack: takenBack.ok ? takenBack.added : takenBack.error, tbOpen, rsBack: rsBack.ok ? rsBack.added : rsBack.error, afterReapply })})`);

    // A key's set by agent id, or by name where none was recorded: two names of one agent share it; a new key given an
    // old key's name takes none of its entries (review pass 2). A kept thought entry whose thought is gone is no
    // refusal; an unavailable entry sent again with another observed_at is still kept; a day is its UTC midnight in any
    // session time zone. The grants are carried to the roles holding each group's marker privilege.
    // Two keys of one agent (a rotation): each names the agent id in its envelope, as the server sends it.
    await db.exec(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ('00000000-0000-4000-8000-0000000017a1', '[172] n1', 'agent'), ('00000000-0000-4000-8000-0000000017a2', '[172] old', 'agent')`);
    const two = await made("a note one agent wrote under two names");
    await wrote({ name: "[172] n1", agent_id: "00000000-0000-4000-8000-0000000017a1" }, two, [{ kind: "url", ref: "https://example.com/n1" }]);
    const n2Empty = await wrote({ name: "[172] n2", agent_id: "00000000-0000-4000-8000-0000000017a1" }, two, []);
    const ren = await made("a note by a key later renamed");
    await wrote("[172] old", ren, [{ kind: "url", ref: "https://example.com/old" }]);
    await db.exec(`UPDATE ob1_agents SET label = '[172] old renamed' WHERE label = '[172] old'`);
    await db.exec(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ('00000000-0000-4000-8000-0000000017a3', '[172] old', 'agent')`);
    const newcomer = await wrote("[172] old", ren, []);
    const gonePage = await made("a page note later deleted"), keeper = await made("a note copied from it");
    const keepSet = [{ kind: "thought", ref: gonePage }, { kind: "url", ref: "https://example.com/keep" }];
    await wrote("[172] a", keeper, keepSet);
    await db.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [gonePage]);
    const keptGone = await wrote("[172] a", keeper, keepSet);
    const page = await made("a note whose page later went");
    const pg1 = await wrote("[172] a", page, [{ kind: "url", ref: "https://example.com/went", observed_at: "2026-12-01" }]);
    await withdraw(pg1.entries![0].id, "unavailable", "[172] a");
    const pg2 = await wrote("[172] a", page, [{ kind: "url", ref: "https://example.com/went", observed_at: "2026-12-29" }]);
    let tokyo = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('TimeZone', 'Asia/Tokyo', true), set_config('ob1.actor', $1, true)`, [J_({ name: "[172] a" })]);
      const r = (await tx.query<{ r: Wrote }>(`SELECT record_thought_upstreams($1::uuid, $2::jsonb) AS r`, [page, J_([{ kind: "url", ref: "https://example.com/went", observed_at: "2026-12-29" }, { kind: "url", ref: "https://example.com/day", observed_at: "2026-12-01" }])])).rows[0].r;
      tokyo = r.ok ? "ok" : String(r.error);
    });
    const dayAt = (await one<{ t: string }>(`SELECT to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS t FROM thought_upstreams WHERE thought_id = $1::uuid AND ref = 'https://example.com/day'`, [page])).t;
    await db.exec(`DROP ROLE IF EXISTS ob1_172_sup; DROP ROLE IF EXISTS ob1_172_str; CREATE ROLE ob1_172_sup; CREATE ROLE ob1_172_str; GRANT SELECT ON thought_support_entries TO ob1_172_sup; GRANT INSERT ON thought_sources TO ob1_172_str`);
    try { await reapply(file); } catch { /* the rows below say it */ }
    const carried = await one<{ s: boolean; ss: boolean; t: boolean }>(`SELECT has_table_privilege('ob1_172_sup', 'thought_upstreams', 'INSERT') AND has_table_privilege('ob1_172_sup', 'thought_upstreams', 'UPDATE') AS s,
      has_table_privilege('ob1_172_sup', 'thought_sources', 'SELECT') AS ss, has_table_privilege('ob1_172_str', 'thought_upstreams', 'INSERT') AND has_table_privilege('ob1_172_str', 'thought_upstreams', 'UPDATE') AS t`);
    await db.exec(`REVOKE ALL ON thought_upstreams, thought_sources, thought_support_entries FROM ob1_172_sup, ob1_172_str; DROP ROLE ob1_172_sup; DROP ROLE ob1_172_str`);
    const groups = (g: "support" | "structure") => ROLE_GRANTS[g].filter((x) => x.table === "thought_upstreams").flatMap((x) => [...x.privileges]).sort().join(",");
    assert(n2Empty.closed === 1 && newcomer.closed === 0 && keptGone.ok && keptGone.unchanged === true && keptGone.kept === 2
        && pg2.ok && pg2.kept === 1 && pg2.added === 0 && tokyo === "ok" && dayAt === "2026-12-01 00:00"
        && carried.s && carried.ss && carried.t && groups("support") === "INSERT,SELECT,UPDATE" && groups("structure") === "INSERT,SELECT,UPDATE",
      `two names of one agent share a set; a new key given an old key's name takes none of its entries; a set whose thought entry's thought is gone sent again is kept whole; an unavailable entry sent with another observed_at is still kept; a day in a Tokyo session is its UTC midnight; the support and structure groups' grants are carried and listed (${J_({ n2: n2Empty.closed, newcomer: newcomer.closed, keptGone: keptGone.ok ? keptGone.kept : keptGone.error, pg2: pg2.ok ? [pg2.kept, pg2.added] : pg2.error, tokyo, dayAt, carried })})`);

    // A thought entry whose thought was forgotten reads forgotten; the history's cap.
    const fsrc = await made("a page note later forgotten"), fdep = await made("a note copied from the forgotten one");
    await wrote("[172] a", fdep, [{ kind: "thought", ref: fsrc }]);
    await db.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [fsrc, J_({ name: "[172] op", scope: "write" })]);
    const forgottenMark = (await read(fdep)).entries[0]?.mark;
    const cap = await made("a note whose source was corrected many times");
    for (let i = 0; i < 102; i++) await wrote("[172] a", cap, [{ kind: "url", ref: `https://example.com/v${i}` }]);
    const capped = await read(cap);
    assert(forgottenMark === "forgotten" && capped.history.length === 100 && capped.more === 1 && capped.entries.length === 1,
      `a thought entry whose thought was forgotten reads forgotten; the history gives the newest 100 closed, more counting the rest (${J_({ forgottenMark, hist: capped.history.length, more: capped.more })})`);

    // The backfill: a source row with no verified entry gets one, the migration's, on a re-apply; a second adds nothing.
    const d = await made("an imported record");
    await q(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-171', 'canon D', 'application/json')`, [d]);
    const rows0 = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_upstreams WHERE thought_id <> $1::uuid`, [d])).n;
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    const back = (await read(d)).entries;
    const rows1 = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_upstreams`)).n;
    try { await reapply(file); } catch { /* said by the count below */ }
    const rows2 = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_upstreams`)).n;
    assert(reapplied === file && back.length === 1 && back[0].status === "verified" && back[0].writer?.name === "migration 190" && back[0].ref === "linear:SMD-171" && back[0].mark === null
        && rows1 >= rows0 + 1 && rows2 === rows1,
      `a re-apply keeps every row and backfills a verified import entry, the migration's, for a source row without one; a second backfills nothing (${J_({ reapplied: reapplied.slice(0, 60), rows0, rows1, rows2 })})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[172]%'`).catch(() => undefined);
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[172]%'`).catch(() => undefined);
    await db.exec(`DROP ROLE IF EXISTS ob1_172_sup; DROP ROLE IF EXISTS ob1_172_str`).catch(() => undefined);
  }
}

console.log("\n[173] Migration 191: the derivation read (SMD-3895 PR 3) — thought_provenance and its two helpers commented naming 191, every one run as its caller, and the ledger's hash index; a thought's acquisition the newest declared, text_changed_since after a later edit of its text and not after a whitespace-only one, a new declaration winning, none declared null; its open and unavailable upstream entries in the order written, the first 20 and a count of the rest, a replaced or withdrawn one not listed; an id that is no standing thought no key; a role that cannot read thought_upstreams nor thought_audit answered with neither, not refused, and refused the backup's filter; the first 1000 standing thoughts read in the order asked, each once, more_thoughts counting the rest; an import ref naming a forgotten source, until a source row holds it again, another system of the same length never; a re-apply of 191 replacing each function as it was");
{
  // 191 by its number: 025 is a thought_provenance.sql too, and sorts first (review pass 1).
  const file = files.find((f) => f.startsWith("191_")) ?? "no 191_*.sql";
  const J_ = (x: unknown) => JSON.stringify(x);
  type Acq = { word: string; declared_at: string; text_changed_since: boolean } | null;
  type Prov = { upstreams_read: boolean; acquisition_read: boolean; thoughts: Record<string, { acquisition: Acq; upstreams: { ref: string; mark: string | null; close_reason: string | null }[] | null; more_upstreams: number | null }> };
  const made = async (content: string, event?: object) =>
    (await one<{ id: string }>(`SELECT (upsert_thought($1::text, $2::jsonb))->>'id' AS id`, [`[173] ${content}`, J_({ metadata: { source: "test" }, ...(event ? { event } : {}) })])).id;
  const prov = async (ids: string[]) => (await one<{ r: Prov }>(`SELECT thought_provenance($1::uuid[]) AS r`, [ids])).r;
  const wrote = async (actor: string, id: string, entries: unknown) => {
    let r: { ok: boolean; added?: number; closed?: number; entries?: { id: string; ref: string }[] } = { ok: false };
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [J_({ name: actor })]);
      r = (await tx.query<{ r: typeof r }>(`SELECT record_thought_upstreams($1::uuid, $2::jsonb) AS r`, [id, J_(entries)])).rows[0].r;
    });
    return r;
  };
  const forgottenRef = async (ref: string | null) => (await one<{ f: boolean }>(`SELECT ob1_upstream_forgotten_ref($1::text) AS f`, [ref])).f;
  try {
    // The shape: the three functions commented naming 191, each the caller's (the maintainer, 2026-12-31: as their
    // owner the helpers let any role test a guessed identity against the ledger), and the ledger's hash index.
    const fns = await q<{ n: string; c: string | null; def: boolean; cfg: string | null }>(`
      SELECT p.proname AS n, obj_description(p.oid, 'pg_proc') AS c, p.prosecdef AS def, array_to_string(p.proconfig, ' ') AS cfg
        FROM pg_proc p WHERE p.oid IN ('thought_provenance(uuid[])'::regprocedure, 'ob1_thought_acquisition(uuid[])'::regprocedure, 'ob1_upstream_forgotten_ref(text)'::regprocedure)
       ORDER BY p.proname`);
    const idx = (await one<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass('thought_forgotten_source_hash_idx')) AS d`)).d ?? "";
    assert(fns.length === 3 && fns.every((f) => /Migration 191/.test(f.c ?? "") && f.def === false && f.cfg === null)
        && /ON public\.thought_forgotten USING btree \(\(\(\(evidence -> 'source'::text\) ->> 'identity_sha256'::text\)\)\)/.test(idx),
      `191's three functions are commented naming it, each run as its caller with no setting of its own; the ledger is indexed by its source's identity hash (${J_(fns.map((f) => [f.n, f.def, f.cfg]))}; ${idx})`);

    // The acquisition: the newest declared; an edit of the text after it flagged; a new declaration winning and the flag
    // starting over; none declared null; an id that is no thought, and a deleted one, no key.
    const a = await made("a note copied from the report", { acquisition: "copied" });
    const b = await made("a note declaring nothing");
    const gone = await made("a note later deleted", { acquisition: "observed" });
    await q(`SELECT delete_thought($1::uuid)`, [gone]);
    const p0 = await prov([a, b, gone, "00000000-0000-4000-8000-000000000173"]);
    await q(`SELECT update_thought($1::uuid, $2::text)`, [a, "[173] a note copied from the report, edited"]);
    const p1 = await prov([a]);
    // One edit that changes the text and declares: the declaration is of the new text, so no later change (review
    // pass 3: a `>=` in place of `>` passed).
    await q(`SELECT update_thought($1::uuid, $2::text, p_event => $3::jsonb)`, [a, "[173] a note copied from the report, rewritten", J_({ acquisition: "reported" })]);
    const pOne = await prov([a]);
    await q(`SELECT update_thought($1::uuid, p_event => $2::jsonb)`, [a, J_({ acquisition: "observed" })]);
    const p2 = await prov([a]);
    const declaredObserved = (await one<{ t: string }>(`SELECT to_jsonb(created_at) #>> '{}' AS t FROM thought_audit WHERE thought_id = $1::uuid AND acquisition = 'observed' ORDER BY seq DESC LIMIT 1`, [a])).t;
    // STABLE holds the read to its statement's snapshot (the migration's comment): VOLATILE would split it.
    const stable = (await one<{ v: string }>(`SELECT provolatile::text AS v FROM pg_proc WHERE oid = 'thought_provenance(uuid[])'::regprocedure`)).v;
    // A metadata edit is no change of text, and nor is a whitespace-only one, which update_thought calls the same text
    // (003's fingerprint; review pass 1): the flag stays false through both.
    await q(`SELECT update_thought($1::uuid, p_metadata_patch => $2::jsonb)`, [a, J_({ topic: "[173]" })]);
    const ws = (await one<{ r: { same_text: boolean } }>(`SELECT update_thought($1::uuid, $2::text) AS r`, [a, "[173] a note copied from the report,   rewritten "])).r;
    const p3 = await prov([a]);
    // Review pass 4: the text now against the text declared on. An edit and its undoing read unchanged; a raw write of
    // the text, which moves no stored fingerprint, reads changed.
    await q(`SELECT update_thought($1::uuid, $2::text)`, [a, "[173] an interim text, later undone"]);
    const pMid = await prov([a]);
    await q(`SELECT update_thought($1::uuid, $2::text)`, [a, "[173] a note copied from the report, rewritten"]);
    const pBack = await prov([a]);
    await q(`UPDATE thoughts SET content = '[173] a note copied from the report, rewritten by a raw write' WHERE id = $1::uuid`, [a]);
    const pRaw = await prov([a]);
    await q(`UPDATE thoughts SET content = '[173] a note copied from the report, rewritten' WHERE id = $1::uuid`, [a]);
    // An id captured again after a delete (055's second incarnation, which the importer makes) starts a new life: the
    // first life's declaration is not its acquisition (review pass 5).
    const again = "00000000-0000-4000-8000-000000000173";
    await q(`INSERT INTO thoughts (id, content, metadata) VALUES ($1::uuid, '[173] the first life of a re-used id', '{}'::jsonb)`, [again]);
    await q(`SELECT update_thought($1::uuid, p_event => $2::jsonb)`, [again, J_({ acquisition: "observed" })]);
    const firstLife = (await prov([again])).thoughts[again]?.acquisition?.word ?? null;
    await q(`DELETE FROM thoughts WHERE id = $1::uuid`, [again]);
    await q(`INSERT INTO thoughts (id, content, metadata) VALUES ($1::uuid, '[173] the second life, another text', '{}'::jsonb)`, [again]);
    const secondLife = (await prov([again])).thoughts[again];
    assert(p0.upstreams_read === true && p0.thoughts[a]?.acquisition?.word === "copied" && p0.thoughts[a].acquisition?.text_changed_since === false
        && p0.thoughts[b] !== undefined && p0.thoughts[b].acquisition === null && J_(p0.thoughts[b].upstreams) === "[]" && p0.thoughts[b].more_upstreams === 0
        && !(gone in p0.thoughts) && Object.keys(p0.thoughts).length === 2
        && p1.thoughts[a].acquisition?.word === "copied" && p1.thoughts[a].acquisition?.text_changed_since === true
        && pOne.thoughts[a].acquisition?.word === "reported" && pOne.thoughts[a].acquisition?.text_changed_since === false
        && p2.thoughts[a].acquisition?.word === "observed" && p2.thoughts[a].acquisition?.text_changed_since === false
        && ws.same_text === true && p3.thoughts[a].acquisition?.word === "observed" && p3.thoughts[a].acquisition?.text_changed_since === false
        && pMid.thoughts[a].acquisition?.text_changed_since === true && pBack.thoughts[a].acquisition?.text_changed_since === false
        && pRaw.thoughts[a].acquisition?.text_changed_since === true
        && firstLife === "observed" && secondLife !== undefined && secondLife.acquisition === null
        && p0.acquisition_read === true
        // The time is the declaring event's, not the thought's (review pass 5).
        && p2.thoughts[a].acquisition?.declared_at === declaredObserved && p2.thoughts[a].acquisition?.declared_at !== p0.thoughts[a]?.acquisition?.declared_at
        && stable === "s",
      `a thought's acquisition is the newest declared, flagged once a later edit changes its text, neither a metadata edit nor a whitespace-only one (same_text) counting, a new declaration winning; none declared reads null; an id that is no thought, or a deleted one, has no key (${J_({ p0: p0.thoughts[a]?.acquisition, b: p0.thoughts[b], keys: Object.keys(p0.thoughts).length, p1: p1.thoughts[a].acquisition, p2: p2.thoughts[a].acquisition, ws: ws.same_text, p3: p3.thoughts[a].acquisition })})`);

    // The entries: two keys' 22 open, in the order written, the first 20 and a count of the rest; one withdrawn and one
    // replaced not listed; one marked unavailable listed, marked.
    const many = (n: number, pre: string) => Array.from({ length: n }, (_, i) => ({ kind: "url", ref: `https://example.com/${pre}/${i}` }));
    const k1 = await wrote("[173] k1", b, many(20, "k1"));
    const k2 = await wrote("[173] k2", b, many(3, "k2"));
    const pA = await prov([b]);
    const w = k2.entries!.find((e) => e.ref.endsWith("/k2/0"))!, u = k2.entries!.find((e) => e.ref.endsWith("/k2/1"))!;
    await q(`SELECT withdraw_thought_upstream($1::uuid, 'withdrawn', $2::jsonb)`, [w.id, J_({ name: "[173] k2" })]);
    await q(`SELECT withdraw_thought_upstream($1::uuid, 'unavailable', $2::jsonb)`, [u.id, J_({ name: "[173] k2" })]);
    await wrote("[173] k1", b, many(19, "k1"));
    const pB = await prov([b]);
    const refsB = pB.thoughts[b].upstreams!.map((e) => e.ref);
    assert(k1.added === 20 && k2.added === 3
        && pA.thoughts[b].upstreams!.length === 20 && pA.thoughts[b].more_upstreams === 3 && pA.thoughts[b].upstreams![0].ref === "https://example.com/k1/0" && pA.thoughts[b].upstreams![19].ref === "https://example.com/k1/19"
        && refsB.length === 20 && pB.thoughts[b].more_upstreams === 1 && !refsB.includes("https://example.com/k1/19") && !refsB.includes("https://example.com/k2/0")
        && refsB[19] === "https://example.com/k2/1" && pB.thoughts[b].upstreams![19].mark === "unavailable",
      `a thought's open entries and those marked unavailable are listed in the order written, the first 20 and a count of the rest; a withdrawn or replaced one is not (${J_({ a: [pA.thoughts[b].upstreams!.length, pA.thoughts[b].more_upstreams], b: [refsB.length, pB.thoughts[b].more_upstreams, refsB[19], pB.thoughts[b].upstreams![19]?.mark] })})`);

    // A role that cannot read thought_upstreams nor thought_audit: neither read, both said, and no refusal; the
    // backup's filter, the caller's, refused for want of the ledger (review pass 1).
    await db.exec(`DROP ROLE IF EXISTS ob1_173_reader; CREATE ROLE ob1_173_reader NOLOGIN; GRANT SELECT ON thoughts, thought_sources, thought_forgotten TO ob1_173_reader`);
    let asReader: Prov | string = "";
    let refAsReader = "" as boolean | string;
    await db.transaction(async (tx) => {
      await tx.query(`SET LOCAL ROLE ob1_173_reader`);
      try {
        asReader = (await tx.query<{ r: Prov }>(`SELECT thought_provenance($1::uuid[]) AS r`, [[a, b]])).rows[0].r;
      } catch (e) { asReader = `threw: ${(e as Error).message}`; }
    });
    await db.transaction(async (tx) => {
      await tx.query(`REVOKE SELECT ON thought_forgotten FROM ob1_173_reader`);
      await tx.query(`SET LOCAL ROLE ob1_173_reader`);
      try {
        refAsReader = (await tx.query<{ f: boolean }>(`SELECT ob1_upstream_forgotten_ref('markdown:[173]/none.md') AS f`)).rows[0].f;
      } catch (e) { refAsReader = `${(e as { code?: string }).code ?? "?"}`; }
    }).catch((e) => { refAsReader = `${(e as { code?: string }).code ?? "?"}`; });
    const ar = asReader as Prov | string;
    assert(typeof ar !== "string" && ar.upstreams_read === false && ar.acquisition_read === false && ar.thoughts[a] !== undefined && ar.thoughts[a].acquisition === null
        && ar.thoughts[b]?.upstreams === null && ar.thoughts[b]?.more_upstreams === null
        && refAsReader === "42501",
      `a role that cannot read thought_upstreams nor thought_audit gets neither, each said read false, not refused; the backup's filter runs as its caller, refused without the ledger (${typeof ar === "string" ? ar : J_({ read: ar.upstreams_read, acq: ar.acquisition_read, a: ar.thoughts[a], b: ar.thoughts[b] })}, ${J_(refAsReader)})`);

    // Each read alone (review pass 2): a role with thought_upstreams but not thought_sources, which every entry's mark
    // reads, gets no entries, not a refusal, and its acquisitions; one with every entry table but not thought_audit gets
    // the entries and no acquisition.
    const asRole = async (grants: string): Promise<Prov | string> => {
      await db.exec(`DROP ROLE IF EXISTS ob1_173_partial; CREATE ROLE ob1_173_partial NOLOGIN; GRANT SELECT ON ${grants} TO ob1_173_partial`);
      let r: Prov | string = "";
      await db.transaction(async (tx) => {
        await tx.query(`SET LOCAL ROLE ob1_173_partial`);
        try { r = (await tx.query<{ r: Prov }>(`SELECT thought_provenance($1::uuid[]) AS r`, [[a, b]])).rows[0].r; } catch (e) { r = `threw: ${(e as Error).message}`; }
      }).catch((e) => { r = `threw: ${(e as Error).message}`; });
      await db.exec(`DROP OWNED BY ob1_173_partial; DROP ROLE ob1_173_partial`);
      return r;
    };
    const noSources = await asRole("thoughts, thought_upstreams, thought_forgotten, thought_audit");
    const noAudit = await asRole("thoughts, thought_upstreams, thought_forgotten, thought_sources");
    // …and one short of thought_forgotten alone: thought_impact (177) answers without it, so must this (review pass 3).
    const noForgotten = await asRole("thoughts, thought_upstreams, thought_sources, thought_audit");
    const nf = noForgotten as Prov | string;
    assert(typeof nf !== "string" && nf.upstreams_read === false && nf.acquisition_read === true && nf.thoughts[b]?.upstreams === null,
      `a role short of thought_forgotten alone reads the acquisitions and no entries, not refused (${typeof nf === "string" ? nf : J_([nf.upstreams_read, nf.acquisition_read])})`);
    const ns = noSources as Prov | string, na = noAudit as Prov | string;
    assert(typeof ns !== "string" && ns.upstreams_read === false && ns.acquisition_read === true && ns.thoughts[a]?.acquisition?.word === "observed" && ns.thoughts[b]?.upstreams === null
        && typeof na !== "string" && na.upstreams_read === true && na.acquisition_read === false && na.thoughts[a]?.acquisition === null && (na.thoughts[b]?.upstreams?.length ?? 0) === 20,
      `a role short of thought_sources reads the acquisitions and no entries, not refused; one short of thought_audit the entries and no acquisition (${J_({ ns: typeof ns === "string" ? ns : [ns.upstreams_read, ns.acquisition_read], na: typeof na === "string" ? na : [na.upstreams_read, na.acquisition_read] })})`);

    // The bound (review pass 2: past 1000 it raised, failing thought_support on a long derived_from): the first 1000
    // standing thoughts in the order asked, each once, more_thoughts counting the rest.
    const bulk = (await q<{ id: string }>(`INSERT INTO thoughts (content, metadata) SELECT '[173] bulk ' || g, '{}'::jsonb FROM generate_series(1, 1001) g RETURNING id::text AS id`)).map((r) => r.id);
    let over: Prov | string = "";
    try { over = await prov([...bulk, bulk[0]]); } catch (e) { over = `${(e as { code?: string }).code ?? "?"} ${(e as Error).message}`; }
    const reordered = await prov([bulk[1000], ...bulk.slice(0, 1000)]);
    // A repeat at the front is read once, so the 1000 are 1000 thoughts (review pass 3: a repeat at the end hid it).
    const frontRepeat = await prov([bulk[0], ...bulk]);
    const atCap = await prov(bulk.slice(0, 1000));
    const ov = over as Prov | string;
    assert(bulk.length === 1001 && typeof ov !== "string" && Object.keys(ov.thoughts).length === 1000 && (ov as unknown as { more_thoughts: number }).more_thoughts === 1 && !(bulk[1000] in ov.thoughts)
        && bulk[1000] in reordered.thoughts && !(bulk[999] in reordered.thoughts)
        && Object.keys(frontRepeat.thoughts).length === 1000 && (frontRepeat as unknown as { more_thoughts: number }).more_thoughts === 1 && bulk[999] in frontRepeat.thoughts
        && Object.keys(atCap.thoughts).length === 1000 && (atCap as unknown as { more_thoughts: number }).more_thoughts === 0,
      `more than 1000 standing thoughts asked reads the first 1000 in the order asked, each once, more_thoughts counting the rest; 1000 read whole (${typeof ov === "string" ? ov.slice(0, 90) : J_({ keys: Object.keys(ov.thoughts).length, more: (ov as unknown as { more_thoughts: number }).more_thoughts })})`);

    // An import ref naming a forgotten source: a standing source no; after its holder's forget yes; another identity, a
    // ref split elsewhere, a ref with no colon and NULL no; and no again once a source row holds it.
    const s = await made("an imported note later forgotten");
    await q(`SELECT record_thought_source($1::uuid, 'markdown', '[173]/s.md', 'canon S', 'text/markdown')`, [s]);
    const ref = "markdown:[173]/s.md";
    const standing = await forgottenRef(ref);
    // Other sources standing beside it, of the same system and of another system with the same identity: neither holds
    // the forgotten one again (review pass 2: either half of the held-again test dropped passed).
    const o1 = await made("another note of the same system"), o2 = await made("a note of another system, the same identity");
    await q(`SELECT record_thought_source($1::uuid, 'markdown', '[173]/other.md', 'canon O1', 'text/markdown')`, [o1]);
    await q(`SELECT record_thought_source($1::uuid, 'obsidian', '[173]/s.md', 'canon O2', 'text/markdown')`, [o2]);
    await q(`SELECT forget_thought($1::uuid, $2::jsonb)`, [s, J_({ name: "[173] op", scope: "write" })]);
    const afterForget = await forgottenRef(ref);
    // Another system of the same length with the same identity (review pass 1: no row held the system's half).
    const others = [await forgottenRef("markdown:[173]/t.md"), await forgottenRef("mark:down:[173]/s.md"), await forgottenRef("obsidian:[173]/s.md"), await forgottenRef("markdown:[173]/S.md"),
      await forgottenRef("markdown"), await forgottenRef(":[173]/s.md"), await forgottenRef(null)];
    const s2 = await made("the source imported again");
    await q(`SELECT record_thought_source($1::uuid, 'markdown', '[173]/s.md', 'canon S2', 'text/markdown')`, [s2]);
    const heldAgain = await forgottenRef(ref);
    assert(standing === false && afterForget === true && others.every((x) => x === false) && heldAgain === false,
      `an import ref names a forgotten source once its holder is forgotten, until a source row holds it again; another identity, another split, another system of the same length, another case, no colon, no system and NULL never (${J_({ standing, afterForget, others, heldAgain })})`);

    // A re-apply replaces each function as it was: the reads answer the same.
    const before = J_(await prov([a, b]));
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    const after = J_(await prov([a, b]));
    assert(reapplied === file && /^191_/.test(reapplied) && before === after && await forgottenRef(ref) === false,
      `a re-apply of 191 replaces its functions as they were and keeps its index, the reads answering the same (${reapplied.slice(0, 60)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[173]%'`).catch(() => undefined);
    await db.exec(`DELETE FROM thought_sources WHERE identity LIKE '[173]%'`).catch(() => undefined);
    await db.exec(`DROP ROLE IF EXISTS ob1_173_reader`).catch(() => undefined);
    await db.exec(`DROP OWNED BY ob1_173_partial; DROP ROLE IF EXISTS ob1_173_partial`).catch(() => undefined);
  }
}

await partEnds(db, import.meta);
