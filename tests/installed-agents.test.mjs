import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { agentChoices, installedAgents } from '../worker/installed-agents.mjs';
import { orcaCliBin } from '../worker/orca-cli.mjs';

test('OrcaX CLI is found by its launch environment or the packaged worker resources', () => {
  const bin = '/app/Contents/Resources/bin/orcax';
  const where = { platform: 'darwin', execPath: null, resourcesPath: null, exists: (p) => p === bin };
  for (const env of [
    { ORCAX_CLI_COMMAND: bin },
    { ORCAX_CLI_BIN_DIR: path.dirname(bin) },
    { ORCA_APP_RESOURCES_PATH: '/app/Contents/Resources' },
  ]) {
    assert.equal(orcaCliBin({ ...where, env }), bin);
  }
  assert.equal(orcaCliBin({ ...where, env: {}, execPath: '/app/Contents/MacOS/OrcaX' }), bin);
  assert.equal(orcaCliBin({ ...where, env: { ORCAX_CLI_COMMAND: './orcax' }, exists: () => true }), null);
});

test('agent installed is scoped to the absolute focused worktree and runs with a short timeout', async () => {
  const calls = [];
  const agents = [{ id: 'gemini', name: 'Gemini', default: true }];
  const exec = async (...args) => {
    calls.push(args);
    return JSON.stringify({ ok: true, result: { agents } });
  };
  const bin = '/app/orca';
  const worktree = '/work/a b;$(pwd)';
  assert.deepEqual(await installedAgents(worktree, { bin, exec }), agents);
  assert.equal(await installedAgents(undefined, { bin, exec }), null);
  assert.equal(await installedAgents('relative/path', { bin, exec }), null);
  assert.equal(await installedAgents(worktree, { bin: null, exec }), null);
  assert.deepEqual(calls, [[bin, ['agent', 'installed', '--worktree', `path:${worktree}`, '--json'], 5000]]);
});

test('an empty list differs from an unavailable CLI, invalid output or a timeout', async () => {
  const lookup = (exec) => installedAgents('/work', { bin: '/app/orca', exec });
  assert.deepEqual(await lookup(async () => '{"ok":true,"result":{"agents":[]}}'), []);
  for (const out of [
    'invalid',
    'null',
    '{"ok":true}',
    '{"ok":false,"result":{"agents":[]}}',
    '{"ok":true,"result":{"agents":{}}}',
  ]) {
    assert.equal(await lookup(async () => out), null);
  }
  assert.equal(
    await lookup(async () => {
      throw new Error('timeout');
    }),
    null,
  );
});

test('falling back to the first available agent still respects its provider default', () => {
  const result = agentChoices([
    { id: 'codex-third-party', providers: [{ id: 'one' }, { id: 'two', default: true }] },
    { id: 'codex' },
  ]);
  assert.equal(result.agent, 'codex-third-party:two');
});

test('malformed and duplicate choices are skipped and the first available agent is used without a default', () => {
  const result = agentChoices([
    null,
    { id: 'none', default: true },
    { id: 'agent --flag' },
    { id: 'codex-third-party:fake' },
    { id: 'codex-third-party', providers: [] },
    { id: 'codex', name: 'Codex', providers: [{ id: 'ignored' }] },
    { id: 'codex', name: 'Duplicate' },
    { id: 'codex-third-party', providers: [null, { id: 'a:b' }, { id: 'good', name: ' ' }, { id: 'good' }] },
  ]);
  assert.equal(result.agent, 'codex');
  assert.deepEqual(result.agents, [
    { value: 'codex', agent: 'codex', name: 'Codex' },
    { value: 'codex-third-party:good', agent: 'codex-third-party', name: 'good', codexProviderId: 'good' },
  ]);
});
