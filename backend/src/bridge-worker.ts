import { workerData } from 'node:worker_threads';
import { main } from './bridge.ts';
import { installCancellation } from './runtime.ts';
installCancellation();
process.exitCode = await main(undefined, workerData.pinoteInput);
