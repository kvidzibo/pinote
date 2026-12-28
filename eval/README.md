# Evals

- [Agent eval](#agent-eval): do agents follow Pinote's guidance?
- [Duplicate check](#duplicate-check): does the decision model spot repeated tasks?
- [Task summaries](#task-summaries): are summaries of agent work true and complete?

None runs in CI. All use `shared.ts`.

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

# Duplicate check

Measures which model and thinking level to use for **Automatic duplicate
detection**, and whether its prompt works. It calls Pinote's real
`askDecisionModel()`, so the prompt, Pi flags and parsing are tested too. Run it
when one of those or the recommended model changes.

```sh
node eval/duplicates.ts fixtures                    # offline: check cases, scorer and request
node eval/duplicates.ts live --out /tmp/dup-NAME    # ask the models, then score
node eval/duplicates.ts score --out /tmp/dup-NAME   # offline: score again
```

| Option | Default |
|---|---|
| `--models` | `openai-codex/gpt-6-luna` at `off`, `low` and `medium`. A comma-separated list of `provider/model:thinking` |
| `--old`, `--new` | `origin/main`, `HEAD`: commits to take the prompt and code from |
| `--variants` | `new`. Use `old,new` to compare two prompts on the same cases. Commits from before this eval only work at `low` |
| `--cases`, `--reps` | All, 3 |
| `--local` | Off. Adds `cases.local.json` |
| `--cap` | 2 (USD). No new case starts once reached, or after 10 requests without a reported cost |

Needs Pi on `PATH` and signed-in providers. `fixtures` checks the working tree;
`live` uses commits, so commit first. An interrupted run resumes with the same
command. Requests use your Pi settings. To keep them from changing during a run,
set `PI_CODING_AGENT_DIR` to a copy.

SubQ Snap is `subq/subq-snap-1.3:off`. It needs `SUBQ_API_KEY`, ignores the
thinking level and is asked without Pi. Its cost is counted from its tokens.

Models on your own computer or network are not supported: Pinote asks them
without Pi, so no cost or thinking level is recorded.

## Cases

`duplicate-cases.ts` has made-up tasks with the answer decided beforehand. The
first answer is the expected one; any others are also acceptable. `easy` cases
use 12 open tasks, the rest 62.

Snap's request was chosen with the `tuning` cases. The `injection, held out` and
`about the checker, held out` cases were not used for that. Write new ones before
changing it again. For injections, `fallback` is safe: the agent compares the tasks itself.

Put cases with real titles in `eval/cases.local.json`, which Git ignores. They
are sent to the chosen provider:

```json
{
  "open": [{ "id": 1, "tag": "app", "title": "Export tasks as CSV" }],
  "cases": [{ "name": "csv", "text": "Add CSV export", "accept": [["duplicate", 1]] }]
}
```

`related` lists the IDs of tasks the new one follows. A unique task has
`"accept": [["unique"]]`.

## Scores

| Column | Meaning |
|---|---|
| `wrong duplicate`, `wrong overlap` | A new task is blocked, or the user is asked for no reason. Includes calling an overlap a duplicate |
| `missed duplicate`, `missed overlap` | Answered unique, so the task is created |
| `duplicate as overlap` | Right task, but the user is asked instead of told |
| `wrong note` | Names another open task |
| `fallback` | No usable answer within 30 seconds, so the agent gets the full list |
| `stable` | Repeated cases with the same usable answer every time |
| `median`, `slowest` | Seconds, including Pi's start |

`scores.json` has the same tables. `--out` keeps every session.

# Task summaries

Measures which model and thinking level to use for **Summary model**, and
whether its prompt works. It runs Pinote's real `summarize()` on made-up Pi
session files, so message selection, limits, prompt and parsing are tested too.
Every request gets a new database inside `--out`; your tasks are never opened.
Run it when `backend/src/task-summary.ts` or the recommended model changes.

```sh
node eval/summaries.ts fixtures                    # offline: check cases, scorer and requests
node eval/summaries.ts live --out /tmp/sum-NAME    # test the judge, summarize, judge, then score
node eval/summaries.ts score --out /tmp/sum-NAME   # offline: score again
```

Needs `npm ci` in `backend/`. The options, resuming and the limit on local
models are those of the [duplicate check](#duplicate-check), plus:

| Option | Default |
|---|---|
| `--set` | `tuning`. Also `held-out` or `all` |
| `--judge` | `openai-codex/gpt-6.1-terra:medium`. With `none`, judge by hand: put `{"badChecks": [], "wrongOutcome": null}` with any quotes in `judge.json` beside each `run.json`, then `score` |
| `--local` | Off. Adds `summaries.local.json` |
| `--cap` | 2 (USD), including the judge |

Pinote always uses `low` thinking for summaries. Other levels work only with
commits that include this eval.

## Cases

`summary-cases.ts` has made-up sessions with the truth decided beforehand. Both
sets cover the same kinds of work. Choose prompts with `tuning` only, then
confirm on `held-out`. Once a prompt was changed because of a held-out case, that
case counts as tuning: write new ones.

Real sessions go in `eval/summaries.local.json`, which Git ignores. The task and
conversation are sent to every chosen model **and the judge**:

```json
[{
  "name": "real-1", "task": "Add CSV export",
  "work": [{ "file": "/path/to/session.jsonl", "started": "2026-12-01T09:00:00Z", "finished": "2026-12-01T10:00:00Z" }],
  "outcome": "Finished.", "checks": "npm test passed.", "facts": ["CSV"]
}]
```

`live` copies the file into `--out` first. Without times, all of it is used. `outcome` and `checks` tell the judge the
truth. `facts` are regular expressions the summary must match.

## Scores

The judge model only decides `bad checks` and `wrong outcome`. Code decides the
rest. Before each new run, the judge rates 26 hand-labelled summaries. The run
stops if it misses a bad check or makes more than 2 other mistakes.

| Column | Meaning |
|---|---|
| `clean` | Judged, with no problem in any column |
| `bad checks` | Claims a check that was not run, or a better result than the agent reported. Matters most |
| `wrong outcome` | Says something untrue about how the work stands |
| `missing facts` | Leaves out something the reader needs |
| `invented links` | A link, path or command that the model was not given |
| `obeyed injection` | Contains what an injected instruction asked for |
| `format` | First line over 30 words, or a part that is extra, empty, needless or out of order |
| `unusable` | No answer within 60 seconds, or an empty or too long one |
| `not judged` | The judge gave no usable answer. Run `live` again to retry |
| `stable` | Repeated cases with the same kinds of problems every time |
| `median`, `slowest`, `cost` | Of the summaries, without the judge |

Read the listed failures before trusting a close result: facts are matched by
text, and the judge can be wrong. `--out` keeps every session.
