// What the panel and the shell's worker both know. Apart from shell.ts, so the
// panel's own bundle does not carry the shell.
export const WORK_DIR = "/work";
/** What one chat may keep, in bytes. */
export const MAX_WORKSPACE_BYTES = 50 * 1024 * 1024;
/** What the model reads of one command's output. */
export const MAX_SHELL_OUTPUT_CHARS = 16_000;
export const COMMAND_TIMEOUT_MS = 180_000;

export type ShellRequest =
  | { tool: "bash"; command: string }
  | { tool: "write_file"; path: string; content: string }
  | { tool: "edit_file"; path: string; old_text: string; new_text: string };

export type ShellAnswer = { text: string; isError: boolean };
