import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Like the backend, ignore relative XDG paths so state never depends on the project.
export function getStateDir() {
    const home = process.env.XDG_STATE_HOME;
    return join(home && isAbsolute(home) ? home : join(homedir(), '.local/state'), 'pinote');
}
// A personal prompt filename stem, passed as a name only (no slash or arguments).
/** @param {unknown} name */
export function validPromptName(name) {
    return typeof name === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127}$/u.test(name);
}
// Same personal configuration location in Pi, the desktop and watchers.
/** @returns {string} */
export function getAgentDir() {
    let path = process.env.PI_CODING_AGENT_DIR;
    if (!path)
        return join(homedir(), '.pi', 'agent');
    if (path === '~')
        return homedir();
    if (process.platform === 'win32' && !path.includes('\\')) {
        const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
        if (match)
            path = `${match[1].toUpperCase()}:\\${(match[2] ?? '').replaceAll('/', '\\')}`;
    }
    if (path.startsWith('~/') || process.platform === 'win32' && path.startsWith('~\\'))
        return join(homedir(), path.slice(2));
    return path.startsWith('file://') ? fileURLToPath(path) : path;
}
