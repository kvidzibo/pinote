import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { settingsList } from './settings-list.mjs';
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
// The commit count increases with every merge, so branches need no version of their own. The commit identifies the build.
let version = '0.0.0';
try {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  version = `0.${git('rev-list', '--count', 'HEAD')}.0+${git('describe', '--always', '--dirty', '--exclude=*', '--abbrev=8')}`;
} catch (error) { console.warn(`Cannot read the version from Git: ${error.message}`); }
console.log(`Building Pinote desktop ${version}`);
const settings = JSON.stringify(settingsList());
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
execFileSync(process.execPath, ['build.mjs'], { cwd: fileURLToPath(new URL('../backend/', import.meta.url)), stdio: 'inherit' });
await cp('../backend/dist', 'dist/pinote-backend', { recursive: true });
// The watcher scheduler and its bundled watchers run from real files beside the backend.
const service = { bundle: true, platform: 'node', format: 'esm', target: 'node22', metafile: true,
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } };
const watcherFiles = await readdir('../pi/watchers');
const watchers = watcherFiles.filter(name => name.endsWith('.mjs'));
const [served, watched] = await Promise.all([
  build({ ...service, entryPoints: ['../pi/watcher-host.ts'], outfile: 'dist/pinote-backend/service/watcher-host.mjs' }),
  build({ ...service, banner: {}, entryPoints: watchers.map(name => `../pi/watchers/${name}`), outdir: 'dist/pinote-backend/service/watchers', outExtension: { '.js': '.mjs' } }),
  build({ entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22', define: { SETTINGS_LIST: settings, PINOTE_VERSION: JSON.stringify(version) } }),
  build({ entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' }),
  build({ entryPoints: ['src/image.ts'], outfile: 'dist/image.js', bundle: true, platform: 'browser', target: 'chrome132' }),
  build({ entryPoints: ['src/renderer.ts'], outfile: 'dist/renderer.js', bundle: true, define: { SETTINGS_LIST: settings }, platform: 'browser', target: 'chrome132' }),
]);
await Promise.all(watchers.map(name => chmod(`dist/pinote-backend/service/watchers/${name}`, 0o755)));
// Parameter declarations are read from beside each script.
await Promise.all(watcherFiles.filter(name => name.endsWith('.params.json')).map(name => cp(`../pi/watchers/${name}`, `dist/pinote-backend/service/watchers/${name}`)));
await cp('src/index.html', 'dist/index.html');
await cp('src/image.html', 'dist/image.html');
await cp('src/style.css', 'dist/style.css');
await cp('icons', 'dist/icons', { recursive: true });
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const notices = [];
for (const [path, entry] of Object.entries(lock.packages)) {
  if (!path || entry.dev) continue;
  const licenses = (await readdir(path)).filter(name => /^licen[cs]e(?:\.|$)/i.test(name));
  for (const file of licenses) notices.push(`${path} ${entry.version}\n${await readFile(`${path}/${file}`, 'utf8')}`);
  // A package shipped without its license text gets the upstream copy kept here, when there is one.
  const upstream = licenses.length ? null : await readFile(`src/licenses/${path.replace(/^.*node_modules\//, '')}.txt`, 'utf8').catch(() => null);
  if (upstream !== null) notices.push(`${path} ${entry.version}\n${upstream}`);
}
const bundled = new Set([served, watched].flatMap(result => Object.keys(result.metafile.inputs).map(path => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1]).filter(Boolean)));
for (const path of [...bundled].sort()) {
  const { name, version } = JSON.parse(await readFile(`${path}/package.json`, 'utf8'));
  const files = (await readdir(path)).filter(name => /^licen[cs]e(?:\.|$)/i.test(name)).map(file => `${path}/${file}`);
  // A package shipped without its license text needs the upstream copy here; fail otherwise.
  if (!files.length) files.push(`src/licenses/${name}.txt`);
  for (const text of await Promise.all(files.map(file => readFile(file, 'utf8')))) notices.push(`${path.replace(/^.*node_modules\//, 'node_modules/')} ${version}\n${text}`);
}
// The lucide-* icons are recoloured copies. `kitty.svg` is Lucide's cat with a prompt for a face, and
// `chip-sparkle.svg` and `bubble-sparkle.svg` are Lucide's cpu and message-square outlines with a sparkle.
// `bot-alert.svg` is Lucide's bot with an exclamation mark for a face.
// `link-play.svg` joins half of Lucide's link-2 to a play triangle.
// `boosted-plane.svg`, `oak-tree.svg`, `pilcrow.svg` and `round-flask.svg` follow Lucide's send, tree-deciduous, pilcrow and flask-round.
// Pinote's own icons and Simple Icons' `kitty-logo.svg` (CC0-1.0) need no notice.
notices.push(`icons/lucide-*.svg, icons/bot-alert.svg, icons/kitty.svg, icons/chip-sparkle.svg, icons/bubble-sparkle.svg, icons/link-play.svg, icons/boosted-plane.svg, icons/oak-tree.svg, icons/pilcrow.svg, icons/round-flask.svg (Lucide 0.460.0)\n${await readFile('src/licenses/lucide.txt', 'utf8')}`);
notices.push(await readFile('src/licenses/pi-extensions.txt', 'utf8'));
await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n---\n\n'));
