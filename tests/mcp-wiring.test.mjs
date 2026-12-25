import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, test } from 'node:test';
import { createI18n } from '../panel/i18n.js';
import { HOOK, isDevCopy, NOTIFIED_KEY, registerMcp, SETTING_KEY } from '../worker/mcp.mjs';
import { KEY_ENV, KEY_SHAPE, KEYS_STORAGE } from '../worker/mcp-keys.mjs';
import { REQUESTS } from '../worker/protocol.mjs';
import { fakeOrca, makeWorld, TOKEN, WS1 } from './helpers/mcp-world.mjs';

const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const catalogs = { en: read('locales/en.json'), ru: read('locales/ru.json') };
const INSTALLED = `/u/orca/plugins/mrakofff.sentry/${'ab'.repeat(32)}`;
mkdirSync('.tmp', { recursive: true });
const socketDir = mkdtempSync('.tmp/mcp-wiring-');
after(() => rmSync(socketDir, { recursive: true, force: true }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const LAUNCH = {
  agent: 'claude',
  workspaceId: WS1,
  workspaceKind: 'worktree',
  terminalId: 't1',
  command: 'claude',
  env: { A: '1' },
};

async function setup({ locale = 'en', connections = [{ name: 'Prod', org: 'acme' }], hooks = true, ...options } = {}) {
  const world = await makeWorld({ connections });
  if (!hooks) {
    world.orca.hooks = undefined;
  }
  const handlers = {};
  const i18n = createI18n(locale, catalogs);
  const mcp = registerMcp(
    world.orca,
    (name, fn) => {
      handlers[name] = fn;
    },
    {
      connections: world.connections,
      issues: world.issues,
      links: world.links,
      notifier: { text: { t: (k, p) => i18n.t(k, p) } },
      version: '1.0.0',
      port: 0,
      socketPath:
        process.platform === 'win32' ? `\\\\.\\pipe\\sentry-test-${process.pid}` : path.join(socketDir, 'test.sock'),
      root: INSTALLED,
      ...options,
    },
  );
  return { world, mcp, handlers };
}
const done = async (s) => {
  await s.mcp.stop();
  await s.world.close();
};

test('isDevCopy: only <userData>/plugins/<key>/<64-hex> is an installed copy', () => {
  assert.equal(isDevCopy(INSTALLED), false);
  assert.equal(isDevCopy('/Users/me/orca/workspaces/sentry/orc-52'), true);
  assert.equal(isDevCopy('/u/orca/other/mrakofff.sentry/' + 'ab'.repeat(32)), true);
});

test('hook: agent.launch.before gets SENTRY_MCP_KEY in env, the rest of the event untouched; a working key; never a deny', async () => {
  const s = await setup();
  try {
    assert.ok(s.world.hookHandlers.has(HOOK), 'registered under the manifest hook name');
    const out = await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    assert.equal(out.kind, 'continue');
    const key = out.event.env[KEY_ENV];
    assert.match(key, KEY_SHAPE);
    assert.deepEqual(
      { ...out.event, env: { ...out.event.env, [KEY_ENV]: undefined } },
      { ...LAUNCH, env: { A: '1', [KEY_ENV]: undefined } },
    );
    assert.deepEqual(await s.mcp.keys.lookup(key), { workspaceId: WS1, agent: 'claude' });
    // two launches, two different keys
    const again = await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    assert.notEqual(again.event.env[KEY_ENV], key);
    // a launch without a workspace still gets a key (it just has no linked issues)
    const free = await s.world.fireHook(HOOK, { ...structuredClone(LAUNCH), workspaceId: null, workspaceKind: null });
    assert.deepEqual(await s.mcp.keys.lookup(free.event.env[KEY_ENV]), { workspaceId: null, agent: 'claude' });

    await s.mcp.keys.flush();
    const dump = JSON.stringify([...s.world.store]) + s.world.logs.join('\n') + JSON.stringify(s.world.calls);
    for (const k of [key, again.event.env[KEY_ENV], free.event.env[KEY_ENV]]) {
      assert.ok(!dump.includes(k), 'the key is in no storage value, log or host call');
    }
    assert.equal(s.world.store.get(KEYS_STORAGE).entries.length, 3);
  } finally {
    await done(s);
  }
});

test('hook: the setting turned off adds nothing and revokes the keys already issued', async () => {
  const s = await setup();
  try {
    await wait(100);
    const before = await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    const key = before.event.env[KEY_ENV];
    await s.mcp.keys.flush();
    assert.ok(s.world.store.has(KEYS_STORAGE));
    await s.world.setSetting(SETTING_KEY, false);
    assert.equal(s.world.store.has(KEYS_STORAGE), false, 'turning the setting off clears the stored keys');
    assert.equal(await s.mcp.keys.lookup(key), null, 'and the memory');
    const off = await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    assert.deepEqual(off.event, LAUNCH, 'unchanged');
    assert.equal(s.mcp.keys.size(), 0);
    assert.equal(s.world.store.has(KEYS_STORAGE), false, 'nothing is written while it is off');
    await s.world.setSetting(SETTING_KEY, true);
    assert.ok((await s.world.fireHook(HOOK, structuredClone(LAUNCH))).event.env[KEY_ENV]);
  } finally {
    await done(s);
  }
});

test('hook: a stuck storage or a stuck settings read never blocks the launch past one shared deadline, and never denies', async () => {
  const stuckStore = await setup();
  try {
    stuckStore.world.orca.storage.get = () => new Promise(() => {});
    const started = Date.now();
    const out = await stuckStore.world.fireHook(HOOK, structuredClone(LAUNCH));
    assert.ok(Date.now() - started < 300, 'the key does not wait for storage');
    assert.equal(out.kind, 'continue');
    assert.match(out.event.env[KEY_ENV], KEY_SHAPE);
    assert.ok(await stuckStore.mcp.keys.lookup(out.event.env[KEY_ENV]), 'and works from memory');
  } finally {
    await done(stuckStore);
  }

  const stuckSetting = await setup({ hookBudgetMs: 120 });
  try {
    await wait(100);
    // a fresh read of the setting never answers: the whole hook gives up at its deadline (one, not one per step)
    stuckSetting.world.orca.settings.get = () => new Promise(() => {});
    void stuckSetting.world.setSetting(SETTING_KEY, true); // invalidates the cached value; its own re-read hangs
    const started = Date.now();
    const out = await stuckSetting.world.fireHook(HOOK, structuredClone(LAUNCH));
    const took = Date.now() - started;
    assert.ok(took >= 100 && took < 400, `gave up near the 120 ms deadline, took ${took} ms`);
    assert.deepEqual(out, { kind: 'continue', event: LAUNCH });
    assert.match(stuckSetting.world.logs.join('\n'), /mcp hook: timeout/);
  } finally {
    await done(stuckSetting);
  }
});

test('hook: no key (and no storage write) while the server is not listening', async () => {
  const { blocker, port } = await occupiedPort();
  const s = await setup({ port });
  try {
    await wait(150);
    assert.equal(s.mcp.server.status().error.code, 'busy');
    const out = await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    assert.deepEqual(out.event, LAUNCH);
    await s.mcp.keys.flush();
    assert.equal(s.world.store.has(KEYS_STORAGE), false);
  } finally {
    blocker.close();
    await done(s);
  }
});

test('settings reads: strangers never reach the host; the setting is cached and refreshed by the change event', async () => {
  const s = await setup();
  try {
    await wait(100);
    const { port } = s.mcp.server.status();
    const reads = () => s.world.settingReads.length;
    const base = reads();
    const send = (path, headers = {}, method = 'POST') =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: method === 'POST' ? '{}' : undefined,
      });
    for (let i = 0; i < 25; i++) {
      await send('/nope');
      await send('/.well-known/oauth-protected-resource');
      await send(`/mcp/${'A'.repeat(43)}`, { origin: 'http://evil.example' });
    }
    assert.equal(reads(), base, 'wrong route / origin never reach settings.get');
    // requests with a route-shaped path reach the (cached) setting at most once
    for (let i = 0; i < 25; i++) {
      assert.equal((await send(`/mcp/${'A'.repeat(43)}`)).status, 401);
    }
    assert.ok(reads() - base <= 1, `${reads() - base} reads for 25 requests`);
    // a change event invalidates the cache
    await s.world.setSetting(SETTING_KEY, false);
    assert.equal((await send(`/mcp/${'A'.repeat(43)}`)).status, 404, 'disabled: 404 for everything');
    await s.world.setSetting(SETTING_KEY, true);
    assert.equal((await send(`/mcp/${'A'.repeat(43)}`)).status, 401);
  } finally {
    await done(s);
  }
});

test('the "Revoke agent keys" command forgets every key and reports how many', async () => {
  const s = await setup();
  try {
    await wait(100);
    const a = (await s.world.fireHook(HOOK, structuredClone(LAUNCH))).event.env[KEY_ENV];
    await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    const text = await s.world.commands.get('revokeMcpKeys')();
    assert.match(text, /^Revoked 2 agent keys/);
    assert.equal(await s.mcp.keys.lookup(a), null);
    assert.equal(s.world.store.has(KEYS_STORAGE), false);
    assert.match(await s.world.commands.get('revokeMcpKeys')(), /^Revoked 0 agent keys/);
  } finally {
    await done(s);
  }
});

test('a taken port is retried (quietly, with a pause); once it is free the server opens and the notice state resets', async () => {
  const { blocker, port } = await occupiedPort();
  const s = await setup({ port, retryMs: [60, 60] });
  try {
    await wait(200);
    assert.equal(s.mcp.server.status().error.code, 'busy');
    assert.equal(s.world.notifications.length, 1);
    assert.deepEqual(
      s.world.logs.filter((l) => /not started/.test(l)).length,
      1,
      'the failure is logged once, retries are quiet',
    );
    await new Promise((r) => blocker.close(r));
    await wait(250);
    const st = await s.mcp.status();
    assert.deepEqual([st.state, s.mcp.server.status().listening], ['ok', true]);
    assert.equal(s.world.store.has(NOTIFIED_KEY), false, 'the marker is cleared when it works');
  } finally {
    await done(s);
  }
});

test('hook: an agent launched with the key reaches the real server end to end (key → workspace → linked_issues)', async () => {
  const s = await setup();
  try {
    await wait(150);
    const { port } = s.mcp.server.status();
    assert.ok(port > 0);
    const launched = await s.world.fireHook(HOOK, structuredClone(LAUNCH));
    const key = launched.event.env[KEY_ENV];
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'sentry_status', arguments: {} },
      }),
    });
    const json = await res.json();
    assert.equal(json.result.isError, false);
    assert.match(json.result.content[0].text, /mcp_server: listening/);
    assert.match(json.result.content[0].text, /launch_hook: registered/);
    assert.ok(!JSON.stringify(json).includes(TOKEN));
    const bad = await fetch(`http://127.0.0.1:${port}/mcp/${'Z'.repeat(43)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(bad.status, 401);
  } finally {
    await done(s);
  }
});

test('status: ok, off (setting), and the panel handler returns plain JSON', async () => {
  const s = await setup();
  try {
    await wait(150);
    const st = await s.handlers[REQUESTS.mcpStatus]();
    assert.deepEqual(JSON.parse(JSON.stringify(st)), st);
    assert.deepEqual(st, { state: 'ok', reason: null, params: {}, dev: false });
    await s.world.setSetting(SETTING_KEY, false);
    assert.equal((await s.handlers[REQUESTS.mcpStatus]()).state, 'off');
    assert.equal(s.world.notifications.length, 0);
  } finally {
    await done(s);
  }
});

async function occupiedPort() {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  return { blocker, port: blocker.address().port };
}

test('a busy port: one notification per version and reason with the port, the same text in the panel; fixed → marker cleared', async () => {
  const { blocker, port } = await occupiedPort();
  const s = await setup({ port });
  try {
    await wait(250);
    const st = await s.handlers[REQUESTS.mcpStatus]();
    assert.deepEqual(st, { state: 'problem', reason: 'portBusy', params: { port }, dev: false });
    assert.equal(s.world.notifications.length, 1);
    assert.match(s.world.notifications[0].title, /agents cannot use the MCP server/);
    assert.match(s.world.notifications[0].body, new RegExp(`Port ${port} is taken by another process`));
    assert.deepEqual(s.world.store.get(NOTIFIED_KEY), { portBusy: '1.0.0' });
    await s.mcp.run();
    await s.mcp.run();
    assert.equal(s.world.notifications.length, 1, 'no repeat for the same version and reason');
    assert.match(s.world.logs.join('\n'), /mcp: not started \(busy\)/);
    // a connection change re-runs the check, still once
    await s.world.orca.storage.set('connections.v1', s.world.store.get('connections.v1'));
    await wait(700);
    assert.equal(s.world.notifications.length, 1);
  } finally {
    blocker.close();
    await done(s);
  }
});

test('a new plugin version notifies again; the Russian text follows the locale', async () => {
  const { blocker, port } = await occupiedPort();
  const s = await setup({ port, locale: 'ru' });
  try {
    await wait(250);
    assert.match(s.world.notifications[0].body, /Порт \d+ занят другим процессом/);
    const next = await setup({ port, locale: 'en', root: INSTALLED });
    try {
      next.world.store.set(NOTIFIED_KEY, { portBusy: '0.9.0' });
      await wait(250);
      assert.equal(next.world.notifications.length, 1, 'an older version marker does not suppress it');
      assert.deepEqual(next.world.store.get(NOTIFIED_KEY), { portBusy: '1.0.0' });
    } finally {
      await next.world.close();
      await next.mcp.stop();
    }
  } finally {
    blocker.close();
    await done(s);
  }
});

test('a dev copy and a user without connections get the panel line but no notification', async () => {
  const { blocker, port } = await occupiedPort();
  try {
    const dev = await setup({ port, root: '/Users/me/orca/workspaces/sentry/orc-52' });
    await wait(250);
    const st = await dev.handlers[REQUESTS.mcpStatus]();
    assert.deepEqual([st.state, st.reason, st.dev], ['problem', 'portBusy', true]);
    assert.equal(dev.world.notifications.length, 0);
    await done(dev);

    const none = await setup({ port, connections: [] });
    await wait(250);
    assert.equal((await none.handlers[REQUESTS.mcpStatus]()).state, 'problem');
    assert.equal(none.world.notifications.length, 0, 'nothing to read yet');
    await none.world.orca.storage.set('connections.v1', {
      connections: [{ id: 'c', name: 'n', url: 'http://x', org: 'o' }],
      activeId: 'c',
    });
    await wait(700);
    assert.equal(none.world.notifications.length, 1, 'the first connection triggers the notice');
    await done(none);
  } finally {
    blocker.close();
  }
});

test('no hooks API: reason noHook (notified once) and the port stays closed — no key can exist, so nothing to serve', async () => {
  const s = await setup({ hooks: false });
  try {
    await wait(250);
    const st = await s.handlers[REQUESTS.mcpStatus]();
    assert.equal(st.reason, 'noHook');
    assert.match(s.world.notifications[0].body, /could not register the agent launch hook/);
    assert.equal(s.mcp.server.status().listening, false);
    assert.deepEqual(s.world.logs, []);
  } finally {
    await done(s);
  }
});

test('stop: the port is released, timers are gone, a stop before the delay never binds; texts exist in both locales', async () => {
  const before = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const early = await setup({ startDelayMs: 50 });
  await early.mcp.stop();
  await wait(120);
  assert.equal(early.mcp.server.status().listening, false);
  await early.world.close();

  const s = await setup();
  await wait(150);
  const { port } = s.mcp.server.status();
  await done(s);
  const rebind = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (e) => resolve(e.code));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve('free')));
  });
  assert.equal(rebind, 'free');
  assert.equal(process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length, before);

  const ph = (s2) => [...s2.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
  for (const k of ['portBusy', 'listen', 'noHook']) {
    assert.deepEqual(ph(catalogs.ru.mcp.problem[k]), ph(catalogs.en.mcp.problem[k]), k);
  }
  assert.ok(catalogs.en.mcp.off && catalogs.ru.mcp.off && catalogs.en.mcp.ok && catalogs.ru.mcp.ok);
});

test('fakeOrca without a hooks API is a supported shape for the older tests', () => {
  assert.equal(fakeOrca({ hooks: false }).orca.hooks, undefined);
});
