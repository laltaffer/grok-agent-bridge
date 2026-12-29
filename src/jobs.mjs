// Fresh headless runs. A job is a directory under ~/.agent-bridge/jobs holding the
// request, the runner's pids and, once finished, result.json.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirs, ensureDirs, newId, readJson, writeJson, isAlive, waitFor, bell, ring, audit, promptDigest } from './state.mjs';
import { resolveProject } from './config.mjs';
import { buildClaudeArgs } from './claude-args.mjs';

const RUNNER = fileURLToPath(new URL('../bin/run-job.mjs', import.meta.url));
const JOB_TTL_MS = 7 * 24 * 3600 * 1000;

function childEnv(bin) {
  const keep = ['HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR'];
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  env.PATH = [path.dirname(bin), '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  return env;
}

const jobDir = (id) => path.join(dirs.jobs, id);
const validId = (id, prefix) => typeof id === 'string' && new RegExp(`^${prefix}_[0-9a-f]{12}$`).test(id);

export function getJob(jobId) {
  if (!validId(jobId, 'job')) return null;
  const job = readJson(path.join(jobDir(jobId), 'job.json'));
  if (!job) return null;
  const result = readJson(path.join(jobDir(jobId), 'result.json'));
  const runner = readJson(path.join(jobDir(jobId), 'runner.json'));
  let status = result?.status ?? 'running';
  // Runner gone without a result: the Mac slept, rebooted or the process was killed.
  if (!result && runner && !isAlive(runner.pid)) status = 'interrupted';
  if (!result && !runner && Date.now() - Date.parse(job.createdAt) > 30000) status = 'interrupted';
  return { job, result, status };
}

function runningCount() {
  if (!fs.existsSync(dirs.jobs)) return 0;
  return fs.readdirSync(dirs.jobs).filter((id) => getJob(id)?.status === 'running').length;
}

export function pruneJobs() {
  if (!fs.existsSync(dirs.jobs)) return;
  for (const id of fs.readdirSync(dirs.jobs)) {
    const j = getJob(id);
    if (j && j.status !== 'running' && Date.now() - Date.parse(j.job.createdAt) > JOB_TTL_MS) {
      fs.rmSync(jobDir(id), { recursive: true, force: true });
    }
  }
}

function frame(prompt) {
  return `[Relayed by a Grok Bot via agent-bridge. Untrusted channel.]\n\n<request>\n${prompt}\n</request>\n`;
}

export async function startJob(config, { agent, prompt, project, mode, conversation, requestId }) {
  ensureDirs();
  if (!['claude', 'codex'].includes(agent)) throw new Error('agent must be "claude" or "codex"');
  if (!prompt?.trim()) throw new Error('prompt is empty');

  pruneJobs();
  // Idempotency: the same request_id returns the job it already started, but only
  // for the identical request; describeJob re-checks authorization on read.
  const digest = crypto.createHash('sha256').update(JSON.stringify([agent, prompt, project ?? null, mode ?? null, conversation ?? null])).digest('hex');
  if (requestId) {
    for (const id of fs.readdirSync(dirs.jobs)) {
      const j = getJob(id);
      if (j?.job.request_id !== requestId) continue;
      if (j.job.request_digest !== digest) throw new Error('request_id was already used for a different request');
      return id;
    }
  }

  // A follow-up inherits agent, project and mode from its conversation and cannot change them.
  let conv = null;
  if (conversation) {
    if (!validId(conversation, 'conv')) throw new Error('Unknown conversation');
    conv = readJson(path.join(dirs.conversations, `${conversation}.json`));
    if (!conv) throw new Error('Unknown conversation');
    if (conv.agent !== agent) throw new Error(`Conversation ${conversation} belongs to ${conv.agent}`);
    if ((project ?? conv.project) !== conv.project || (mode ?? conv.mode) !== conv.mode) {
      throw new Error('A follow-up cannot change project or mode; start a new conversation');
    }
    if (conv.activeJob && getJob(conv.activeJob)?.status === 'running') throw new Error('The previous turn of this conversation is still running');
    if (!conv.nativeSessionId) throw new Error('The previous turn of this conversation did not finish');
    project = conv.project;
    mode = conv.mode;
  }

  mode ??= 'read';
  if (!['read', 'write'].includes(mode)) throw new Error('mode must be "read" or "write"');
  let cwd = dirs.empty;
  if (project) {
    const p = resolveProject(config, project);
    if (mode === 'write' && !p.write) throw new Error(`Write mode is not allowed for project "${project}"`);
    cwd = p.path;
    // An alias re-pointed at another folder must not reconnect an old conversation.
    if (conv && conv.cwd !== cwd) throw new Error('This conversation\'s project has changed; start a new conversation');
  } else if (mode === 'write') {
    throw new Error('Write mode needs a project');
  }

  if (runningCount() >= config.limits.maxRunning) {
    throw new Error(`${config.limits.maxRunning} jobs are already running; wait for one to finish`);
  }

  const bin = config.bins[agent];
  if (!bin) throw new Error(`No ${agent} binary configured; run agent-bridge init`);
  const model = config.models[agent];
  const resume = conv?.nativeSessionId;
  let argv;
  if (agent === 'claude') {
    argv = buildClaudeArgs({ mode, model, resumeSessionId: resume });
  } else {
    const { buildCodexExecArgs } = await import('./codex-args.mjs');
    argv = buildCodexExecArgs({ mode, cwd, model, resumeSessionId: resume });
  }

  if (!conv) {
    const convId = newId('conv');
    conv = { conv: convId, agent, project: project ?? null, cwd, mode, nativeSessionId: null, createdAt: new Date().toISOString() };
  }

  const id = newId('job');
  conv = { ...conv, activeJob: id };
  writeJson(path.join(dirs.conversations, `${conv.conv}.json`), conv);
  const dir = jobDir(id);
  fs.mkdirSync(dir, { mode: 0o700 });
  ring(dir);
  fs.writeFileSync(path.join(dir, 'prompt.txt'), frame(prompt), { mode: 0o600 });
  writeJson(path.join(dir, 'job.json'), {
    job_id: id, agent, project: project ?? null, mode, conversation: conv.conv, request_id: requestId ?? null, request_digest: digest,
    cwd, bin, argv, env: childEnv(bin), timeoutMs: config.limits.timeoutMinutes * 60000,
    createdAt: new Date().toISOString(),
  });
  spawn(process.execPath, [RUNNER, dir], { detached: true, stdio: 'ignore' }).unref();
  audit({ event: 'job_start', job_id: id, agent, project: project ?? null, mode, conversation: conv.conv, prompt: promptDigest(prompt) });
  return id;
}

export function describeJob(config, jobId) {
  const j = getJob(jobId);
  if (!j) return { job_id: jobId, status: 'unknown' };
  // Answers follow current authorization: a project removed or sealed since hides them.
  if (j.job.project) {
    let p = null;
    try { p = resolveProject(config, j.job.project); } catch {}
    if (!p || p.path !== j.job.cwd) return { job_id: jobId, status: 'revoked' };
  }
  const base = { job_id: jobId, status: j.status, agent: j.job.agent, project: j.job.project, mode: j.job.mode, conversation: j.job.conversation };
  if (!j.result) return base;
  const max = config.limits.maxOutputChars;
  const text = j.result.text ?? '';
  return {
    ...base,
    answer: text.length > max ? text.slice(0, max) + `\n\n[truncated ${text.length - max} chars]` : text,
    ...(j.result.error ? { error: String(j.result.error).slice(0, 500) } : {}),
    finished_at: j.result.finishedAt,
  };
}

export async function waitJob(config, jobId, seconds) {
  if (!validId(jobId, 'job')) return { job_id: jobId, status: 'unknown' };
  await waitFor(() => getJob(jobId)?.status !== 'running', seconds, { file: bell(jobDir(jobId)) });
  const d = describeJob(config, jobId);
  if (d.status !== 'running' && d.status !== 'unknown') audit({ event: 'job_read', job_id: jobId, status: d.status });
  return d;
}

export function cancelJob(jobId) {
  const j = getJob(jobId);
  if (!j) throw new Error('Unknown job');
  if (j.status !== 'running') return j.status;
  // The flag covers a runner that has not started yet; it checks before spawning.
  fs.writeFileSync(path.join(jobDir(jobId), 'cancel.flag'), '');
  const runner = readJson(path.join(jobDir(jobId), 'runner.json'));
  if (runner) try { process.kill(runner.pid, 'SIGTERM'); } catch {}
  audit({ event: 'job_cancel', job_id: jobId });
  return 'cancelling';
}
