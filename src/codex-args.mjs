// --sandbox read-only and workspace-write both grant global reads and override
// default_permissions, so both modes use a profile limited to the project.
// :minimal includes the temp folders, where other agents leave scratch files; deny them.
// With a restricted profile, loading AGENTS.md also needs a helper outside cwd.
const profile = (access) => [
  '-c', 'default_permissions="bridge"',
  '-c', `permissions={bridge={filesystem={":minimal"="read",":workspace_roots"="${access}","/tmp"="none","/private/tmp"="none","/private/var/folders"="none"}}}`,
  '-c', 'project_doc_max_bytes=0',
];

export function buildCodexExecArgs({ mode, cwd, model, resumeSessionId }) {
  if (mode !== 'read' && mode !== 'write') throw new Error('Invalid Codex mode');
  if (resumeSessionId?.startsWith('-')) throw new Error('Invalid Codex session id');
  return [
    'exec', '--json', '--skip-git-repo-check', '-C', cwd,
    '--ignore-user-config', '--ignore-rules', '--strict-config',
    '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks',
    '-c', 'approval_policy="never"',
    ...profile(mode),
    ...(model ? ['--model', model] : []),
    // -C and --sandbox belong to exec, before the resume subcommand.
    ...(resumeSessionId ? ['resume', resumeSessionId] : []),
    '-',
  ];
}

export function parseCodexJsonl(stdout) {
  let text = '', sessionId = null, error = null;
  for (const line of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'thread.started') sessionId = event.thread_id;
    if (event?.type === 'item.completed') {
      const item = event.item;
      if (item?.type === 'agent_message' && item.phase !== 'commentary' && typeof item.text === 'string') {
        text = item.text;
      }
    }
    if (event?.type === 'error') error = event.message ?? 'Codex reported an error';
    if (event?.type === 'turn.failed') error = event.error?.message ?? error ?? 'Codex turn failed';
    // Transient connection errors can precede a successful retry.
    if (event?.type === 'turn.completed') error = null;
  }
  return { text, sessionId, error: error ?? (text ? null : 'Codex produced no final message') };
}
