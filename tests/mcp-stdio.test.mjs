import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { registerMcp } from '../worker/mcp.mjs';
import { MAX_BODY } from '../worker/mcp-http.mjs';
import { localWorkspace } from '../worker/mcp-stdio.mjs';
import { makeWorld, TOKEN, WS1, WS2 } from './helpers/mcp-world.mjs';

const unix = { skip: process.platform === 'win32', timeout: 8000 };
const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codex', version: '1' } };
const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const [entry] = manifest.contributes.mcpServers;

async function setup(t, unsafe = false) {
  await mkdir('.tmp', { recursive: true });
  const home = await mkdtemp(path.resolve('.tmp/ipc-'));
  const folder = path.join(home, '.orca-sentry-mcp');
  const file = path.join(folder, 'v1.sock');
  const cwd = path.join(home, 'game');
  await mkdir(cwd);
  if (unsafe) {
    await mkdir(folder, { mode: 0o700 });
    await writeFile(file, 'keep');
  }
  const world = await makeWorld({ workspaces: [{ id: WS1, path: cwd, hostId: 'local', name: 'game' }] });
  const mcp = registerMcp(world.orca, () => {}, {
    ...world,
    port: 0,
    socketPath: file,
    notifier: { text: { t: (key) => key } },
  });
  t.after(async () => {
    await mcp.stop();
    await world.close();
    await rm(home, { recursive: true, force: true });
  });
  await mcp.ready;
  // Exercise the exact manifest program without touching a real user's socket or relying on HOME.
  const stub = path.join(home, 'account.cjs');
  await writeFile(stub, "require('node:os').userInfo = () => ({ homedir: __dirname })");
  function client(dir = cwd, key) {
    const child = spawn(entry.command, ['--require', stub, ...entry.args], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: cwd, ...(key ? { SENTRY_MCP_KEY: key } : {}) },
    });
    const closed = once(child, 'exit');
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    async function call(method, params) {
      send({ method, params, id: ++id });
      const { value } = await lines.next();
      assert.ok(value, 'expected a JSON-RPC reply from the worker');
      assert.ok(!value.includes(TOKEN));
      const reply = JSON.parse(value);
      assert.equal(reply.id, id);
      return reply;
    }
    return { call, send, closed, stop: () => child.stdin.end() };
  }
  return { mcp, world, client, home, file, folder };
}

test(
  'stdio: Codex chat without a terminal key discovers the five read-only tools and uses its own workspace',
  unix,
  async (t) => {
    const { file, folder, client, world } = await setup(t);
    assert.equal((await lstat(folder)).mode & 0o777, 0o700);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    const chat = client();
    const initialized = await chat.call('initialize', init);
    assert.equal(initialized.result.protocolVersion, init.protocolVersion);
    chat.send({ method: 'notifications/initialized' });
    const { tools } = (await chat.call('tools/list')).result;
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['sentry_status', 'get_issue', 'search_issues', 'list_events', 'linked_issues'],
    );
    assert.ok(tools.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
    const status = await chat.call('tools/call', { name: 'sentry_status' });
    assert.match(status.result.content[0].text, /worker: running/);
    const linked = await chat.call('tools/call', { name: 'linked_issues' });
    assert.match(linked.result.content[0].text, /workspace: game/);
    world.sentry.route('GET /api/0/organizations/acme/issues/', () => ({ body: [] }));
    const search = await chat.call('tools/call', { name: 'search_issues', arguments: { limit: 1 } });
    assert.equal(search.result.isError, false);
    assert.equal((await chat.call('tools/call', { name: 'resolve_issue' })).error.code, -32602);
    assert.equal(
      (await chat.call('tools/call', { name: 'linked_issues', arguments: { workspaceId: WS2 } })).result.isError,
      true,
    );
    chat.stop();
    await chat.closed;
  },
);

test('stdio: the settings probe can see the catalog outside a workspace but cannot read Sentry', unix, async (t) => {
  const { client, home } = await setup(t);
  const check = client(home);
  assert.equal((await check.call('initialize', init)).result.serverInfo.name, 'sentry');
  assert.equal((await check.call('tools/list')).result.tools.length, 5);
  assert.equal((await check.call('tools/call', { name: 'sentry_status' })).error.code, -32001);
});

test('stdio: revocation, an invalid terminal key, the off switch and shutdown close clients', unix, async (t) => {
  const { mcp, world, client, home, file } = await setup(t);
  const chat = client();
  assert.equal((await chat.call('initialize', init)).result.serverInfo.name, 'sentry');
  await world.commands.get('revokeMcpKeys')();
  await chat.closed;
  const invalid = client(undefined, 'invalid');
  await invalid.closed;
  const key = await mcp.keys.issue({ workspaceId: WS1, agent: 'claude' });
  const terminal = client(home, key);
  assert.equal((await terminal.call('tools/call', { name: 'sentry_status' })).result.isError, false);
  await world.setSetting('mcpAgents', false);
  await terminal.closed;
  await client().closed;
  await world.setSetting('mcpAgents', true);
  const renewed = client();
  assert.ok((await renewed.call('initialize', init)).result);
  await mcp.stop();
  await renewed.closed;
  await assert.rejects(lstat(file), { code: 'ENOENT' });
});

test('stdio: oversized frames and malformed handshakes release the connection', unix, async (t) => {
  const { file } = await setup(t);
  for (const data of ['{}\n', 'not-json\n', 'a'.repeat(MAX_BODY + 1)]) {
    const socket = connect(file);
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.on('error', () => socket.destroy());
    socket.write(data);
    await closed;
  }
});

test('stdio: the listener refuses to replace an ordinary file and reports the failure', unix, async (t) => {
  const { file, mcp } = await setup(t, true);
  assert.equal((await mcp.status()).reason, 'bridge');
  assert.equal(await readFile(file, 'utf8'), 'keep');
});

test('stdio: match the deepest local workspace, reject prefix collisions, ambiguous and remote paths', () => {
  const root = path.resolve('sky');
  const entries = [
    { id: WS1, path: root },
    { id: WS2, path: path.join(root, 'server') },
  ];
  assert.equal(localWorkspace(entries, path.join(root, 'server', 'src')), WS2);
  assert.equal(localWorkspace(entries, root), WS1);
  assert.equal(localWorkspace(entries, `${root}-other`), null);
  assert.equal(localWorkspace([...entries, { id: WS2, path: root }], root), null);
  assert.equal(localWorkspace([{ id: WS1, path: root, hostId: 'ssh:test' }], root), null);
  assert.equal(localWorkspace(entries, '.'), null);
});
