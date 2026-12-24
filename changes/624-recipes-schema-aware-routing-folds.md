# 624. `recipes/schema-aware-routing` folds into the professional-crm plugin's `route_capture`, its people the CRM's contacts and its to-dos open items (SMD-3320)

PR 2 of SMD-3320.

SMD-3320 ports the three vendored recipes left on `compat/supabase-sql` (SMD-3216). It is three PRs, decided 2026-12-01:
- PR 1 makes adaptive-capture-classification a plugin (PR 1's record, `smd-3320.md`).
- PR 2, this one, folds schema-aware-routing into `plugins/professional-crm`. The maintainer chose that over a database of its own, and chose open items for its to-dos over a CRM table or plain thoughts.
- PR 3 makes editorial-policy's auditor a REST client, once SMD-4769 widens capture's metadata.

**What changed** (PR 2).
- **`route_capture`** (write, `POST /v1/plugins/professional-crm/captures`). It is the CRM's thirteenth operation.
  - **The model call.** The brain's classifier model, through `ctx.model.chat`, gets the recipe's prompt less its to-dos: the people the note names, each with a relationship from the recipe's nine and a role, and a domain. The note is wrapped in `<capture>` tags, each such tag inside it defanged. Anything out of shape is dropped: a person named twice is one person, a value holding a NUL is none, and a domain off the list is `personal`.
  - **The capture.** The note is captured through `capture_thought` as the caller, first, with `source: professional-crm` and the declared trust; once the model has read it, its domain is set on a thought this call wrote as `metadata.crm_domain` (`update_thought`).
  - **People.** Names are resolved under one transaction-level lock, so two routes naming a new person add them once.
    - A name matching a contact (in any case and spacing) is found. The contact gains a title only if it had none, and a relationship tag only if it has none of the nine and fewer than 30 tags.
    - A name near a contact's is `pending`: nothing is added or linked, and `similar_to` names the contact. Near means the same first name of three letters or more, or one first name inside the other (the recipe's rule).
    - Any other name is added as a contact, with the role as its title and the relationship as its tag.

    Each found or added contact has the thought linked as `link_thought` links one. That link is now one function, `linkThought`, which both operations call.
  - **To-dos.** The core's: a write key's fresh capture proposes the extractor's action items as open items from the thought (SMD-3665 PR 3a), and a re-capture finds those. The route lists them (`list_items` by `origin_thought`) and opens none of its own, so a to-do is never proposed twice, and none stands for a plugin row with no sync to repair it. A re-capture's new links are marked by the thought's stamped trust, read back.
  - **Refusals.**
    - A restricted note is refused `RESTRICTED_CONTENT` before any model sees it.
    - The note is captured before the model is asked, so a forgotten text is refused by the capture (`FORGOTTEN`) before any model sees it. The model's refusals are then `PROVIDER_UNAVAILABLE` (503), `ROUTING_REFUSED` (the egress gate) and `ROUTING_FAILED`, each carrying the captured `thought_id`; the same call again routes it.
    - The core's refusal of the capture is `CORE_REFUSED`.
- **No interaction is logged** (a refinement of the decision's "interactions to contact interactions"). The recipe's `interactions` row linked a person to a thought. In the CRM a contact interaction is a touchpoint: logging one moves `last_contacted`, and counts as following up anything promised. A mention is not a touchpoint, so the CRM's linked thought carries the link instead.
- **What goes.**
  - `recipes/schema-aware-routing/`: its library, its README's five tables, and its stubbed model and embedding calls.
  - In check-consistency: its OWN_DATABASE and RAW_OWN_DATABASE exceptions, and its name exception.
  - In test-writes: its BYPASS_1524 entry and its spells.
  - `.github/ci/changes.sh`'s exclusion of its README. The self-test now names vercel-neon-telegram's README.
  - `docs/connector-registry.json`'s artifact.
- **Records updated.** The root README's row now points at the plugin. `docs/vendored-disposition.md`'s row and the SMD-1798 list say where the recipe went. The CRM README and the plugins table describe the route.
- **Tests.** `server-portable/test-plugin-ports.ts` covers `route_capture` in the CRM section:
  - a note routed, with one person found, three added, the core's to-do answered as its one item, and names or roles holding a NUL dropped;
  - the same note again (`existed`), adding nothing, the item the same;
  - a found contact keeping its one relationship tag;
  - a near name held as `pending`;
  - outside text marked, and marked again on a re-capture with no trust declared;
  - full notes reported as `NOTES_FULL`;
  - two routes at once naming one new person, which add them once;
  - the restricted, model-down and prose refusals, and the wrapper;
  - the near-name rule.

  The scope, route and hint pins count thirteen operations.

**Outside the version contract.** The recipe is vendored code. Its removal, along with the plugin's new route, is a minor change with an upgrade line (MAINTAINING.md, "Versioning").

**Review passes.**

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | PR 2: each to-do became two proposed items, the core's capture proposing its extractor's and the route keeping its own on a plugin row no table held, with no sync to repair a failed keep (now the core's alone, listed by `origin_thought`); a NUL in the model's answer failed the contact insert after the capture; a re-capture's ingested mark followed this call's trust, not the thought's; a found contact gained every relationship tag it lacked, past 30; the README's agenda line and the record's "each refusal" | cold read | ee60f484 |
| 1 | PR 2: names compared as written lived (a name in another case is now found); the remove-the-lock mutant lives, since no test makes two resolve transactions overlap: the lock rests on the reasoning that under READ COMMITTED the second route's read, after the lock, sees the first's insert | mutant | 6aa6fac4 |
| 2 | PR 2, in pass 1's docs: under `deny` the capture's own extraction (the caller's call, not the plugin's) needs a term letting the caller's captures out, or `action_items` is empty without a word; `action_items` is the unsettled items read from the thought, whoever opened them; the re-capture mark is the stamped trust, read by a `fetch` that logs a click-through | integration check | 59b6868a |
| 3 | PR 2: the route sent the note to its model before `capture_thought`, which refuses a forgotten text before any provider sees it, so a forgotten text reached the model (now captured first, a model refusal carrying the `thought_id`); an upgrading operator was not told the plugin now calls a model, nor what to allow; tool counts said twelve; a pending person's answer lacked the role and relationship the model read, and the README skipped the link after `add_contact` | operator walkthrough | 1e5d115c |
