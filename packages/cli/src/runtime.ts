import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import open from "open";
import type { CommandRunner, ProcessSpawner, Runtime } from "./types.js";

const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;

/** Runs a harness CLI with literal arguments (no shell), bounded in time and output. */
export function createCommandRunner(env: NodeJS.ProcessEnv): CommandRunner {
  return (command, args, options = {}) => new Promise((resolve) => {
    execFile(command, args, {
      env,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const failure = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
      const code = !failure ? 0 : typeof failure.code === "number" ? failure.code : failure.code === "ENOENT" ? 127 : 1;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** Waits `milliseconds`, or rejects with an AbortError the moment `signal` aborts (Ctrl-C ends a wait at once). */
export function abortableSleep(signal: AbortSignal | undefined, milliseconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => new DOMException("Interrupted", "AbortError");
    if (signal?.aborted) return reject(aborted());
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      done();
      reject(aborted());
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Whether a program must start through cmd.exe: only npm's own `npx` shim,
 * which is a `.cmd` file. Any other command (a path with spaces, a `.cmd`
 * someone planted) starts directly, never through a shell.
 */
export function needsWindowsShell(platform: NodeJS.Platform, command: string): boolean {
  return platform === "win32" && /^npx(?:\.cmd)?$/i.test(command);
}

/** Starts a program with piped stdin and stdout (stderr ignored), never through a shell. */
export function createProcessSpawner(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): ProcessSpawner {
  return (command, args, options = {}) => {
    // npm's `npx` on Windows is a .cmd shim, which only a shell can start; its arguments here are literal.
    const program = platform === "win32" && command === "npx" ? "npx.cmd" : command;
    const child = spawn(program, args, {
      env: { ...env, ...options.env },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: needsWindowsShell(platform, program),
    });
    // A program that cannot start, or that exits early, must not crash the CLI with EPIPE.
    child.stdin.on("error", () => undefined);
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stop: async () => {
        child.stdin.end();
        const timer = setTimeout(() => child.kill(), 2_000);
        await exited;
        clearTimeout(timer);
      },
    };
  };
}

function entryScript(): string | undefined {
  const script = process.argv[1];
  if (!script) return undefined;
  try {
    return realpathSync(script);
  } catch {
    return script;
  }
}

export function createRuntime(): Runtime {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(new DOMException("Interrupted", "AbortError")));
  process.once("SIGTERM", () => controller.abort(new DOMException("Interrupted", "AbortError")));
  return {
    env: process.env,
    fetch: globalThis.fetch,
    homedir,
    now: Date.now,
    openUrl: (url) => open(url),
    platform: process.platform,
    signal: controller.signal,
    sleep: (milliseconds) => abortableSleep(controller.signal, milliseconds),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    run: createCommandRunner(process.env),
    entryScript: entryScript(),
    spawn: createProcessSpawner(process.env, process.platform),
  };
}
