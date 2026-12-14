# 726. update_thought's if_unchanged_since and a NUL in a write's text are refused before Postgres, not raised as its fault (SMD-2534)

**What changed.**

- **`if_unchanged_since`** (`core/schemas.ts`) is held to `core/since.ts`'s reading of a time, the one `thought_changes` and `list_logged_searches` read a `since` by, with a clock and its zone required (`isoTime(v, false)`): no date alone, no clock with no zone, no day the calendar lacks, no year 0. Anything else is the schema's 400 `REFUSED_INPUT` naming the field over REST, and the tool's refusal over MCP; a plugin's `ctx.call` is refused it too, since it parses by the same schema. `core/writes.ts` hands the store the time's normal form (`toISOString`'s), so an offset Date reads and the cast does not (past ±15:59, Postgres's 22009) is read as the instant it names. `update_thought` compares at milliseconds (021, 148), the precision the form keeps.
- **`since.ts`'s time arm** is `isoTime(v, dateAlone)` now, which `parseSince` calls with `dateAlone` true: its rule and answers are unchanged.
- **A NUL in `content`**, `capture_thought`'s and `update_thought`'s, is refused by the schema (`NO_NUL`, as every other free text there), before the model calls. Postgres's text holds no NUL, and the write raised 22021 after the embedding and the extraction were paid; a resend paid again.
- **`metadata_patch`** is walked for a string or an object key, at any depth, that jsonb cannot hold (a NUL, a lone surrogate: `writes.ts`'s `storable`, the rule capture's `metadata` is held to) and refused `REFUSED_METADATA_SHAPE` `bad_text`, 400, before the embedding a change of text pays. It names the top-level key that holds it only where that key has a metadata key's shape (`META_KEY_RE`): a patch's keys are held to no shape, and any other key — the bad text itself, one with a space, one of 41 characters — is the caller's raw input, which a refusal's facts leave out, as `bad_key`'s do. Without a key `render.ts` says "`metadata` holds a string or key with a NUL character or a lone surrogate". The patch's keys and values are otherwise the caller's, as before. The walk keeps its own stack, since the patch's depth is the caller's.
- **`server-portable/README.md`** says which inputs are refused before Postgres; it said a non-UUID id was still a fault, which an earlier pull request (PR 523) had already mended.
- **`rest-client/`** regenerated: `if_unchanged_since`'s description says the form it takes.

**Why.** SMD-2284 PR 2's review measured a REST core on real Postgres answering each of these as a 500 with Postgres's message, the caller's own text quoted in it for the timestamp. The ticket's other three cases were mended earlier: `list_thoughts`' `limit` and `days` bounded in the schema (PR 485), and a non-UUID `id` on update or delete answered `NOT_FOUND` before the store (PR 523).

**Held.**

- **`test-e2e-sql.ts` [16]**, over MCP against real Postgres:
  - six `if_unchanged_since` values that are no time with its zone (a word, a date alone, a clock with no zone, February 30, year 0, a uuid) are refused in the schema's words, with neither the cast's words nor the text said back;
  - a NUL in `capture_thought`'s and `update_thought`'s content is refused likewise;
  - seven patches, each holding a NUL or a lone surrogate in a value, deep in a list, in a nested key or as a top-level key, or under a key with a space or of 41 characters, are `REFUSED_METADATA_SHAPE` `bad_text` with the top-level key where it has a metadata key's shape, and none otherwise, never said back;
  - none of them reached the embedding stub, and the thought keeps its text;
  - at +16:00 the thought's own `updated_at` passes the guard, and an hour before it is `REFUSED_STALE_READ`.
- **`test-rest-sql.ts` [5]**, both doors:
  - three patch refusals join the cases whose REST body and MCP value are compared, and whose forwarded refusal `render.ts` must make into the MCP reply; a key with no metadata key's shape is in neither door's facts nor text;
  - three `if_unchanged_since` values and the two NULs in content are 400 `REFUSED_INPUT` naming the field through REST and a refusal through MCP, with no store words, the text never said back, and nothing written;
  - a stale `if_unchanged_since` at +16:00 is a 409 `REFUSED_STALE_READ`, not a 500.
- **`test-server.ts`**, offline: `update_thought`'s NUL refusal names `metadata_patch` (`metadata_patch.note`, or `metadata_patch` alone for a key of no metadata key's shape); `isoTime` reads a time with white space around it and still refuses a clock with no zone, or a date alone for `if_unchanged_since`.
- **`dashboard/smoke.ts`**: the edit form refuses a time with its zone cut off in its own words, before the core sees it.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `bad_text`'s `key` carried a patch's top-level key, held to no shape, into the facts, the REST body and the text uncut: the caller's raw input, which refusal.ts's rule keeps out of the facts, as for `bad_key` | cold-read | the key named only with `META_KEY_RE`'s shape, else left out; cases with a space and 41 characters through both doors |
| 2 | `isoTime` didn't trim, so an `if_unchanged_since` with white space around it, which the cast had read, became a 400 | cold-read | `isoTime` trims; a `test-server.ts` row |
| 2 | `update_thought`'s `bad_text` said `metadata`, which update_thought has no argument of; its argument is `metadata_patch` | cold-read | `metadataShape` takes the argument's name, update_thought's `metadata_patch`; rows in `test-server.ts` and `test-e2e-sql.ts` |
| 2 | The dashboard's edit form took a time with no zone, which the core now refuses, and its comments still said the core answered a NUL or a non-time with a fault | cold-read | the form's rule wants a zone, as `isoTime`'s does; the comments; a `smoke.ts` row |
| 2 | `test-rest-sql.ts` [5]'s `"key" in unshapedM.sc` throws on a reply with no `structuredContent`, hiding its own failure's detail | cold-read | `structuredContent` asserted present first |

**Not taken.**

- **The times `timestamptz` reads and `isoTime` doesn't** (review pass 2): a leap second (`:60`), and an offset that carries the UTC year past 9999 or below 1. `if_unchanged_since` is the `updated_at` the brain gave, which is neither, so `isoTime`'s rule, `since`'s since SMD-1296, is kept rather than widened for them.
- **Rounding a fraction past the third digit** (review pass 2): `isoTime` cuts at milliseconds where Postgres rounds to microseconds first, so a time of seven or more fraction digits can land a millisecond earlier. `updated_at` as the brain gives it has at most six, which both read alike.

- **A coded refusal for `if_unchanged_since`**, beside `REFUSED_SINCE`: the field is one input's shape, and `limit` and `days` were bounded the same way, in the schema both doors read.
- **The whole of capture's metadata rule for a patch** (its key shape, reserved keys, depth and size): a patch has had its own rules (the stamp keys kept, not refused) and tightening them is a change of contract; only what jsonb cannot hold is refused.
- **A lone surrogate in `content`**: Bun's driver sends it to a text column as U+FFFD, so it is no fault there; whether a text with one should be refused is its own question.
