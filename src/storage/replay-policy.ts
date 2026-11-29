import type { Database } from './store.js';

export interface ReplayPolicy { autoCleanup: boolean; maxMiB: number }
export const defaultReplayPolicy: ReplayPolicy = { autoCleanup: true, maxMiB: 0 };
export const replaySweepInterval = 5 * 60_000;

/** User-wide settings, separate from per-session counters and notification preferences. */
export class ReplaySettings {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS replay_settings (id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS replay_sweeps (root TEXT PRIMARY KEY,next INTEGER NOT NULL);`);
  }

  read(): ReplayPolicy {
    return this.saved() ?? { ...defaultReplayPolicy };
  }

  private saved(): ReplayPolicy | undefined {
    const row = this.db.prepare('SELECT data FROM replay_settings WHERE id=1').get();
    return row && JSON.parse(row.data);
  }

  save(input: unknown): ReplayPolicy {
    if (!input || typeof input !== 'object') throw new Error('Invalid replay storage settings');
    const { autoCleanup, maxMiB } = input as ReplayPolicy;
    if (typeof autoCleanup !== 'boolean' || !Number.isSafeInteger(maxMiB) || maxMiB < 0 || maxMiB > 1048576) {
      throw new Error('Set automatic cleanup to on or off and enter 0–1048576 MiB for the replay budget.');
    }
    const policy = { autoCleanup, maxMiB };
    this.db.prepare('INSERT OR REPLACE INTO replay_settings VALUES(1,?)').run(JSON.stringify(policy));
    return policy;
  }

  effective(): ReplayPolicy {
    const saved = this.saved();
    // Once the user makes an explicit choice in OpenChamber, every runtime respects it.
    if (saved) return saved;
    const value = process.env.CONTEXT_MONITOR_REPLAY_MAX_MIB;
    const budget = value && /^\d+$/.test(value) ? Number(value) : -1;
    const cleanup = process.env.CONTEXT_MONITOR_REPLAY_AUTO_CLEANUP;
    return {
      autoCleanup: cleanup === '0' ? false : defaultReplayPolicy.autoCleanup,
      maxMiB: budget >= 0 && budget <= 1048576 ? budget : defaultReplayPolicy.maxMiB,
    };
  }

  claim(root: string, now = Date.now()): number | undefined {
    if (this.db.prepare('SELECT next FROM replay_sweeps WHERE root=?').get(root)?.next > now) return;
    const effective = this.effective();
    if (!effective.autoCleanup && !effective.maxMiB) return;
    return this.db.prepare(`INSERT INTO replay_sweeps VALUES(?,?) ON CONFLICT(root) DO UPDATE
      SET next=excluded.next WHERE replay_sweeps.next<=? RETURNING next`).get(root, now + replaySweepInterval, now)?.next;
  }

  current(root: string, until: number, policy: ReplayPolicy): boolean {
    if (Date.now() >= until || this.db.prepare('SELECT next FROM replay_sweeps WHERE root=?').get(root)?.next !== until) return false;
    const active = this.effective();
    return active.autoCleanup === policy.autoCleanup && active.maxMiB === policy.maxMiB;
  }
}
