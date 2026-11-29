import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { replaySweepInterval, type ReplaySettings } from './replay-policy.js';

const workerPath = new URL('./replay-worker.js', import.meta.url);
const reportError = (error: unknown) => console.warn('[context-monitor] Replay maintenance deferred:', error);

function claim(directory: string, settings: ReplaySettings): { root: string; key: string; until: number } | undefined {
  try {
    const root = realpathSync(directory);
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const until = settings.claim(key);
    if (until) return { root, key, until };
  } catch (error) { reportError(error); }
}

/** Do not do synchronous maintenance on the capture thread or keep a host process alive for it. */
export function scheduleReplay(directory: string, settings: ReplaySettings): () => Promise<void> {
  let worker: Worker | undefined;
  const sweep = () => {
    if (worker) return;
    const job = claim(directory, settings);
    if (!job) return;
    try {
      worker = new Worker(workerPath, { workerData: job });
      worker.on('error', reportError);
      worker.once('exit', () => { worker = undefined; });
      worker.unref();
    } catch (error) { reportError(error); }
  };
  const tick = () => { sweep(); timer = setTimeout(tick, replaySweepInterval).unref(); };
  let timer = setTimeout(tick, 1000).unref();
  return async () => { clearTimeout(timer); await worker?.terminate(); };
}

/** Short-lived Codex hooks leave maintenance to a separate process. */
export function queueReplay(directory: string, settings: ReplaySettings): void {
  const job = claim(directory, settings);
  if (!job) return;
  try {
    const child = spawn(process.execPath, [fileURLToPath(workerPath), job.root, job.key, String(job.until)], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', reportError);
    child.unref();
  } catch (error) { reportError(error); }
}
