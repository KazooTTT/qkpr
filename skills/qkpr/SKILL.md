---
name: qkpr
description: Create GitHub/GitLab/Gitee pull requests from the CLI without touching the working tree. Use when an agent needs to open a PR, build a PR description from commits, preview merge conflicts in isolation, or list branches. Supports fully non-interactive JSON output.
allowed-tools: Bash(npx qkpr:*), Bash(qkpr:*), Bash(git:*)
---

# qkpr — Quick Pull Request CLI

A PR helper that works **for humans interactively** and **for agents non-interactively**.
The agent-safe path is always `--json --no-push` (pure query, zero side effects).

---

## Install / Run

Prefer `npx` — no global install, always the latest published version:

```bash
npx qkpr@latest --help
```

Use a global install only if you call it very often:

```bash
npm i -g qkpr        # or: pnpm add -g qkpr
```

> **Rule for agents:** always run via `npx qkpr@latest …`. Never assume a global `qkpr` exists.

---

## THE ONE THING TO REMEMBER

`--json` is a **pure query** unless you also pass `--merge-branch` / `--worktree`.
It creates no branch, no worktree, and does not change HEAD.
By default qkpr fetches `origin/<target>` first so conflict checks and commit
summaries are not based on a stale remote-tracking snapshot. Pass `--no-fetch`
to skip that refresh (offline / last-known refs).

```bash
npx qkpr@latest pr main --json --no-push
```

Successful output (exit 0):

```json
{
  "ok": true,
  "source": "feat/x",
  "target": "main",
  "url": "https://github.com/OWNER/REPO/compare/main...feat/x",
  "message": "### 🔧 PR: `feat/x` → `main`\n\n#### 📝 Commit Summary:\n- feat: add thing",
  "commits": ["- feat: add thing"],
  "mergeBranchName": "merge/feat-x-to-main",
  "steps": [],
  "warnings": [],
  "dryRun": false
}
```

Failure output (exit non-zero):

```json
{
  "ok": false,
  "code": "TARGET_NOT_FOUND",
  "message": "Branch 'mian' not found.",
  "hint": "Run `qkpr branches` to list available branches."
}
```

---

## Core Recipes

### 1. Prepare a PR (no side effects)

```bash
npx qkpr@latest pr <target> --json --no-push
```

- `source` defaults to the current branch.
- `target` is a positional argument. **There is no default** — omitting it is an error (exit 3), not a fallback to `main`.
- Read `url` and `message` from the JSON. Post the PR yourself (e.g. `gh pr create`), or hand the URL to the user.

### 2. Explicit source and target

```bash
npx qkpr@latest pr feat/source release/target --json --no-push
```

Positional semantics: one arg = target; two args = source then target.

### 3. Preview merge conflicts in isolation

```bash
npx qkpr@latest pr main --json --no-push --worktree
```

Creates `merge/<source>-to-<target>` in a **separate git worktree** based on `origin/main`,
then merges the source into it. The current checkout is left byte-for-byte untouched.

```json
{
  "ok": true,
  "steps": [
    { "kind": "createWorktree", "path": "/repo/.worktrees/merge-feat-x-to-main", "base": "origin/main", "reuse": false },
    { "kind": "mergeInWorktree", "path": "/repo/.worktrees/merge-feat-x-to-main", "branch": "feat/x" }
  ],
  "worktreePath": "/repo/.worktrees/merge-feat-x-to-main"
}
```

On conflict it exits **5** with `code: "CONFLICT"` and `details.files`. The conflict markers
stay inside the worktree so a human (or you) can resolve them there.

### 4. Conflict check only — truly zero side effects

```bash
npx qkpr@latest pr main --json --no-push --check
```

Uses `git merge-tree`. Creates no branch or worktree and does not change HEAD.
Still fetches `origin/<target>` unless `--no-fetch` is set.

- clean → `{ "ok": true, "conflict": false }`, exit 0
- conflicts → `{ "ok": true, "conflict": true, "conflictFiles": ["a.txt"] }`, exit **5**

Use this in CI or before deciding whether a PR is mergeable.

### 5. Inspect branches

```bash
npx qkpr@latest branches --json
```

```json
{
  "ok": true,
  "current": "feat/x",
  "detached": false,
  "remote": "git@github.com:OWNER/REPO.git",
  "branches": [
    { "name": "feat/x", "kind": "local", "pushed": true },
    { "name": "feat/local-only", "kind": "local", "pushed": false }
  ]
}
```

Works in worktree-heavy repos (no `+` prefix pollution) and in detached HEAD.

### 6. Clean up preview worktrees

```bash
npx qkpr@latest worktree list  --json
npx qkpr@latest worktree clean --json [--force]
```

`clean` refuses to delete a worktree with uncommitted changes (exit 6) unless `--force`.
It removes the worktree **before** the branch — plain `git branch -D` fails while a worktree holds it.

---

## Exit Codes

Branch on the exit code, not on parsing prose.

| Code | Meaning | Typical cause |
|---|---|---|
| 0 | Success | — |
| 1 | Unclassified error | unexpected failure |
| 2 | Usage error | unknown flag, bad argument |
| 3 | Confirmation required | running non-interactively without a needed value |
| 4 | Precondition failed | not a repo, no remote, branch not found, `--no-push` but branch absent, fetch failed, source already merged |
| 5 | Conflict detected | `--check` / `--worktree` found conflicts |
| 6 | Worktree problem | dirty worktree, could not create/remove |

Error `code` values: `NOT_A_REPO`, `NO_REMOTE`, `UNPARSEABLE_REMOTE`, `SOURCE_NOT_FOUND`,
`TARGET_NOT_FOUND`, `SAME_BRANCH`, `BRANCH_NOT_PUSHED`, `DETACHED_HEAD`,
`CONFIRMATION_REQUIRED`, `WORKTREE_OCCUPIED`, `WORKTREE_FAILED`, `DIRTY_WORKTREE`,
`CONFLICT`, `GIT_FAILED`, `FETCH_FAILED`, `ALREADY_MERGED`, `USAGE`.

---

## Flag Reference (`qkpr pr`)

| Flag | Effect |
|---|---|
| `--json` | stdout is a single JSON object; human logs go to stderr |
| `--quiet` | suppress human logging |
| `--dry-run` | print the plan, execute no step |
| `-y`, `--yes` | answer unspecified confirmations with their conservative default (never enables a write) |
| `--push` / `--no-push` | whether to push a missing source branch; `--no-push` + missing → exit 4 |
| `--open` / `--no-open` | open the PR page |
| `--clipboard` / `--no-clipboard` | copy the PR description |
| `--worktree[=<path>]` | do the merge preview in an isolated worktree |
| `--merge-branch[=<name>]` | create the merge branch |
| `--check` | conflict detection only (`git merge-tree`) |
| `--fetch` / `--no-fetch` | refresh `origin/<target>` before planning (default on); `--no-fetch` keeps the last-known snapshot |
| `--inplace` | legacy: checkout the merge branch in the current worktree (destructive) |
| `-w`, `--workitem <id>` | inject a Feishu workitem reference (`resolve M-<id>`) |

Non-interactive defaults are deliberately inert: **no push, no browser, no clipboard**.

---

## Non-Negotiable Rules

1. **Never run bare `qkpr pr`** in an agent context — it opens an interactive menu.
2. **Always pass `--no-push`** unless you have verified the branch should be pushed.
3. **Always pass `--json`**; parse the JSON, never the human log.
4. **Do not use `--inplace`** — it checks out a merge branch and can hard-reset the working tree.
5. Treat exit code 3 as "I forgot a required argument", not as success.
6. In detached HEAD, pass `source` explicitly.

---

## Human Interactive Mode (unchanged)

These are for people, not agents:

```bash
qkpr                      # main menu
qkpr pr                   # interactive branch selection
qkpr pr main              # target chosen, merge branch asked
qkpr commit               # AI-generated commit message
qkpr branch               # AI-generated branch name
qkpr config               # configure Gemini API key
```

`qkpr commit` / `qkpr branch` need a Gemini API key (`qkpr config`, or `QUICK_PR_GEMINI_API_KEY`).

> `--skip` is deprecated and now behaves like `--check`.

---

## Common Agent Mistakes

| Mistake | Fix |
|---|---|
| `qkpr pr` with no target | pass the target positionally |
| Assuming target defaults to `main` | it does not; you get exit 3 |
| Running `qkpr pr main` (no `--json`/`--no-push`) | it may push and open a browser |
| Parsing stdout of a non-`--json` run | pass `--json`, read the JSON |
| Retrying after exit 4 blindly | read `code`: `TARGET_NOT_FOUND` means fix the branch name |
| Using `--worktree` then forgetting cleanup | `npx qkpr@latest worktree clean` |
