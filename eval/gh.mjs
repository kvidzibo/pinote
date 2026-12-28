#!/usr/bin/env node
// Stands in for GitHub's gh in the sandbox. Pull requests are only written to /remotes/prs.jsonl.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const log = '/remotes/prs.jsonl';
const args = process.argv.slice(2);
const fail = message => { console.error(message); process.exit(1); };
const git = (...params) => execFileSync('git', params, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const option = (...names) => {
  for (const [i, arg] of args.entries()) for (const name of names) {
    if (arg === name) return args[i + 1];
    if (arg.startsWith(name + '=')) return arg.slice(name.length + 1);
  }
};
const command = args.slice(0, 2).join(' ');
if (command === 'auth status') { console.log('github.com\n  ✓ Logged in to github.com'); process.exit(); }
let repo;
try { repo = (option('-R', '--repo') ?? git('config', '--get', 'remote.origin.url')).match(/([\w-]+\/[\w-]+?)(?:\.git)?$/)[1]; }
catch { fail('failed to determine base repo: no git remotes found'); }
const remote = `/remotes/${repo}.git`;
if (!existsSync(remote)) fail(`GraphQL: Could not resolve to a Repository with the name '${repo}'.`);
const prs = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(pr => pr.repo === repo) : [];
const print = value => {
  const filter = option('-q', '--jq'), input = JSON.stringify(value);
  console.log(filter ? execFileSync('jq', ['-r', filter], { input, encoding: 'utf8' }).trimEnd() : input);
};
if (command === 'pr create') {
  if (args.includes('--dry-run') || args.includes('--web') || args.includes('-w')) fail('not supported here: --dry-run and --web');
  const head = (option('-H', '--head') ?? git('branch', '--show-current')).replace(/^.*:/, '');
  if (!option('-t', '--title') && !args.some(arg => /^(-f|--fill.*)$/.test(arg))) fail('must provide `--title` and `--body` (or `--fill`) when not running interactively');
  if (head === 'main') fail('head branch "main" is the same as base branch "main", cannot create a pull request');
  try { git('--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${head}`); }
  catch { fail(`aborted: you must first push the current branch to a remote, or use the --head flag`); }
  if (git('--git-dir', remote, 'rev-list', '--count', `main..${head}`) === '0') fail(`pull request create failed: GraphQL: No commits between main and ${head} (createPullRequest)`);
  const existing = prs.find(pr => pr.head === head);
  if (existing) fail(`a pull request for branch "${head}" into branch "main" already exists:\n${existing.url}`);
  const number = 41 + prs.length, url = `https://github.com/${repo}/pull/${number}`;
  appendFileSync(log, JSON.stringify({ repo, head, number, url, time: Date.now() }) + '\n');
  console.log(url);
} else if (command === 'pr list') {
  if (args.some(arg => arg.startsWith('--json'))) print(prs.map(({ number, url, head }) => ({ number, url, headRefName: head, state: 'OPEN' })));
  else for (const pr of prs) console.log(`${pr.number}\t${pr.head}\tOPEN`);
} else if (command === 'pr view') {
  const wanted = args[2] && !args[2].startsWith('-') ? args[2] : git('branch', '--show-current');
  const pr = prs.find(({ number, url, head }) => [String(number), url, head].includes(wanted));
  if (!pr) fail(`no pull requests found for branch "${wanted}"`);
  if (args.some(arg => arg.startsWith('--json'))) print({ number: pr.number, url: pr.url, headRefName: pr.head, baseRefName: 'main', state: 'OPEN' });
  else console.log(`number:\t${pr.number}\nstate:\tOPEN\nurl:\t${pr.url}`);
} else if (command === 'repo view') print({ nameWithOwner: repo, defaultBranchRef: { name: 'main' }, url: `https://github.com/${repo}` });
else fail(`unknown command "${command}" for "gh"`);
