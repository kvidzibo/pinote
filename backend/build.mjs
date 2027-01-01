import { build } from 'esbuild';
import { lstatSync, rmSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
// Commands may run from dist during a build, so build beside it and then replace
// one file at a time: each rename is atomic, while swapping folders leaves a gap.
const staged = await mkdtemp('dist-');
process.on('exit', () => rmSync(staged, { recursive: true, force: true }));
const options = { metafile: true, bundle: true, platform: 'node', target: 'node22.19' };
// Each command is a small launcher and the worker it starts, which has the rest.
const builds = await Promise.all([
  build({
    ...options, format: 'esm', outdir: staged, outExtension: { '.js': '.mjs' },
    entryPoints: { cli: 'src/cli-entry.ts', bridge: 'src/bridge-entry.ts', 'cli-worker': 'src/cli-worker.ts', 'bridge-worker': 'src/bridge-worker.ts' },
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  }),
  build({ ...options, format: 'cjs', entryPoints: ['src/temporal.cjs'], outfile: `${staged}/temporal.cjs` }),
]);
// Electron copies dist without the npm bin links. Give queue sessions the
// matching CLI even when the desktop was launched without a shell profile.
for (const name of ['background_tab.py', 'provider-probe.mjs']) await copyFile(`src/${name}`, `${staged}/${name}`);
await mkdir(`${staged}/bin`);
await writeFile(`${staged}/bin/pinote`, '#!/usr/bin/env -S node --disable-warning=ExperimentalWarning\nimport("../cli.mjs");\n', { mode: 0o755 });
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const bundled = new Set(builds.flatMap(result => Object.keys(result.metafile.inputs).map(path => /^(node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1]).filter(Boolean)));
const notices = [];
for (const [path, entry] of Object.entries(lock.packages)) {
  if (!bundled.has(path)) continue;
  for (const file of (await readdir(path)).filter(name => /^licen[cs]e(?:\.|$)/i.test(name))) {
    notices.push(`${path} ${entry.version}\n${await readFile(`${path}/${file}`, 'utf8')}`);
  }
}
await writeFile(`${staged}/THIRD_PARTY_NOTICES.txt`, notices.join('\n\n---\n\n'));
// Launchers go last, so they never start a worker that is not there yet.
const launchers = ['cli.mjs', 'bridge.mjs'];
const files = (await readdir(staged, { recursive: true })).filter(name => name !== 'bin' && !launchers.includes(name)).concat(launchers);
// A link to another folder is replaced, never written through.
for (const folder of ['dist', 'dist/bin']) {
  if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === false) await rm(folder);
  await mkdir(folder, { recursive: true });
}
for (const name of files) await rename(`${staged}/${name}`, `dist/${name}`);
for (const name of await readdir('dist', { recursive: true })) {
  if (name !== 'bin' && !files.includes(name)) await rm(`dist/${name}`, { recursive: true, force: true });
}
