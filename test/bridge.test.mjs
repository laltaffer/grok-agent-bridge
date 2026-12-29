// Invariants for the Grok-facing side. No agent is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-test-'));
process.env.AGENT_BRIDGE_HOME = home;
const { effectiveTier, resolveProject } = await import('../src/config.mjs');
const { buildClaudeArgs } = await import('../src/claude-args.mjs');
const { startJob } = await import('../src/jobs.mjs');
const { register, unregister, sendToSession, pendingFor, getSession } = await import('../src/live.mjs');

function project(tier, extra = '') {
  const d = fs.mkdtempSync(path.join(home, 'proj-'));
  if (tier !== undefined) fs.writeFileSync(path.join(d, '_brain.md'), `---\n${tier ? `privacy: ${tier}\n` : ''}${extra}---\n# x\n`);
  return d;
}
const config = (projects) => ({
  bins: { claude: '/bin/false', codex: '/bin/false' }, models: {},
  limits: { maxRunning: 3, timeoutMinutes: 1, maxOutputChars: 100 }, projects,
});

test('missing, unknown and sealed tiers are sealed; private_paths opens a subfolder', () => {
  assert.equal(effectiveTier(project('public')), 'public');
  assert.equal(effectiveTier(project('private')), 'private');
  assert.equal(effectiveTier(project('sealed')), 'sealed');
  assert.equal(effectiveTier(project('')), 'sealed');
  const sealed = project('sealed', 'private_paths: site/\n');
  fs.mkdirSync(path.join(sealed, 'site'));
  fs.mkdirSync(path.join(sealed, 'notes'));
  assert.equal(effectiveTier(path.join(sealed, 'site')), 'private');
  assert.equal(effectiveTier(path.join(sealed, 'notes')), 'sealed');
});

test('a project that became sealed after it was allowed is refused at call time', () => {
  const d = project('private');
  const c = config({ p: { path: d } });
  assert.equal(resolveProject(c, 'p').tier, 'private');
  fs.writeFileSync(path.join(d, '_brain.md'), '---\nprivacy: sealed\n---\n');
  assert.throws(() => resolveProject(c, 'p'), /sealed/);
});

test('Claude never gets Bash, and runs restricted in both modes', () => {
  for (const mode of ['read', 'write']) {
    const a = buildClaudeArgs({ mode });
    const tools = a[a.indexOf('--tools') + 1];
    assert.ok(!/bash/i.test(tools), tools);
    assert.ok(a.includes('--restricted') && a.includes('--strict-mcp-config'));
    assert.ok(!a.includes('bypassPermissions'));
  }
  assert.ok(!buildClaudeArgs({ mode: 'read' })[buildClaudeArgs({ mode: 'read' }).indexOf('--tools') + 1].includes('Edit'));
});

test('write needs a write-allowed project; unknown projects are refused', async () => {
  const d = project('public');
  const c = config({ ro: { path: d }, rw: { path: d, write: true } });
  await assert.rejects(startJob(c, { agent: 'claude', prompt: 'x', mode: 'write' }), /needs a project/);
  await assert.rejects(startJob(c, { agent: 'claude', prompt: 'x', project: 'ro', mode: 'write' }), /not allowed/);
  await assert.rejects(startJob(c, { agent: 'claude', prompt: 'x', project: '../etc' }), /Unknown project/);
  await assert.rejects(startJob(c, { agent: 'claude', prompt: 'x', conversation: 'conv_000000000000' }), /Unknown conversation/);
});

test('messages reach only an open, shareable session, bound to its registration', async () => {
  const cwd = project('private');
  await assert.rejects(sendToSession(config({}), { session: 'nobody', text: 'hi' }), /No open session/);
  assert.throws(() => register({ handle: 'x', agent: 'claude', pid: process.pid, cwd: project('sealed') }), /sealed/);
  const rec = register({ handle: 'Claude Test!', agent: 'claude', pid: process.pid, cwd });
  assert.equal(rec.handle, 'claude-test');
  const again = register({ handle: 'claude-test', agent: 'claude', pid: process.pid, cwd });
  assert.equal(again.handle, 'claude-test-2'); // a live handle is never taken over
  const m = await sendToSession(config({}), { session: 'claude-test', text: 'hello' });
  assert.deepEqual(pendingFor(rec).map((x) => x.message_id), [m.message_id]);
  assert.deepEqual(pendingFor(again), []);
  // Reopening the handle does not inherit the old registration's mail.
  assert.equal(unregister('claude-test', 'reg_wrongwrongwr'), false);
  assert.equal(unregister('claude-test', rec.regId), true);
  const reopened = register({ handle: 'claude-test', agent: 'claude', pid: process.pid, cwd });
  assert.deepEqual(pendingFor(reopened), []);
  register({ handle: 'dead', agent: 'claude', pid: 999999, cwd });
  assert.equal(getSession('dead'), null);
  // A session whose project turns sealed disappears from Grok.
  fs.writeFileSync(path.join(cwd, '_brain.md'), '---\nprivacy: sealed\n---\n');
  assert.equal(getSession('claude-test-2'), null);
});

test('a long handle still gets a unique suffix', () => {
  const cwd = project('public');
  const long = 'a'.repeat(60);
  const a = register({ handle: long, agent: 'claude', pid: process.pid, cwd });
  const b = register({ handle: long, agent: 'claude', pid: process.pid, cwd });
  assert.notEqual(a.handle, b.handle);
});

test('tier must match exactly, and a sealed child blocks its parent', () => {
  assert.equal(effectiveTier(project('public-ish')), 'sealed');
  const parent = project('private');
  fs.mkdirSync(path.join(parent, 'child'));
  fs.writeFileSync(path.join(parent, 'child', '_brain.md'), '---\nprivacy: sealed\n---\n');
  assert.throws(() => resolveProject(config({ p: { path: parent } }), 'p'), /contains a sealed/);
});
