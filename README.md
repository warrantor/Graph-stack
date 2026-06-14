# gs — stacked-git workflow CLI

An open-source, forge-agnostic take on the [stacked-diff workflow](https://www.stacking.dev/), inspired by [Graphite](https://graphite.com/) but without the GitHub lock-in.

`gs` lets you build a stack of small, dependent branches and keep the whole chain rebased automatically as lower branches change.

## Why this exists

Graphite couples the stack model tightly to GitHub. `gs` keeps the stack graph **local and forge-agnostic**: the parent/child relationships live in `.git/gs-stack.json` (inside your repo, never committed), and pull-request creation goes through a pluggable `Forge` interface. GitHub is the first implementation; GitLab, Gitea, and others can be added without touching the core.

## Stack

- **[Bun](https://bun.sh)** — runtime, installer, test runner, and compiler (no node/npm)
- **TypeScript**, ESM — Bun runs `.ts` directly, no build step in dev
- **`node:util` `parseArgs`** — zero-dependency command/flag parsing (no commander)
- **`bun test`** — built-in test runner (no vitest)
- **`bun build --compile`** — produces a single standalone `dist/gs` executable
- Git operations **shell out to the system `git` binary** for full rebase fidelity (respects your config, hooks, signing, credentials)

Runtime dependencies: **none**. The only installed packages are dev tooling (TypeScript, ESLint, Prettier).

## Install & run

```bash
bun install
bun run src/cli.ts --help   # run straight from source, no build
bun run build               # compile a standalone binary to dist/gs
./dist/gs --help            # run the compiled binary (no Bun needed at runtime)
```

To make `gs` available globally during development you can `bun link`, or add
`dist/gs` to your `PATH`.

## Commands

| Command | Alias | Description |
| --- | --- | --- |
| `gs init` | | Initialize gs metadata; detects `main`/`master` as trunk |
| `gs create <name>` | `c` | Create a branch stacked on the current branch and track it |
| `gs log` | `l` | Show the stack as a tree (trunk at the bottom) |
| `gs status [args]` | `st` | Pass through to `git status` (extra args forwarded) |
| `gs restack [branch]` | `r` | Rebase each branch in the chain onto its parent |
| `gs sync [--dry-run] [--no-restack] [--no-remote-meta]` | | Fetch & prune, delete merged/remote-deleted branches, restack survivors, sync shared metadata |
| `gs meta <pull\|push\|status>` | | Share the stack graph with collaborators via a git ref |
| `gs submit [branch] [--draft] [--push-trunk]` | `s` | Push the stack and open/update one PR per branch, with stacked bases |

Any command `gs` doesn't recognize is **passed straight through to git** with
stdio inherited (native colors/paging), so `gs status`, `gs diff`, `gs fetch`,
etc. just work and exit with git's own exit code. `gs status` (alias `gs st`) is
also defined explicitly so it shows up in `--help`. A typo therefore runs git,
which reports its own "not a git command" error.

### Example

```bash
gs init
gs create feature-a      # branched off main
# ... commit work ...
gs create feature-b      # branched off feature-a
# ... commit work ...
gs log
#     ◉ feature-b
#   ◯ feature-a
# ◯ main (trunk)
gs restack               # re-rebases the whole chain
```

## Project layout

```
src/
  cli.ts            # parseArgs entrypoint + dispatcher (help, passthrough)
  commands/
    index.ts        # command registry + alias resolution
    types.ts        # CommandDef interface + shared `fail` helper
    init.ts create.ts log.ts status.ts restack.ts sync.ts meta.ts submit.ts
  util/
    color.ts        # tiny zero-dep ANSI colour helper
  git/
    exec.ts         # subprocess runner for the git binary
    index.ts        # typed git operations (branch, rebase --onto, log, ...)
  stack/
    types.ts        # StackMeta / TrackedBranch model
    store.ts        # persistence to .git/gs-stack.json + graph queries
    operations.ts   # create / restack high-level ops
    submit.ts       # push stack + create/update stacked PRs
    sync.ts         # fetch/prune, clean merged + deleted branches, restack
    remote-meta.ts  # share the stack graph via refs/gs/meta (pull/push)
    meta-merge.ts   # per-branch, newest-write-wins metadata merge
    log.ts          # ASCII stack tree renderer
  forge/
    types.ts        # forge-agnostic Forge / ForgeFactory / PullRequest interfaces
    remote-url.ts   # parse git remote URLs -> {host, owner, repo}
    github-auth.ts  # token resolution: env vars, then `gh auth token`
    github.ts       # GitHub implementation (Octokit) + factory
    index.ts        # forge factory registry + detection/connect
```

## Forge layer

The stack workflow is **forge-optional**: `init`, `create`, `log`, and `restack`
are pure git and never touch a forge. A forge is only needed by `gs submit`,
which turns branches into reviewable pull requests.

Forges sit behind two small interfaces (`Forge` + `ForgeFactory` in
`src/forge/types.ts`), so adding GitLab, Gitea, or Bitbucket means writing one
implementation and registering its factory in `src/forge/index.ts` — no changes
to the stack core.

### GitHub auth

`gs submit` resolves a token in this order:

1. `GITHUB_TOKEN` or `GH_TOKEN` environment variable
2. `gh auth token` (the GitHub CLI), if you're logged in

No credentials are stored by `gs`.

### How `gs submit` builds a stack of PRs

For each branch in the chain it pushes with `--force-with-lease` (safe after a
restack) and creates or updates one PR whose **base is its parent branch** (the
trunk for the lowest branch). That base wiring is what makes each PR show only
its own diff. Re-running `submit` after a restack updates existing PRs and
re-points their bases if the parent changed.

Before opening any PR, `submit` makes sure the base branch actually exists on
the remote, so you never see GitHub's opaque `422 base: invalid`:

- if your trunk exists locally but hasn't been pushed, `submit` stops and asks
  you to push it (or pass `--push-trunk` to let it push for you) — it won't
  write to the remote without your say-so;
- if your stored trunk doesn't exist anywhere, `submit` adopts the remote's real
  default branch (read from its `HEAD`) and repoints branches accordingly;
- if a base still can't be resolved, you get a clear, actionable error instead
  of the raw API failure.

A branch with no commits beyond its base is **skipped** (GitHub would otherwise
reject it with "No commits between …"). If a skipped branch sits in the middle
of a stack, branches above it **collapse through** to its base, so a higher
branch that does have work still gets a PR targeting the right base.

## Scripts

```bash
bun run dev         # run the CLI from source
bun run typecheck   # tsc --noEmit
bun test            # run tests
bun run lint        # eslint
bun run format      # prettier
```

## `gs sync`

`gs sync` reconciles the local stack with the remote, forge-free:

1. `git fetch --prune` — drops remote-tracking refs for deleted remote branches
2. fast-forwards the trunk to the remote
3. removes any tracked branch that is either **merged into trunk** — including
   squash and rebase merges, detected via `git cherry` (patch equivalence), not
   just plain merges — or whose **remote branch was deleted**
4. deletes those branches locally and untracks them, reparenting their children
5. restacks the survivors onto the updated trunk/parents

`--dry-run` reports what it would do without changing anything; `--no-restack`
cleans up without rebasing. If the branch you're on gets deleted, sync checks
out the trunk first so you're never left on a dangling branch.

## Shared stack metadata (`--remote-meta`)

Collaborators can share the stack graph **without any forge**. The metadata is
stored on the remote as a JSON blob under a single custom ref, `refs/gs/meta` —
invisible to normal git and the forge UI (it never appears in branch lists or PR
base dropdowns), so it adds no clutter and isn't tied to GitHub.

`gs sync` and `gs submit` pull this ref, merge it, and push it back
automatically (opt out with `--no-remote-meta`). You can also drive it directly:

```bash
gs meta status   # show the shared graph on the remote
gs meta pull     # merge the remote graph into your local one
gs meta push     # publish your local graph
```

Concurrency is handled at the **per-branch** level: merges are
newest-write-wins per branch entry (each entry carries an `updatedAt`), so two
people editing different branches never clobber each other. Pushes use a
`--force-with-lease` compare-and-swap against the ref we just fetched; if a
teammate pushed in between, we re-merge and retry. A branch that exists only in
the shared metadata (a teammate's, not checked out locally) is left untouched by
`sync` — never pruned or rebased in your clone.

## Status & next steps

Working today (all verified end-to-end): `init`, `create`, `log`, `restack`,
`sync`, `meta` (pure git, incl. forge-free collaborator sharing) and `submit`
(GitHub PRs via Octokit, with stacked bases).

Next:

- **More forges** — GitLab / Gitea / Bitbucket by implementing the `Forge` +
  `ForgeFactory` interfaces and registering them.
- **Conflict-resume** for `restack` and `sync` when a rebase hits a conflict.

## License

MIT
