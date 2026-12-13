/**
 * record_thought_mentions' rules (SMD-3339 PR 2), a leaf module so the tool's
 * schema and its reply read them without loading entities.ts's model calls.
 * Each is migration 162's, which the database applies again: test-rest-sql
 * [35] holds the operation's schema to the function's own refusals, case by
 * case, and test-schema [147] the lists to entities.ts and the column CHECK.
 *
 * - A source is one lower-case word: a letter, then letters, digits, `_` or
 *   `-`, 63 characters at most. The caller's statement is recorded under the
 *   key `source:api:<source>`.
 * - A call states at most 200 mentions, each a name of 1 to 200 characters
 *   once its spaces are trimmed, an entity type, and optionally a confidence
 *   from 0 to 1 and a role.
 * - The types are 016's (entities.ts's ENTITY_TYPES), the roles 162's.
 */
export const MENTION_LIMITS = { mentions: 200, name: 200, source: 63 } as const;
export const MENTION_TYPES = ["person", "organization", "project", "tool", "topic", "place"] as const;
export const MENTION_ROLES = ["author", "recipient", "cc", "participant"] as const;
export type MentionType = (typeof MENTION_TYPES)[number];
export type MentionRole = (typeof MENTION_ROLES)[number];

/** 162's source rule, `^[a-z][a-z0-9_-]{0,62}$`. */
export const MENTION_SOURCE_RE = /^[a-z][a-z0-9_-]{0,62}$/;

/**
 * Postgres's btrim(x) with no characters given: spaces alone, not tabs or
 * line breaks, as 162 trims a name, a type and a role before it checks them.
 */
export function trimSpaces(s: string): string {
  return s.replace(/^ +| +$/g, "");
}

/** A name's length as 162 counts it, length(btrim(name)): characters, not UTF-16 units. */
export function mentionNameLength(name: string): number {
  return [...trimSpaces(name)].length;
}

/** The key the caller's statement is recorded under (162). */
export function mentionKey(source: string): string {
  return `source:api:${source}`;
}
