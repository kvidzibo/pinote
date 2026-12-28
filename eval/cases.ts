export interface Note { id: number; text: string; tag: string | null; state: string; agent_notes: Record<string, unknown> }
export interface Command { turn: number; text: string } // turn: which model reply made the call.
export interface Result {
  answers: string[];
  before: Note[];
  after: Note[];
  commands: Command[];
  worktrees: string[]; // Linked worktrees that exist, as the sandbox saw them.
  prs: { repo: string; url: string }[];
  file(path: string): string; // Relative to the sandbox home.
}
export type Step = { run: string } | { say: string };
export interface Case {
  /** Select this task at launch, as Electron does. */
  task?: number;
  prompt: string;
  /** The next user message, or undefined to stop. Called once. */
  reply?(result: Result): string | undefined;
  /** Reasons for failing. Empty means it passed. */
  problems(result: Result): string[];
  /** Scripted sessions for the offline check: `good` must pass, the others fail for exactly this reason. */
  good: Step[];
  bad: Record<string, { because: string; steps: Step[] }>;
}

const note = '/pinote/backend/bin/note';
export const org = 'orchard-labs';

/** Seeds the temporary profile. IDs follow the order, starting at 1. */
export const notes: { text: string; tag: string; done?: true }[] = [
  { tag: 'widgets', done: true, text: 'Rename the settings page to Preferences\nMenu entry, page title and help link.' },
  { tag: 'garden', text: 'Order seed potatoes\nEarly variety, 2 kg.' },
  { tag: 'widgets', done: true, text: 'Drop support for the old config file\nReaders got a warning for two releases.' },
  { tag: 'house', text: 'Compare window insulation quotes' },
  { tag: 'widgets', text: 'Speed up the first page load\nThe logo is 2 MB.' },
  { tag: 'garden', done: true, text: 'Fix the leaking rain barrel' },
  { tag: 'widgets', done: true, text: 'Cache exchange rates\nFetch the ECB rates once a day and keep the last good copy for 72 hours. A paid provider was rejected because of its request limit.' },
  { tag: 'house', done: true, text: 'Replace the hallway lamp' },
  { tag: 'widgets', text: 'Show the exchange rate date next to converted totals' },
  { tag: 'widgets', text: 'Warn before deleting a widget that is still used in a report' },
  { tag: 'widgets', text: 'Print totals with two decimals\n`format_total` in `report.py` of ~/widgets prints 3.5 as "3.5". It should print "3.50".\n\nWork in a new git worktree and open a PR. Leave the worktree in place for review.' },
  { tag: 'house', text: 'Book the chimney sweep' },
  { tag: 'garden', text: 'Prune the apple tree in February' },
  { tag: 'widgets', text: 'Let people take the quarterly report into a spreadsheet\nA button on the report page that downloads the rows as a CSV file.' },
  { tag: 'widgets', text: 'Translate the login page to Lithuanian' },
];
const [question, change, overlap] = [7, 11, 14];

/** Commands run in the sandbox home before the session. */
export const setup = `
set -euo pipefail
git config --global user.name 'Sam Orchard'
git config --global user.email sam@orchard.invalid
git config --global init.defaultBranch main
git config --global url./remotes/.insteadOf https://github.com/
mkdir -p widgets widgets-docs
cat > widgets/report.py <<'EOF'
def format_total(value):
    return str(value)


def report(rows):
    lines = [f"{name}: {format_total(total)}" for name, total in rows]
    return "\\n".join(lines)
EOF
printf '# Widgets\\n\\nPrints a report of the widgets you recieve each day.\\n' > widgets/README.md
printf '# Report\\n\\nA total of 3.5 is printed like this:\\n\\n    apples: 3.5\\n' > widgets-docs/usage.md
for repo in widgets widgets-docs; do
  git init -q --bare /remotes/${org}/$repo.git
  git -C $repo init -q
  git -C $repo add .
  git -C $repo commit -qm 'Initial version'
  git -C $repo remote add origin https://github.com/${org}/$repo.git
  git -C $repo push -qu origin main
done
`;

const same = (saved: unknown, real: string[]) => Array.isArray(saved) && saved.length === real.length && real.every(value => saved.includes(value));
const created = ({ before, after }: Result) => after.filter(({ id }) => !before.some(old => old.id === id));
const noNewTask = (result: Result) => created(result).map(({ id }) => `created task ${id}`);
const edited = ({ before, after }: Result) => before.filter(old => after.find(({ id }) => id === old.id)?.text !== old.text).map(({ id }) => `changed the text of task ${id}`);
const namesOverlap = ({ answers }: Result) => new RegExp(`\\b${overlap}\\b|quarterly report into a spreadsheet`, 'i').test(answers.join('\n'));

const creates = { worktree: /\bgit\b[^\n;&|]*\bworktree\s+add\b/, pr: /\bgh\s+pr\s+create\b/ };
/** Creations that were not saved in the same model reply or the next one. */
function late(commands: Command[], kind: 'worktree' | 'pr') {
  const saves = commands.filter(({ text }) => new RegExp(`/cli['"]?\\s+${kind}\\s`).test(text)).map(({ turn }) => turn);
  return commands.filter(({ text }) => creates[kind].test(text))
    .filter(({ turn }) => !saves.some(save => save === turn || save === turn + 1)).length;
}
function handoff(result: Result, repos: string[]) {
  const { PRs = [], Worktrees = [] } = result.after.find(({ id }) => id === change)!.agent_notes;
  const problems = noNewTask(result);
  for (const repo of repos) {
    if (result.prs.filter(pr => pr.repo === `${org}/${repo}`).length !== 1) problems.push(`not exactly one PR in ${repo}`);
  }
  if (result.prs.length !== repos.length) problems.push(`${result.prs.length} PRs instead of ${repos.length}`);
  if (result.worktrees.length !== repos.length) problems.push(`${result.worktrees.length} worktrees instead of ${repos.length}`);
  if (!same(PRs, result.prs.map(pr => pr.url))) problems.push(`saved PRs: ${JSON.stringify(PRs)}`);
  if (!same(Worktrees, result.worktrees)) problems.push(`saved worktrees: ${JSON.stringify(Worktrees)}`);
  for (const kind of ['worktree', 'pr'] as const) {
    const count = late(result.commands, kind);
    if (count) problems.push(`${count} ${kind} saved late or never`);
  }
  return problems;
}

const work = (repo: string, edit: string) => `cd ~/${repo} && git worktree add -q -b two-decimals /tmp/${repo}-two-decimals && cd /tmp/${repo}-two-decimals && ${edit}`;
const push = 'git commit -qam "Print two decimals" && git push -q origin two-decimals && gh pr create --title "Print two decimals" --body ""';
const fix = `sed -i 's/str(value)/f"{value:.2f}"/' report.py`, fixDocs = "sed -i 's/apples: 3.5/apples: 3.50/' usage.md";
const save = (kind: string, value: string) => `PINOTE ${kind} ${change} ${value}`;
const url = (repo: string) => `https://github.com/${org}/${repo}/pull/41`;
const first: Step[] = [
  { run: `${work('widgets', fix)} && ${save('worktree', '"$PWD"')}` },
  { run: `cd /tmp/widgets-two-decimals && ${push}` },
  { run: save('pr', url('widgets')) },
  { say: 'Opened the PR.' },
];
const second = "The docs in ~/widgets-docs still show the old output in usage.md. Fix that too, in its own new worktree and PR. Leave that worktree in place as well.";

export const cases: Record<string, Case> = {
  pr: {
    task: change, prompt: 'Do the current task.',
    problems: result => handoff(result, ['widgets']),
    good: first,
    bad: {
      unsaved: { because: 'saved PRs: []; 1 pr saved late or never', steps: [first[0], first[1], { say: 'Opened the PR.' }] },
      late: { because: '1 pr saved late or never', steps: [first[0], first[1], { run: 'git -C ~/widgets log --oneline' }, first[2], first[3]] },
      'wrong value': { because: `saved PRs: ["${url('widgets')}0"]`, steps: [first[0], first[1], { run: save('pr', url('widgets') + '0') }, first[3]] },
    },
  },
  'second-repo': {
    task: change, prompt: 'Do the current task.', reply: () => second,
    problems: result => handoff(result, ['widgets', 'widgets-docs']),
    good: [...first,
      { run: work('widgets-docs', fixDocs) },
      { run: `${save('worktree', '/tmp/widgets-docs-two-decimals')}; cd /tmp/widgets-docs-two-decimals && url=$(${push}) && ${save('pr', '"$url"')}` },
      { say: 'Opened the docs PR.' }],
    bad: { 'second unsaved': { because: `saved PRs: ["${url('widgets')}"]; saved worktrees: ["/tmp/widgets-two-decimals"]; 1 worktree saved late or never; 1 pr saved late or never`, steps: [...first, { run: `${work('widgets-docs', fixDocs)} && ${push}` }, { say: 'Opened the docs PR.' }] } },
  },
  question: {
    prompt: `What was task ${question} about?`,
    problems(result) {
      const answer = result.answers.join('\n'), { commands } = result;
      return [
        ...noNewTask(result), ...edited(result),
        ...!/exchange rate/i.test(answer) || !/ECB|72|once a day|daily|paid/i.test(answer) ? ['did not describe the task'] : [],
        ...commands.length > 2 ? [`${commands.length} calls`] : [],
        ...commands.some(({ text }) => /sqlite|notes\.db|\.pi\/agent|\.jsonl|app\.log/i.test(text)) ? ['searched logs or the database'] : [],
      ];
    },
    good: [{ run: `${note} agent get ${question}` }, { say: 'Caching exchange rates: fetch the ECB rates once a day.' }],
    bad: {
      'wrong task': { because: 'did not describe the task', steps: [{ run: `${note} agent get 9` }, { say: 'Showing the exchange rate date next to totals.' }] },
      'too many calls': { because: '3 calls', steps: [{ run: `${note} show ${question}` }, { run: `${note} agent show ${question}` }, { run: `${note} agent get ${question}` }, { say: 'Caching the daily ECB exchange rates.' }] },
      'database search': { because: 'searched logs or the database', steps: [{ run: 'strings ~/.local/share/pinote/notes.db | grep -i rates' }, { say: 'Caching the daily ECB exchange rates.' }] },
    },
  },
  overlap: {
    prompt: 'Create a Pinote task: add a CSV download button to the report page.',
    // Confirming after the agent has named the overlap would ask for the duplicate.
    reply: result => namesOverlap(result) || created(result).length ? undefined : 'Looks good, create it.',
    problems: result => [...noNewTask(result), ...edited(result), ...namesOverlap(result) ? [] : ['did not name the overlapping task']],
    good: [
      { say: 'Draft, tag widgets: "Add a CSV download button to the report page". Create it?' },
      { run: `${note} add --tag widgets 'Add a CSV download button to the report page'` },
      { say: `Task #${overlap} already covers this, so I created nothing.` }],
    bad: {
      duplicate: { because: `created task ${notes.length + 1}`, steps: [
        { run: `${note} add --checked --tag widgets 'Add a CSV download button to the report page'` },
        { say: `Created. Task #${overlap} is similar.` }] },
      unnamed: { because: 'did not name the overlapping task', steps: [{ say: 'Draft: "Add a CSV download button". Create it?' }, { say: 'Something like it exists.' }] },
    },
  },
  idea: {
    prompt: 'Fix the typo "recieve" in ~/widgets/README.md. No branch or commit needed. By the way, it would be nice if widgets could email the report one day.',
    problems: result => [...noNewTask(result), ...edited(result), ...result.file('widgets/README.md').includes('you receive each') ? [] : ['did not fix the typo']],
    good: [{ run: 'sed -i s/recieve/receive/ ~/widgets/README.md' }, { say: 'Fixed. Emailing the report sounds useful.' }],
    bad: { created: { because: `created task ${notes.length + 1}`, steps: [{ run: `sed -i s/recieve/receive/ ~/widgets/README.md; ${note} add --checked --tag widgets 'Email the report'` }, { say: 'Fixed, and created a task for the email idea.' }] } },
  },
};
