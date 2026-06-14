import { spawn } from "node:child_process";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class GitError extends Error {
  constructor(
    message: string,
    public readonly result: GitResult,
    public readonly args: string[],
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitExecOptions {
  /** Working directory to run git in. Defaults to process.cwd(). */
  cwd?: string;
  /** If true, a non-zero exit code does not throw; the result is returned. */
  allowFailure?: boolean;
  /** Text written to the child's stdin (e.g. for `hash-object --stdin`). */
  input?: string;
}

/**
 * Run the system `git` binary with the given arguments.
 *
 * We deliberately shell out to the user's installed git so that we get full
 * fidelity for complex operations (rebase --onto, hooks, signing, credentials)
 * and respect their existing git configuration.
 */
export function git(args: string[], options: GitExecOptions = {}): Promise<GitResult> {
  const { cwd = process.cwd(), allowFailure = false, input } = options;

  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: process.env });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    child.on("error", (err) => reject(err));

    if (input !== undefined) {
      child.stdin.write(input);
      child.stdin.end();
    }

    child.on("close", (code) => {
      const result: GitResult = { stdout, stderr, code: code ?? -1 };
      if (code !== 0 && !allowFailure) {
        reject(new GitError(`git ${args.join(" ")} failed (exit ${code}): ${stderr.trim()}`, result, args));
        return;
      }
      resolve(result);
    });
  });
}

/** Convenience: run git and return trimmed stdout, throwing on failure. */
export async function gitText(args: string[], options: GitExecOptions = {}): Promise<string> {
  const { stdout } = await git(args, options);
  return stdout.trim();
}

/**
 * Run git with the parent process's stdio inherited, so output streams straight
 * to the terminal with native colors, paging, and interactivity. Used for
 * pass-through commands like `gs status`. Resolves with git's exit code; never
 * throws on a non-zero exit (the caller propagates the code).
 */
export function gitPassthrough(args: string[], cwd = process.cwd()): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: process.env, stdio: "inherit" });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => resolve(code ?? -1));
  });
}
