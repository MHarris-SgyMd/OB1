# 753. claim_work's renewal refused WORK_CLAIMED says a renewal's words — an agent reads the claim rule's "On a renewal", not a new claim's bullets (SMD-5097)

**Whether the path exists.** It does. 115's `claim_work`, as 140 and 152 carry it, finds the caller's own unreleased claim on exactly this work by its token and leaves it out of the claims in the way; a live claim on overlapping work then refuses the call `WORK_CLAIMED`: a whole ticket over a lapsed piece, or a piece over a lapsed whole. No overlapping claim is made while that claim is live, so it had lapsed. `CLAIM_RELEASED` is the answer only once the claim has ended, released or taken over, and the core says it before the writer is called (SMD-3654's review pass 3). `db/test-schema.ts` [103] already holds the refusal: `claim_work` with the token of a lapsed whole-ticket claim, another holder's piece live over it.

**What changed.**
- **`server-portable/core/claims.ts`**, `claimWork`: the lease read it already makes before the writer (`claimLease`, given the work) says whether the token proves the caller's own unreleased claim on exactly this work. Where it does, the `WORK_CLAIMED` refusal carries `renewal: true`; where that read failed, `renewal: "unread"`. A token for other work, a token no claim has, or none: no field, a new claim's refusal as before.
- **`server-portable/core/refusal.ts`**: the field on `WORK_CLAIMED`, and in its declared facts, so the MCP structured content and the REST JSON carry it. `server-portable/README.md`'s REST refusal table says what each value means.
- **`server-portable/render.ts`**: `renewalInTheWay` is `renew_claim`'s `WORK_CLAIMED` words, and `renderClaimWork` says them for `renewal: true`, the own-key words included ("release the claim you were renewing"). For `"unread"` it says a new claim's words and the condition: whether the token names your own claim on exactly this work could not be read; if it does, the call was a renewal and your claim lapsed.
- **`docs/work-claims.md`**, `WORK_CLAIMED`: the first bullets are "On `claim_work` for a new claim"; "On a renewal" says a `claim_work` with your token on the same ticket and piece is one, and that its reply says so as `renew_claim`'s does.

**Why.** The claim rule's step 4 counts that call a renewal, and the session hook's claims hook already marks its refusal `.blocked.json` as one. The reply said a new claim's words, so an agent reading it under "On `claim_work`" was told to work under its own claim or to stop, and missed "don't push, tell the user, act on their decision". Found by an agent walkthrough in SMD-5061 PR 2's review (OB1 PR 1022).

**Held.** `server-portable/test-server.ts` [33]:
- **Through the core**, over a store answering as 115 does: `claim_work` with the token of the caller's own lapsed claim, a whole-ticket claim over it, is marked a renewal, and its text is `renew_claim`'s for the same claim and the same claim in the way, the pointer included, with another key's claim in the way and with this key's own. Its value is `renew_claim`'s and `renewal`. A token for other work, no token, a token no claim has: unmarked, a new claim's words. A failed lease read: `"unread"`, the condition said.
- **The refusal table** gains `claim_work`'s two marked refusals: one line, no token, the renewal's words or the condition.
- **Mutants**, on the whole suite as committed: the render ignoring the mark fails three rows (the row through the core and both table rows); the core marking every token that names a claim fails the row through the core. The runner's own run, on a copy of these rows split apart, counted six and two.

**Tidied while the files were open.** Comments and the REST table said the token "renewed" the claim (the call was refused), or left out a token no claim has; the claim rule's page now says what the reply's "could not be read" asks.

**Not taken.**
- **A renewal's words for every call with a token**, as the ticket put it. A token for other work is a new claim's (SMD-3654's review pass 4). Splitting with the whole ticket's token, the claim in the way is the caller's own whole, and a renewal's words would tell it to release that claim. The lease read tells the two apart.
- **The `claim_work` tool description** is unchanged: it says a call with your token renews, and the reply now says the rest.
