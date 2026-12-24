# 840. Versions on the hits of search_thoughts, list_thoughts and fetch: PR 2 (SMD-3900)

PR 2 of SMD-3900, after PR 1 (OB1 PR 1153, the rule of what is fit to act on and the `revalidate` read). The maintainer named these three reads on 2026-12-18.

**What changed.**
- **The store's read** (`thoughtVersions`, `server-portable/store-sql.ts`): one statement for a page's rows. It gives each row's fingerprint and newest audit seq as 165's `thought_validity` reads them: the stored key, else the text's, and the log's highest seq, null where the log holds none.
  - It gives a version only for a row whose text (by its SHA-256) and metadata (as jsonb, a JSON null read as `{}`) are still the page's. The page's read and this one are two statements, and a version taken after an edit or a stamp between them would be the version of a text or metadata the client never read. A row written between them and back carries the newer seq, still the version of what it shows.
  - A role that may not read the audit log reads the fingerprints alone, every seq null and `auditUnread` true, as 165 does by the same privilege.
- **The label** (`server-portable/core/versions.ts`, new): `version: {fingerprint, seq, auditUnread}` on each result, read beside the reads' other labels.
  - It is null where the row moved or went between the two reads, and on every result when the read fails. The log says why, once a reason until a read succeeds.
  - It is null at every read for a row whose metadata holds a number JavaScript cannot hold exactly (an integer past 2^53, a decimal past a double's precision, one past its range), and for a stored key that is not 64 hex digits, which `revalidate` would refuse, with the whole call. Only a write outside the brain's functions leaves either.
  - `search_thoughts` reads it beside `labelHits`, which `plan_context` shares, so `plan_context`'s hits carry none (SMD-5233). Nor do `search` and `search_thoughts_keyword`'s.
  - `fetch` always carries the field.
- **The MCP reply.** `search_thoughts` says `Version: fingerprint <64 hex digits>, seq <n>` under the id, and `list_thoughts` after the id and the `By:` line. A log with no event reads `seq null (no event in its log)`, an unread log `no seq (the audit log could not be read)`, and a result with none `none given (it moved as the page read it, or its version could not be read): revalidate checks it by id alone`.
  - The structured values carry the field by one reading. A version of no version's shape, from a core of another build, reads as not read: null, and said so.
  - The guard keeps a fingerprint of 64 hex digits in either case, under its own key.
- **`revalidate` takes a hit's version whole** (review pass 2): `{id, ...version}`, its `auditUnread` among the input's keys. True, it says the seq was not read, and the seq is not compared, so a seq of null read under an unread log never reads later as an event since. A number beside it is refused (review pass 3), so `held` echoes what was given. Without it, the input's strict rule refused the whole call over that key.
- **The words.** The three tools' descriptions name the field, and `revalidate`'s now names the hits as where a version comes from, an `auditUnread` one given without its seq. `fetch`'s stays under the 4,096 characters a client loads upfront: two phrases of its claims and threads sentences that said what a field already says are cut.
  - The server README gains a paragraph, the version a result was read at, and its `revalidate` row names the hits.
  - `docs/claim-validity.md`'s "What is fit to act on" says the hits carry the version.
- The REST document's `list_thoughts` answer names the field, and the REST client's generated files carry it and the new descriptions. `tools.json` is unchanged.

**Held.**
- test-rest-sql [28c], on a real database:
  - `list_thoughts`', `fetch`'s and `search_thoughts`' results carry validity's version;
  - MCP's `list_thoughts` says it under the id and its value carries it;
  - a hit's version passes to `revalidate` as read, unmoved, and after an edit it reads moved, its text too, and fetch carries the new version;
  - given whole, `{id, ...version}`, it is taken; one with `auditUnread` true answers on its fingerprint alone, and a number beside it is refused 400;
  - a stored key a raw write left behind is the version, as validity's is, and not the text's own;
  - metadata of JSON null carries its version; a stored key of no fingerprint's shape carries none, and `revalidate` by id alone answers;
  - the store gives none for a row whose text or metadata moved since, or that is gone;
  - under a role that may not read the audit log, every seq is null and the read says so, the fingerprint as validity gives it under that role.
- test-rest-sql [2]'s parity rows compare the three tools' MCP replies with what the renderer makes of the REST answer, now with the field.
- test-server [45]: the store asked once for the page's rows as read; each id labelled, null for one it did not give, in any case; a stored key of no fingerprint's shape none; `revalidate` taking a hit's version whole, `auditUnread` true leaving the seq uncompared and refusing a number beside it; a failed read null, said once a reason and again after a success; each line; ten shapes read as not read; the two pages' line and field, and none for a result without one; fetch's field.
- test-e2e-sql: the search hit's lines now hold the `Version:` line under the id, required; the value's token rule takes a fingerprint of 64 hex digits under `version`, spelled apart from the guard's.
- Thirty-five mutants, each failing a row:
  - test-server, 21: the log's state, the read said again after a success, the id's case, empty rows asked, the shape's fingerprint, seq and log checks, the unread line, each page's field and line, fetch's reading, the guard's rule and its case, a null seq's words, a stored key of no fingerprint's shape kept, a held `auditUnread` ignored, `revalidate` refusing it, a seq taken beside it, and the page's first row alone asked;
  - test-rest-sql, 14: the text and the metadata not compared, the seq not read, the text's key for the stored one, no fallback without the log, the unread log not said, each read carrying none, search's read given no rows, a JSON null not read as `{}`, a key of no shape kept, `revalidate` refusing a hit's version whole, and a seq taken beside `auditUnread` true. Three first crashed the suite where a row read a missing version, or the store threw under the role; those rows now fail instead.

**Not taken.**
- `search_thoughts_keyword` and `search` carry no version: the maintainer named three reads. Each is a field away.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Low: metadata that is a JSON null never matched (the store reads it `{}`, the compare read only a SQL NULL), so such a thought carried no version at any read, and the line's "read it again" could not help; a stored key that is not 64 hex digits went out raw over REST, and revalidate refuses it with the whole call; the words said a row written between the two reads carries none, where one written back as it was carries the newer seq (still the version of what it shows). A metadata number JavaScript cannot hold exactly also misses at every read, on the safe side | cold-read, run-it | The compare reads a JSON null as `{}`; a key of no fingerprint's shape gives no version; the line says `none given (…): revalidate checks it by id alone`, and the words name the moved text or metadata, the write back, and the number case; rows in [28c] and [45], three mutants |
| 2 | Low: a hit's version could not be given to `revalidate` whole: its input's strict rule refused `auditUnread`, and the whole call with it, while the three tools' words said to give it the version; given field by field under an unread log, its seq of null was compared once the log could be read, an event since read as moved. Low: the words named only an integer past 2^53 among the metadata numbers that never match, where a decimal past a double's precision and one past its range miss too. The merge of main 605899f11 (SMD-3896 PR 2's `thoughtVersion` beside `thoughtVersions`, its test-server [44]) checked: both sides kept, the two reads' fingerprint the same | cold-read | `revalidate` takes `auditUnread`, true leaving the seq uncompared, and the words say `{id, ...version}`; the number words; rows in [28c] and [45], three mutants |
| 3 | Low, in pass 2's change: a seq beside `auditUnread` true was dropped from `held` without a word, where `held` is what the client gave. Low: the changelog line said no client holds a version newer than what it read, where one written back carries the newer seq. Low: [45]'s first row read the last call's rows, so a read that sent only the page's first row passed; its held-seq check could not fail; [28c] sent `auditUnread` false alone | cold-read | A number beside `auditUnread` true is refused; the changelog line; the rows, three mutants. No correctness bug, and the top finding in the previous pass's change: the stop signal |

**Tidied while the files were open.** A tidy read after the third pass: words left from before the later passes (a client "gives the fingerprint alone", now "given whole, revalidate compares the fingerprint alone"; the README `revalidate` row's advice and refusals), a test message filtering on words review pass 1 replaced, the two sections' headers and the Held list naming the passes' rows, three docblocks naming `version`, and comments rewrapped. No behaviour changes: the sources' code is the same with comments dropped.
