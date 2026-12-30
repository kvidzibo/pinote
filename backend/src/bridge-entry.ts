import { launch } from './launcher.ts';
import { MAX_REQUEST } from './runtime.ts';
process.exitCode = await launch('bridge', process.argv.length > 2 ? undefined : MAX_REQUEST);
