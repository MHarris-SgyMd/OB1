# The migrator as an image: ob1-migrate (SMD-1860).
#
# deploy/compose.yaml used to run migrate.ts off a read-only mount of a checkout's
# db/ on a stock oven/bun image, so nothing published could apply a release's
# schema on a machine with no checkout. This image is that service, built from
# the REPO ROOT like server-portable/Dockerfile — the root .dockerignore keeps
# the context to what the two images need — and published per tag by
# .github/workflows/release.yml beside ob1-server, so the two move together: the
# server's preflight compares the brain's schema_version with its own
# BRAIN_VERSION, and this is what wrote it.
#
# No `bun install`: migrate.ts imports only Bun built-ins, node: modules, its
# plugin phase and --grant's helpers (db/migrate-plugins.ts and
# db/migrate-grant.ts, SMD-4747), db/config.mjs + db/version.mjs,
# db/grants.mjs (the role grants, which login-role.ts imports too, SMD-4745),
# db/pass-keys.mjs (a pass's keys, which config.mjs imports too, SMD-4745),
# db/plan-config.mjs (the planner settings, the search path and the core
# functions' signatures, which config.mjs, grants.mjs and login-role.ts import
# too, SMD-4745), db/plugin-logins.mjs (a plugin's roles and login, which
# migrate-plugins.ts imports, SMD-4745), db/sql-rules.mjs (the reader of what
# `--reapply` leaves to a later migration, SMD-4745), db/cli.ts (the flag
# scanner every db/ script shares, SMD-2134) and db/connect.ts (how each
# reaches its database, SMD-2302); db/package.json's devDependencies
# (node-postgres and postgres-array, which the schema suite reaches its server
# through, TypeScript and the type packages) are the tests' and the typecheck's.
# The benches, tests and workers beside it in db/ stay out.
FROM oven/bun:1.4.3-alpine
# Bun with auto-install off, as the server's image has it and for its reason
# (SMD-4872; check 60): this image installs nothing, so no node_modules
# directory is above any module here, and Bun would fetch from npm any package
# one of them came to import.
ENV BUN_OPTIONS=--no-install
WORKDIR /app
# The runner and its two modules, the two contracts it shares with the
# server, the pass keys and the planner settings the first imports, the role
# grants, the plugin logins, the reader of what `--reapply` leaves to a later
# migration, its flag scanner, its connection module and the migrations — at
# the paths their importers read them (./migrate-plugins.ts,
# ./migrate-grant.ts, ./config.mjs, ./grants.mjs, ./pass-keys.mjs,
# ./plan-config.mjs, ./plugin-logins.mjs, ./version.mjs, ./sql-rules.mjs,
# ./cli.ts, ./connect.ts, ./migrations) — and login-role.ts,
# which the orchestration profile's role step runs beside
# `migrate.ts --grant` (SMD-2289).
COPY db/migrate.ts db/migrate-plugins.ts db/migrate-grant.ts db/login-role.ts db/config.mjs db/grants.mjs db/pass-keys.mjs db/plan-config.mjs db/plugin-logins.mjs db/version.mjs db/sql-rules.mjs db/cli.ts db/connect.ts ./
COPY db/migrations ./migrations
# version.mjs resolves releases.json at its parent's parent — / here — so
# `bun migrate.ts --dry-run` names the release each pending migration belongs
# to, from the manifest as it stood at this build's commit.
COPY releases.json /releases.json
# The plugins (SMD-2310), at ../plugins from migrate.ts as in a checkout: a run
# applies the migrations of those OB1_PLUGINS names, each found by its
# directory and manifest. Nothing here imports a plugin's code.
COPY plugins /plugins
# DATABASE_URL and the OB1_* knobs are injected at runtime (deploy/compose.yaml
# forwards them); nothing is baked in.
USER bun
CMD ["bun", "migrate.ts"]
