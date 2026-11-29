import { lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from './database.js';
import { activityAge, pruneQueueSchema } from './activities.js';
import { defaultReplayPolicy } from './replay-policy.js';
const MiB = 1024 * 1024;
const week = 7 * 24 * 60 * 60_000;
const budgetGrace = 5 * 60_000;
const batchSize = 64;
const turnEnd = "json_extract(data,'$.ended')";
const inactive = `status NOT IN ('running','streaming') AND NOT EXISTS (
  SELECT 1 FROM sessions s WHERE s.id=activities.session
  AND json_extract(s.state,'$.turn.number')=activities.turn_number AND json_extract(s.state,'$.turn.ended') IS NULL)`;
function getFileBytes(path) {
    try {
        const info = lstatSync(path);
        return info.isFile() && !info.isSymbolicLink() ? info.size : 0;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return 0;
        throw error;
    }
}
const busy = (error) => /locked|busy/i.test(String(error));
class ReplayDatabase {
    db;
    path;
    current;
    constructor(db, path, current) {
        this.db = db;
        this.path = path;
        this.current = current;
    }
    pages() {
        const pageSize = this.db.prepare('PRAGMA page_size').get().page_size;
        const used = this.db.prepare('PRAGMA page_count').get().page_count;
        const free = this.db.prepare('PRAGMA freelist_count').get().freelist_count;
        return { live: (used - free) * pageSize, reclaimable: free * pageSize };
    }
    candidates(cutoff, limit) {
        // `seq` gives a deterministic tie-break within a database. Recorded time, not file modification time, sets the order.
        return this.db.prepare(`SELECT session,id,seq,${activityAge} AS at FROM activities
      WHERE ${activityAge}<? AND ${inactive} ORDER BY ${activityAge},seq LIMIT ?`).all(cutoff, limit);
    }
    write(operation) {
        if (!this.current())
            return false;
        try {
            this.db.exec('BEGIN IMMEDIATE');
        }
        catch (error) {
            if (busy(error))
                return false;
            throw error;
        }
        try {
            operation();
            this.db.exec('COMMIT');
            return true;
        }
        catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }
    removeActivities(rows) {
        const queue = this.db.prepare('INSERT OR IGNORE INTO replay_pruned_bodies VALUES(?,?)');
        const channels = this.db.prepare('DELETE FROM activity_channels WHERE session=? AND id=?');
        const activities = this.db.prepare(`DELETE FROM activities WHERE seq=? AND ${activityAge}=? AND ${inactive} RETURNING seq`);
        const inbox = this.db.prepare('DELETE FROM kv WHERE key=?');
        const revise = this.db.prepare("UPDATE sessions SET state=json_set(state,'$.revision',json_extract(state,'$.revision')+1) WHERE id=?");
        const sessions = new Set();
        for (const row of rows) {
            if (!activities.get(row.seq, row.at))
                continue;
            queue.run(row.session, row.id);
            channels.run(row.session, row.id);
            // Older builds stored a second full copy of each delivered input. The activity owns that payload's age.
            if (row.id.startsWith('input:'))
                inbox.run(`replay:inbox:${row.session}:${row.id.slice(6)}`);
            sessions.add(row.session);
        }
        for (const session of sessions)
            revise.run(session);
    }
    expire(cutoff) {
        // Legacy stores lack the time index. Sorting runs before obtaining the writer lock; the exact rows are then revalidated.
        const old = this.candidates(cutoff, 4096);
        for (let i = 0; i < old.length; i += batchSize) {
            if (!this.write(() => this.removeActivities(old.slice(i, i + batchSize))))
                return;
        }
        const expiredTurns = `SELECT session,id,number FROM turns WHERE ${turnEnd}<? AND NOT EXISTS (
      SELECT 1 FROM activities a WHERE a.session=turns.session AND a.turn_number=turns.number) LIMIT ${batchSize}`;
        const expiredJobs = `SELECT key FROM kv WHERE key>='analysis:' AND key<'analysis;' AND json_extract(value,'$.created')<?
      AND json_extract(value,'$.status')<>'consumed' LIMIT ${batchSize}`;
        const turns = this.db.prepare(expiredTurns).all(cutoff);
        for (const turn of turns) {
            if (!this.write(() => {
                const removed = this.db.prepare(`DELETE FROM turns WHERE session=? AND id=? AND ${turnEnd}<? AND NOT EXISTS (
          SELECT 1 FROM activities a WHERE a.session=turns.session AND a.turn_number=turns.number) RETURNING number`).get(turn.session, turn.id, cutoff);
                if (!removed)
                    return;
                this.db.prepare('DELETE FROM steps WHERE session=? AND turn_number=?').run(turn.session, turn.number);
                // Keep the reducer's counters and turn number, but discard its copy of the expired step body and prevent resurrection.
                this.db.prepare(`UPDATE sessions SET state=json_set(state,'$.step',NULL,'$.retiredTurn',?)
          WHERE id=? AND json_extract(state,'$.turn.id')=?`).run(turn.id, turn.session, turn.id);
                this.db.prepare("UPDATE sessions SET state=json_set(state,'$.revision',json_extract(state,'$.revision')+1) WHERE id=?").run(turn.session);
            }))
                return;
        }
        const jobs = this.db.prepare(expiredJobs).all(cutoff);
        if (jobs.length)
            this.write(() => {
                const remove = this.db.prepare("DELETE FROM kv WHERE key=? AND json_extract(value,'$.status')<>'consumed'");
                for (const { key } of jobs)
                    remove.run(key);
            });
    }
    evict(head) {
        return this.write(() => this.removeActivities([head]));
    }
    /** Remove bodies in small transactions, even if one activity carries arbitrarily many chunks. Pinned readers retain their old WAL snapshot. */
    drain() {
        const next = this.db.prepare('SELECT session,id FROM replay_pruned_bodies ORDER BY session,id LIMIT 1');
        const remove = this.db.prepare(`DELETE FROM activity_chunks WHERE rowid IN (
      SELECT rowid FROM activity_chunks WHERE session=? AND id=? LIMIT ${batchSize})`);
        const done = this.db.prepare(`DELETE FROM replay_pruned_bodies WHERE session=? AND id=? AND NOT EXISTS (
      SELECT 1 FROM activity_chunks WHERE session=? AND id=?)`);
        for (let batch = 0; batch < 4096 && this.current(); batch++) {
            const row = next.get();
            if (!row)
                break;
            if (!this.write(() => {
                // A late capture of the same ID clears the queue entry before writing a new body.
                if (!this.db.prepare('SELECT 1 FROM replay_pruned_bodies WHERE session=? AND id=?').get(row.session, row.id))
                    return;
                remove.run(row.session, row.id);
                done.run(row.session, row.id, row.session, row.id);
            }))
                return;
        }
    }
    reclaim(now) {
        if (!this.current())
            return;
        const { live, reclaimable } = this.pages();
        if (!reclaimable)
            return;
        if (this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy !== 0)
            return;
        if (this.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum === 2) {
            for (let batch = 0; batch < 8 && this.current() && this.pages().reclaimable; batch++) {
                if (!this.write(() => this.db.exec('PRAGMA incremental_vacuum(512)')))
                    break;
            }
        }
        else if (reclaimable >= MiB && live <= 64 * MiB && !this.db.prepare(`SELECT 1 FROM activities
      WHERE status IN ('running','streaming') OR ${activityAge}>=? LIMIT 1`).get(now - budgetGrace)) {
            // Legacy databases lack pointer maps. Only rebuild quiet stores with a small live remainder, after checking disk headroom.
            const disk = statfsSync(this.path);
            if (this.current() && disk.bavail * disk.bsize >= Math.max(64 * MiB, 3 * live))
                this.db.exec('VACUUM');
        }
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    measure(cutoff) {
        return { path: this.path, live: this.pages().live, oldest: this.candidates(cutoff, 1)[0],
            draining: !!this.db.prepare('SELECT 1 FROM replay_pruned_bodies LIMIT 1').get() };
    }
}
async function withReplay(path, current, operation) {
    let db;
    try {
        if (getFileBytes(path) === 0)
            return;
        db = await openDatabase(path);
        db.exec('PRAGMA busy_timeout=0');
        if (db.prepare(`SELECT count(*) AS count FROM sqlite_master WHERE type='table'
      AND name IN ('sessions','turns','steps','kv','activities','activity_channels','activity_chunks')`).get().count !== 7)
            return;
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='replay_pruned_bodies'").get()) {
            if (!current())
                return 'deferred';
            db.exec(pruneQueueSchema);
        }
        return operation(new ReplayDatabase(db, path, current));
    }
    catch (error) {
        // A busy export/writer or a bad file must not prevent the other stores from being maintained.
        if (/not a database|database disk image is malformed/i.test(String(error)) || error.code === 'ENOENT')
            return;
        if (!busy(error))
            console.warn('[context-monitor] Replay maintenance deferred for a database:', error);
        return 'deferred';
    }
    finally {
        db?.close();
    }
}
/** Scan only owned database names under the active replay root; never delete whole files or follow symlinks. */
export async function maintainReplay(directory, policy = defaultReplayPolicy, now = Date.now(), current = () => true) {
    if (!policy.autoCleanup && !policy.maxMiB)
        return;
    const root = realpathSync(directory);
    const paths = readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^(?:[0-9a-f]{20}|codex)\.sqlite$/.test(entry.name))
        .map(entry => join(root, entry.name));
    const cutoff = now - budgetGrace;
    const sources = [];
    let deferred = false;
    for (const path of paths) {
        if (!current())
            return;
        const source = await withReplay(path, current, file => {
            if (policy.autoCleanup)
                file.expire(now - week);
            file.drain();
            file.reclaim(now);
            return policy.maxMiB ? file.measure(cutoff) : undefined;
        });
        if (source === 'deferred')
            deferred = true;
        else if (source)
            sources.push(source);
    }
    if (!policy.maxMiB || deferred || sources.some(source => source.draining))
        return;
    const target = policy.maxMiB * MiB;
    const physical = sources.reduce((bytes, { path }) => bytes + getFileBytes(path) + getFileBytes(`${path}-wal`) + getFileBytes(`${path}-shm`), 0);
    if (physical <= target)
        return;
    // Pages already free inside SQLite and WAL pages pinned by a reader are not reasons to discard more replay.
    let live = sources.reduce((bytes, source) => bytes + source.live, 0);
    const touched = new Set();
    // If any source could not be read, its oldest record is unknown. Retry instead of evicting from a newer store first.
    for (let count = 0; count < 512 && live > target && current(); count++) {
        let source;
        for (const candidate of sources) {
            if (!candidate.oldest)
                continue;
            if (!source || candidate.oldest.at < source.oldest.at ||
                (candidate.oldest.at === source.oldest.at && candidate.path < source.path))
                source = candidate;
        }
        if (!source)
            break;
        const next = await withReplay(source.path, current, file => {
            if (!file.evict(source.oldest))
                return undefined;
            file.drain();
            return file.measure(cutoff);
        });
        if (!next || next === 'deferred' || next.draining)
            break;
        touched.add(source.path);
        live += next.live - source.live;
        Object.assign(source, next);
    }
    for (const path of touched)
        await withReplay(path, current, file => file.reclaim(now));
}
