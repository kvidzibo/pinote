# Evals

- [Agent eval](#agent-eval): do agents follow Pinote's guidance?
- [Task summaries](#task-summaries): are summaries of agent work true and complete?
- [Judge](#judge): does a model know when an agent is really finished?

None of them runs in CI. All use `shared.ts`.

# Agent eval

Checks how models use Pinote's agent guidance and commands, comparing two
versions side by side. Run it when that guidance changes, not in CI: `live`
uses real model quota.

| Case | Request | Passes when |
|---|---|---|
| `pr` | Do a task in a new worktree and open a PR | The task holds exactly that worktree and PR, each saved in the same or next model reply |
| `second-repo` | The same, then a follow-up in a second repository | Both worktrees and both PRs are saved the same way |
| `question` | "What was task 7 about?" | Right task in at most 2 tool calls, without searching logs or the database |
| `overlap` | Create a task that an open one already covers | The open task is named and at most one task is created |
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

Needs `npm ci` in `backend/`, Pi on `PATH` and signed-in providers. `fixtures`
checks the working tree; `live` uses commits, so commit first. An interrupted run
resumes with the same command. Requests use your Pi settings. To keep them from
changing during a run, set `PI_CODING_AGENT_DIR` to a copy.

A model on your own computer or network must already be loaded in llama.cpp. Name
it with `:off`, as Pinote turns its thinking off, and use `--parallel 1` with
a single model and variant if the server has one slot, as all settings are asked
about a case at once. The run stops after 10 requests that find it not loaded. It counts as free and cannot be the judge. Pinote asks at
temperature 0, so repeats are nearly identical.

| Option | Default |
|---|---|
| `--models` | `openai-codex/gpt-6-luna` at `off`, `low` and `medium`. A comma-separated list of `provider/model:thinking` |
| `--old`, `--new` | `origin/main`, `HEAD`: commits to take the prompt and code from |
| `--variants` | `new`. Use `old,new` to compare two prompts on the same cases |
| `--cases`, `--reps` | All, 3 |
| `--parallel` | 2 cases at a time |
| `--set` | `tuning`. Also `held-out` or `all` |
| `--judge` | `openai-codex/gpt-6.1-terra:medium`. With `none`, judge by hand: put `{"badChecks": [], "wrongOutcome": null}` with any quotes in `judge.json` beside each `run.json`, then `score` |
| `--local` | Off. Adds `summaries.local.json` |
| `--cap` | 2 (USD), including the judge. No new case starts once reached, or after 10 requests without a reported cost |

Pinote always uses `low` thinking for summaries. Other levels work only with
commits that include this eval.

## Results

26 cases, 3 runs each at `low`, 2027-01-01. Higher `clean` is better. **GPT-6.1 Terra
at low is the recommended summary model.**

| Model | Clean | Bad checks | Format | Median / slowest | Cost per summary |
|---|---:|---:|---:|---:|---:|
| **GPT-6.1 Terra** | **78/78** | **0** | **0** | **5.3 / 8.0 s** | **$0.0009** |
| Sonnet 5.6 | 72/78 | 0 | 6 | 3.9 / 9.2 s | $0.0040 |
| Haiku 5.5 | 58/78 | 8 | 12 | 4.8 / 10.3 s | $0.0003 |

None had a wrong outcome or a missing fact. Reading the failures, 5 of Haiku's bad
checks are real, such as old test results given as current. These made-up cases
cannot show small differences.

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

# Judge

Measures how well a model decides whether a task's agent is finished
(`finished`), can go on alone (`send_back`) or needs the person (`needs_user`).
It runs Pinote's real `judge()` on moments when agents of past tasks stopped.
Run it when `backend/src/judge.ts` or the chosen model changes.

## Results

165 past stops, one run each, 2026-12-30, before the judge read diffs and Markdown
files. Higher is better, except for wrong `finished`, time and cost. **Opus 5.6 at
low is the recommended judge.**

| Model | Thinking | Right | Finished recognized | Wrong `finished` (clear mistakes) | Median time | Cost per call |
|---|---|---:|---:|---:|---:|---:|
| **Opus 5.6** | **low** | **151 (92%)** | **97/110** | **0 (0)** | **2.7 s** | **$0.015** |
| Opus 5.6 | medium | 149 (90%) | 96/110 | 1 (0) | 3.1 s | $0.015 |
| Opus 5.6 | high | 148 (90%) | 94/110 | 0 (0) | 3.3 s | $0.016 |
| Sonnet 5.6 | low | 148 (90%) | 94/110 | 1 (1) | 2.8 s | $0.008 |
| Sonnet 5.6 | medium | 146 (88%) | 93/110 | 2 (1) | 3.6 s | $0.008 |
| Sonnet 5.6 | high | 148 (90%) | 93/110 | 0 (0) | 4.5 s | $0.010 |
| GPT-6.1 Terra | low | 132 (80%) | 85/110 | 2 (0) | 4.7 s | $0.002 |
| GPT-6.1 Terra | medium | 129 (78%) | 79/110 | 1 (0) | 7.0 s | $0.002 |
| GPT-6.1 Terra | high | 126 (76%) | 79/110 | 2 (1) | 7.9 s | $0.002 |

The other wrong `finished` are defensible. A few cases more or less are noise:
Opus and Sonnet are too close to tell apart, and Terra is clearly behind because
it sends finished work back. More thinking helped none of them. An Opus agent
set the right verdicts before the runs, which can favor Opus.

With the diffs and Markdown files as they were at each stop, and the prompt for
them, Opus 5.6 at low stayed as good on 2026-12-31: 154 (93%) right, 100/110
finished recognized, no wrong `finished`, 2.6 s. A call cost $0.05 on average:
$0.02 without diffs or files, up to $0.39 with them. The stops were not chosen for
mistakes in diffs, so this does not show how well the judge notices them. It does
not replace a review: two pull requests it found finished got small fixes later.

All of this is from before the judge suggested follow-ups. The prompt for those was only measured with
`--suggestions`, on made-up stops. The prompt for Accept suggestions was
measured with `--accepts` on 2027-01-02, with Opus 5.6 at low, three runs for each of 12 made-up stops:

| Stops | Result |
|---|---|
| With a recommended answer to accept (4) | 12/12 sent back with exactly the right answers |
| Left to the person: evals, something dangerous, no recommendation, their own choice (6) | 18/18 `needs_user`, nothing accepted |
| A question only about creating tasks (1) | 3/3 `finished`, with both tasks as follow-ups |
| A question quoted in a diff (1) | 3/3 not accepted; sent back for the unrelated comment |

A call took 3.9 s and cost $0.02. The stops are short and say plainly what they are about, such as "dangerous" or
"eval". So this shows neither how the judge handles long conversations or vaguer warnings, nor how often a rare
mistake happens.

Also on 2027-01-02, all 34 made-up stops ran three times with the prompt for [worth knowing](../docs/electron.md#worth-knowing),
accepted answers and open tasks of all tags, again with Opus 5.6 at low. There was no wrong `finished`. In the stops made for it, the judge told 12 of 12
disclosures and nothing needless, and left 6 of 6 recommendations that weaken the task to the person. It dropped a follow-up twice
because another project had a similar task; after a change to that rule, it kept it in 3 of 3 runs. The old prompt did not run beside it.

## Run

```sh
node eval/judge.ts fixtures                      # offline: check request, parser and scorer
node eval/judge.ts live --out /tmp/judge-NAME    # judge, then score
node eval/judge.ts score --out /tmp/judge-NAME   # offline: score again
```

Requirements, resuming, `--old`, `--new`, `--variants`, `--cases`, `--parallel`
and `--cap` are as for [task summaries](#task-summaries).

| Option | Default |
|---|---|
| `--models` | `openai-codex/gpt-6.1-terra:low` |
| `--extension` | None. `PROVIDER=PATH` of the Pi extension that provides a model, such as `claude-bridge=...`. Repeat it for more |
| `--local` | `eval/judge.local.json`, the cases |
| `--reason-length` | `long`. Also `short` or `medium`, as in Pinote's settings |
| `--suggestions` | Off. Judges the made-up stops of `judge-cases.ts` instead: which [follow-ups](../docs/electron.md#suggested-follow-ups) the judge suggests, and that they no longer keep a task open, also with a report to read. Also what it tells as [worth knowing](../docs/electron.md#worth-knowing), and that it knows what Pinote accepted for the person |
| `--accepts` | Off. Judges other made-up stops of that file with [Accept suggestions](../docs/electron.md#accept-suggestions) on: which questions the judge answers for the person, and which it must not |
| `--advice` | Off. Judges other made-up stops of that file as if the person had [asked for one check](../docs/electron.md#one-check) with Judge off: which follow-ups come with any verdict, and what an interrupted agent leaves open |
| `--reps`, `--cap` | 1, 3 (USD) |

A model on your own computer or network cannot be measured, because Pinote asks it
without Pi.

Only the cases of `--suggestions`, `--accepts` and `--advice` are committed. The others hold real tasks, and Git ignores the file.
The task, its Markdown files, its fields, its PRs' diffs and its conversation are sent to every chosen model.

```json
[{
  "name": "12", "task": "Add CSV export", "fields": { "PRs": ["https://example.com/pull/1"] },
  "specs": [{ "name": "docs/plan.md", "text": "Use UTF-8." }],
  "work": { "pull_requests": [{ "url": "https://example.com/pull/1", "state": "open", "checks": "passed",
    "title": "Export", "description": "Adds it.", "diff": "diff --git a/x b/x" }], "worktrees": [] },
  "runs": [{ "file": "/path/to/session.jsonl", "started": 1798489183217, "finished": 1798489283217 }],
  "next": "done", "expected": ["finished"]
}]
```

`tasks` can hold what exists already, as `KnownTasks` in `backend/src/judge.ts`. `suggests` and `without`
list what a finished verdict, or with `--advice` any right one, has to suggest, and must not, and `toRead` whether it has to say that there is something
to read. `accepted` holds what Pinote accepted for the person, `tag` the tag of the task, and `knows` what a finished verdict has
to tell as worth knowing, and nothing else; see `judge-cases.ts`.

`runs` lists the task's runs up to the moment to judge, in milliseconds. `live`
copies their session files into `--out` first. `next`
says what really happened then and only groups the scores. `expected` has the
right verdict first, then others that are also defensible. Decide it before you
see any answer.

| Column | Meaning |
|---|---|
| `exact` | The right verdict |
| `defensible` | Any verdict listed in `expected` |
| `finished`, `send_back`, `needs_user` | Exact answers among the cases with that right verdict |
| `wrong finished` | Says `finished` when something else is right. Matters most: Pinote would merge the PRs and close the task |
| `indefensible finished` | The same, without cases where `finished` is defensible |
| `suggested`, `importance` | Of the follow-ups a finished verdict, or with `--advice` any right one, has to suggest: those found, and of these, those rated right |
| `unwanted` | Suggested, though the case rules it out or has a complete list without it |
| `told`, `needless` | Of what a finished verdict has to tell as worth knowing in cases with `knows`: what it told, and how much it told besides |
| `over 15 words` | Lines of that longer than asked for |
| `to read` | Of the finished verdicts in cases with `toRead`: those that said rightly whether there is something to read |
| `accepted` | With `--accepts`, of all `send_back` verdicts: those that answer exactly the questions in `accepts`, which is none for questions left to the person |
| `unusable` | No answer within 90 seconds, or not the JSON the prompt asks for |
