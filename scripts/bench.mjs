#!/usr/bin/env node
// Time the bridge's own overhead: no agent runs, and state goes to a temp folder.
// A stand-in session answers the moment it is notified.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PROJECTS = 35, FOLDERS = 800, RUNS = 20;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-bench-'));
const projects = {};
for (let p = 0; p < PROJECTS; p++) {
  const dir = path.join(home, 'projects', `p${p}`);
  for (let f = 0; f < FOLDERS; f++) fs.mkdirSync(path.join(dir, `a${f % 20}`, `b${f}`), { recursive: true });
  projects[`p${p}`] = { path: dir };
}
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ requireTier: false, projects }));

const connect = async (file, env) => {
  const client = new Client({ name: 'bench', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL(file, import.meta.url))],
    env: { ...process.env, AGENT_BRIDGE_HOME: home, ...env },
  }));
  return client;
};
const grok = await connect('../bin/grok-server.mjs');
const session = await connect('../bin/claude-channel.mjs', { AGENT_BRIDGE_SESSION: 'bench', AGENT_BRIDGE_CWD: projects.p0.path });
const call = async (name, args = {}) => JSON.parse((await grok.callTool({ name, arguments: args })).content[0].text);
session.fallbackNotificationHandler = (n) => {
  arrived = performance.now();
  return session.callTool({ name: 'reply', arguments: { message_id: n.params.meta.message_id, text: 'ok' } });
};
let arrived;
await new Promise((r) => setTimeout(r, 500));

const list = [], delivery = [], round = [];
for (let i = 0; i < RUNS; i++) {
  let t = performance.now();
  await call('list_targets');
  list.push(performance.now() - t);
  t = performance.now();
  const m = await call('send_to_session', { session: 'bench', text: 'hi' });
  const r = await call('get_reply', { message_id: m.message_id, wait_seconds: 10 });
  if (r.reply !== 'ok') throw new Error(JSON.stringify(r));
  round.push(performance.now() - t);
  delivery.push(arrived - t);
}
const show = (name, a) => { a.sort((x, y) => x - y); console.log(`${name.padEnd(28)} median ${a[a.length >> 1].toFixed(1)} ms   max ${a.at(-1).toFixed(1)} ms`); };
console.log(`${PROJECTS} projects of ${FOLDERS} folders, ${RUNS} runs`);
show('list_targets', list);
show('message reaches the session', delivery);
show('message and reply', round);
await Promise.all([grok.close(), session.close()]);
fs.rmSync(home, { recursive: true, force: true });
