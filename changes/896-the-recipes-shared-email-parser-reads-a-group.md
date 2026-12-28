# 896. The recipes' shared email parser reads a group as its members and a comment as a name — a group no longer loses its first member or leaves its `;` on an address, and a comment-form sender has an author (SMD-5440)

**What changed.**
- **`splitAddressList`** in `recipes/_shared/email-address.mjs` splits on an unquoted `;` as on a `,`, and drops the text before an unquoted `:`, a group's name. So `Team: b@y.com, c@z.com;` gives b and c, and the empty group `undisclosed-recipients:;` still gives nothing. It reads a `(comment)` as text, nested, with `\` quoting the next character, as a quoted string already was, so a comment's `,`, `:` or `;` splits nothing. A quoted pair inside a quoted string is skipped by the same rule, in place of the old test of the character before a `"`.
- **`parseAddress`** lifts the comments out of an address before reading it: `a@x.com (Ann Example)` is `a@x.com`, and so is `<a@x.com> (Ann Example)`. A comment is the display name when the address has none other, its white space folded. A name is kept as the header writes it, a comment in it included, up to the `<` the address opens with. That `<` is the one the angle match found in the text with its comments lifted, mapped back to the part, so a `<` in a quoted name or a comment is the name's, as before: `Ann (Sales) <a@x.com>` is still Ann (Sales), `"A <b> C" <a@x.com>` is still A <b> C, and `Ann <a@x.com> (work)` is Ann. It returns null for a part that isn't a string, where it threw.
- **Both recipes follow from the one parser.** gmail-smart-pull builds its records' `correspondents` with `parseRfc2822Address`, and the atomizer's `lib/entity-resolver.mjs` parses a thought's raw From, To and Cc with it where the thought holds no `correspondents`. Neither file changed.
- **The READMEs.** gmail-smart-pull's correspondents section names the two forms, and says a pack pulled before this holds them wrong until a re-pull: the message's line removed from `fetched.jsonl`, then the pack imported again. The atomizer's backfill step says a re-run corrects a thought it parses from raw headers. A thought holding gmail-smart-pull's `correspondents` is read from them as pulled, so it needs the re-pull first. An entity first created as `c@z.com;` keeps that name. The brain's `normalize_entity_name` (016) strips the `;`, so its mentions were already on the right entity. 162's entity upsert writes no row for an API source's statement, so a re-run doesn't rename it.

**Why.** SMD-2140's review pass 2 found both forms, measured on the parser (bun, `parseRfc2822Address`, 2026-12-17). The list was split on commas first. So a group's name stayed on its first member, which then failed the address test and was dropped, and its closing `;` stayed on the last, which passed. `Team: b@y.com, c@z.com;` gave `c@z.com;` alone, and `Ann <a@x.com>, Team: b@y.com, c@z.com;, d@w.com` gave a, `c@z.com;` and d. `a@x.com (Ann Example)` passed no test and gave nothing, so a mail sent from such a header had no author.

**Held.** `recipes/_shared/test-atomize-text.mjs` cell [8] (CI's "The recipes' shared atomizer"), beside its quoted comma and empty group, which still pass:
- `Team: b@y.com, c@z.com;` gives b and c, neither with a `;`, and the mixed header gives a, b, c and d.
- A group's named members keep their names; a quoted `:` or `;` in a name is text; a group, the empty group and a bare address with a trailing `;` give each member, the `;` on none.
- `a@x.com (Ann Example)` gives `a@x.com` named Ann Example.
- A comment with `,`, `:` and `;` in it names a bare address; a nested comment with escaped parentheses names a bracketed one; `Carol <c@z.com> (work)` is Carol; `Dan (Sales) <d@w.com>` is Dan (Sales).
- A `<` in a quoted name or in a comment before the address is the name's: `"A <b> C" <a@x.com>` is A <b> C, `"<Unknown>" <u@x.com>` is <Unknown>, and `Ann (x <y) <n@x.com>` is Ann (x <y). This row fails on the branch as review pass 1 read it.

The suite passes, 67 rows. Each new row fails on the parser before this change; the last only by its third address, which that parser read as nothing, since it named the first two as this one does.

**Measured after.** A differential run of the parser before this change against this one, over 200,000 headers. Each header was one to five pieces drawn from 19, joined by one of four separators. The pieces were the forms the parser read before (quoted comma, escaped quote, bare, bracketed, `Mo (Sales) <…>`, a quoted name holding `<` or `>`, the empty group, garbage, empty) and three of the ticket's: a group's opening member, a member with the closing `;`, and the comment form. 76,589 headers differ. Every one holds one of those three. None of the headers built from the other pieces alone differs.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | The name ended at the part's first `<`, so `"A <b> C" <a@x.com>` was named A and `"<Unknown>" <u@x.com>` had no name, where the parser before this kept both; the record called the name kept as before | cold-read | the name ends at the `<` the angle match opened the address with, mapped back to the part; a row holds a `<` in a quoted name and in a comment |

**Not taken.**
- **An unquoted `:` in a display name** (`Acme: Support <s@acme.com>`) is read as a group's name: the address is kept, named Support. RFC 5322 requires such a name to be quoted.
- **A comment inside an address** (`a(c)@x.com`) gives nothing, where it gave `a(c)@x.com`, which no mail server would take. The comment is lifted as a space, which keeps two words of a display name apart.
- **Renaming an entity created under a `;` name** needs the brain's operator, not this parser.
