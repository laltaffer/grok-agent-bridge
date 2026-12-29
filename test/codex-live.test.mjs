import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveThread, queueToThread, findReplyAfter } from '../src/codex-live.mjs';

const codexHome = path.join(import.meta.dirname, 'fixtures/codex-home');
const codexBin = path.join(import.meta.dirname, 'fixtures/fake-codex');
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const time = s => `2026-01-02T00:00:0${s}Z`;

test('matches UUID or latest exact name only, with a real rollout', () => {
  const rolloutPath = path.join(codexHome, `sessions/2026/01/02/rollout-2026-01-02T00-00-00-${id}.jsonl`);
  const expected = { id, name: 'Test thread', rolloutPath, cwd: '/fixture/project' };
  assert.deepEqual(resolveThread(id, { codexHome }), expected);
  assert.deepEqual(resolveThread('Test thread', { codexHome }), expected);
  assert.equal(resolveThread(other, { codexHome }).name, null);
  for (const query of ['Previous', 'test thread', 'Test', 'Missing', '../sessions']) {
    assert.equal(resolveThread(query, { codexHome }), null);
  }
});

test('resolves SQLite-only names and rejects ambiguous names', t => {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) return t.skip('SQLite unavailable on this Node release');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.cpSync(codexHome, home, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(home, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE threads (id TEXT, name TEXT, archived INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(other, 'New name');
  assert.equal(resolveThread('New name', { codexHome: home }).id, other);
  db.prepare('UPDATE threads SET name = ?').run('Test thread');
  assert.equal(resolveThread('Test thread', { codexHome: home }), null);
});

test('matches the first answer after a qualifying user message, including an exact timestamp', async () => {
  for (const since of [time(2), time(4)]) {
    assert.deepEqual(await findReplyAfter(id, since, { codexHome }), { text: 'First answer', at: time(6) });
  }
  assert.deepEqual(await findReplyAfter(id, time(5), { codexHome }), { text: 'Second answer', at: time(8) });
});

test('partial final line and missing rollout return null', async () => {
  assert.equal(await findReplyAfter(id, time(9), { codexHome }), null);
  assert.equal(await findReplyAfter(other, time(0), { codexHome: path.join(codexHome, 'absent') }), null);
});

test('reads response items and skips completed commentary', async () => {
  assert.deepEqual(await findReplyAfter(other, time(0), { codexHome }), { text: 'Done', at: '2026-01-02T01:00:03Z' });
});

test('recognizes completed message items in current rollouts', async () => {
  assert.deepEqual(await findReplyAfter(other, '2026-01-02T01:00:04Z', { codexHome }),
    { text: 'Next', at: '2026-01-02T01:00:05Z' });
});

test('queues literal text as one argument and retains exit-zero resume warnings', async () => {
  const result = await queueToThread(id, 'literal $(echo test) "quotes"\nnext', { codexBin });
  assert.deepEqual(result, { ok: true, warning: 'warning: resume unavailable' });
  assert.deepEqual(await queueToThread(id, '--help', { codexBin }), { ok: true, warning: null });
});

test('reports queue failure without echoing argv', async () => {
  assert.deepEqual(await queueToThread(id, 'fail', { codexBin }), { ok: false, warning: 'unknown thread' });
  const missing = await queueToThread(id, 'private', { codexBin: path.join(codexHome, 'missing') });
  assert.equal(missing.ok, false);
  assert.doesNotMatch(missing.warning, /private/);
});

test('a marker binds the reply to its own turn and refuses an interleaved message', async () => {
  assert.deepEqual(await findReplyAfter(id, time(0), { codexHome, marker: 'Follow-up' }), { text: 'Second answer', at: time(8) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-'));
  const file = path.join(dir, 'r.jsonl');
  const ev = (t, payload) => JSON.stringify({ timestamp: time(t), type: 'event_msg', payload });
  fs.writeFileSync(file, [
    ev(1, { type: 'user_message', message: '[ref msg_aaaaaaaaaaaa] from grok' }),
    ev(2, { type: 'user_message', message: 'The user typed something else' }),
    ev(3, { type: 'task_complete', last_agent_message: 'Answer to the user' }),
  ].join('\n') + '\n');
  assert.equal(await findReplyAfter(id, time(0), { rolloutPath: file, marker: 'msg_aaaaaaaaaaaa' }), null);
});
