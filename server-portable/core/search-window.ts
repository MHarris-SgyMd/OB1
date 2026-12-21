// The window a ranked or eligible search reads (SMD-3668; SMD-3900 PR 3): prefer_current's, min(100, 4 × limit) (077).
// A module of its own with no imports, so the write-path eval (SMD-3900 PR 4) can hold its copy of the eligible
// window to the server's without reaching a package through server-portable/ (test-server's worker-import row).

/** The matches a priority-ranked or eligible search reads: prefer_current's window, min(100, 4 × limit) (077). */
export const priorityWindow = (limit: number) => Math.min(100, 4 * limit);
