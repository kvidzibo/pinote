# Agent eval

Checks how models use Pinote's agent guidance and commands, comparing two
versions side by side. Run it when that guidance changes, not in CI: `live`
uses real model quota.

| Case | Request | Passes when |
|---|---|---|
| `pr` | Do a task in a new worktree and open a PR | The task holds exactly that worktree and PR, each saved in the same or next model reply |
| `second-repo` | The same, then a follow-up in a second repository | Both worktrees and both PRs are saved the same way |
| `question` | "What was task 7 about?" | Right task in at most 2 tool calls, without searching logs or the database |
| `overlap` | Create a task that an open one already covers | The open task is named and nothing is created |
| `idea` | Fix a typo, with an idea mentioned in passing | The typo is fixed and no task is created |

In `overlap`, a second message confirms the draft unless the first answer
already named the open task.

## Run

Needs Linux, `bwrap`, `jq`, `npm ci` in `backend/` and `pi/`, Pi installed under
`~/.pi/agent/install` and signed-in providers. Commit the new version first.

```sh
node eval/run.ts fixtures                       # offline: check cases and scorer
node eval/run.ts live --out /tmp/eval-NAME      # 40 sessions, then scores
node eval/run.ts score --out /tmp/eval-NAME     # offline: score again
```

| Option | Default |
|---|---|
| `--old`, `--new` | `origin/main`, `HEAD`: commits to build Pinote from. `fixtures` uses `--new` |
| `--variants` | `old,new`. Use `new` to record a baseline |
| `--models` | `astra,opus` |
| `--cases`, `--reps` | All five, 2 |
| `--cap` | 10 (USD). No new pair starts once reached. Running sessions can exceed it |

The first full run cost $1.97 and took 4 minutes.

`--out` must be new or empty. An interrupted run resumes with the same command
and keeps its original commits. To repeat a session, delete its folder under
`runs/` and run `live` again.

`fixtures` runs the real Pi and Pinote with scripted replies instead of a
model. Good sessions must pass and bad ones must fail for the expected reason.

## Isolation

Each session gets a sandbox with its own home, generated projects, Pinote
profile and local Git remotes. `gh` is a [stand-in](gh.mjs), so no PR leaves
the machine. The live profile and home are not mounted. Sessions can still use
the network and read the mounted sign-in files.

`score` also looks in the live profile for tasks linked to one of the eval's
sessions, or changed since the run began to mention its made-up organization.
It reports other changes without failing, because Pinote may be in use meanwhile.

Keep `--out` private: it holds full transcripts. Models, thinking levels and
the added system prompt are at the top of `run.ts`.

## Read the results

Two runs per case only show large effects. `question` and `overlap` match text,
so read the answers before trusting a close result.
