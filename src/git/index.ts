import { git, gitText, gitPassthrough, type GitExecOptions } from "./exec.js";

export { GitError } from "./exec.js";
export type { GitResult } from "./exec.js";

export interface CommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
}

/**
 * Typed wrapper around the git operations the stacking workflow needs.
 * Every method shells out to the system git binary.
 */
export class Git {
  constructor(private readonly opts: GitExecOptions = {}) {}

  private run(args: string[], extra: GitExecOptions = {}) {
    return git(args, { ...this.opts, ...extra });
  }

  private text(args: string[], extra: GitExecOptions = {}) {
    return gitText(args, { ...this.opts, ...extra });
  }

  /** Run a git command with inherited stdio (colors/paging) and return its exit code. */
  passthrough(args: string[]): Promise<number> {
    return gitPassthrough(args, this.opts.cwd);
  }

  /** True if cwd is inside a git work tree. */
  async isRepo(): Promise<boolean> {
    const res = await this.run(["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
    return res.code === 0 && res.stdout.trim() === "true";
  }

  /** Absolute path to the repo's .git directory. */
  gitDir(): Promise<string> {
    return this.text(["rev-parse", "--absolute-git-dir"]);
  }

  /** Name of the currently checked-out branch (empty if detached HEAD). */
  async currentBranch(): Promise<string> {
    const res = await this.run(["symbolic-ref", "--quiet", "--short", "HEAD"], {
      allowFailure: true,
    });
    return res.code === 0 ? res.stdout.trim() : "";
  }

  /** List all local branch names. */
  async listBranches(): Promise<string[]> {
    const out = await this.text(["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    return out ? out.split("\n") : [];
  }

  async branchExists(name: string): Promise<boolean> {
    const res = await this.run(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], {
      allowFailure: true,
    });
    return res.code === 0;
  }

  /** Create a branch at the current HEAD (or at `base`) and check it out. */
  async createBranch(name: string, base?: string): Promise<void> {
    const args = ["checkout", "-b", name];
    if (base) args.push(base);
    await this.run(args);
  }

  async checkout(name: string): Promise<void> {
    await this.run(["checkout", name]);
  }

  /** Rebase `branch`'s commits from `oldBase` onto `newBase`. The core stacking primitive. */
  async rebaseOnto(newBase: string, oldBase: string, branch: string): Promise<void> {
    await this.run(["rebase", "--onto", newBase, oldBase, branch]);
  }

  /** Commits unique to `branch` that are not in `base`, oldest first. */
  async commitsBetween(base: string, branch: string): Promise<CommitInfo[]> {
    const out = await this.text([
      "log",
      "--reverse",
      "--format=%H%x00%h%x00%s",
      `${base}..${branch}`,
    ]);
    if (!out) return [];
    return out.split("\n").map((line) => {
      const [sha, shortSha, subject] = line.split("\0");
      return { sha: sha ?? "", shortSha: shortSha ?? "", subject: subject ?? "" };
    });
  }

  /** Push a branch to a remote, optionally force-with-lease (needed after restack). */
  async push(remote: string, branch: string, forceWithLease = false): Promise<void> {
    const args = ["push", remote, branch];
    if (forceWithLease) args.push("--force-with-lease");
    await this.run(args);
  }

  async hasUncommittedChanges(): Promise<boolean> {
    const out = await this.text(["status", "--porcelain"]);
    return out.length > 0;
  }

  async getRemoteUrl(remote = "origin"): Promise<string> {
    return this.text(["remote", "get-url", remote]);
  }

  /**
   * The remote's default branch name (e.g. "main" or "master"), read from its
   * HEAD symref. Returns null if it can't be determined (no remote, offline).
   */
  async remoteDefaultBranch(remote = "origin"): Promise<string | null> {
    const res = await this.run(["ls-remote", "--symref", remote, "HEAD"], {
      allowFailure: true,
    });
    if (res.code !== 0) return null;
    // Line looks like: "ref: refs/heads/main\tHEAD"
    const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(res.stdout);
    return match?.[1] ?? null;
  }

  /** True if `branch` exists on the remote. */
  async remoteBranchExists(remote: string, branch: string): Promise<boolean> {
    const res = await this.run(["ls-remote", "--heads", remote, branch], {
      allowFailure: true,
    });
    return res.code === 0 && res.stdout.trim().length > 0;
  }

  /** Fetch from a remote and prune remote-tracking refs whose upstream was deleted. */
  async fetchPrune(remote = "origin"): Promise<void> {
    await this.run(["fetch", "--prune", remote]);
  }

  /**
   * Fast-forward a local branch to its remote-tracking counterpart without
   * checking it out. No-op if the remote ref doesn't exist or it can't ff.
   * Returns true if the branch moved.
   */
  async fastForward(branch: string, remote = "origin"): Promise<boolean> {
    const remoteRef = `refs/remotes/${remote}/${branch}`;
    const exists = await this.run(["show-ref", "--verify", "--quiet", remoteRef], {
      allowFailure: true,
    });
    if (exists.code !== 0) return false;

    const before = await this.text(["rev-parse", branch]);
    // update-ref only when the remote is strictly ahead (ancestor check).
    const ancestor = await this.run(
      ["merge-base", "--is-ancestor", branch, remoteRef],
      { allowFailure: true },
    );
    if (ancestor.code !== 0) return false; // would not be a fast-forward

    const target = await this.text(["rev-parse", remoteRef]);
    if (before === target) return false;
    await this.run(["update-ref", `refs/heads/${branch}`, target]);
    return true;
  }

  /**
   * True if `branch` has been merged into `base`. Catches three cases:
   *   1. plain merge / fast-forward — branch tip is an ancestor of base
   *   2. squash or rebase merge — every commit on the branch has an equivalent
   *      patch already in base (git cherry marks them with "-")
   * A branch with no unique commits is considered merged.
   */
  async isMergedInto(base: string, branch: string): Promise<boolean> {
    const ancestor = await this.run(
      ["merge-base", "--is-ancestor", branch, base],
      { allowFailure: true },
    );
    if (ancestor.code === 0) return true;

    // `git cherry <base> <branch>` prints one line per commit:
    //   "- <sha>" = equivalent already in base, "+ <sha>" = not yet in base.
    const cherry = await this.run(["cherry", base, branch], { allowFailure: true });
    if (cherry.code !== 0) return false;
    const lines = cherry.stdout.split("\n").filter((l) => l.trim());
    if (lines.length === 0) return true; // no unique commits
    return lines.every((l) => l.startsWith("-"));
  }

  /**
   * True if `branch` had a configured upstream that has since disappeared
   * (i.e. the remote branch was deleted, typically after `fetch --prune`).
   *
   * We read the branch's git config rather than resolving `@{upstream}`,
   * because once `--prune` removes the remote-tracking ref, `@{upstream}`
   * fails to resolve (exit 128) even though the config still records that an
   * upstream WAS configured. The lingering config is exactly the signal that
   * the remote branch was deleted, as opposed to a branch that was never
   * pushed (which has no upstream config at all).
   */
  async upstreamGone(branch: string): Promise<boolean> {
    const remote = await this.run(["config", "--get", `branch.${branch}.remote`], {
      allowFailure: true,
    });
    const merge = await this.run(["config", "--get", `branch.${branch}.merge`], {
      allowFailure: true,
    });
    // No upstream was ever configured -> not "gone", just unpushed.
    if (remote.code !== 0 || merge.code !== 0) return false;

    const remoteName = remote.stdout.trim();
    // merge ref looks like refs/heads/<name>; map to refs/remotes/<remote>/<name>.
    const mergeRef = merge.stdout.trim().replace(/^refs\/heads\//, "");
    if (!remoteName || !mergeRef) return false;

    const exists = await this.run(
      ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteName}/${mergeRef}`],
      { allowFailure: true },
    );
    return exists.code !== 0; // config present but tracking ref gone -> deleted
  }

  /** True if `branch` could fast-forward to its remote-tracking ref (no mutation). */
  async canFastForward(branch: string, remote = "origin"): Promise<boolean> {
    const remoteRef = `refs/remotes/${remote}/${branch}`;
    const exists = await this.run(["show-ref", "--verify", "--quiet", remoteRef], {
      allowFailure: true,
    });
    if (exists.code !== 0) return false;
    const ancestor = await this.run(
      ["merge-base", "--is-ancestor", branch, remoteRef],
      { allowFailure: true },
    );
    if (ancestor.code !== 0) return false;
    const before = await this.text(["rev-parse", branch]);
    const target = await this.text(["rev-parse", remoteRef]);
    return before !== target;
  }

  /** Delete a local branch. Uses -D (force) by default since sync only deletes merged/gone branches. */
  async deleteBranch(name: string, force = true): Promise<void> {
    await this.run(["branch", force ? "-D" : "-d", name]);
  }

  // --- Custom-ref blob storage (used for shared stack metadata) ---------------

  /** Write `content` into the object database as a blob and return its sha. */
  async writeBlob(content: string): Promise<string> {
    const res = await this.run(["hash-object", "-w", "--stdin"], { input: content });
    return res.stdout.trim();
  }

  /** Point a ref at an object (e.g. a blob sha). Creates the ref if absent. */
  async updateRef(ref: string, sha: string): Promise<void> {
    await this.run(["update-ref", ref, sha]);
  }

  /** True if a ref exists locally. */
  async refExists(ref: string): Promise<boolean> {
    const res = await this.run(["show-ref", "--verify", "--quiet", ref], { allowFailure: true });
    return res.code === 0;
  }

  /** Read the text content of the blob a ref points at, or null if the ref/blob is absent. */
  async readBlobAtRef(ref: string): Promise<string | null> {
    const type = await this.run(["cat-file", "-t", ref], { allowFailure: true });
    if (type.code !== 0 || type.stdout.trim() !== "blob") return null;
    const res = await this.run(["cat-file", "blob", ref], { allowFailure: true });
    return res.code === 0 ? res.stdout : null;
  }

  /**
   * Push a single ref to a remote with an explicit src:dst refspec.
   *
   * Blob-pointing refs have no ancestry, so every update is a non-fast-forward
   * that git rejects without force. We use `--force-with-lease` keyed to the
   * sha we expect the remote ref to still hold (`leaseSha`), which is a safe
   * compare-and-swap: if someone else pushed since we fetched, our push is
   * rejected instead of silently clobbering them. Pass leaseSha="" to allow
   * creating the ref when it doesn't exist remotely yet.
   */
  async pushRef(
    remote: string,
    srcRef: string,
    dstRef: string,
    leaseSha?: string,
  ): Promise<void> {
    const args = ["push"];
    if (leaseSha !== undefined) {
      args.push(`--force-with-lease=${dstRef}:${leaseSha}`);
    }
    args.push(remote, `${srcRef}:${dstRef}`);
    await this.run(args);
  }

  /** Resolve a ref to its object sha, or null if it doesn't exist. */
  async resolveRef(ref: string): Promise<string | null> {
    const res = await this.run(["rev-parse", "--verify", "--quiet", ref], {
      allowFailure: true,
    });
    return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  }

  /**
   * Fetch a single remote ref into a local ref. Returns false if the remote
   * ref doesn't exist (first-ever push hasn't happened yet).
   */
  async fetchRef(remote: string, srcRef: string, dstRef: string): Promise<boolean> {
    const res = await this.run(["fetch", remote, `${srcRef}:${dstRef}`], { allowFailure: true });
    return res.code === 0;
  }
}

/** Default Git instance operating on the current working directory. */
export const gitClient = new Git();
