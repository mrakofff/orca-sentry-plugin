import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatAgentIds, launchChat } from '../worker/chat-launch.mjs';

const bin = '/app/orcax';
const json = (result) => JSON.stringify({ ok: true, result });
const workspaceId = 'identity:wt2:local:22222222-2222-4222-8222-222222222222';

test('chat needs explicit surface support and structured sessions from the local OrcaX runtime', async () => {
  const available = (capabilities) =>
    chatAgentIds({
      bin,
      exec: async (exe, args, timeout) => {
        assert.equal(exe, bin);
        assert.deepEqual(args, ['status', '--environment', 'local', '--json']);
        assert.equal(timeout, 5000);
        return json({ runtime: { capabilities } });
      },
    });
  const caps = ['agent-session.structured.v1', 'agent.launch.surface.v1'];
  assert.deepEqual(await available(caps), ['claude', 'codex']);
  for (const absent of [undefined, [], [caps[0]], [caps[1]]]) {
    assert.deepEqual(await available(absent), []);
  }
  assert.deepEqual(await chatAgentIds({ bin: null }), []);
  assert.deepEqual(await chatAgentIds({ bin, exec: async () => 'invalid' }), []);
});

test('chat addresses only the new workspace and carries the multiline prompt as a literal argument', async () => {
  const prompt = '--environment other\n\n $(echo "hello") = "x"\n';
  const calls = [];
  const exec = async (...args) => {
    calls.push(args);
    return json({ outcome: { kind: 'structured', handle: 'session' }, prompt: { outcome: 'journaled' } });
  };
  const result = await launchChat({ workspaceId, agent: 'codex', prompt }, { bin, exec });
  assert.equal(result, 'chat');
  assert.deepEqual(calls, [
    [
      bin,
      [
        'agent',
        'launch',
        '--environment',
        'local',
        '--worktree',
        workspaceId,
        '--agent',
        'codex',
        '--surface',
        'chat',
        '--focus',
        '--json',
        `--prompt=${prompt}`,
      ],
      60000,
    ],
  ]);
});

test('a raw worktree id uses an exact id selector and an empty prompt sends no text', async () => {
  const input = { workspaceId: 'repo::/work/new one', agent: 'codex', prompt: '' };
  let args;
  const exec = async (_, argv) => {
    args = argv;
    return json({ outcome: { kind: 'structured', handle: 'session' } });
  };
  assert.equal(await launchChat(input, { bin, exec }), 'chat');
  assert.equal(args[args.indexOf('--worktree') + 1], 'id:repo::/work/new one');
  assert.ok(!args.some((a) => a.startsWith('--prompt')));
});

test('chat reports terminal fallback, unconfirmed deliveries and CLI failures without exposing diagnostics or retrying', async () => {
  const input = { workspaceId, agent: 'codex', prompt: 'private' };
  const outcome = { kind: 'structured', handle: 'session' };
  const terminal = { kind: 'terminal', handle: 'term' };
  const run = (output) => launchChat(input, { bin, exec: async () => output });
  assert.equal(await run(json({ outcome: terminal, prompt: { outcome: 'handed-to-terminal' } })), 'terminal');
  for (const output of [
    'bad json',
    'null',
    '{"ok":false}',
    json({ outcome }),
    json({ outcome: terminal }),
    json({ outcome, prompt: { outcome: 'not-delivered' } }),
    json({ outcome, prompt: { outcome: 'unconfirmed' } }),
  ]) {
    assert.equal(await run(output), null);
  }
  let attempts = 0;
  const result = await launchChat(input, {
    bin,
    exec: async () => {
      attempts += 1;
      throw new Error('command failed --prompt=private');
    },
  });
  assert.equal(result, null);
  assert.equal(attempts, 1);
});
