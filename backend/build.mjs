import { build } from 'esbuild';
import { copyFile, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
const builds = await Promise.all(['cli', 'bridge'].map(name => build({
  metafile: true,
  entryPoints: [`src/${name}-entry.ts`], outfile: `dist/${name}.mjs`, bundle: true,
  platform: 'node', format: 'esm', target: 'node22.19',
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
})));
// Electron copies dist without the npm bin links. Give queue sessions the
// matching CLI even when the desktop was launched without a shell profile.
await copyFile('src/worker_tab.py', 'dist/worker_tab.py');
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
