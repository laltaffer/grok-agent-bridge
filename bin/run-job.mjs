#!/usr/bin/env node
// Detached runner for one job: spawns the agent, enforces the timeout, writes
// result.json. It outlives the MCP server, which Grok reaps after 10 idle minutes.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readJson, writeJson, ring, dirs } from '../src/state.mjs';
import { parseClaudeJson } from '../src/claude-args.mjs';

const jobDir = process.argv[2];
const job = readJson(path.join(jobDir, 'job.json'));
const out = fs.openSync(path.join(jobDir, 'stdout.txt'), 'w', 0o600);
const err = fs.openSync(path.join(jobDir, 'stderr.txt'), 'w', 0o600);

if (fs.existsSync(path.join(jobDir, 'cancel.flag'))) {
  writeJson(path.join(jobDir, 'result.json'), { status: 'cancelled', exitCode: null, text: '', error: null, sessionId: null, finishedAt: new Date().toISOString() });
  ring(jobDir);
  process.exit(0);
}

const child = spawn(job.bin, job.argv, {
  cwd: job.cwd,
  env: job.env,
  stdio: ['pipe', out, err],
  detached: true, // own process group, so a timeout kills the whole tree
});
child.stdin.end(fs.readFileSync(path.join(jobDir, 'prompt.txt')));
writeJson(path.join(jobDir, 'runner.json'), { pid: process.pid, childPid: child.pid, startedAt: new Date().toISOString() });

let ending = null;
function stop(status) {
  if (ending) return;
  ending = status;
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000).unref();
}
const timer = setTimeout(() => stop('timeout'), job.timeoutMs);
process.on('SIGTERM', () => stop('cancelled'));
process.on('SIGINT', () => stop('cancelled'));

child.on('error', (e) => finish(null, `spawn failed: ${e.message}`));
child.on('exit', (code) => finish(code, null));

let finished = false;
async function finish(code, spawnError) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  // Take down anything the agent left running in its group before this process exits.
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  const stdout = fs.readFileSync(path.join(jobDir, 'stdout.txt'), 'utf8');
  let parsed = { text: '', sessionId: null, error: spawnError };
  if (!spawnError) {
    if (job.agent === 'claude') parsed = parseClaudeJson(stdout);
    else parsed = (await import('../src/codex-args.mjs')).parseCodexJsonl(stdout);
  }
  const status = ending ?? (code === 0 && !parsed.error ? 'done' : 'failed');
  const stderrTail = status === 'failed'
    ? fs.readFileSync(path.join(jobDir, 'stderr.txt'), 'utf8').slice(-2000)
    : undefined;
  // Bind the native session to the bridge-owned conversation handle for follow-ups.
  if (job.conversation && parsed.sessionId && status === 'done') {
    const file = path.join(dirs.conversations, `${job.conversation}.json`);
    const conv = readJson(file);
    if (conv) writeJson(file, { ...conv, nativeSessionId: parsed.sessionId, lastJob: job.job_id });
  }
  writeJson(path.join(jobDir, 'result.json'), {
    status,
    exitCode: code,
    text: parsed.text,
    error: (parsed.error ?? (status === 'failed' ? `exit code ${code}` : null))?.slice(0, 500) ?? null,
    stderrTail,
    sessionId: parsed.sessionId,
    finishedAt: new Date().toISOString(),
  });
  ring(jobDir);
  process.exit(0);
}
