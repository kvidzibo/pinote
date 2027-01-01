import { isMainThread } from 'node:worker_threads';
import { main } from './cli.ts';
import { installCancellation } from './runtime.ts';
export { main }; // The launcher runs reads in the main thread.
if (!isMainThread) {
  installCancellation();
  process.exitCode = await main();
}
