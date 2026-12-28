import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Outlet } from '../kit/panel/component.js';
import { connectQueryDevtools } from '../kit/panel/devtools.js';
import { createLogger } from '../kit/panel/logger.js';
import { createQueryKit } from '../kit/panel/query.js';
import { createStore } from '../kit/panel/store.js';
import { DEFAULT_FIX_PROMPT } from '../panel/core/fix-prompt.js';
import { REQUESTS } from '../worker/protocol.mjs';
import { installFakePage } from './helpers/fake-page.mjs';

const { doc, slots } = installFakePage();
console.warn = () => {};
// The dialog (core/overlays.js) looks up overlays through the document: stub exactly the methods it touches.
doc.querySelector = () => null;
doc.querySelectorAll = (sel) => (sel.includes('.overlay') ? doc.body.querySelectorAll('.overlay') : []);
doc.removeEventListener = () => {};

const { REQ } = await import('../panel/core/transport.js');
Object.assign(REQ, REQUESTS);
const { CONNECTIONS_OPTS, cardState, keys, listState, notifyState, timeoutOf } = await import(
  '../panel/core/queries.js'
);
const { connState, currentConn, pickConn, pinTo, settleConn } = await import('../panel/core/conn.js');
const { createRouter } = await import('../panel/core/router.js');
const { wireEvents } = await import('../panel/shell.js');
const { ConnectionsScreen, viewConnections } = await import('../panel/views/connections.js');
const { Notice } = await import('../panel/views/notice.js');

globalThis.window = { innerWidth: 1200 };

const TOKEN = 'sntryu_TEST-ONLY-NOT-A-REAL-TOKEN';
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const fail = (code, text = 'boom') => Object.assign(new Error(`[${code}] ${text}`), { code });
const conn = (id, extra = {}) => ({
  id,
  name: `Conn ${id}`,
  url: 'https://sentry.example',
  org: 'acme',
  hasToken: true,
  ...extra,
});
const LIST = { connections: [conn('c1'), conn('c2')], activeId: 'c1' };

const kits = [];
after(() => {
  for (const kit of kits) {
    kit.destroy();
  }
});

function setup(handlers = {}) {
  const calls = [];
  const toasts = [];
  const logs = [];
  const listeners = new Map();
  const bus = {
    on: (name, fn) => {
      listeners.set(name, [...(listeners.get(name) ?? []), fn]);
    },
    emit: (name, payload) => {
      for (const fn of listeners.get(name) ?? []) {
        fn(payload);
      }
    },
  };
  const all = { [REQ.connectionsList]: () => LIST, ...handlers };
  const request = async (name, input, timeoutMs) => {
    calls.push([name, input, timeoutMs]);
    return all[name](input, calls.filter((c) => c[0] === name).length);
  };
  const log = createLogger({ enabled: () => true, sink: { log: (...a) => logs.push(a) } });
  const query = createQueryKit({ request, timeoutOf, focus: false, on: bus.on, log });
  kits.push(query);
  log.attachQuery(query);
  const router = createRouter('connections');
  const renders = [];
  router.mount(() => renders.push(router.current.name));
  const stores = {
    ui: createStore({ refreshKeys: {} }, { name: 'ui', strict: true }),
    card: createStore(cardState(), { name: 'card', strict: true }),
    list: createStore(listState(), { name: 'list', strict: true }),
    conn: createStore(connState(), { name: 'conn', strict: true }),
    notify: createStore(notifyState(), { name: 'notify', strict: true }),
  };
  for (const store of Object.values(stores)) {
    log.attachStore(store);
  }
  const ctx = Object.freeze({
    query,
    log,
    request,
    router,
    stores,
    overlays: { toast: (msg, kind) => toasts.push([msg, kind]) },
  });
  // A fake DevTools extension: everything that "went out" lies in the arrays.
  const ext = { sends: [], inits: [] };
  ext.connect = () => ({ init: (s) => ext.inits.push(s), send: (a, s) => ext.sends.push([a, s]), subscribe() {} });
  connectQueryDevtools(query, { ext });
  wireEvents(ctx); // the same worker event subscriptions as in app.js
  return { ctx, calls, toasts, logs, query, bus, renders, stores, ext };
}

/** Everything the token must not reach: stores, the query cache, the log, DevTools and toasts; MutationCache is checked separately. */
const outsideDom = ({ stores, query, logs, ext, toasts }) => ({
  stores: JSON.stringify(Object.values(stores).map((s) => s.get())),
  'query cache': JSON.stringify(
    query.client
      .getQueryCache()
      .getAll()
      .map((q) => [q.queryKey, q.state.data, q.state.error?.message]),
  ),
  log: JSON.stringify(logs),
  devtools: JSON.stringify([ext.inits, ext.sends]),
  toasts: JSON.stringify(toasts),
});
const assertNoToken = (env, when) => {
  for (const [label, haystack] of Object.entries(outsideDom(env))) {
    assert.ok(!haystack.includes(TOKEN), `no token: ${label} (${when})`);
  }
};

const mountScreen = async (ctx) => {
  const out = await viewConnections(ctx);
  assert.equal(out.Cls, ConnectionsScreen);
  const main = new Outlet(slots.main, 'main');
  const screen = main.show(out.Cls, ctx, out.props);
  await tick();
  return { main, screen };
};
const rows = (screen) => screen.$$('.conn');
const names = (screen) => rows(screen).map((r) => r.querySelector('.conn-name').text);
const activeNames = (screen) =>
  rows(screen)
    .filter((r) => r.cls.includes('active'))
    .map((r) => r.querySelector('.conn-name').text);
const callsOf = (calls, name) => calls.filter((c) => c[0] === name);

test('pickConn: the pinned one (tab) wins over the active one; a vanished one falls back to the active one; the sidebar does not read pinnedId', () => {
  const data = { connections: [conn('a'), conn('b')], activeId: 'a' };
  assert.equal(pickConn(data, { pinConn: true, pinnedId: 'b' }).id, 'b');
  assert.equal(pickConn(data, { pinConn: true, pinnedId: 'gone' }).id, 'a');
  assert.equal(pickConn(data, { pinConn: false, pinnedId: 'b' }).id, 'a', 'the sidebar follows the active one');
  assert.equal(pickConn({ connections: [conn('a')], activeId: null }, connState()), null);
  assert.equal(pickConn({ connections: [], activeId: null }, { pinConn: true, pinnedId: 'a' }), null);
});

test('settleConn: in the tab the chosen one is remembered as pinned (a vanished one — as active), in the sidebar the store is unchanged; currentConn comes from the cache', () => {
  const { ctx, query, stores } = setup();
  const data = { connections: [conn('a'), conn('b')], activeId: 'a' };
  assert.equal(currentConn(ctx), null, 'no list cache');
  query.client.setQueryData(keys.connections(), data);
  assert.equal(settleConn(ctx, data).id, 'a');
  assert.deepEqual(stores.conn.get(), { pinConn: false, pinnedId: null }, 'the sidebar does not write the store');

  stores.conn.set({ pinConn: true });
  pinTo(ctx, 'b');
  assert.equal(currentConn(ctx).id, 'b');
  assert.equal(settleConn(ctx, data).id, 'b');
  pinTo(ctx, 'gone');
  assert.equal(settleConn(ctx, data).id, 'a');
  assert.equal(stores.conn.get().pinnedId, 'a', 'the pin moved to the active one and stayed with it');
});

test('ConnectionsScreen: viewConnections reads the list once, the screen draws the rows, the active one is marked; in the tab the pinned one is highlighted', async () => {
  const { ctx, calls, stores } = setup();
  const { screen, main } = await mountScreen(ctx);
  assert.equal(screen.slotName, 'main');
  assert.deepEqual(names(screen), ['Conn c1', 'Conn c2']);
  assert.deepEqual(activeNames(screen), ['Conn c1']);
  assert.equal(callsOf(calls, REQ.connectionsList).length, 1, 'one request per page: fetch and the observer share it');
  main.clear();
  stores.conn.set({ pinConn: true, pinnedId: 'c2' });
  const tab = await mountScreen(ctx);
  assert.deepEqual(activeNames(tab.screen), ['Conn c2'], 'tab: the pinned one wins over the active one');
  tab.main.clear();
});

test('ConnectionsScreen: the agent MCP note shows the worker reason (ORC-52); a worker without the handler shows no note', async () => {
  const status =
    (state, reason = null, params = {}) =>
    () => ({ state, reason, params });
  const noteOf = async (handlers) => {
    const { ctx } = setup(handlers);
    const { screen, main } = await mountScreen(ctx);
    const note = screen.$$('.mcp-note')[0];
    const out = { cls: note?.cls ?? '', text: note?.text ?? '', rows: names(screen) };
    main.clear();
    return out;
  };
  const problem = await noteOf({ [REQ.mcpStatus]: status('problem', 'portBusy', { port: 47651 }) });
  assert.match(problem.cls, /problem/);
  // The test page has no catalogs loaded, so t() returns the key: the key is the reason chosen by the worker.
  assert.equal(problem.text, 'mcp.titlemcp.problem.portBusy');
  assert.deepEqual(problem.rows, ['Conn c1', 'Conn c2']);
  assert.equal((await noteOf({ [REQ.mcpStatus]: status('off') })).text, 'mcp.titlemcp.off');
  assert.equal((await noteOf({ [REQ.mcpStatus]: status('ok') })).text, 'mcp.titlemcp.ok');
  const missing = await noteOf({});
  assert.equal(missing.text, '', 'a failed read shows nothing');
  assert.deepEqual(missing.rows, ['Conn c1', 'Conn c2']);
});

test('setActive: the active row highlight does not change before the response (sidebar and tab), after the response and router.render it is the new one', async () => {
  for (const pinMode of [false, true]) {
    const gate = deferred();
    let active = 'c1';
    const { ctx, stores, renders } = setup({
      [REQ.connectionsList]: () => ({ ...LIST, activeId: active }),
      [REQ.connectionsSetActive]: () => gate.promise,
    });
    stores.conn.set({ pinConn: pinMode });
    const { screen, main } = await mountScreen(ctx);
    const before = activeNames(screen);
    const activating = screen.activate(conn('c2'));
    await tick();
    assert.equal(stores.conn.get().pinnedId, 'c2', 'the pin is set immediately');
    assert.deepEqual(activeNames(screen), before, `the highlight does not change before the response (pin=${pinMode})`);
    active = 'c2';
    gate.resolve({ ok: true });
    await activating;
    await tick();
    assert.deepEqual(renders, ['connections'], 'after the response — router.render');
    main.clear();
    const next = await mountScreen(ctx); // router.render remounts the route screen
    assert.deepEqual(activeNames(next.screen), ['Conn c2']);
    next.main.clear();
  }
});

test('ConnectionsScreen: no connections — an invitation to add one; a read error — a "Retry" node, the screen is not mounted', async () => {
  const empty = setup({ [REQ.connectionsList]: () => ({ connections: [], activeId: null }) });
  const { screen, main } = await mountScreen(empty.ctx);
  assert.ok(screen.$('.empty'));
  assert.equal(screen.$('.empty-title').text, 'connections.empty');
  main.clear();

  const broken = setup({ [REQ.connectionsList]: () => Promise.reject(fail('invalid_input', 'нет связи')) });
  const out = await viewConnections(broken.ctx);
  assert.equal(out.Cls, Notice, 'an error gives a Notice description, not the connections screen');
  const failed = new Outlet(slots.main, 'main');
  const notice = failed.show(out.Cls, broken.ctx, out.props);
  assert.ok(notice.root.text.includes('нет связи'));
  notice.$('.btn').emit('click');
  assert.deepEqual(broken.renders, ['connections'], '"Retry" redraws the route screen');
  failed.clear();
});

test('connections.save: input and timeout, the token stays neither in a store, nor in the mutation cache, nor in the log and DevTools; the list is re-read', async () => {
  const gate = deferred();
  const listGate = deferred();
  let n = 0;
  const env = setup({
    [REQ.connectionsSave]: () => gate.promise,
    [REQ.connectionsList]: () => {
      n++;
      return n === 1 ? LIST : listGate.promise;
    },
  });
  const { ctx, calls, logs, query } = env;
  const { screen, main } = await mountScreen(ctx);
  const input = { name: 'N', url: 'https://sentry.example', org: 'acme', token: TOKEN };

  const saving = screen.save(input);
  await tick();
  const [saveCall] = callsOf(calls, REQ.connectionsSave);
  assert.deepEqual(saveCall[1], input, 'the token goes to the worker');
  assert.equal(saveCall[2], undefined, 'save — the transport default');
  const pending = query.client.getMutationCache().getAll();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].meta.secret, true, 'the in-flight mutation is marked secret');
  assertNoToken(env, 'while save is in flight'); // the token in MutationCache is allowed only while the call is in flight — outside it there is none

  gate.resolve({ id: 'c3', ...LIST });
  await saving;
  // The list re-read is still pending (listGate), while the entry with the token is already gone from MutationCache: onSettled does not wait for invalidate.
  assert.equal(
    query.client.getMutationCache().getAll().length,
    0,
    'the save entry is dropped right after the response',
  );
  assert.equal(callsOf(calls, REQ.connectionsList).length, 2, 'onSettled started the list re-read');
  listGate.resolve({ connections: [...LIST.connections, conn('c3')], activeId: 'c1' });
  await tick();
  assert.deepEqual(names(screen), ['Conn c1', 'Conn c2', 'Conn c3'], 'the screen is redrawn from the cache');
  assertNoToken(env, 'after success');
  assert.ok(
    logs.some((l) => JSON.stringify(l).includes(REQ.connectionsSave)),
    'the mutation in the log is by name',
  );
  main.clear();
});

test('connections.save/test: error — no token in the mutation cache and the log, the error reaches the dialog, the list is re-read anyway (save)', async () => {
  const gate = deferred();
  const env = setup({
    [REQ.connectionsSave]: () => gate.promise,
    [REQ.connectionsTest]: () => Promise.reject(fail('timeout', 'slow')),
  });
  const { ctx, calls, query } = env;
  const { screen, main } = await mountScreen(ctx);
  const input = { name: 'N', url: 'https://sentry.example', org: 'acme', token: TOKEN };
  const saving = assert.rejects(screen.save(input), /bad org/);
  await tick();
  assert.equal(
    query.client.getMutationCache().getAll()[0].meta.secret,
    true,
    'the in-flight mutation is marked secret',
  );
  assertNoToken(env, 'while save is in flight');
  gate.reject(fail('invalid_input', 'bad org'));
  await saving;
  assert.equal(query.client.getMutationCache().getAll().length, 0, 'the save entry is dropped right after the error');
  await assert.rejects(screen.test(input), /slow/);
  await tick();
  assert.equal(
    query.client.getMutationCache().getAll().length,
    0,
    'neither save nor test stayed in the mutation cache',
  );
  assert.equal(callsOf(calls, REQ.connectionsTest)[0][2], 40000, 'test — the timeout of two requests to Sentry');
  assert.equal(callsOf(calls, REQ.connectionsList).length, 2, 'after a failed save the list is re-read');
  assertNoToken(env, 'after a save and test error');
  // The next mutation did not get stuck: the same calls work again.
  await assert.rejects(screen.test(input), /slow/);
  main.clear();
});

test('connections.test from the row menu: by id, an ok / warn / error toast; the list is not re-read', async () => {
  let mode = 'ok';
  const { ctx, calls, toasts } = setup({
    [REQ.connectionsTest]: () => {
      if (mode === 'fail') {
        return Promise.reject(fail('sentry_unauthorized', 'nope'));
      }
      return { ok: true, org: { name: 'Acme', slug: 'acme' }, scopes: [], warnings: mode === 'warn' ? ['x'] : [] };
    },
  });
  const { screen, main } = await mountScreen(ctx);
  await screen.check(LIST.connections[0]);
  assert.deepEqual(callsOf(calls, REQ.connectionsTest)[0].slice(1), [{ id: 'c1' }, 40000]);
  assert.equal(toasts.at(-1)[0], 'connections.workingOrg');
  mode = 'warn';
  await screen.check(LIST.connections[0]);
  assert.equal(toasts.at(-1)[1], 'warn');
  mode = 'fail';
  await screen.check(LIST.connections[0]);
  assert.deepEqual(toasts.at(-1), ['Conn c1: [sentry_unauthorized] nope', 'error']);
  assert.equal(callsOf(calls, REQ.connectionsList).length, 1);
  main.clear();
});

test('connections.delete and setActive: the request, a toast, a route redraw, the list is re-read; an error — a toast, the screen and buttons are alive', async () => {
  let failing = false;
  let n = 0;
  const { ctx, calls, toasts, renders, stores, query } = setup({
    [REQ.connectionsList]: () => {
      n++;
      return n === 1 ? LIST : { connections: [conn('c1')], activeId: 'c1' };
    },
    [REQ.connectionsDelete]: () => (failing ? Promise.reject(fail('network_error', 'down')) : { ok: true }),
    [REQ.connectionsSetActive]: () => (failing ? Promise.reject(fail('network_error', 'down')) : { ok: true }),
  });
  const { screen, main } = await mountScreen(ctx);

  await screen.remove(LIST.connections[1]);
  assert.deepEqual(callsOf(calls, REQ.connectionsDelete)[0].slice(1, 2), [{ id: 'c2' }]);
  assert.deepEqual(renders, ['connections']);
  assert.equal(toasts.at(-1)[0], 'toast.connectionDeleted');
  await tick();
  assert.deepEqual(names(screen), ['Conn c1'], 'the list is re-read and the screen is redrawn');

  failing = true;
  await screen.remove(LIST.connections[0]);
  assert.equal(toasts.at(-1)[1], 'error');
  assert.equal(renders.length, 2, 'after an error the route is redrawn too');
  assert.equal(
    query.client
      .getMutationCache()
      .getAll()
      .some((m) => m.state.status === 'pending'),
    false,
    'no in-flight mutations — the buttons do not get stuck',
  );

  // setActive: the pin is set before the response (tab), an error does not roll it back — as before.
  await screen.activate(conn('c2'));
  assert.equal(stores.conn.get().pinnedId, 'c2');
  assert.equal(toasts.at(-1)[1], 'error');
  failing = false;
  await screen.activate(conn('c1'));
  assert.equal(stores.conn.get().pinnedId, 'c1');
  assert.deepEqual(
    callsOf(calls, REQ.connectionsSetActive).map((c) => c[1]),
    [{ id: 'c2' }, { id: 'c1' }],
  );
  assert.equal(renders.length, 4);
  main.clear();
});

test('connections.changed (another panel): the list is invalidated, the screen is redrawn with the new data, the route is redrawn; leaving the screen — the observer is removed', async () => {
  let n = 0;
  const { ctx, calls, bus, renders } = setup({
    [REQ.connectionsList]: () => {
      n++;
      return n === 1 ? LIST : { connections: [conn('c2')], activeId: 'c2' };
    },
  });
  const { screen, main } = await mountScreen(ctx);
  bus.emit('connections.changed', {});
  await tick();
  assert.deepEqual(renders, ['connections']);
  assert.deepEqual(names(screen), ['Conn c2']);
  assert.deepEqual(activeNames(screen), ['Conn c2']);
  main.clear();
  bus.emit('connections.changed', {});
  await tick();
  assert.equal(
    callsOf(calls, REQ.connectionsList).length,
    2,
    'without the screen the list is not re-requested (stale, not active)',
  );
  assert.equal(
    ctx.query.client.getQueryState(keys.connections()).isInvalidated,
    true,
    'marked stale: the next fetch re-reads',
  );
  await ctx.query.fetch(keys.connections(), CONNECTIONS_OPTS);
  assert.equal(callsOf(calls, REQ.connectionsList).length, 3);
});

test('ConnectionsScreen: a re-read error with data — the list stays, one toast; an error without data — "Retry" works', async () => {
  let failing = false;
  const { ctx, toasts, bus } = setup({
    [REQ.connectionsList]: () => (failing ? Promise.reject(fail('invalid_input', 'later')) : LIST),
  });
  const { screen, main } = await mountScreen(ctx);
  failing = true;
  bus.emit('connections.changed', {});
  await tick(40);
  assert.deepEqual(names(screen), ['Conn c1', 'Conn c2'], 'the previous data is in place');
  assert.equal(toasts.filter(([, kind]) => kind === 'error').length, 1);
  main.clear();
});

const findAll = (node, pred) => [...(pred(node) ? [node] : []), ...node.children.flatMap((c) => findAll(c, pred))];

test('connection dialog through the form: "Test" and "Save" send the token from the field; an error — in the dialog status, not in a toast; the token is nowhere else', async () => {
  let saveFails = true;
  const env = setup({
    [REQ.connectionsTest]: () => Promise.reject(fail('timeout', 'slow')),
    [REQ.connectionsSave]: () =>
      saveFails
        ? Promise.reject(fail('invalid_input', 'bad org'))
        : { id: 'c3', connections: [conn('c3')], activeId: 'c3' },
  });
  const { ctx, calls, toasts, renders } = env;
  const { screen, main } = await mountScreen(ctx);

  const edited = screen.edit(); // a new connection: an empty form
  const overlay = doc.body.querySelectorAll('.overlay')[0];
  const form = overlay.children[0];
  const inputs = findAll(form, (n) => n.tag === 'input');
  assert.equal(inputs.length, 4, 'name, url, org, token');
  const [template] = findAll(form, (n) => n.tag === 'textarea');
  assert.equal(template.text, DEFAULT_FIX_PROMPT);
  template.value = 'Check {{shortId}} at {{permalink}}';
  assert.equal(inputs[3].attrs.type, 'password', 'the token is a password field');
  inputs[0].value = 'Prod';
  inputs[1].value = 'https://sentry.example';
  inputs[2].value = 'acme';
  inputs[3].value = `  ${TOKEN}  `;
  const status = overlay.querySelector('.dialog-status');
  const button = (label) => findAll(form, (n) => n.tag === 'button' && n.text === label)[0];

  button('common.check').emit('click');
  await tick();
  const testCall = callsOf(calls, REQ.connectionsTest)[0];
  assert.deepEqual(testCall[1], {
    id: undefined,
    name: 'Prod',
    url: 'https://sentry.example',
    org: 'acme',
    token: TOKEN,
  });
  assert.equal(testCall[2], 40000);
  assert.ok(status.text.includes('slow'), 'the test error is in the dialog status');
  assert.deepEqual(toasts, [], 'and not in a toast');

  form.emit('submit', { preventDefault() {} });
  await tick();
  assert.ok(status.text.includes('bad org'), 'the save error is in the dialog status');
  assert.deepEqual(toasts, []);
  assert.equal(doc.body.querySelectorAll('.overlay').length, 1, 'the dialog stayed open');
  assertNoToken(env, 'after the form errors');
  assert.equal(env.query.client.getMutationCache().getAll().length, 0);

  saveFails = false;
  form.emit('submit', { preventDefault() {} });
  await edited;
  assert.equal(callsOf(calls, REQ.connectionsSave).at(-1)[1].fixPromptTemplate, template.value);
  assert.equal(doc.body.querySelectorAll('.overlay').length, 0, 'the dialog is closed');
  assert.equal(toasts.at(-1)[0], 'toast.connectionAdded');
  assert.equal(ctx.router.current.name, 'issues', 'the first connection — straight to the list');
  assert.deepEqual(renders, ['issues']);
  assertNoToken(env, 'after saving');
  main.clear();
});

test('edit connection restores its own template, with reset and cancel isolated until Save', async () => {
  const { ctx, calls } = setup({ [REQ.connectionsSave]: () => LIST });
  const { screen, main } = await mountScreen(ctx);
  const row = conn('c2', { fixPromptTemplate: 'Custom <tag>\n{{shortId}}' });
  const open = () => {
    const done = screen.edit(row);
    const form = doc.body.querySelector('.overlay').children[0];
    const [template] = findAll(form, (n) => n.tag === 'textarea');
    assert.equal(template.text, row.fixPromptTemplate);
    const inputs = findAll(form, (n) => n.tag === 'input');
    for (const input of inputs) {
      input.value = input.attrs.value ?? '';
    }
    return { done, form, template };
  };
  const canceled = open();
  canceled.template.value = 'discard this';
  findAll(canceled.form, (n) => n.tag === 'button' && n.text === 'common.cancel')[0].emit('click');
  await canceled.done;
  assert.deepEqual(callsOf(calls, REQ.connectionsSave), []);
  const { done, form, template } = open();
  const reset = form.querySelector('.field-reset');
  assert.equal(reset.attrs.type, 'button');
  let selection;
  template.setSelectionRange = (...range) => {
    selection = range;
  };
  template.scrollTop = 80;
  reset.emit('click');
  assert.equal(template.value, DEFAULT_FIX_PROMPT);
  assert.deepEqual(selection, [0, 0]);
  assert.equal(template.scrollTop, 0);
  assert.deepEqual(callsOf(calls, REQ.connectionsSave), []);
  form.emit('submit', { preventDefault() {} });
  await done;
  const saved = callsOf(calls, REQ.connectionsSave)[0][1];
  assert.equal(saved.id, row.id);
  assert.equal(saved.fixPromptTemplate, DEFAULT_FIX_PROMPT);
  assert.equal(saved.token, undefined);
  main.clear();
});

test('wireEvents: issues.changed { fresh } — only the notify store (no requests, no render); { ids } — a cache re-read; connections.changed — invalidation and render', async () => {
  const { ctx, calls, bus, renders, stores } = setup({
    [REQ.issuesGet]: ({ id }) => ({ id, title: 'T', status: 'resolved' }),
  });
  await ctx.query.fetch(keys.connections(), CONNECTIONS_OPTS);
  const before = calls.length;
  bus.emit('issues.changed', { fresh: 2, checkedAt: 9 });
  await tick();
  assert.deepEqual(stores.notify.get(), { checkedAt: 9, unseen: 2 });
  assert.equal(calls.length, before, 'the poller makes no requests');
  assert.deepEqual(renders, [], 'and does not redraw the route');
  assert.equal(
    ctx.query.client.getQueryState(keys.connections()).isInvalidated,
    false,
    'the connections list is untouched',
  );

  bus.emit('issues.changed', { ids: ['5'], connectionId: 'c1' });
  await tick();
  assert.equal(calls.length, before, 'no open copy of the issue — nothing to read');
  assert.deepEqual(stores.notify.get(), { checkedAt: 9, unseen: 2 }, '{ ids } does not change the counter');

  bus.emit('connections.changed', {});
  await tick();
  assert.deepEqual(renders, ['connections']);
  assert.equal(callsOf(calls, REQ.connectionsList).length, 1, 'no observers — the list is only marked stale');
  assert.equal(ctx.query.client.getQueryState(keys.connections()).isInvalidated, true);
});
