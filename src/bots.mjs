// Messages from a Claude session to a Grok bot, and the bot's reply. Grok Bot has no
// inbound socket, so a message waits in outbox/<bot>/ and the bot reads it with
// check_messages. If the user set up that bot's webhook routine, sending also wakes it.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { dirs, ensureDirs, newId, readJson, writeJson, ring, bell, waitFor, withLock, audit, promptDigest } from './state.mjs';
import { sanitizeHandle, shareable } from './live.mjs';

const MAX_UNREAD = 20;
const MAX_CHARS = 60000;
const MAX_REPLIES = 20;
export const KEYCHAIN_SERVICE = 'agent-bridge-webhook';

const botDir = (bot) => path.join(dirs.outbox, bot);
const file = (m) => path.join(botDir(m.bot), `${m.message_id}.json`);

function save(m) {
  writeJson(file(m), m);
  ring(botDir(m.bot));
}

function messages(bot) {
  if (!fs.existsSync(botDir(bot))) return [];
  return fs.readdirSync(botDir(bot)).filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(botDir(bot), f))).filter(Boolean)
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));
}

export function findBotMessage(id) {
  if (!/^out_[0-9a-f]{12}$/.test(id ?? '') || !fs.existsSync(dirs.outbox)) return null;
  for (const bot of fs.readdirSync(dirs.outbox)) {
    const m = readJson(path.join(botDir(bot), `${id}.json`));
    if (m) return m;
  }
  return null;
}

// The nudge says only that a message is waiting; the text never goes through the webhook.
export async function wakeBot(config, bot, { fetchFn = fetch, readKey = keychainKey } = {}) {
  const saved = config.bots[bot]?.webhook;
  if (!saved) return 'no_webhook';
  let url, key;
  try {
    url = checkWebhookUrl(saved);
    key = await readKey(keyAccount(bot, url));
  } catch {
    return 'webhook_failed: no usable key or URL; run agent-bridge bot again';
  }
  // Report fixed text only: an exception from this request can quote the key.
  if (!/^[\x21-\x7e]+$/.test(key)) return 'webhook_failed: the saved key is not valid; run agent-bridge bot again';
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ context: `A Claude session left a message for you. Call the agent-bridge tool check_messages with bot "${bot}".` }),
      redirect: 'error', // never carry the key to another host
      signal: AbortSignal.timeout(8000),
    });
    return res.ok ? 'woken' : `webhook_failed: HTTP ${res.status}`;
  } catch (e) {
    return `webhook_failed: ${e.name === 'TimeoutError' ? 'timed out' : 'could not reach the webhook'}`;
  }
}

// The key is filed under the bot and the host it was saved for, so an edited URL in the
// config file cannot send it anywhere else.
export const keyAccount = (bot, url) => `${bot}@${new URL(url).host}`;

export function checkWebhookUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !url.pathname.startsWith('/automations/webhook/')) {
    throw new Error('expected the https://.../automations/webhook/... URL that Grok Bot shows for the routine');
  }
  return url.href;
}

function keychainKey(account) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], (err, out) =>
      (err ? reject(new Error('no key')) : resolve(out.trim())));
  });
}

export async function sendToBot(config, { bot, text, cwd }, deps) {
  ensureDirs();
  const name = sanitizeHandle(bot ?? '');
  if (!text?.trim()) throw new Error('The message is empty');
  if (text.length > MAX_CHARS) throw new Error(`The message is over ${MAX_CHARS} characters`);
  if (!shareable(cwd)) throw new Error(`${cwd} is sealed, has no privacy tier, or contains a sealed or unreadable folder, so nothing can be sent to Grok from here. Run this from the project the message is about.`);
  if (messages(name).filter((m) => m.status === 'unread').length >= MAX_UNREAD) throw new Error(`"${name}" already has ${MAX_UNREAD} unread messages`);
  fs.mkdirSync(botDir(name), { recursive: true, mode: 0o700 });
  const m = { message_id: newId('out'), bot: name, from: path.basename(cwd), cwd, text, sentAt: new Date().toISOString(), status: 'unread' };
  save(m);
  audit({ event: 'bot_send', bot: name, from: m.from, message_id: m.message_id, prompt: promptDigest(text) });
  return { ...m, wake: await wakeBot(config, name, deps) };
}

// Grok side. Unread messages, oldest first; reading marks them read.
export async function checkMessages({ bot, waitSeconds, includeRead }) {
  ensureDirs();
  const name = sanitizeHandle(bot);
  const pick = () => messages(name).filter((m) => (includeRead || m.status === 'unread') && shareable(m.cwd)).slice(-MAX_UNREAD);
  fs.mkdirSync(botDir(name), { recursive: true, mode: 0o700 });
  ring(botDir(name)); // the bell must exist before it can be watched
  await waitFor(() => pick().length > 0, waitSeconds, { file: bell(botDir(name)) });
  // Read and mark under one lock, so two calls never both take a message or undo a reply.
  const found = withLock(botDir(name), () => {
    const list = pick();
    for (const m of list.filter((x) => x.status === 'unread')) save({ ...m, status: 'read', readAt: new Date().toISOString() });
    return list;
  });
  for (const m of found.filter((x) => x.status === 'unread')) audit({ event: 'bot_read', bot: name, message_id: m.message_id });
  const elsewhere = unreadByBot().filter((b) => b.bot !== name);
  return {
    bot: name,
    messages: found.map((m) => ({ message_id: m.message_id, from: m.from, sent_at: m.sentAt, text: m.text, ...(repliesTo(m).length ? { your_replies: repliesTo(m) } : {}) })),
    ...(elsewhere.length ? { unread_for_other_bots: elsewhere } : {}),
  };
}

export function unreadByBot() {
  if (!fs.existsSync(dirs.outbox)) return [];
  return fs.readdirSync(dirs.outbox).map((bot) => ({ bot, unread: messages(bot).filter((m) => m.status === 'unread').length })).filter((b) => b.unread);
}

// 0.2.0 stored a single `reply`, which its sender has already seen.
const repliesTo = (m) => m.replies ?? (m.reply ? [m.reply] : []);
const taken = (m) => m.taken ?? (m.reply ? 1 : 0);

// A bot may answer the same message again, to correct or add to what it said.
export function replyToMessage({ messageId, text }) {
  const m = findBotMessage(messageId);
  if (!m) throw new Error('Unknown message_id');
  const count = withLock(botDir(m.bot), () => {
    const cur = findBotMessage(messageId);
    const replies = [...repliesTo(cur), text];
    if (replies.length > MAX_REPLIES) throw new Error(`That message already has ${MAX_REPLIES} replies`);
    const { reply, ...rest } = cur;
    save({ ...rest, status: 'replied', replies, taken: taken(cur), repliedAt: new Date().toISOString() });
    return replies.length;
  });
  audit({ event: 'bot_reply', bot: m.bot, message_id: messageId, prompt: promptDigest(text) });
  return {
    message_id: messageId,
    status: 'replied',
    ...(count > 1 ? { note: 'Added to your earlier reply. The Claude session sees it now if it is still waiting, or the next time it messages you.' } : {}),
  };
}

function takeReplies(messageId) {
  const { bot } = findBotMessage(messageId);
  return withLock(botDir(bot), () => {
    const cur = findBotMessage(messageId);
    const fresh = repliesTo(cur).slice(taken(cur));
    if (fresh.length) save({ ...cur, taken: repliesTo(cur).length });
    return fresh;
  });
}

// The replies the sender has not seen yet; waits for one if there are none.
export async function waitBotReply(messageId, seconds) {
  const m = findBotMessage(messageId);
  if (!m) throw new Error('Unknown message_id');
  const waiting = () => { const cur = findBotMessage(messageId); return cur && repliesTo(cur).length > taken(cur); };
  await waitFor(waiting, seconds, { file: bell(botDir(m.bot)) });
  return { bot: m.bot, replies: findBotMessage(messageId) ? takeReplies(messageId) : [] };
}

// Replies that came after the session stopped waiting, for messages sent from this folder.
export function lateReplies({ bot, cwd }) {
  return messages(bot).filter((m) => m.cwd === cwd)
    .flatMap((m) => takeReplies(m.message_id).map((text) => ({ message_id: m.message_id, text })));
}
