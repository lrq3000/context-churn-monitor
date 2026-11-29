import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/storage/store.js';
import { maintainReplay } from '../src/storage/replay-retention.js';
import { AlertHistory } from '../src/storage/alerts.js';

const day = 86400000;
const now = 20 * day;
const old = now - 8 * day;

async function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'context-monitor-retention-'));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

async function write(root: string, name: string, rows: [string, number, boolean?][]) {
  const path = join(root, `${name}.sqlite`);
  const store = await Store.open(path);
  try {
    store.atomic(() => {
      for (const [id, at, active] of rows) {
        store.ingest(id, [{ id: `${id}-1`, type: 'turn', turnId: id, at }, { id: `${id}-2`, type: 'step', stepId: id, at }]);
        store.activities.update(id, { id, turnId: id, turnNumber: 1, kind: 'tool', label: id, title: id, at, status: active ? 'running' : 'completed' });
        // Incompressible text supplies a physical space witness even when body compression is enabled.
        store.activities.write(id, id, 'output', randomBytes(300000).toString('base64'));
        if (!active) store.ingest(id, [{ id: `${id}-3`, type: 'complete', at }]);
      }
    });
  } finally { store.close(); }
  return path;
}

async function sweep(root: string, policy?: { autoCleanup: boolean; maxMiB: number }) {
  await maintainReplay(root, policy, now);
}

test('default cleanup uses recorded age across idle stores and reclaims physical SQLite space', async t => {
  const root = await fixture(t);
  const path = await write(root, '01234567890123456789', [['expired', old], ['edge', now - 7 * day], ['running', old, true]]);
  writeFileSync(join(root, 'unrelated.sqlite'), 'do not open');
  const before = statSync(path).size;
  await sweep(root);
  const store = await Store.open(path);
  try {
    assert.equal(store.activities.get('expired', 'expired'), undefined);
    assert.equal(store.activities.channels('expired', 'expired').length, 0);
    assert.equal(store.steps('expired').items.length, 0);
    assert.ok(store.activities.get('edge', 'edge'));
    assert.ok(store.activities.get('running', 'running'));
    assert.ok(statSync(path).size < before - 100000);
    const resumed = store.ingest('expired', [{ id: 'new-turn', type: 'turn', turnId: 'new', at: now }]);
    assert.equal(resumed.turn!.number, 2);
    assert.deepEqual(store.turns('expired').map(turn => turn.id), ['new']);
    assert.equal(store.steps('expired').items.length, 0);
  } finally { store.close(); }
});

test('opting out preserves old replay until the independent budget evicts oldest eligible activity', async t => {
  const root = await fixture(t);
  const first = await write(root, '11111111111111111111', [['oldest', old], ['newest', now - 60000]]);
  const second = await write(root, '22222222222222222222', [['middle', now - 2 * day]]);
  writeFileSync(join(root, 'ffffffffffffffffffff.sqlite'), 'foreign file matching the database name pattern');
  await sweep(root, { autoCleanup: false, maxMiB: 0 });
  const stillOld = await Store.open(first, {}, true);
  try { assert.ok(stillOld.activities.get('oldest', 'oldest')); } finally { stillOld.close(); }

  await sweep(root, { autoCleanup: false, maxMiB: 1 });
  const a = await Store.open(first), b = await Store.open(second);
  try {
    assert.equal(a.activities.get('oldest', 'oldest'), undefined);
    assert.ok(b.activities.get('middle', 'middle'));
    assert.ok(a.activities.get('newest', 'newest'));
    a.activities.write('newest', 'newest', 'output', 'new capture');
    assert.equal(a.activities.detail('newest', 'newest', 'output').text, 'new capture');
  } finally { a.close(); b.close(); }
});

test('built Codex hook captures new replay and queues cleanup of a dormant database', async t => {
  const root = await fixture(t);
  const directory = join(root, 'replay-v2');
  mkdirSync(directory);
  const path = await write(directory, '01234567890123456789', [['expired', old]]);
  const result = spawnSync(process.execPath, ['dist/cli.js', 'hook'], {
    encoding: 'utf8', timeout: 15000,
    input: JSON.stringify({ session_id: 'new', turn_id: 'new-turn', hook_event_name: 'PreModelRequest', model: 'test' }),
    env: { ...process.env, CONTEXT_MONITOR_DATA: root, CONTEXT_MONITOR_ALERTS_PATH: join(root, 'policy.sqlite'), CONTEXT_MONITOR_REPLAY_AUTO_CLEANUP: '1', CONTEXT_MONITOR_REPLAY_MAX_MIB: '0' },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  const capture = await Store.open(join(directory, 'codex.sqlite'), {}, true);
  try { assert.equal(capture.snapshot('new')?.turn?.id, 'new-turn'); } finally { capture.close(); }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const dormant = await Store.open(path, {}, true);
    const remaining = dormant.activities.get('expired', 'expired');
    dormant.close();
    if (!remaining) return;
    await delay(50);
  }
  assert.fail('the background process did not expire the dormant replay');
});

test('cleanup reclaims space in an existing legacy SQLite replay without resetting its reducer', async t => {
  const root = await fixture(t);
  const name = '01234567890123456789';
  const path = join(root, `${name}.sqlite`);
  const legacy = new DatabaseSync(path);
  legacy.exec('PRAGMA auto_vacuum=NONE; CREATE TABLE legacy_fixture (id TEXT)');
  legacy.close();
  await write(root, name, [['past1', old], ['past2', old], ['past3', old], ['past4', old], ['past5', old], ['kept', now - day]]);
  const before = statSync(path).size;
  await sweep(root);
  const store = await Store.open(path, {}, true);
  try {
    assert.equal(store.activities.get('past1', 'past1'), undefined);
    assert.equal(store.snapshot('past1')!.turn!.number, 1);
    assert.ok(store.activities.get('kept', 'kept'));
    assert.ok(statSync(path).size < before - 1000000);
  } finally { store.close(); }
});

test('a frozen reader survives cleanup and new capture continues before physical reclamation', async t => {
  const root = await fixture(t);
  const path = await write(root, '01234567890123456789', [['expired', old]]);
  const reader = await Store.open(path, {}, true);
  const capture = await Store.open(path);
  try {
    reader.db.exec('BEGIN');
    const first = reader.activities.detail('expired', 'expired', 'output', 0, 100).text;
    await sweep(root);
    assert.equal(capture.activities.get('expired', 'expired'), undefined);
    capture.ingest('expired', [{ id: 'new-turn', type: 'turn', turnId: 'new', at: now }]);
    assert.equal(capture.snapshot('expired')?.turn?.id, 'new');
    assert.equal(reader.activities.detail('expired', 'expired', 'output', 0, 100).text, first);
    reader.db.exec('COMMIT');
    await sweep(root);
    assert.equal(capture.db.prepare('SELECT count(*) AS total FROM activity_chunks').get().total, 0);
  } finally { reader.close(); capture.close(); }
});

test('a saved opt-out invalidates the worker policy between cleanup batches', async t => {
  const root = await fixture(t);
  const path = join(root, 'policy.sqlite');
  const worker = await AlertHistory.open(path), ui = await AlertHistory.open(path);
  try {
    worker.replay.save({ autoCleanup: true, maxMiB: 0 });
    const policy = worker.replay.effective();
    const lease = worker.replay.claim(root)!;
    assert.ok(worker.replay.current(root, lease, policy));
    assert.equal(ui.replay.claim(root), undefined);
    ui.replay.save({ autoCleanup: false, maxMiB: 0 });
    assert.equal(worker.replay.current(root, lease, policy), false);
  } finally { worker.close(); ui.close(); }
});
