import { launch } from './launcher.ts';
process.exitCode = await launch('cli');
