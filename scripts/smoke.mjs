#!/usr/bin/env node
// Drive grok-server over stdio the way Grok Bot does. Calls real agents.
// usage: node scripts/smoke.mjs <tool> '<json args>' [<tool> '<json args>' ...]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../bin/grok-server.mjs', import.meta.url))],
  env: { ...process.env },
});
const client = new Client({ name: 'smoke', version: '0' });
await client.connect(transport);

const pairs = process.argv.slice(2);
for (let i = 0; i < pairs.length; i += 2) {
  const t0 = Date.now();
  const r = await client.callTool({ name: pairs[i], arguments: JSON.parse(pairs[i + 1] ?? '{}') }, undefined, { timeout: 60000 });
  console.log(`--- ${pairs[i]} (${((Date.now() - t0) / 1000).toFixed(1)}s)${r.isError ? ' ERROR' : ''}`);
  console.log(r.content.map((c) => c.text).join('\n'));
}
await client.close();
