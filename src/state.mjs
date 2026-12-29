// Shared on-disk state. Everything the bridge knows lives under one directory so a
// restarted server (Grok reaps idle connectors after 10 minutes) picks up where it was.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const STATE_DIR = process.env.AGENT_BRIDGE_HOME || path.join(os.homedir(), '.agent-bridge');

export const dirs = {
  jobs: path.join(STATE_DIR, 'jobs'),
  conversations: path.join(STATE_DIR, 'conversations'),
  live: path.join(STATE_DIR, 'live'),       // one JSON per session open to Grok
  mail: path.join(STATE_DIR, 'mail'),       // mail/<session>/<message_id>.json: Grok to a session, and its reply
  outbox: path.join(STATE_DIR, 'outbox'),   // outbox/<bot>/<message_id>.json: a session to a Grok bot, and its reply
  empty: path.join(STATE_DIR, 'empty-workspace'),
};

export function ensureDirs() {
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

// Atomic JSON write: readers never see a half-written file.
export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Metadata only: never the prompt or the answer.
export function audit(event) {
  ensureDirs();
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  fs.appendFileSync(path.join(STATE_DIR, 'audit.jsonl'), line + '\n', { mode: 0o600 });
}

export function promptDigest(text) {
  return { chars: text.length, sha256: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A bell is a small file in a mailbox or job folder. Writers touch it after a change;
// waiters watch it, so they wake in about a millisecond instead of on the next poll.
export const bell = (dir) => path.join(dir, '.bell');
export function ring(dir) {
  try { fs.writeFileSync(bell(dir), '1', { mode: 0o600 }); } catch {}
}

// Run fn while no other bridge process holds this folder. fn must be synchronous and
// quick. A lock older than 5 s belongs to a process that died, so it is taken over.
export function withLock(dir, fn) {
  const lock = path.join(dir, '.lock');
  const deadline = Date.now() + 6000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST' || Date.now() > deadline) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmdirSync(lock); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

// Wait until fn() returns a truthy value or the deadline passes. fn runs again when
// `file` changes, at most every minGapMs, and every fallbackMs in case an event is missed.
export async function waitFor(fn, seconds, { file, fallbackMs = 1000, minGapMs = 0 } = {}) {
  const deadline = Date.now() + seconds * 1000;
  let changed = false;
  let wake = () => {};
  let watcher = null;
  // Watch before the first check, so a change in between is not lost.
  try {
    watcher = fs.watch(file, () => { changed = true; wake(); });
    watcher.on('error', () => {});
  } catch {}
  try {
    for (;;) {
      // On macOS a file watch is armed, and re-armed after each event, only when the event
      // loop next polls. Let it poll before checking, or a change in that gap goes unseen.
      for (let i = 0; i < 5; i++) {
        changed = false;
        await new Promise(setImmediate);
        if (!changed) break;
      }
      const v = await fn();
      const left = deadline - Date.now();
      if (v || left <= 0) return v;
      if (minGapMs) await sleep(Math.min(minGapMs, left));
      if (!changed) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, Math.min(fallbackMs, Math.max(0, deadline - Date.now())));
          wake = () => { clearTimeout(t); resolve(); };
        });
      }
    }
  } finally {
    watcher?.close();
  }
}
