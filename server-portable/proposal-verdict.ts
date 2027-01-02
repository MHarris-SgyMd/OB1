// How a whole-thought proposal's verdict is worded (SMD-4826). Its imports reach the store and no plugin, so board-sync
// may load it through db/board-findings.ts: the coordinator's image holds db/ and server-portable/ alone, and
// render.ts, where this stood first, reaches the operations and with them every plugin.

import { PROPOSAL_VERDICT_WORDS } from "./store.ts";

/**
 * A whole-thought proposal's verdict in words, one table for every place on the server's side that says one
 * (SMD-4826): for each of the store's three verdicts, the side it has stand (none for the conflict with no direction)
 * and its words inside a sentence, in lower case. Keyed by the store's list, so a verdict added there fails the
 * typecheck here, and only here, until it is worded. The settled parts' WHOLE line says these words; the proposals'
 * listing and db/consolidate.ts --list say them with the side in capitals (proposalVerdictWords), the listing adding
 * what an accept of the third needs; db/board-findings.ts names the side that stands by its ticket. The GUI's table
 * (dashboard/src/lib/parts.ts) holds a copy of the words, which test-server [40c] holds to this one.
 *
 * Until SMD-4826 the three other places each worded a verdict by an else-chain of their own, so a word they did not
 * know read there as the conflict with no direction, where the parts' line (SMD-4446 PR 3a-2, review pass 5) said it
 * was a verdict this server does not know.
 */
export const PROPOSAL_VERDICT_SAID: Record<(typeof PROPOSAL_VERDICT_WORDS)[number], { stands: "newer" | "older" | null; words: string }> = {
  newer_supersedes_older: { stands: "newer", words: "the newer thought supersedes the older" },
  older_supersedes_newer: { stands: "older", words: "the older thought supersedes the newer" },
  conflict_undirected: { stands: null, words: "one is out of date, which not stated" },
};
/** What each of those places says of a verdict outside the store's three: a brain ahead of its server can hold one. */
export const VERDICT_UNKNOWN_WORDS = "a verdict this server does not know";
/**
 * The verdict a word is, or null for any outside the store's three: the one picker, which the settled parts' value
 * reads too, so a word and its value never disagree.
 */
export const proposalVerdictOf = (v: unknown): (typeof PROPOSAL_VERDICT_WORDS)[number] | null =>
  (PROPOSAL_VERDICT_WORDS as readonly unknown[]).includes(v) ? (v as (typeof PROPOSAL_VERDICT_WORDS)[number]) : null;
/**
 * A verdict's row of the table, or null for any word outside the three. The word is taken by the value's own picker
 * (PR 3a-2's review pass 6: asked as a key of the table, a list of one known word read as that word in the text and
 * as no verdict in the value), so `constructor` or a list is no verdict here either.
 */
export const proposalVerdictSaid = (v: unknown): (typeof PROPOSAL_VERDICT_SAID)[keyof typeof PROPOSAL_VERDICT_SAID] | null => {
  const known = proposalVerdictOf(v);
  return known === null ? null : PROPOSAL_VERDICT_SAID[known];
};
/**
 * A verdict in the table's words, inside a sentence, or VERDICT_UNKNOWN_WORDS. With `capitals`, the side that stands
 * in capitals (the NEWER thought), as the proposals' listing and --list name it; the words are otherwise the table's.
 */
export const proposalVerdictWords = (v: unknown, capitals = false): string => {
  const said = proposalVerdictSaid(v);
  if (said === null) return VERDICT_UNKNOWN_WORDS;
  return capitals && said.stands ? said.words.replace(`the ${said.stands} thought`, `the ${said.stands.toUpperCase()} thought`) : said.words;
};
