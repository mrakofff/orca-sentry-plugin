import path from 'node:path';
import { orcaCliBin, runCli } from './orca-cli.mjs';

const PROVIDER_AGENT = 'codex-third-party';
const validId = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
const label = (row) => (typeof row.name === 'string' && row.name.trim()) || row.id;

// The host's agents.list reports running sessions. The CLI reports enabled agents for a new session in this worktree.
export async function installedAgents(worktree, { bin = orcaCliBin(), exec = runCli } = {}) {
  if (!bin || typeof worktree !== 'string' || !path.isAbsolute(worktree)) {
    return null;
  }
  try {
    const out = await exec(bin, ['agent', 'installed', '--worktree', `path:${worktree}`, '--json'], 5000);
    const data = JSON.parse(out);
    return data?.ok === true && Array.isArray(data.result?.agents) ? data.result.agents : null;
  } catch {
    // A failed lookup differs from an empty list. Keep CLI output and diagnostics out of the panel.
    return null;
  }
}

// Check the form value's shape before any I/O. Only a match in a fresh agent list authorizes a launch.
export function validAgentValue(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const [agent, providerId, extra] = value.split(':', 3);
  return agent === PROVIDER_AGENT ? validId(providerId) && extra === undefined : validId(value);
}

// Bind each provider to its own option so a changed default cannot redirect a launch.
export function agentChoices(rows) {
  const choices = new Map();
  let selected;
  let first;
  for (const row of rows ?? []) {
    if (!validId(row?.id) || row.id === 'none') {
      continue;
    }
    const agent = row.id;
    const hasProviders = agent === PROVIDER_AGENT;
    const entries = hasProviders ? row.providers : [row];
    if (!Array.isArray(entries)) {
      continue;
    }
    let preferred;
    for (const entry of entries) {
      if (!validId(entry?.id)) {
        continue;
      }
      const value = hasProviders ? `${agent}:${entry.id}` : agent;
      if (choices.has(value)) {
        continue;
      }
      const choice = { value, agent, name: label(entry) };
      if (hasProviders) {
        choice.codexProviderId = entry.id;
      }
      choices.set(value, choice);
      if (!preferred || entry.default === true) {
        preferred = value;
      }
    }
    first ??= preferred;
    if (row.default === true) {
      selected ??= preferred;
    }
  }
  return { agents: [...choices.values()], agent: selected ?? first ?? 'none', agentsUnavailable: rows === null };
}
