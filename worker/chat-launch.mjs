import { orcaCliBin, runCli } from './orca-cli.mjs';

export async function chatAgentIds({ bin = orcaCliBin(), exec = runCli } = {}) {
  if (!bin) {
    return [];
  }
  try {
    const data = JSON.parse(await exec(bin, ['status', '--environment', 'local', '--json'], 5000));
    const caps = data?.result?.runtime?.capabilities;
    if (
      data?.ok === true &&
      Array.isArray(caps) &&
      caps.includes('agent.launch.surface.v1') &&
      caps.includes('agent-session.structured.v1')
    ) {
      return ['claude', 'codex'];
    }
  } catch {
    // Older hosts still support terminal launches through workspace.create.
  }
  return [];
}

// The plugin API always launches in a terminal. Address the newly created workspace explicitly even if focus moved.
export async function launchChat({ workspaceId, agent, prompt }, { bin = orcaCliBin(), exec = runCli } = {}) {
  if (!bin) {
    return null;
  }
  const target = workspaceId.startsWith('identity:') ? workspaceId : `id:${workspaceId}`;
  const hasPrompt = !!prompt.trim();
  const args = [
    'agent',
    'launch',
    '--environment',
    'local',
    '--worktree',
    target,
    '--agent',
    agent,
    '--surface',
    'chat',
    '--focus',
    '--json',
  ];
  if (hasPrompt) {
    // One assignment keeps leading "--" in the user's text from becoming another CLI option.
    args.push(`--prompt=${prompt}`);
  }
  try {
    const data = JSON.parse(await exec(bin, args, 60000));
    const { outcome, prompt: receipt } = data?.result ?? {};
    if (data?.ok === true && outcome?.handle) {
      if (outcome.kind === 'structured' && (!hasPrompt || receipt?.outcome === 'journaled')) {
        return 'chat';
      }
      if (outcome.kind === 'terminal' && (!hasPrompt || receipt?.outcome === 'handed-to-terminal')) {
        return 'terminal';
      }
    }
  } catch {
    // execFile errors may include the prompt. A lost reply is never grounds for a second launch.
  }
  return null;
}
