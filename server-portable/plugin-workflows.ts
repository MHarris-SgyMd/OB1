// A plugin workflow's declaration (SMD-5503): `plugins/<name>/workflows.json`,
// one entry per file of the plugin's `workflows/` directory. The manifest
// imports the file as its `workflows`, and an operation names an entry in
// place of a handler (docs/brain-coordinator.md, row 4).
//
// Three readers hold a declaration to the one rule here. The plugin host
// (core/plugins.ts) has the manifest. Check 31 (scripts/check-consistency.ts)
// and provisioning (deploy/orchestration/provision.ts) run no plugin's code,
// so they read the file, which is why it is JSON of its own and not a block
// of index.ts: what TypeScript text says is not what the module holds, and
// review pass 1 found six ways a reader of the text told them apart wrongly.
// test-plugins.ts holds each manifest in the tree to its file.
//
// Imports nothing: the checker runs where no package is installed.

/** What a manifest says of one workflow. */
export type WorkflowDeclaration = {
  /** How long a run of it has, in whole seconds; DEFAULT_DEADLINE_S where left out. Its file's execution timeout is within it (rule 7). */
  deadlineSeconds?: number;
  /** Whether running it twice does what running it once does; false where left out. Only then may a node retry (rule 6), or a run that may have acted be started again. */
  idempotent?: boolean;
};

/** A run's deadline where its declaration names none, in seconds. */
export const DEFAULT_DEADLINE_S = 30;
/** The most seconds a run's deadline may be from its opening: a day. A run is a call's, a hook's or a task's, never a standing grant; the REST core opens none past it (core/runs.ts). */
export const RUN_DEADLINE_MAX_S = 86_400;
/** A workflow's name: its file's, without the `.json`. Lower-case words and figures joined by single hyphens, a letter first. */
export const WORKFLOW_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The path of a workflow's trigger, by its plugin and its name: what its file must give (rule 11), so the dispatch needs no file to know it. */
export const triggerPathOf = (plugin: string, workflow: string): string => `${plugin}/${workflow}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What is wrong with a `workflows` block's value, one sentence each; none for a manifest that has no block. */
export function declarationProblems(workflows: unknown): string[] {
  if (workflows === undefined) return [];
  if (!isRecord(workflows)) return ["workflows is not an object of declarations, each under its file's name"];
  const problems: string[] = [];
  for (const [name, d] of Object.entries(workflows)) {
    const where = `workflow ${JSON.stringify(name)}`;
    if (!WORKFLOW_NAME.test(name)) problems.push(`${where}: a workflow's name is its file's without .json: lower-case words and figures joined by single hyphens, a letter first`);
    if (!isRecord(d)) { problems.push(`${where}: a declaration is { deadlineSeconds, idempotent }, each of which may be left out`); continue; }
    for (const key of Object.keys(d)) if (key !== "deadlineSeconds" && key !== "idempotent") problems.push(`${where}: declares ${JSON.stringify(key)}: a declaration holds deadlineSeconds and idempotent, nothing else`);
    const s = d.deadlineSeconds;
    if (s !== undefined && !(typeof s === "number" && Number.isInteger(s) && s >= 1 && s <= RUN_DEADLINE_MAX_S)) problems.push(`${where}: its deadlineSeconds is not a whole number of seconds from 1 to ${RUN_DEADLINE_MAX_S}`);
    if (d.idempotent !== undefined && typeof d.idempotent !== "boolean") problems.push(`${where}: its idempotent is not true or false`);
  }
  return problems;
}

/** The file of a plugin's directory that declares its workflows. */
export const DECLARATIONS_FILE = "workflows.json";

/** What a plugin's declarations file says: each sound declaration, every name it gives (null where it could not be read), and what is wrong. */
export type DeclaredWorkflows = { workflows: Record<string, WorkflowDeclaration>; names: string[] | null; problems: string[] };

/** What stands for a declarations file that is a link, a directory or a pipe, which no reader follows. */
export const NOT_A_FILE: DeclaredWorkflows = { workflows: {}, names: null, problems: ["is not a regular file: a link is not followed"] };

/** A declarations file read: `text` null for a plugin that has none, which declares nothing. */
export function declaredWorkflows(text: string | null): DeclaredWorkflows {
  if (text === null) return { workflows: {}, names: [], problems: [] };
  let read: unknown;
  try { read = JSON.parse(text); } catch (e) { return { workflows: {}, names: null, problems: [`is not JSON (${(e as Error).message})`] }; }
  const problems = declarationProblems(read);
  if (!isRecord(read)) return { workflows: {}, names: null, problems };
  // One unsound declaration takes nothing from the others: each file is judged by its own.
  const sound = Object.entries(read).filter(([name, d]) => declarationProblems({ [name]: d }).length === 0);
  return { workflows: Object.fromEntries(sound) as Record<string, WorkflowDeclaration>, names: Object.keys(read), problems };
}

/**
 * What a plugin's declarations and its `workflows/` directory do not agree
 * on, by the names of its files: a file no declaration names, which no
 * operation would run, and a declaration with no file, whose trigger n8n
 * would answer 404 for. None where the declarations could not be read, which
 * `problems` says already.
 */
export function unmatchedWorkflows(plugin: string, declared: DeclaredWorkflows, files: readonly string[]): { file: string | null; what: string }[] {
  const { names } = declared;
  if (names === null) return [];
  const stems = files.map((f) => f.replace(/\.json$/, ""));
  return [
    ...files.filter((_, i) => !names.includes(stems[i])).map((file) => ({ file, what: `is not declared: plugins/${plugin}/${DECLARATIONS_FILE} has no ${JSON.stringify(file.replace(/\.json$/, ""))}, so no operation runs it` })),
    ...names.filter((n) => !stems.includes(n)).map((n) => ({ file: null, what: `declares workflow ${JSON.stringify(n)}, which has no file: plugins/${plugin}/workflows/${n}.json` })),
  ];
}
