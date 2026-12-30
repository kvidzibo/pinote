import { build } from 'esbuild';
import { copyFile, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
const options = { metafile: true, bundle: true, platform: 'node', target: 'node22.19' };
// Each command is a small launcher and the worker it starts, which has the rest.
const builds = await Promise.all([
  build({
    ...options, format: 'esm', outdir: 'dist', outExtension: { '.js': '.mjs' },
    entryPoints: { cli: 'src/cli-entry.ts', bridge: 'src/bridge-entry.ts', 'cli-worker': 'src/cli-worker.ts', 'bridge-worker': 'src/bridge-worker.ts' },
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  }),
  build({ ...options, format: 'cjs', entryPoints: ['src/temporal.cjs'], outfile: 'dist/temporal.cjs' }),
]);
// Electron copies dist without the npm bin links. Give queue sessions the
// matching CLI even when the desktop was launched without a shell profile.
for (const name of ['worker_tab.py', 'provider-probe.mjs']) await copyFile(`src/${name}`, `dist/${name}`);
await mkdir('dist/bin');
await writeFile('dist/bin/pinote', '#!/usr/bin/env -S node --disable-warning=ExperimentalWarning\nimport("../cli.mjs");\n', { mode: 0o755 });
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const bundled = new Set(builds.flatMap(result => Object.keys(result.metafile.inputs).map(path => /^(node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1]).filter(Boolean)));
const notices = [];
for (const [path, entry] of Object.entries(lock.packages)) {
  if (!bundled.has(path)) continue;
  for (const file of (await readdir(path)).filter(name => /^licen[cs]e(?:\.|$)/i.test(name))) {
    notices.push(`${path} ${entry.version}\n${await readFile(`${path}/${file}`, 'utf8')}`);
  }
}
await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n---\n\n'));
