// Two-way messages and the faster privacy scan. No agent, webhook or Keychain is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-msg-'));
process.env.AGENT_BRIDGE_HOME = home;
const { effectiveTier, sealedDescendant, listProjects, saveConfig, loadConfig } = await import('../src/config.mjs');
const { register, getSession, sanitizeHandle, openListener, takeMail, sendToSession, replyFromSession, getReply, listSessions } = await import('../src/live.mjs');
const { sendToBot, checkMessages, replyToMessage, waitBotReply, lateReplies, wakeBot, checkWebhookUrl, keyAccount } = await import('../src/bots.mjs');

const HOOK = 'https://hooks.example.com/automations/webhook/abc';
const config = (extra = {}) => ({ bins: {}, limits: { maxOutputChars: 1000 }, projects: {}, bots: {}, ...extra });
function project(tier, at = home) {
  const d = fs.mkdtempSync(path.join(at, 'proj-'));
  if (tier) fs.writeFileSync(path.join(d, '_brain.md'), `---\nprivacy: ${tier}\n---\n`);
  return d;
}
const old = () => new Promise((r) => setTimeout(r, 1100)); // let ctimes settle so the scan is remembered

test('Claude to bot and back', async () => {
  const cwd = project('private');
  const m = await sendToBot(config(), { bot: '3D Modeling', text: 'V2 is ready', cwd });
  assert.equal(m.bot, '3d-modeling');
  assert.equal(m.wake, 'no_webhook');
  const other = await checkMessages({ bot: 'chief of staff', waitSeconds: 0 });
  assert.deepEqual([other.messages, other.unread_for_other_bots], [[], [{ bot: '3d-modeling', unread: 1 }]]);
  const got = await checkMessages({ bot: '3d-modeling', waitSeconds: 0 });
  assert.deepEqual(got.messages.map((x) => x.text), ['V2 is ready']);
  assert.equal((await checkMessages({ bot: '3d-modeling', waitSeconds: 0 })).messages.length, 0);
  assert.equal((await checkMessages({ bot: '3d-modeling', waitSeconds: 0, includeRead: true })).messages.length, 1);
  const waiting = waitBotReply(m.message_id, 5);
  replyToMessage({ messageId: m.message_id, text: 'Print it' });
  assert.deepEqual((await waiting).replies, ['Print it']);
  assert.throws(() => replyToMessage({ messageId: '../../config', text: 'x' }), /Unknown/);
});

test('a bot can correct its reply, and each correction reaches the sender once', async () => {
  const cwd = project('private');
  const say = (id, text) => replyToMessage({ messageId: id, text });
  const m = await sendToBot(config(), { bot: 'fixer', text: 'Which camera?', cwd });
  assert.equal(say(m.message_id, 'Not sure').note, undefined);
  assert.deepEqual((await waitBotReply(m.message_id, 0)).replies, ['Not sure']);
  const waiting = waitBotReply(m.message_id, 5);
  assert.match(say(m.message_id, 'B0033').note, /earlier reply/);
  assert.deepEqual((await waiting).replies, ['B0033']);
  assert.deepEqual((await waitBotReply(m.message_id, 0)).replies, []);
  // Nobody is waiting: it is kept for the next send from the same folder.
  say(m.message_id, 'Delivered Dec 30');
  assert.deepEqual(lateReplies({ bot: 'fixer', cwd: project('private') }), []);
  assert.deepEqual(lateReplies({ bot: 'fixer', cwd }).map((r) => r.text), ['Delivered Dec 30']);
  assert.deepEqual(lateReplies({ bot: 'fixer', cwd }), []);
  const seen = await checkMessages({ bot: 'fixer', waitSeconds: 0, includeRead: true });
  assert.deepEqual(seen.messages[0].your_replies, ['Not sure', 'B0033', 'Delivered Dec 30']);
  // A message answered under 0.2.0 has one `reply`; only what comes after it is new.
  const f = path.join(home, 'outbox', 'fixer', `${m.message_id}.json`);
  const { replies, taken, ...rest } = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...rest, reply: 'old answer' }));
  assert.deepEqual(lateReplies({ bot: 'fixer', cwd }), []);
  say(m.message_id, 'new answer');
  assert.deepEqual((await waitBotReply(m.message_id, 0)).replies, ['new answer']);
});

test('nothing goes to a bot from a sealed or tierless folder, or one sealed after sending', async () => {
  await assert.rejects(sendToBot(config(), { bot: 'b', text: 'x', cwd: project('sealed') }), /sealed/);
  await assert.rejects(sendToBot(config(), { bot: 'b', text: 'x', cwd: project() }), /sealed/);
  const cwd = project('private');
  await sendToBot(config(), { bot: 'b', text: 'x', cwd });
  fs.writeFileSync(path.join(cwd, '_brain.md'), '---\nprivacy: sealed\n---\n');
  assert.deepEqual((await checkMessages({ bot: 'b', waitSeconds: 0 })).messages, []);
});

test('the webhook nudge carries the key but never the message, and only to a routine URL', async () => {
  let call;
  const deps = { readKey: async () => 'k', fetchFn: async (url, init) => { call = { url, init }; return { ok: true }; } };
  const m = await sendToBot(config({ bots: { cos: { webhook: HOOK } } }), { bot: 'cos', text: 'secret plan', cwd: project('private') }, deps);
  assert.equal(m.wake, 'woken');
  assert.equal(call.init.headers.authorization, 'Bearer k');
  assert.equal(call.init.redirect, 'error');
  assert.ok(!call.init.body.includes('secret plan'));
  const failed = await wakeBot(config({ bots: { cos: { webhook: HOOK } } }), 'cos', { ...deps, fetchFn: async () => ({ ok: false, status: 401 }) });
  assert.equal(failed, 'webhook_failed: HTTP 401');
  // The key belongs to one bot at one host, and an error never quotes it.
  assert.equal(keyAccount('cos', HOOK), 'cos@hooks.example.com');
  const bad = await wakeBot(config({ bots: { cos: { webhook: HOOK } } }), 'cos', { readKey: async () => 'top\nsecret' });
  assert.ok(bad.startsWith('webhook_failed') && !bad.includes('secret'));
  const threw = await wakeBot(config({ bots: { cos: { webhook: HOOK } } }), 'cos', { ...deps, fetchFn: async () => { throw new Error('Bearer k'); } });
  assert.ok(!threw.includes('Bearer'));
  assert.throws(() => checkWebhookUrl('https://hooks.example.com:8443/automations/webhook/abc'));
  assert.throws(() => checkWebhookUrl('http://hooks.example.com/automations/webhook/abc'));
  assert.throws(() => checkWebhookUrl('https://hooks.example.com/other'));
});

test('a listener gets each message once and stays open between listens', async () => {
  const cwd = project('private');
  const rec = openListener({ handle: 'cad', cwd, pid: 999999 });
  const mail = takeMail(rec, 5);
  const m = await sendToSession(config(), { session: 'cad', text: 'make it taller' });
  assert.deepEqual((await mail).map((x) => x.text), ['make it taller']);
  // The listening process is gone (pid 999999), yet a message sent now is kept for the next listen.
  assert.equal(listSessions().find((s) => s.handle === 'cad').listening, false);
  await sendToSession(config(), { session: 'cad', text: 'and wider' });
  const again = openListener({ handle: 'cad', cwd, pid: process.pid });
  assert.equal(again.regId, rec.regId);
  assert.deepEqual((await takeMail(again, 1)).map((x) => x.text), ['and wider']);
  replyFromSession(again, { messageId: m.message_id, text: 'done' });
  assert.equal((await getReply(config(), { messageId: m.message_id, waitSeconds: 0 })).reply, 'done');
  assert.throws(() => openListener({ handle: 'cad', cwd: project('private'), pid: process.pid }), /already open/);
});

test('the remembered scan still sees a sealed folder, a sealed tier and an unreadable folder', async () => {
  const root = project('private');
  const deep = path.join(root, 'a', 'b');
  fs.mkdirSync(deep, { recursive: true });
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, '_brain.md'), '---\nprivacy: private\n---\n');
  const settle = async () => { await old(); assert.equal(sealedDescendant(root), null); };
  await settle();
  fs.writeFileSync(path.join(nested, '_brain.md'), '---\nprivacy: sealed\n---\n'); // same folder ctime, new content
  assert.equal(sealedDescendant(root), nested);
  fs.writeFileSync(path.join(nested, '_brain.md'), '---\nprivacy: private\n---\n');
  await settle();
  fs.writeFileSync(path.join(deep, '.sealed'), '');
  assert.equal(sealedDescendant(root), deep);
  fs.rmSync(path.join(deep, '.sealed'));
  await settle();
  fs.chmodSync(deep, 0o000);
  assert.equal(sealedDescendant(root), deep);
  fs.chmodSync(deep, 0o700);
});

test('requireTier is on unless turned off, and .sealed always wins', () => {
  const plain = project();
  assert.equal(loadConfig().requireTier, true);
  assert.equal(effectiveTier(plain), 'sealed');
  saveConfig({ ...loadConfig(), requireTier: false });
  assert.equal(effectiveTier(plain), 'private');
  assert.equal(effectiveTier(project('secret-ish')), 'sealed');
  fs.writeFileSync(path.join(plain, '.sealed'), '');
  assert.equal(effectiveTier(plain), 'sealed');
  assert.deepEqual(listProjects(config({ projects: { plain: { path: plain } } })), []);
  saveConfig({ ...loadConfig(), requireTier: true });
});

test('every issued handle can be used again, including a long one with a suffix', () => {
  const cwd = project('private');
  for (const handle of ['a'.repeat(60), `${'b'.repeat(31)}-${'c'.repeat(20)}`]) {
    const first = register({ handle, agent: 'claude', pid: process.pid, cwd });
    const second = register({ handle, agent: 'claude', pid: process.pid, cwd });
    for (const r of [first, second]) {
      assert.equal(sanitizeHandle(r.handle), r.handle);
      assert.equal(getSession(r.handle).regId, r.regId);
    }
  }
});

test('the reply command refuses to answer from a sealed folder', async () => {
  const cwd = project('private');
  openListener({ handle: 'moved', cwd, pid: 999999 });
  const m = await sendToSession(config(), { session: 'moved', text: 'status?' });
  const cli = fileURLToPath(new URL('../bin/agent-bridge.mjs', import.meta.url));
  const run = (dir) => spawnSync(process.execPath, [cli, 'reply', m.message_id, 'text'], { cwd: dir, env: process.env, encoding: 'utf8' });
  const refused = run(project('sealed'));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /sealed/);
  assert.equal(run(cwd).status, 0);
});

test('processes reading one inbox at once never take the same message twice', async () => {
  const cwd = project('private');
  for (let i = 0; i < 15; i++) await sendToBot(config(), { bot: 'busy', text: `m${i}`, cwd });
  const code = `const { checkMessages } = await import(${JSON.stringify(new URL('../src/bots.mjs', import.meta.url).href)});
    console.log(JSON.stringify((await checkMessages({ bot: 'busy', waitSeconds: 0 })).messages.map((m) => m.text)));`;
  const runs = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env: process.env })));
  const taken = runs.flatMap((r) => JSON.parse(r.stdout));
  assert.equal(taken.length, 15);
  assert.equal(new Set(taken).size, 15);
});
