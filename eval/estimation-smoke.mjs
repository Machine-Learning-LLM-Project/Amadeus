// Server/eval only. Never run until the user explicitly authorizes live API usage.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createUsageStore } from '../supabase/functions/_shared/usage-store.ts';
import { runEstimationDemo } from './estimation-demo.mjs';

const args = process.argv.slice(2);
if (args.length !== 3 || args[0] !== '--allow-live' || args[1] !== '--server-context') {
  console.error('Explicit approval required: --allow-live --server-context <trusted-runtime-module.mjs>');
  process.exitCode = 1;
} else {
  try {
    // Caller-owned, side-effect-free runtime glue. No credentials in this module or environment-file loading.
    const context = await import(pathToFileURL(path.resolve(args[2])).href);
    if (typeof context.getEnv !== 'function' || typeof context.usageClient?.rpc !== 'function' ||
      context.getEnv('LLM_MODE') !== 'live') throw new Error('Invalid runtime context');
    const report = await runEstimationDemo({ store: createUsageStore(context.usageClient),
      getEnv: context.getEnv, mode: 'live', transport: 'openai', allowLive: true });
    console.log(JSON.stringify(report, null, 2));
    if (report.error) process.exitCode = 1;
  } catch {
    // Never print loader, runtime, transport, or configuration diagnostics that might contain secrets.
    console.error('Live smoke test could not start; verify the trusted server context and persistent usage client.');
    process.exitCode = 1;
  }
}
