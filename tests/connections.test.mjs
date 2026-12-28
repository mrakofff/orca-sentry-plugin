import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { DEFAULT_FIX_PROMPT, MAX_PROMPT } from '../panel/core/fix-prompt.js';
import { ORG_TOKEN_WARNING, STORAGE_KEY, normalizeUrl } from '../worker/connections.mjs';
import activate, { deactivate } from '../worker/main.mjs';
import { EVENTS, REQUESTS } from '../worker/protocol.mjs';
import { startFakeSentry } from './helpers/fake-sentry.mjs';

const TOKEN = 'sntryu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN2 = 'sntryu_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TOKEN3 = 'sntryu_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const INT_TOKEN = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
const ORG_TOKEN = 'sntrys_eyJpYXQiOjE3MDAwMDAwMDB9_cccccccccccccccc';
const SECRETS = [TOKEN, TOKEN2, TOKEN3, INT_TOKEN, ORG_TOKEN];
const ALL_SCOPES = ['event:read', 'event:write', 'org:read', 'project:read', 'member:read', 'team:read'];
const USER = { id: '42', name: 'Jane', username: 'jane' };
// Token → GET /api/0/ response: scopes and user (an internal integration has no user).
const ROOT = {
  [TOKEN]: { scopes: ALL_SCOPES, user: USER },
  [TOKEN2]: { scopes: ['org:read'], user: USER },
  [TOKEN3]: { scopes: ['event:read', 'event:write', 'org:read', 'team:read'], user: USER },
  [INT_TOKEN]: { scopes: ALL_SCOPES, user: null },
  [ORG_TOKEN]: { scopes: ['org:ci'], user: null },
};

let sentry;
before(async () => {
  sentry = await startFakeSentry();
  sentry.route('GET /api/0/', (r) => {
    const root = ROOT[String(r.headers.authorization).replace(/^Bearer /, '')];
    return root
      ? { body: { version: '0', auth: { scopes: root.scopes }, user: root.user } }
      : { status: 401, body: { detail: 'Invalid token' } };
  });
  sentry.route('GET /api/0/organizations/acme/', (r) =>
    r.headers.authorization === `Bearer ${ORG_TOKEN}`
      ? { status: 403, body: { detail: 'You do not have permission to perform this action.' } }
      : { body: { id: '1', slug: 'acme', name: 'Acme Inc' } },
  );
});
after(() => sentry.close());
afterEach(() => deactivate());

// Fake orca with a journal of everything that goes to storage/logs/panel: the token appears nowhere except secrets.
function fakeOrca({ protection = 'os-keyring' } = {}) {
  const handlers = {};
  const store = new Map();
  const secrets = new Map();
  const journal = { storage: [], posts: [], logs: [] };
  const orca = {
    panels: {
      handle: (name, fn) => {
        handlers[name] = fn;
      },
      post: (event, payload) => journal.posts.push({ event, payload }),
    },
    commands: { register() {} },
    events: { on() {} },
    host: {
      has: () => true,
      call: async (method) => (method === 'secrets.protection' ? { status: protection } : { ok: true }),
    },
    storage: {
      get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
      set: async (k, v) => {
        journal.storage.push(JSON.stringify(v));
        store.set(k, structuredClone(v));
      },
      delete: async (k) => store.delete(k),
    },
    secrets: {
      get: async (k) => secrets.get(k) ?? null,
      set: async (k, v) => {
        if (protection === 'unavailable') {
          throw new Error('secrets unavailable');
        }
        secrets.set(k, v);
      },
      delete: async (k) => secrets.delete(k),
    },
    log: (m) => journal.logs.push(m),
  };
  activate(orca);
  const call = async (name, input) => {
    const out = await handlers[name](input, {});
    // Response invariants: plain JSON, no token.
    assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
    for (const s of SECRETS) {
      assert.ok(!JSON.stringify(out).includes(s), `${name}: token in the response`);
    }
    return out;
  };
  const leaks = () => {
    const all = [...journal.storage, ...journal.logs, JSON.stringify(journal.posts)].join('\n');
    return SECRETS.filter((s) => all.includes(s));
  };
  return { call, store, secrets, journal, leaks };
}

const noLeak = async (p) =>
  assert.rejects(p, (e) => {
    for (const s of SECRETS) {
      assert.ok(!String(e.message).includes(s) && !JSON.stringify(e.detail ?? '').includes(s), 'token in the error');
    }
    return true;
  });

test('connections.list on a clean storage', async () => {
  const f = fakeOrca();
  assert.deepEqual(await f.call(REQUESTS.connectionsList), { connections: [], activeId: null });
});

test('connections.save/list/setActive/delete: metadata in storage, token only in secrets', async () => {
  const f = fakeOrca();
  const a = await f.call(REQUESTS.connectionsSave, {
    name: ' Prod ',
    url: ` ${sentry.url}/ `,
    org: 'acme',
    token: TOKEN,
  });
  assert.equal(a.activeId, a.id, 'the first connection becomes active');
  assert.deepEqual(a.connections, [{ id: a.id, name: 'Prod', url: sentry.url, org: 'acme', hasToken: true }]);
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.equal(f.secrets.get(`token:${a.id}`), TOKEN);
  assert.deepEqual(f.store.get(STORAGE_KEY), {
    connections: [{ id: a.id, name: 'Prod', url: sentry.url, org: 'acme' }],
    activeId: a.id,
  });

  const b = await f.call(REQUESTS.connectionsSave, { url: 'https://de.sentry.io', org: 'beta', token: TOKEN2 });
  assert.equal(b.activeId, a.id, 'a new connection does not take over the active one');
  assert.equal(b.connections[1].name, 'beta · de.sentry.io');

  // Edit without a token: the token stays, metadata is new; then a token change.
  await f.call(REQUESTS.connectionsSave, { id: b.id, name: 'EU', url: 'https://de.sentry.io', org: 'beta' });
  assert.equal(f.secrets.get(`token:${b.id}`), TOKEN2);
  await f.call(REQUESTS.connectionsSave, {
    id: b.id,
    name: 'EU',
    url: 'https://de.sentry.io',
    org: 'beta',
    token: TOKEN,
  });
  assert.equal(f.secrets.get(`token:${b.id}`), TOKEN);

  assert.equal((await f.call(REQUESTS.connectionsSetActive, { id: b.id })).activeId, b.id);
  const left = await f.call(REQUESTS.connectionsDelete, { id: b.id });
  assert.equal(left.activeId, a.id, 'deleting the active one switches to the remaining one');
  assert.equal(f.secrets.has(`token:${b.id}`), false);
  assert.deepEqual(
    left.connections.map((c) => c.id),
    [a.id],
  );
  const none = await f.call(REQUESTS.connectionsDelete, { id: a.id });
  assert.deepEqual(none, { connections: [], activeId: null });

  assert.equal(f.journal.posts.length, 7, 'an event after each change');
  assert.ok(f.journal.posts.every((p) => p.event === EVENTS.connectionsChanged && p.payload === undefined));
  assert.deepEqual(f.leaks(), []);
});

test('connections.save: URL/org/token validation, unknown id', async () => {
  const f = fakeOrca();
  await noLeak(f.call(REQUESTS.connectionsSave, { url: 'sentry.io', org: 'acme', token: TOKEN }));
  await noLeak(f.call(REQUESTS.connectionsSave, { url: 'https://u:p@sentry.io', org: 'acme', token: TOKEN }));
  await noLeak(f.call(REQUESTS.connectionsSave, { url: 'https://sentry.io', org: 'a/b', token: TOKEN }));
  await assert.rejects(f.call(REQUESTS.connectionsSave, { url: 'https://sentry.io', org: 'acme' }), {
    errorCode: 'invalid_token',
  });
  await assert.rejects(f.call(REQUESTS.connectionsSetActive, { id: 'nope' }), {
    errorCode: 'connection_not_found',
    message: /^\[connection_not_found\] Connection not found/,
  });
  assert.equal(f.journal.storage.length, 0);
  assert.equal(normalizeUrl(' https://h.example/sentry/api/0/ '), 'https://h.example/sentry');
});

test('connections.save: secret store unavailable → error, metadata not saved', async () => {
  const f = fakeOrca({ protection: 'unavailable' });
  await assert.rejects(f.call(REQUESTS.connectionsSave, { url: 'https://sentry.io', org: 'acme', token: TOKEN }), {
    errorCode: 'secrets_unavailable',
    message: /secret storage is unavailable/i,
  });
  assert.equal(f.journal.storage.length, 0);
  assert.deepEqual(await f.call(REQUESTS.connectionsList), { connections: [], activeId: null });
});

test('connections.test: before saving by url/org/token and by id from secrets', async () => {
  const f = fakeOrca();
  const ok = await f.call(REQUESTS.connectionsTest, { url: sentry.url, org: 'acme', token: TOKEN });
  assert.deepEqual(ok, {
    ok: true,
    user: { id: '42', name: 'Jane' },
    scopes: ALL_SCOPES,
    tokenKind: 'user',
    org: { slug: 'acme', name: 'Acme Inc' },
    warnings: [],
  });

  const { id } = await f.call(REQUESTS.connectionsSave, { url: sentry.url, org: 'acme', token: TOKEN2 });
  const weak = await f.call(REQUESTS.connectionsTest, { id });
  assert.deepEqual(
    weak.warnings,
    ALL_SCOPES.filter((s) => s !== 'org:read').map((s) => `missing scope ${s}`),
  );
  // A passed token takes priority over the saved one.
  assert.deepEqual((await f.call(REQUESTS.connectionsTest, { id, token: TOKEN })).warnings, []);
  assert.equal(sentry.requests.at(-1).headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sentry.requests.at(-1).query.get('detailed'), '0');
  assert.deepEqual(f.leaks(), []);
});

test('connections.test: 401 → SentryError status 401 without the token', async () => {
  const f = fakeOrca();
  const bad = 'sntryu_dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
  await assert.rejects(f.call(REQUESTS.connectionsTest, { url: sentry.url, org: 'acme', token: bad }), (e) => {
    assert.equal(e.status, 401);
    assert.ok(!e.message.includes(bad));
    return true;
  });
});

test('connections.test: org token sntrys_ is accepted by save, test warns', async () => {
  const f = fakeOrca();
  const { id } = await f.call(REQUESTS.connectionsSave, { url: sentry.url, org: 'acme', token: ORG_TOKEN });
  const r = await f.call(REQUESTS.connectionsTest, { id });
  assert.deepEqual(r.warnings, [ORG_TOKEN_WARNING]);
  assert.equal(r.ok, false);
  assert.equal(r.org, null);
  assert.deepEqual(f.leaks(), []);
});

const stored = (f, id) => f.store.get(STORAGE_KEY).connections.find((c) => c.id === id);

test('fix templates belong to one connection and survive checks, token changes and partial edits', async () => {
  const f = fakeOrca();
  const save = (input) => f.call(REQUESTS.connectionsSave, input);
  const base = { url: sentry.url, org: 'acme', token: TOKEN };
  const web = '  Fix {{shortId}}\nSee {{permalink}}  ';
  const { id } = await save({ ...base, name: 'Web', fixPromptTemplate: web });
  const other = await save({ ...base, name: 'Mobile', fixPromptTemplate: 'Mobile only' });
  await f.call(REQUESTS.connectionsSetActive, { id: other.id });
  await f.call(REQUESTS.connectionsTest, { id });
  await save({ id, name: 'Renamed' });
  const { connections } = await save({ id, token: TOKEN2 });
  assert.deepEqual(
    connections.map((c) => c.fixPromptTemplate),
    [web, 'Mobile only'],
  );
  assert.equal(stored(f, id).fixPromptTemplate, web);
  await save({ id, fixPromptTemplate: '  \n' });
  await save({ id: other.id, fixPromptTemplate: DEFAULT_FIX_PROMPT });
  assert.ok((await f.call(REQUESTS.connectionsList)).connections.every((c) => !('fixPromptTemplate' in c)));
  assert.equal(f.secrets.get(`token:${id}`), TOKEN2);
  assert.deepEqual(f.leaks(), []);
});

test('invalid fix templates are rejected before replacing the token or saved prompt', async () => {
  const f = fakeOrca();
  const template = 'x'.repeat(MAX_PROMPT);
  const { id } = await f.call(REQUESTS.connectionsSave, {
    url: sentry.url,
    org: 'acme',
    token: TOKEN,
    fixPromptTemplate: template,
  });
  for (const [fixPromptTemplate, errorCode] of [
    [{}, 'invalid_params'],
    [`${template}!`, 'fix_prompt_too_long'],
  ]) {
    await assert.rejects(f.call(REQUESTS.connectionsSave, { id, token: TOKEN2, fixPromptTemplate }), { errorCode });
  }
  assert.equal(stored(f, id).fixPromptTemplate, template);
  assert.equal(f.secrets.get(`token:${id}`), TOKEN);
});

test('connections.test { id }: scopes/tokenKind/checkedAt in storage and list; a token change resets them', async () => {
  const f = fakeOrca();
  const { id } = await f.call(REQUESTS.connectionsSave, { url: sentry.url, org: 'acme', token: TOKEN2 });
  assert.deepEqual(Object.keys(stored(f, id)), ['id', 'name', 'url', 'org'], 'scopes are unknown before the check');

  const posts = f.journal.posts.length;
  await f.call(REQUESTS.connectionsTest, { id });
  const s = stored(f, id);
  assert.deepEqual(s.scopes, ['org:read']);
  assert.equal(s.tokenKind, 'user');
  assert.ok(Number.isFinite(s.checkedAt));
  assert.deepEqual(Object.keys(s), ['id', 'name', 'url', 'org', 'scopes', 'tokenKind', 'checkedAt']);
  assert.equal(f.journal.posts.length, posts + 1, 'scopes changed, so an event');
  const [c] = (await f.call(REQUESTS.connectionsList)).connections;
  assert.deepEqual([c.scopes, c.tokenKind, c.checkedAt], [['org:read'], 'user', s.checkedAt]);

  // A test with another token (a value from the dialog) leaves the saved connection alone.
  await f.call(REQUESTS.connectionsTest, { id, token: TOKEN3 });
  assert.deepEqual(stored(f, id).scopes, ['org:read']);

  // Edit without a token keeps scopes; with a new unchecked token they are reset.
  await f.call(REQUESTS.connectionsSave, { id, name: 'Renamed' });
  assert.deepEqual(stored(f, id).scopes, ['org:read']);
  await f.call(REQUESTS.connectionsSave, { id, token: TOKEN });
  assert.deepEqual(Object.keys(stored(f, id)), ['id', 'name', 'url', 'org']);
  assert.equal((await f.call(REQUESTS.connectionsList)).connections[0].scopes, undefined);
  assert.deepEqual(f.leaks(), []);
});

test('connections.save after "Check" in the dialog stores the scopes of the checked token', async () => {
  const f = fakeOrca();
  // New connection: test before save by url/org/token.
  await f.call(REQUESTS.connectionsTest, { url: sentry.url, org: 'acme', token: TOKEN3 });
  const { id } = await f.call(REQUESTS.connectionsSave, { url: `${sentry.url}/`, org: 'acme', token: TOKEN3 });
  assert.deepEqual(stored(f, id).scopes, ['event:read', 'event:write', 'org:read', 'team:read']);

  // Token change in the dialog: test { id, token } → save with that token.
  await f.call(REQUESTS.connectionsTest, { id, token: INT_TOKEN });
  await f.call(REQUESTS.connectionsSave, { id, token: INT_TOKEN });
  assert.deepEqual([stored(f, id).scopes, stored(f, id).tokenKind], [ALL_SCOPES, 'integration']);

  // An unchecked token has no scopes.
  await f.call(REQUESTS.connectionsSave, { id, token: TOKEN2 });
  assert.equal(stored(f, id).scopes, undefined);
  assert.deepEqual(f.leaks(), []);
});

test('connections.test: warnings across the whole scopes map, tokenKind by prefix and user', async () => {
  const f = fakeOrca();
  const t = (token) => f.call(REQUESTS.connectionsTest, { url: sentry.url, org: 'acme', token });
  const r = await t(TOKEN3);
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, ['missing scope project:read', 'missing scope member:read']);
  assert.equal((await t(INT_TOKEN)).tokenKind, 'integration');

  const { id } = await f.call(REQUESTS.connectionsSave, { url: sentry.url, org: 'acme', token: ORG_TOKEN });
  assert.equal((await f.call(REQUESTS.connectionsTest, { id })).tokenKind, 'org');
  assert.deepEqual([stored(f, id).scopes, stored(f, id).tokenKind], [['org:ci'], 'org']);
  assert.deepEqual(f.leaks(), []);
});

test('connections.test: nonexistent host → status 0', async () => {
  const f = fakeOrca();
  await assert.rejects(
    f.call(REQUESTS.connectionsTest, { url: 'http://127.0.0.1:1', org: 'acme', token: TOKEN }),
    (e) => {
      assert.equal(e.status, 0);
      return true;
    },
  );
});
