// Work threads, read (SMD-3306 PR 7a-2a): the `thread` operation, and the threads fetch says a thought continues.
//
// A thread is the thoughts holding one standing subject key (111), in 120's order — created_at, ties by id, an undated
// thought last. Both reads find it from the subjects, not from 120's edges: the subjects define it, so a read is right
// on a brain db/threads.ts has not linked yet. The maintainer's decisions (2026-11-06) are read here: a superseded
// member stays in its thread and is labelled; a ticket's own row, rewritten in place, keeps its first place and shows
// its status as that row records it; a ticket's thread names the threads its board links reach, and no thread runs
// across one.

import { thoughtTitle } from "../thoughts.ts";
import { isBareKey, isTicket, scopedKey, subjectKeyValid } from "../subject.ts";
import { ListCursorRefused, UUID_RE, type ThoughtStore, type ThreadLink, type ThreadPage, type ThreadTicket } from "../store.ts";
import type { Principal } from "../auth.ts";
import type { Ctx } from "./context.ts";
import { notOperator, operatorGate } from "./caller.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import { actorOf } from "./writes.ts";
import { subjectRepoValid } from "../subject-repo.ts";
import { parseThreadCursor, threadCursor } from "./list-cursor.ts";
import type { Input } from "./schemas.ts";
import { readFailedLine } from "../sqlstate.ts";
import type { Trust } from "./filter.ts";
import { trustWord } from "./relations.ts";

/**
 * A member as the thread read shows it: its id, title, trust (`ingested` for outside text, whose title the text marks:
 * SMD-4151), time and place, the thought superseding it, and a ticket row's ticket.
 */
export type ThreadMemberShown = { id: string; title: string; trust: Trust | null; created_at: string | null; place: number; supersededBy: string | null; ticket: ThreadTicket | null };
/**
 * One thread as the read shows it: its key and size, the thought's place in it (an `id` read's, else null), the page
 * of members, whether members come before the page (`earlier`), the cursor past it (null at the thread's end), and a
 * ticket's linked threads.
 */
export type ThreadShown = { key: string; total: number; place: number | null; members: ThreadMemberShown[]; earlier: boolean; cursor: string | null; linked: ThreadLink[]; linkedMore: boolean };
/**
 * The read: the thought it was asked about (null for a key's), and each thread — one for a key, one per subject for an
 * id, none when it stands in no thread. `scopeUnread` (SMD-3887 PR 3b-1 review passes 5 and 6): a bare pr: or version:
 * key read as written because the operator's repository could not be read, or is stored refused, so the answer may
 * miss a thread that stands under the scoped key.
 */
export type ThreadResult = { id: string | null; threads: ThreadShown[]; scopeUnread?: true };

/** A number's digits without their leading zeros, as text (a version's part may pass 2^53, which Number would round). */
const noLeadingZeros = (n: string) => n.replace(/^0+(?=[0-9])/, "");

/**
 * A key as the caller wrote it, as subject.ts writes it, so a key the extractor would write for the same thing finds
 * its thread: a ticket with its prefix, in any case, is `ticket:<ID>` upper-cased — any id 111 takes, since the
 * ticket a thought is filed under keeps a prefix the text rules deny (metadataTicket: `ticket:ES-5`, review pass 2);
 * a ticket alone (`SMD-3306`) is read so only when its prefix is a ticket's (isTicket), as a word such as `PR-12` or
 * `UTF-8` is no ticket a text names (review pass 1); `pr:` and `version:v` are read in any case (review pass 3), their
 * numbers without leading zeros (`pr:012` is `pr:12`, `version:v01.2` `version:v1.2`), and a repository they are scoped
 * to lowercased (`pr:O/R#012` is `pr:o/r#12`, 153's shape: SMD-3887). A bare key is returned bare: thread() resolves
 * it to the operator's repository, where one is set (SMD-3887 PR 3b-1). Any other key is taken as written, trimmed.
 * Null for what is no subject key (153's subject_key_valid, mirrored by subjectKeyValid).
 */
export function threadKey(raw: string): string | null {
  const k = raw.trim();
  const prefixed = /^ticket:([A-Za-z][A-Za-z0-9]*-[0-9]+)$/i.exec(k);
  if (prefixed) {
    const t = `ticket:${prefixed[1].toUpperCase()}`;
    return subjectKeyValid(t) ? t : null;
  }
  const bare = /^([A-Za-z][A-Za-z0-9]*-[0-9]+)$/.exec(k);
  if (bare) return isTicket(bare[1].toUpperCase()) ? `ticket:${bare[1].toUpperCase()}` : null;
  // A repository's scope (153, SMD-3887), lowercased as the setter writes it: `pr:MHarris/OB1#012` is `pr:mharris/ob1#12`.
  const pr = /^pr:(?:([^\s#@]+)#)?([0-9]{1,9})$/i.exec(k);
  if (pr) {
    const p = pr[1] === undefined ? `pr:${noLeadingZeros(pr[2])}` : `pr:${pr[1].toLowerCase()}#${noLeadingZeros(pr[2])}`;
    return subjectKeyValid(p) ? p : null;
  }
  const version = /^version:(?:([^\s#@]+)@)?v([0-9]+(?:\.[0-9]+){1,3})$/i.exec(k);
  if (version) {
    const v = `version:${version[1] === undefined ? "" : `${version[1].toLowerCase()}@`}v${version[2].split(".").map(noLeadingZeros).join(".")}`;
    return subjectKeyValid(v) ? v : null;
  }
  return subjectKeyValid(k) ? k : null;
}

/** The pages as the read shows them: each member's title, its trust held to the ladder, and the thought superseding it (one read for all), the cursors, and an id read's place (`placeOf`, the thought's id). */
async function shown(store: Pick<ThoughtStore, "supersededAmong">, pages: readonly ThreadPage[], placeOf: string | null): Promise<ThreadShown[]> {
  const superseded = await store.supersededAmong([...new Set(pages.flatMap((p) => p.members.map((m) => m.id)))]);
  return pages.map((p) => {
    const last = p.members[p.members.length - 1];
    return {
      // An id read's place is its member's on this page — one read, so it agrees with the page it heads (review pass 2:
      // threadPlaces' place, read first, could disagree with a page a write landed before); null when it left.
      key: p.key, total: p.total, place: placeOf === null ? null : (p.members.find((m) => m.id === placeOf)?.place ?? null),
      members: p.members.map((m) => ({ id: m.id, title: thoughtTitle(m.content, m.created_at), trust: trustWord(m.trust), created_at: m.created_at, place: m.place, supersededBy: superseded[m.id] ?? null, ticket: m.ticket })),
      // An empty page of a thread that holds members has all of them before it (review pass 1): a cursor whose members
      // after it left between pages, or the thought an id read was around leaving its thread between the two reads.
      earlier: p.members.length === 0 ? p.total > 0 : p.members[0].place > 1,
      cursor: last && last.place < p.total ? threadCursor(last.at, last.id) : null,
      linked: p.links, linkedMore: p.linksMore,
    };
  });
}

export async function thread(ctx: Ctx, _principal: Principal, { key, id, after, limit }: Input<"thread">): Promise<Outcome<ThreadResult>> {
  const byKey = key !== undefined && key.trim() !== "", byId = id !== undefined && id.trim() !== "";
  if (byKey === byId) return refuse({ code: "REFUSED_THREAD_INPUT", retryable: false, problem: "key_or_id" });
  // A cursor continues one key's thread: an id's read has one per thread, each passed back with its key.
  if (after !== undefined && !byKey) return refuse({ code: "REFUSED_THREAD_INPUT", retryable: false, problem: "after_needs_key" });
  const store = await ctx.store();
  if (byKey) {
    let k = threadKey(key);
    let scopeUnread = false;
    if (k === null) return refuse({ code: "REFUSED_THREAD_INPUT", retryable: false, problem: "key_shape", value: key });
    // A bare pr: or version: key reads as the operator's repository, where the setter and the writer put its subjects
    // (153, SMD-3887 PR 3b-1; the maintainer, 2026-11-23), but for one whose GitHub link names another repository,
    // which stands under that one's key (155); a key scoped already reads as given. One too long once
    // scoped stays bare, as the writer leaves it.
    // Bare alone: `pr:3scale/apicast#12` and `version:vercel/next.js@v1.2` are scoped already (review pass 4).
    if (isBareKey(k)) {
      // A setting the role cannot read, or a stored value the refusal names (review pass 6), leaves the key bare, said
      // in the log, as fetch's threads do (review pass 3: a read that worked before 153 faulted); preflight's subject
      // repository row names the grant. The answer says so too (review pass 5: a bare read of a mapped brain's key
      // answered empty, as if no thought held it).
      const repo = await store.subjectRepo().catch((e: unknown) => {
        console.error(`thread: the subject-key repository could not be read, so ${k} is read as written: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
        scopeUnread = true;
        return null;
      });
      const scoped = repo === null ? null : scopedKey(k, repo);
      if (scoped !== null && subjectKeyValid(scoped)) k = scoped;
    }
    const pos = after === undefined ? undefined : parseThreadCursor(after);
    if (pos === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
    let page: ThreadPage;
    try {
      page = await store.threadPage(k, { limit, after: pos });
    } catch (e) {
      if (e instanceof ListCursorRefused) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
      throw e;
    }
    return ok({ id: null, threads: await shown(store, [page], null), ...(scopeUnread ? { scopeUnread: true as const } : {}) });
  }
  const asked = (id ?? "").trim(), thought = asked.toLowerCase();
  if (!UUID_RE.test(thought)) return refuse({ code: "NOT_FOUND", retryable: false, id: asked });
  const places = await store.threadPlaces(thought);
  if (places.length === 0) return (await store.getThought(thought)) ? ok({ id: thought, threads: [] }) : refuse({ code: "NOT_FOUND", retryable: false, id: thought });
  // Around the thought: up to half the page before it, then it and the rest.
  const before = Math.ceil((limit - 1) / 2);
  const pages = await Promise.all(places.map((p) => store.threadPage(p.key, { limit, around: thought, before })));
  return ok({ id: thought, threads: await shown(store, pages, thought) });
}

/**
 * A neighbour as fetch names it: its id and title, its trust (`ingested` for outside text, whose title MCP's fetch
 * marks, as a related thought's: SMD-4151), and the thought superseding it.
 */
export type ThreadNeighbourShown = { id: string; title: string; trust: Trust | null; supersededBy: string | null };
/** A thread a fetched thought stands in: its key, the thought's place and the thread's size, the member it continues and the one continuing it. */
export type FetchedThread = { key: string; place: number; total: number; continues: ThreadNeighbourShown | null; continuedBy: ThreadNeighbourShown | null };

/**
 * fetch's threads: each thread the thought stands in, and its neighbours there. Null when they could not be read —
 * a role without thought_facets, a brain before 111 — said in the log, as the claimed label's failed read is; the
 * fetch goes on.
 */
export async function fetchedThreads(store: Pick<ThoughtStore, "threadPlaces" | "supersededAmong">, id: string): Promise<FetchedThread[] | null> {
  let places;
  try {
    places = await store.threadPlaces(id);
  } catch (e) {
    console.error(`${readFailedLine("threads: the work threads read failed", e)}; fetch carries threads: null`);
    return null;
  }
  if (places.length === 0) return [];
  const sides = places.flatMap((p) => [p.previous, p.next]).filter((n) => n !== null);
  const superseded = await store.supersededAmong([...new Set(sides.map((n) => n.id))]);
  const side = (n: (typeof sides)[number] | null): ThreadNeighbourShown | null =>
    n === null ? null : { id: n.id, title: thoughtTitle(n.content, n.created_at), trust: trustWord(n.trust), supersededBy: superseded[n.id] ?? null };
  return places.map((p) => ({ key: p.key, place: p.place, total: p.total, continues: side(p.previous), continuedBy: side(p.next) }));
}

/**
 * What the operator's subject-key repository setting did (SMD-3887 PR 3b-2; 153's set_subject_repo, 155's mapping): the
 * repository bare pr: and version: keys now stand in (null: none, keys bare), the one it replaced, when and by which key
 * the standing one was set, and what moved — the keys moved to a scoped twin written for them, those closed beside a
 * twin that stood already (a remap's among both), how many of those were scoped to the previous repository, those too
 * long once scoped and left bare, and the distinct keys they moved to and the thoughts they stand on.
 */
export type SubjectRepoSet = {
  changed: boolean; repo: string | null; previous: string | null; setAt: string | null; setBy: string | null;
  mapped: number; closedAlone: number; unscopable: number; remapped: number; keys: number; thoughts: number; caller: string;
  /**
   * remap_previous asked where 155 moves no scoped key (its `v_from`, the setting this replaces, is none or names no
   * key's repository): the one standing given (`standing`, review pass 1 of 3b-2), or none standing, after a clear or
   * before any setting (`none_before`, review pass 2), or a stored value 153's rule refuses, which no key is scoped to
   * (`refused_before`, review pass 3). Bare keys may still have moved; no scoped key did.
   */
  remapSkipped?: "standing" | "none_before" | "refused_before";
};
export type SubjectRepoSetCode = "REFUSED_NOT_OPERATOR" | "SUBJECT_REPO_UNATTRIBUTED" | "SUBJECT_REPO_TOO_MANY_KEYS" | "REFUSED_SUBJECT_REPO_INPUT";

export async function setSubjectRepo(ctx: Ctx, principal: Principal, { repo, remap_previous }: Input<"set_subject_repo">): Promise<Outcome<SubjectRepoSet, SubjectRepoSetCode>> {
  // Who may is the database's to say (153; operatorGate). A remap with no repository is 155's to refuse too, after it
  // asks who: a key no operator is told so first, as set_work_claim_cap tells it (review pass 2 of 3b-2).
  const gate = operatorGate("SUBJECT_REPO_UNATTRIBUTED", principal);
  if (gate) return gate;
  const result = await (await ctx.store()).setSubjectRepo({ repo, remapPrevious: remap_previous === true, actor: actorOf(ctx, principal) });
  if (!result.ok) {
    if (result.error === "NOT_OPERATOR") return notOperator(principal, result.kind);
    if (result.error === "TOO_MANY_KEYS") return refuse({ code: "SUBJECT_REPO_TOO_MANY_KEYS", retryable: false, keys: result.keys, targets: result.targets, max: result.max });
    // A remap moves keys to the new repository: with none there is nowhere to move them (155's REMAP_NEEDS_REPO).
    if (result.error === "REMAP_NEEDS_REPO") return refuse({ code: "REFUSED_SUBJECT_REPO_INPUT", retryable: false, problem: "remap_needs_repo" });
    // BAD_REPO is unreachable: the schema admits a repository by 153's rule alone; a database refusing one means the two
    // have diverged — a fault, not the caller's.
    throw new Error(`set_subject_repo: the database refused what the schema admits (${result.error}: ${result.message})`);
  }
  // No action-log row, as set_work_claim_cap: a setting is no search.
  const { ok: _, ...set } = result;
  const skipped = remap_previous !== true ? null : !set.changed ? "standing" as const : set.previous === null ? "none_before" as const
    : !subjectRepoValid(set.previous) ? "refused_before" as const : null;
  return ok({ ...set, caller: principal.name, ...(skipped ? { remapSkipped: skipped } : {}) });
}
