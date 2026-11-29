import { workerData } from 'node:worker_threads';
import { AlertHistory } from './alerts.js';
import { maintainReplay } from './replay-retention.js';
const [root, key, until] = workerData ? [workerData.root, workerData.key, workerData.until] : [process.argv[2], process.argv[3], Number(process.argv[4])];
if (!root || !key || !Number.isSafeInteger(until))
    throw new Error('Missing replay maintenance lease');
const history = await AlertHistory.open();
try {
    const policy = history.replay.effective();
    await maintainReplay(root, policy, Date.now(), () => history.replay.current(key, until, policy));
}
finally {
    history.close();
}
