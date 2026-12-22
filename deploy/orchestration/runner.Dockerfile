# The orchestration profile's import runner (SMD-2212): deploy/orchestration/runner.ts,
# with Bun for the pipeline and python3 for the emitters that are Python.
# Built from the repo root (compose: orchestration-runner), like the server and
# the migrator; the root .dockerignore lets in what is copied here.
FROM oven/bun:1.4.3-alpine
# Bun with auto-install off, as the server's image has it and for its reason
# (SMD-4872; check 60): this image has no `bun install`, so Bun would fetch from
# npm any package a module here came to import. It reaches the runner, the
# ingester and reembed, which get the runner's environment; an emitter gets
# one of its own, where runner.ts sets the same (EMITTER_ENV). The build's
# steps below run under it too.
ENV BUN_OPTIONS=--no-install
# su-exec runs each step as its own user. A pipeline's emitter runs as a uid of
# its own (runner.ts emitterUid, no passwd entry needed), which owns nothing and
# cannot read the runner's or the ingester's environment (a process's
# /proc/<pid>/environ is its owner's), or reach another pipeline's emitter; the
# ingester and reembed run as the image's bun. An emitter's own packages (a
# recipe's requirements.txt) are added here when its recipe is converted
# (SMD-2147–2150, SMD-2021), each pinned, with the recipe's emitter copied below
# and its line in pipelines.json.
# py3-pip, for the pinned packages a converted recipe's emitter adds (review
# pass 6: the pip line below could not run in an image without it). nftables
# and setpriv, for the command below: the egress rules, then the capability to
# change them dropped (SMD-2289).
RUN apk add --no-cache python3 py3-pip su-exec nftables setpriv \
 && python3 --version && python3 -m pip --version && nft --version && setpriv --version
WORKDIR /app
# The pipeline's import graph, as the checkout has it, so `bun db/ingest-records.ts`
# and `bun db/reembed.ts` run here exactly as from a checkout. Not bundled: a
# bundle runs scripts/changes-index.ts's main block, which rewrites changes/README.md.
# Each db/ module by its name, not db/ingest-*.ts: a COPY of a wildcard takes
# what the context holds, and one of a name fails for a file the root
# .dockerignore keeps out, where each db/*.ts here has its `!` line
# (SMD-2435 PR 3c-3).
COPY db/config.mjs db/config.d.mts db/extract-config.mjs db/extract-config.d.mts db/grants.mjs db/grants.d.mts db/pass-keys.mjs db/pass-keys.d.mts db/plan-config.mjs db/plan-config.d.mts db/plugin-logins.mjs db/plugin-logins.d.mts db/version.mjs db/version.d.mts db/cli.ts db/connect.ts db/worker-bootstrap.ts \
     db/ingest-contract.ts db/ingest-items.ts db/ingest-linear.ts db/ingest-markdown.ts db/ingest-records.ts db/ingest-structure.ts \
     db/reembed.ts db/reembed-status.ts db/weekly-digest.ts db/sensitivity.ts db/lease.ts db/claim-loop.ts db/pass-stamp.ts db/priority-writers.ts /app/db/
COPY server-portable/*.ts /app/server-portable/
# The trust words (core/filter.ts; the line above copies its one import,
# is-record.ts), which the store's proposal guard ranks WRITER flags by
# (standing.ts, SMD-3338).
COPY server-portable/core/filter.ts /app/server-portable/core/
# scripts/commit-grammar.ts (no imports of its own) for the words a record's
# review table takes under Caught, which fragments.ts reads from it (SMD-5025).
COPY scripts/fragments.ts scripts/changes-index.ts scripts/commit-grammar.ts /app/scripts/
COPY evals/linear-corpus.ts /app/evals/
# The emitters. A pipeline's emitter is copied here, at the path its line in
# pipelines.json names, and let through the repo root's .dockerignore, which
# keeps recipes/ and evals/ out. For a converted recipe, both lines ship with
# its conversion (SMD-2147–2150, SMD-2021), with its pinned packages:
#   .dockerignore:      !recipes/<recipe>/emit.py
#   here:               COPY recipes/<recipe>/emit.py /app/recipes/<recipe>/
#                       RUN pip install --no-cache-dir --break-system-packages --root-user-action=ignore <package>==<version>
# An emitter shares /tmp with every other pipeline's (each file its own, mode
# 600): it writes scratch only through tempfile (mkstemp, mkdtemp), never to
# a fixed path another emitter could plant first.
# The four export importers (SMD-2493): JavaScript on node's built-ins alone,
# so no packages.
COPY recipes/grok-export-import/import-grok.mjs /app/recipes/grok-export-import/
COPY recipes/instagram-import/import-instagram.mjs /app/recipes/instagram-import/
COPY recipes/journals-blogger-import/import-blogger.mjs /app/recipes/journals-blogger-import/
COPY recipes/x-twitter-import/import-x-twitter.mjs /app/recipes/x-twitter-import/
COPY deploy/orchestration/runner.ts /app/deploy/orchestration/
# A module the graph gained and this file does not copy, or an npm package (the
# image installs none), fails the build here, not the first run: every import
# resolved, then the runner's own rules. No package is named external: the one
# that was, supabase-js, left with the PostgREST store (SMD-3152).
# scripts/check-consistency.ts check 63 says the same in a checkout, before a
# push: it bundles this line's entries and holds each file they reach to the
# COPY lines above and the root .dockerignore (SMD-5062). It reads a COPY
# written as those are, files into /app/<their folder>/, and refuses another.
RUN bun build db/ingest-records.ts db/reembed.ts db/weekly-digest.ts deploy/orchestration/runner.ts --target=bun --outdir=/tmp/resolve \
 && rm -rf /tmp/resolve \
 && bun deploy/orchestration/runner.ts --self-check
# pipelines.json in a layer of its own, after the self-check, so an allowlist
# edit rebuilds only this; compose mounts the checkout's copy over it, the one
# provisioning reads. Every emitter it names must be in the image.
COPY deploy/orchestration/pipelines.json /app/deploy/orchestration/
RUN bun deploy/orchestration/runner.ts --check-emitters
# Root, so that it can hand each step to its own user. The command runs in
# two steps (SMD-2289):
# 1. `--egress`, with NET_ADMIN, sets the rules that give every emitter uid no
#    network, but for a networked pipeline's own proxy port on loopback
#    (runner.ts egressRules);
# 2. setpriv drops NET_ADMIN and SETPCAP from the bounding and inheritable
#    sets (an engine before Docker 20.10.14 or podman 4.0.3 filled the
#    inheritable one, which a root exec keeps; review pass 1) and runs the
#    runner, which keeps only the capabilities that change user and signal a
#    step's processes (compose cap_add), so nothing it runs can change the
#    rules.
# The runner refuses to start as root without su-exec, holding either of the
# two, or with an emitter uid able to reach a port of its on 127.0.0.1.
EXPOSE 8090
CMD ["sh", "-c", "bun deploy/orchestration/runner.ts --egress && exec setpriv --bounding-set=-net_admin,-setpcap --inh-caps=-net_admin,-setpcap -- bun deploy/orchestration/runner.ts"]
