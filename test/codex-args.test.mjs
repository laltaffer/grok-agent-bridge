import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCodexExecArgs, parseCodexJsonl } from '../src/codex-args.mjs';

const cwd = '/tmp/test project';
const id = '11111111-1111-4111-8111-111111111111';
for (const mode of ['read', 'write']) {
  test(`${mode} policy applies to fresh runs and resumes`, () => {
    const args = buildCodexExecArgs({ mode, cwd });
    assert.equal(args[0], 'exec');
    assert.equal(args.at(-1), '-');
    for (const flag of ['--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--strict-config']) {
      assert.ok(args.includes(flag));
    }
    assert.equal(args[args.indexOf('-C') + 1], cwd);
    assert.deepEqual(args.filter((v, i) => args[i - 1] === '--disable'), ['plugins', 'apps', 'hooks']);
    const config = args.filter((v, i) => args[i - 1] === '-c');
    assert.ok(config.includes('approval_policy="never"'));
    assert.ok(!args.includes('danger-full-access'));
    // Both modes: the legacy --sandbox flag grants global reads, so it must never appear.
    assert.ok(!args.includes('--sandbox'), 'legacy flag overrides restricted reads');
    assert.ok(config.includes('default_permissions="bridge"'));
    assert.ok(config.includes(`permissions={bridge={filesystem={":minimal"="read",":workspace_roots"="${mode}","/tmp"="none","/private/tmp"="none","/private/var/folders"="none"}}}`));
    assert.ok(config.includes('project_doc_max_bytes=0'));
    assert.deepEqual(buildCodexExecArgs({ mode, cwd, model: 'example', resumeSessionId: id }),
      [...args.slice(0, -1), '--model', 'example', 'resume', id, '-']);
  });
}

test('invalid modes and option-like resume ids fail closed', () => {
  assert.throws(() => buildCodexExecArgs({ mode: 'other', cwd }));
  assert.throws(() => buildCodexExecArgs({ mode: 'read', cwd, resumeSessionId: '--last' }));
});

test('extracts the final message and thread id after retries and tool output', () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: id }),
    '{"type":"error","message":"reconnecting"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"Working","phase":"commentary"}}',
    '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"ignored"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"Done","phase":"final_answer"}}',
    '{"type":"turn.completed"}',
    '{"type":',
  ].join('\n');
  assert.deepEqual(parseCodexJsonl(stdout), { text: 'Done', sessionId: id, error: null });
});

test('handles older unphased messages, errors and missing results', () => {
  const old = '{"type":"item.completed","item":{"type":"agent_message","text":"Answer"}}';
  assert.equal(parseCodexJsonl(old).text, 'Answer');
  assert.equal(parseCodexJsonl('{"type":"turn.failed","error":{"message":"failed"}}').error, 'failed');
  assert.equal(parseCodexJsonl('{"type":"error","message":"offline"}').error, 'offline');
  assert.ok(parseCodexJsonl('').error);
  assert.ok(parseCodexJsonl('{"type":"item.completed","item":{"type":"agent_message","phase":"commentary","text":"Working"}}').error);
});
