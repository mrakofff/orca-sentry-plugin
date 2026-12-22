import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnections } from '../worker/connections.mjs';
import activate, { deactivate } from '../worker/main.mjs';
import { createNotifier } from '../worker/notify.mjs';
import { MAX_NOTIFY } from '../worker/poller.mjs';
import { REQUESTS } from '../worker/protocol.mjs';
import { issueFixture, startFakeSentry } from './helpers/fake-sentry.mjs';

const TOKEN = 'sntryu_secret_token_0123456789';
const CONN = 'c1';

function fakeOrca({ settings = {} } = {}) {
  const store = new Map();
  const secrets = new Map();
  const handlers = {};
  const commands = {};
  const calls = [];
  const logs = [];
  const posts = [];
  const orca = {
    panels: { handle: (name, fn) => (handlers[name] = fn), post: (name, payload) => posts.push({ name, payload }) },
    commands: { register: (id, fn) => (commands[id] = fn) },
    events: { on() {} },
    storage: {
      get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
      set: async (k, v) => void store.set(k, JSON.stringify(v)),
    },
    secrets: { get: async (k) => secrets.get(k) ?? null, set: async (k, v) => void secrets.set(k, v) },
    settings: { get: async (k) => settings[k] },
    host: {
      has: () => true,
      call: async (method, params) => {
        calls.push({ method, params });
        return { ok: true, delivered: true };
      },
    },
    log: (m) => logs.push(m),
  };
  const shown = () => calls.filter((c) => c.method === 'notifications.show').map((c) => c.params);
  const bar = () => calls.filter((c) => c.method === 'statusBar.update').at(-1)?.params;
  return { orca, store, secrets, handlers, commands, calls, logs, posts, settings, shown, bar };
}

async function setup({ issues = [], routes } = {}) {
  const sentry = await startFakeSentry();
  const state = { issues };
  sentry.route('GET /api/0/organizations/acme/issues/', routes ?? (() => ({ body: state.issues })));
  const f = fakeOrca();
  f.orca.storage.set('connections.v1', {
    connections: [{ id: CONN, name: 'Acme', url: sentry.url, org: 'acme' }],
    activeId: CONN,
  });
  f.secrets.set(`token:${CONN}`, TOKEN);
  const notifier = createNotifier(f.orca, createConnections(f.orca), { pollMs: 1e9, firstDelayMs: 1e9 });
  notifier.start();
  return {
    sentry,
    state,
    f,
    notifier,
    done: async () => {
      notifier.stop();
      await sentry.close();
    },
  };
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => issueFixture(from + i));

test('notify: first cycle has 0 notifications; 7 new ones give exactly 5 notifications.show', async () => {
  const t = await setup({ issues: range(1, 3) });
  try {
    const first = await t.notifier.check();
    assert.equal(first.fresh, 0);
    assert.deepEqual(t.f.shown(), []);

    t.state.issues = range(1, 10).reverse(); // sort=new: newest first
    const next = await t.notifier.check();
    assert.equal(next.fresh, 7);
    assert.equal(t.f.shown().length, MAX_NOTIFY);
    assert.deepEqual(t.f.shown()[0], {
      title: 'New issue',
      body: 'web · ACME-10 · error\nTypeError: boom 10',
    });

    // known is updated: the next cycle with no new ones stays silent
    assert.equal((await t.notifier.check()).fresh, 0);
    assert.equal(t.f.shown().length, MAX_NOTIFY);

    const posted = t.f.posts.filter((p) => p.name === 'issues.changed');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].payload.fresh, 7);
  } finally {
    await t.done();
  }
});

test('notify: the request is cheap (collapse=stats, sort=new, limit=25, is:unresolved), token in the header', async () => {
  const t = await setup();
  try {
    await t.notifier.check();
    const req = t.sentry.requests.at(-1);
    assert.equal(req.query.get('collapse'), 'stats');
    assert.equal(req.query.get('sort'), 'new');
    assert.equal(req.query.get('limit'), '25');
    assert.equal(req.query.get('query'), 'is:unresolved');
    assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  } finally {
    await t.done();
  }
});

test('notify: the new-issues request waits 30 s', async () => {
  const t = await setup();
  const realTimeout = AbortSignal.timeout;
  const waits = [];
  AbortSignal.timeout = (ms) => {
    waits.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    await t.notifier.check();
    assert.deepEqual(waits, [30_000]);
  } finally {
    AbortSignal.timeout = realTimeout;
    await t.done();
  }
});

test('notify: storage notify.v1:<id> has only knownIds and checkedAt, no title/culprit; the token is nowhere', async () => {
  const t = await setup({ issues: range(1, 2) });
  try {
    await t.notifier.check();
    const raw = t.f.store.get(`notify.v1:${CONN}`);
    const value = JSON.parse(raw);
    assert.deepEqual(Object.keys(value).sort(), ['checkedAt', 'knownIds']);
    assert.deepEqual(Object.keys(value.knownIds).sort(), ['1001', '1002']);
    assert.ok(!/boom|module|title|culprit/.test(raw));
    const everything = JSON.stringify([...t.f.store.entries()]) + t.f.logs.join('\n') + JSON.stringify(t.f.calls);
    assert.ok(!everything.includes(TOKEN));
  } finally {
    await t.done();
  }
});

test('notify: notifyNewIssues=off: polling and status bar run, no notifications; the setting is read every cycle', async () => {
  const t = await setup({ issues: range(1, 2) });
  try {
    await t.notifier.check();
    t.f.settings.notifyNewIssues = 'off';
    t.state.issues = range(1, 5);
    const r = await t.notifier.check();
    assert.equal(r.fresh, 3);
    assert.deepEqual(t.f.shown(), []);
    assert.equal(t.f.bar().text, 'Sentry · 3 new');
    assert.equal(t.f.bar().tone, 'accent');

    delete t.f.settings.notifyNewIssues;
    t.state.issues = range(1, 6);
    assert.equal((await t.notifier.check()).fresh, 1);
    assert.equal(t.f.shown().length, 1);
  } finally {
    await t.done();
  }
});

test('notify: status bar counter accumulates and is reset by showing the list; tooltip ≤ 256 with name and time', async () => {
  const t = await setup({ issues: range(1, 2) });
  try {
    await t.notifier.check();
    assert.equal(t.f.bar().text, 'Sentry');
    assert.equal(t.f.bar().tone, 'neutral');
    t.state.issues = range(1, 3);
    await t.notifier.check();
    t.state.issues = range(1, 5);
    await t.notifier.check();
    assert.equal(t.f.bar().text, 'Sentry · 3 new');
    assert.ok(t.f.bar().tooltip.length <= 256);
    assert.match(t.f.bar().tooltip, /^Acme — checked /);

    // a cursor page of the list is not a "show"; the first page is
    let handled = null;
    const wrapped = t.notifier.seenOnList((_name, fn) => (handled = fn));
    wrapped(REQUESTS.issuesList, () => 'list');
    handled({ cursor: 'x' });
    assert.equal(t.notifier.state.unseen, 3);
    assert.equal(handled({}), 'list');
    assert.equal(t.notifier.state.unseen, 0);
    await new Promise((r) => setImmediate(r));
    assert.equal(t.f.bar().text, 'Sentry');
  } finally {
    await t.done();
  }
});

test('notify: no active connection, the cycle is skipped without errors or requests', async () => {
  const t = await setup();
  try {
    await t.f.orca.storage.set('connections.v1', { connections: [], activeId: null });
    await assert.rejects(() => t.notifier.check(), { errorCode: 'no_active_connection' });
    assert.equal(t.sentry.requests.length, 0);
    assert.deepEqual(t.f.shown(), []);
  } finally {
    await t.done();
  }
});

test('notify: 429 defers the next cycle until resetAt, the reason is in the tooltip, the schedule throws no errors', async () => {
  const resetAt = Math.floor(Date.now() / 1000) + 120;
  const t = await setup({
    routes: () => ({
      status: 429,
      body: { detail: 'slow down' },
      headers: { 'X-Sentry-Rate-Limit-Reset': String(resetAt) },
    }),
  });
  try {
    await assert.rejects(() => t.notifier.check(), { status: 429, resetAt: resetAt * 1000 });
    assert.equal(t.notifier.state.pausedUntil, resetAt * 1000);
    assert.match(t.f.bar().tooltip, /rate limit/);
    assert.ok(t.f.bar().tooltip.length <= 256);

    const before = t.sentry.requests.length;
    await assert.rejects(() => t.notifier.check(), { errorCode: 'sentry_rate_limited' });
    assert.equal(t.sentry.requests.length, before, 'no Sentry requests while paused');
  } finally {
    await t.done();
  }
});

test('notify: a Sentry error (500) goes to the tooltip, state is not broken, the next cycle works', async () => {
  let fail = true;
  const t = await setup({ routes: () => (fail ? { status: 500, body: {} } : { body: range(1, 2) }) });
  try {
    await assert.rejects(() => t.notifier.check(), { status: 500 });
    assert.match(t.f.bar().tooltip, /check failed/);
    await t.notifier.setLocale({ locale: 'zh' });
    assert.match(t.f.bar().tooltip, /检查失败.*Sentry 服务器出错/);
    await t.notifier.setLocale({ locale: 'en' });
    fail = false;
    assert.equal((await t.notifier.check()).fresh, 0);
    assert.match(t.f.bar().tooltip, /checked/);
  } finally {
    await t.done();
  }
});

test('notify: a notifications.show failure is swallowed, the other notifications go on', async () => {
  const t = await setup({ issues: range(1, 1) });
  try {
    await t.notifier.check();
    const call = t.f.orca.host.call;
    let n = 0;
    t.f.orca.host.call = async (method, params) => {
      if (method === 'notifications.show' && n++ === 0) {
        throw new Error('boom');
      }
      return call(method, params);
    };
    t.state.issues = range(1, 4);
    assert.equal((await t.notifier.check()).fresh, 3);
    assert.equal(t.f.shown().length, 2);
    assert.match(t.f.logs.join('\n'), /notifications\.show: boom/);
  } finally {
    await t.done();
  }
});

test('notify: a parallel check while a cycle is busy does not double the request', async () => {
  const t = await setup({ routes: () => ({ body: [], delayMs: 30 }) });
  try {
    const [a, b] = await Promise.all([t.notifier.check(), t.notifier.check()]);
    assert.equal(a.fresh, 0);
    assert.equal(b.fresh, 0);
    assert.equal(t.sentry.requests.length, 1);
  } finally {
    await t.done();
  }
});

test('notify: notification language comes from notify.locale (ru), is stored and picked up after a restart', async () => {
  const t = await setup({ issues: range(1, 1) });
  try {
    assert.deepEqual(await t.notifier.setLocale({ locale: 'ru-RU' }), { locale: 'ru' });
    assert.equal(await t.f.orca.storage.get('notify.locale'), 'ru');
    await t.notifier.check();
    t.state.issues = range(1, 2);
    await t.notifier.check();
    assert.equal(t.f.shown()[0].title, 'Новая проблема');

    const again = createNotifier(t.f.orca, createConnections(t.f.orca), { pollMs: 1e9, firstDelayMs: 1e9 });
    again.start();
    await new Promise((r) => setTimeout(r, 20));
    again.stop();
    assert.match(t.f.bar().text, /^Sentry/);
    assert.equal(t.f.bar().tooltip.startsWith('Acme — проверено') || t.f.bar().tooltip === 'Sentry: открыть таб', true);

    assert.deepEqual(await t.notifier.setLocale({ locale: 'de' }), { locale: 'en' });
  } finally {
    await t.done();
  }
});

test('notify: Chinese notifications and status bar follow the panel across script changes', async () => {
  const t = await setup({ issues: range(1, 1) });
  try {
    await t.notifier.check();
    await t.notifier.setLocale({ locale: 'zh-CN' });
    t.state.issues = range(1, 2);
    await t.notifier.check();
    assert.equal(t.f.shown()[0].title, '新问题');
    assert.equal(t.f.bar().text, 'Sentry · 1 个新问题');
    await t.notifier.setLocale({ locale: 'zh-TW' });
    assert.equal(await t.f.orca.storage.get('notify.locale'), 'zh-Hant');
    assert.equal(t.f.bar().text, 'Sentry · 1 個新問題');
    t.state.issues = range(1, 3);
    await t.notifier.check();
    assert.equal(t.f.shown()[1].title, '新問題');
  } finally {
    await t.done();
  }
});

test('notify: a late read of the saved language cannot override the current Orca language', async () => {
  const f = fakeOrca();
  const saved = Promise.withResolvers();
  f.orca.storage.get = () => saved.promise;
  const notifier = createNotifier(f.orca, createConnections(f.orca));
  notifier.start();
  try {
    await notifier.setLocale({ locale: 'en' });
    saved.resolve('zh');
    await saved.promise;
    assert.equal(notifier.text.t('notify.title'), 'New issue');
    assert.equal(JSON.parse(f.store.get('notify.locale')), 'en');
  } finally {
    notifier.stop();
  }
});

test('notify: untrusted parts are cleaned; the only line break is the one between the two body lines', async () => {
  const evil = issueFixture(1, {
    title: `Line1\nLine2‮${'x'.repeat(500)}`,
    culprit: `culprit\n${'c'.repeat(200)}`,
    level: 'err\nor',
    shortId: 'AC\nME-1',
    project: { id: '1', slug: 'p\nq' },
  });
  const t = await setup({ issues: [] });
  try {
    await t.notifier.check();
    t.state.issues = [evil];
    await t.notifier.check();
    const [n] = t.f.shown();
    assert.ok(!/[\n‮]/.test(n.title));
    assert.equal(n.title, 'New issue');
    const lines = n.body.split('\n');
    assert.equal(lines.length, 2, 'no culprit line');
    assert.ok(!/‮|culprit/.test(n.body));
    assert.equal(lines[0], 'p q · AC ME-1 · err or');
    assert.ok(lines[1].length <= 160 && lines[1].startsWith('Line1 Line2'));
  } finally {
    await t.done();
  }
});

test('notify: body skips missing parts; the title is cut at a word boundary, up to 160 characters', async () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const t = await setup({ issues: [] });
  try {
    await t.notifier.check();
    t.state.issues = [
      issueFixture(1, { level: '', project: { id: '1', slug: '' }, title: words }),
      issueFixture(2, { title: '' }),
    ];
    await t.notifier.check();
    const bodies = t.f.shown().map((n) => n.body);
    const long = bodies.find((b) => b.startsWith('ACME-1\n'));
    const [id, title] = long.split('\n');
    assert.equal(id, 'ACME-1', 'no project, no level: only the short id');
    assert.ok(title.length <= 160 && title.endsWith('…'));
    assert.ok(words.startsWith(title.slice(0, -1)));
    assert.match(words.slice(title.length - 1), /^ /, 'the cut falls on a word boundary');
    assert.ok(bodies.includes('web · ACME-2 · error'), 'no title: one line');
  } finally {
    await t.done();
  }
});

test('activate: ORCA_SENTRY_POLL_MS=50 gives timer polling, the checkNow command and notify.* handlers', async () => {
  const sentry = await startFakeSentry();
  let issues = range(1, 3);
  sentry.route('GET /api/0/organizations/acme/issues/', () => ({ body: issues }));
  const f = fakeOrca();
  await f.orca.storage.set('connections.v1', {
    connections: [{ id: CONN, name: 'Acme', url: sentry.url, org: 'acme' }],
    activeId: CONN,
  });
  f.secrets.set(`token:${CONN}`, TOKEN);
  process.env.ORCA_SENTRY_POLL_MS = '50';
  try {
    activate(f.orca);
    assert.ok(f.handlers[REQUESTS.notifyCheck]);
    assert.ok(f.handlers[REQUESTS.notifyLocale]);
    await until(() => sentry.requests.length >= 2); // the first cycle filled known, the second is silent
    assert.deepEqual(f.shown(), []);

    issues = range(1, 10);
    await until(() => f.shown().length >= MAX_NOTIFY);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(f.shown().length, MAX_NOTIFY, 'exactly 5, no more new ones after that');

    issues = [...range(1, 10), issueFixture(11)];
    const r = await f.commands.checkNow();
    assert.ok(r.fresh <= 1);
    const answer = await f.handlers[REQUESTS.notifyCheck]();
    assert.ok(Number.isFinite(answer.checkedAt));
    assert.deepEqual(JSON.parse(JSON.stringify(answer)), answer);
    assert.ok(f.store.has(`notify.v1:${CONN}`));
  } finally {
    delete process.env.ORCA_SENTRY_POLL_MS;
    deactivate();
    await sentry.close();
  }
  assert.deepEqual(
    f.logs.filter((l) => !/^notifications\.show/.test(l)),
    [],
  );
});

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) {
      throw new Error('until: timeout');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
