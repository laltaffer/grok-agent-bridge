import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const defaultHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function parseLine(line) {
  try { return JSON.parse(line); } catch { return null; } // A writer may still be appending.
}

function threadNames(home) {
  const names = new Map();
  const index = path.join(home, 'session_index.jsonl');
  if (fs.existsSync(index)) {
    for (const line of fs.readFileSync(index, 'utf8').split('\n')) {
      const row = parseLine(line);
      if (row?.id) names.set(row.id, row.thread_name);
    }
  }

  // Some current threads only have a name in SQLite. Older Node 22 releases
  // and older Codex homes may only support the append-only index above.
  const file = path.join(home, 'state_5.sqlite');
  if (!fs.existsSync(file)) return names;
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) return names;
  let db;
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    for (const row of db.prepare('SELECT id, name FROM threads WHERE archived = 0 AND name IS NOT NULL').all()) {
      names.set(row.id, row.name);
    }
  } catch {
    // Older schemas lack threads.name.
  } finally {
    db?.close();
  }
  return names;
}

function rolloutFor(id, home) {
  const sessions = path.join(home, 'sessions');
  if (!uuid.test(id) || !fs.existsSync(sessions)) return null;
  for (const entry of fs.readdirSync(sessions, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${id}.jsonl`) &&
        /^\d{4}\/\d{2}\/\d{2}$/.test(path.relative(sessions, entry.parentPath))) {
      return path.join(entry.parentPath, entry.name);
    }
  }
  return null;
}

// The thread's working directory, from the session_meta first line. The bridge
// gates live threads on that directory's privacy tier.
function sessionCwd(rolloutPath) {
  const fd = fs.openSync(rolloutPath, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const first = parseLine(buf.subarray(0, n).toString('utf8').split('\n')[0]);
    return first?.type === 'session_meta' && typeof first.payload?.cwd === 'string' ? first.payload.cwd : null;
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveThread(threadOrName, { codexHome = defaultHome() } = {}) {
  if (!threadOrName) return null;
  const names = threadNames(codexHome);
  const ids = uuid.test(threadOrName) ? [threadOrName.toLowerCase()]
    : [...names].filter(([, name]) => name === threadOrName).map(([id]) => id);
  let match = null;
  for (const id of ids) {
    const rolloutPath = rolloutFor(id, codexHome);
    if (!rolloutPath) continue;
    if (match) return null; // An ambiguous name must never open the wrong session.
    match = { id, name: names.get(id) ?? null, rolloutPath, cwd: sessionCwd(rolloutPath) };
  }
  return match;
}

export async function queueToThread(threadId, text, { codexBin = 'codex' } = {}) {
  if (!uuid.test(threadId)) return { ok: false, warning: 'Invalid Codex thread id' };
  const message = text.startsWith('-') ? [`--message=${text}`] : ['--message', text];
  try {
    const { stderr, stdout } = await run(codexBin, ['queue', '--thread', threadId, ...message, '--resume'], { timeout: 15000 });
    const warning = stderr.trim() || stdout.split('\n').find(line => /^warning:/i.test(line)) || null;
    return { ok: true, warning };
  } catch (err) {
    // execFile's error.message includes the entire private prompt.
    return { ok: false, warning: err.stderr?.trim() || `Codex queue failed (${err.signal || err.code})` };
  }
}

// With a marker, only the turn whose user message carries it counts, so the user's
// own questions in that thread never come back to Grok as the reply.
export async function findReplyAfter(threadId, sinceIso, { codexHome = defaultHome(), rolloutPath, marker } = {}) {
  const file = rolloutPath ?? rolloutFor(threadId, codexHome);
  const since = Date.parse(sinceIso);
  if (!file || !Number.isFinite(since)) return null;
  let waiting = false;
  const stream = fs.createReadStream(file);
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const event = parseLine(line);
      const p = event?.payload;
      const at = Date.parse(event?.timestamp);
      if (!p || !Number.isFinite(at) || at < since) continue;
      const message = event.type === 'response_item' && p.type === 'message';
      const msg = event.type === 'event_msg' ? p.type : null;
      const item = msg === 'item_completed' ? p.item : null;
      const isUser = (message && p.role === 'user') || msg === 'user_message' || item?.type === 'UserMessage';
      if (isUser) {
        const ours = !marker || line.includes(marker);
        // Another user message before our answer makes the next reply ambiguous: stop.
        if (waiting && !ours && marker) return null;
        if (ours) waiting = true;
      }
      if (!waiting) continue;
      let text;
      if (msg === 'task_complete') text = p.last_agent_message;
      if (msg === 'agent_message' && p.phase === 'final_answer') text = p.message;
      if (item?.type === 'AgentMessage' && item.phase === 'final_answer') {
        text = item.content?.filter(c => c.type === 'Text').map(c => c.text).join('');
      }
      if (message && p.role === 'assistant' && p.phase === 'final_answer' && (!p.status || p.status === 'completed')) {
        text = p.content?.filter(c => c.type === 'output_text').map(c => c.text).join('');
      }
      if (text) return { text, at: event.timestamp };
      if (['turn_aborted', 'task_complete', 'task_started'].includes(msg)) waiting = false;
    }
    return null;
  } finally {
    stream.destroy();
  }
}
