// Sentry connections: metadata in storage `connections.v1`, the token only in orca.secrets `token:<id>` (guardrail 2).
import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_FIX_PROMPT, MAX_PROMPT } from '../panel/core/fix-prompt.js';
import { SentryError } from './errors.mjs';
import { LINKS_PREFIX } from './links.mjs';
import { MERGED_PREFIX } from './merge-watch.mjs';
import { REGRESSION_PREFIX } from './notify.mjs';
import { EVENTS, REQUESTS } from './protocol.mjs';
import { orgPath, request } from './sentry-api.mjs';

export const STORAGE_KEY = 'connections.v1';
export const tokenKey = (id) => `token:${id}`;
// Scopes map (ORC-10): kept in sync with SCOPE_MAP in panel/core/scopes.js; order = order of warnings.
export const REQUIRED_SCOPES = ['event:read', 'org:read', 'project:read'];
export const OPTIONAL_SCOPES = ['event:write', 'member:read', 'team:read'];
export const SCOPES = ['event:read', 'event:write', 'org:read', 'project:read', 'member:read', 'team:read'];
export const TOKEN_KINDS = ['user', 'org', 'integration'];
export const ORG_TOKEN_WARNING = 'organization token has only org:ci scope';
const NO_SECRETS = 'Secret storage is unavailable (no OS keyring) — the token cannot be saved';

/** Host URL: trimmed, http(s) scheme required, no trailing `/`, `/api/0`, query or credentials in the URL. */
export function normalizeUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(s)) {
    throw new SentryError('Sentry URL must start with https:// or http://', { errorCode: 'invalid_url' });
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new SentryError('Invalid Sentry URL', { errorCode: 'invalid_url' });
  }
  if (u.username || u.password) {
    throw new SentryError('The URL must not contain a username or password — enter the token separately', {
      errorCode: 'invalid_url',
    });
  }
  const path = u.pathname.replace(/\/+$/, '').replace(/\/api\/0$/, '');
  return `${u.origin}${path}`;
}

function normalizeOrg(raw) {
  const org = String(raw ?? '').trim();
  if (!org || /[\s/?#]/.test(org)) {
    throw new SentryError('Enter the organization slug (as in the Sentry URL: …/organizations/<slug>/)', {
      errorCode: 'invalid_org',
    });
  }
  return org;
}

const isConn = (c) => c && typeof c.id === 'string' && typeof c.url === 'string' && typeof c.org === 'string';

/** Token check result for storage: without the token itself or anything derived from it (guardrail 2). */
function scopeFields(c) {
  if (!Array.isArray(c?.scopes) || !TOKEN_KINDS.includes(c.tokenKind) || !Number.isFinite(c.checkedAt)) {
    return {};
  }
  return { scopes: c.scopes.filter((s) => typeof s === 'string'), tokenKind: c.tokenKind, checkedAt: c.checkedAt };
}

/** sntryu_ is Personal, sntrys_ is Organization; no prefix: has a user → personal, otherwise → internal integration. */
export function tokenKindOf(token, user) {
  if (token.startsWith('sntryu_')) {
    return 'user';
  }
  if (token.startsWith('sntrys_')) {
    return 'org';
  }
  return user ? 'user' : 'integration';
}

// Only overrides are persisted. Clearing or restoring the template opts back into future built-in defaults.
function promptFields(value) {
  return typeof value === 'string' && value.length <= MAX_PROMPT && value.trim() && value !== DEFAULT_FIX_PROMPT
    ? { fixPromptTemplate: value }
    : {};
}

// From storage we take only known fields, including the optional per-connection prompt.
function sanitize(value) {
  const connections = (Array.isArray(value?.connections) ? value.connections : []).filter(isConn).map((c) => ({
    id: c.id,
    name: typeof c.name === 'string' ? c.name : c.org,
    url: c.url,
    org: c.org,
    ...promptFields(c.fixPromptTemplate),
    ...scopeFields(c),
  }));
  const activeId = connections.some((c) => c.id === value?.activeId) ? value.activeId : null;
  return { connections, activeId };
}

export function createConnections(orca) {
  const load = async () => sanitize(await orca.storage.get(STORAGE_KEY));
  const store = (state) => orca.storage.set(STORAGE_KEY, sanitize(state));
  const changed = () => {
    try {
      orca.panels.post(EVENTS.connectionsChanged);
    } catch (e) {
      orca.log(`panels.post ${EVENTS.connectionsChanged}: ${e?.message || e}`);
    }
  };
  const getToken = async (id) => {
    try {
      return (await orca.secrets.get(tokenKey(id))) || null;
    } catch {
      return null;
    }
  };
  // Changes go one at a time: otherwise read-modify-write of storage from parallel requests loses records.
  let queue = Promise.resolve();
  const exclusive = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  // The check in the dialog happens before save: we keep its result in memory by hash (url, token) so save
  // can write scopes without repeated Sentry requests. Worker memory only; the hash never goes to storage.
  const checks = new Map();
  const checkKey = (url, token) => createHash('sha256').update(`${url}\n${token}`).digest('hex');
  const remember = (key, fields) => {
    checks.delete(key);
    checks.set(key, fields);
    if (checks.size > 16) {
      checks.delete(checks.keys().next().value);
    }
  };

  const find = (state, id) => {
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) {
      throw new SentryError('Connection not found — refresh the list', { errorCode: 'connection_not_found' });
    }
    return conn;
  };

  async function list() {
    const { connections, activeId } = await load();
    const out = [];
    for (const c of connections) {
      out.push({ ...c, hasToken: !!(await getToken(c.id)) });
    }
    return { connections: out, activeId };
  }

  async function setToken(id, token) {
    if (orca.host?.has?.('secrets.protection')) {
      const p = await orca.host.call('secrets.protection', {}).catch(() => null);
      if (p?.status === 'unavailable') {
        throw new SentryError(NO_SECRETS, { errorCode: 'secrets_unavailable' });
      }
    }
    try {
      await orca.secrets.set(tokenKey(id), token);
    } catch (e) {
      // The host error text carries no token; we never put the token into the message.
      throw new SentryError(`${NO_SECRETS}: ${e?.message || e}`, { errorCode: 'secrets_unavailable' });
    }
  }

  const save = (input = {}) =>
    exclusive(async () => {
      const state = await load();
      const existing = input.id ? find(state, input.id) : null;
      const url = normalizeUrl(input.url ?? existing?.url);
      const org = normalizeOrg(input.org ?? existing?.org);
      const name = String(input.name ?? '').trim() || existing?.name || `${org} · ${new URL(url).host}`;
      const fixPromptTemplate =
        input.fixPromptTemplate === undefined ? existing?.fixPromptTemplate : input.fixPromptTemplate;
      if (fixPromptTemplate !== undefined && typeof fixPromptTemplate !== 'string') {
        throw new SentryError('Expected a prompt template string', { errorCode: 'invalid_params' });
      }
      if (fixPromptTemplate?.length > MAX_PROMPT) {
        throw new SentryError('The prompt template exceeds 8000 characters', { errorCode: 'fix_prompt_too_long' });
      }
      const token = typeof input.token === 'string' ? input.token.trim() : '';
      if (!existing && !token) {
        throw new SentryError('Enter the Sentry token', { errorCode: 'invalid_token' });
      }
      const id = existing?.id || randomUUID();
      // Secret first: if the keyring is unavailable, metadata without a token is not saved.
      if (token) {
        await setToken(id, token);
      }
      // A new token or another host invalidates the previous scopes; take the fresh dialog check if there was one.
      const effective = token || (existing && (await getToken(id)));
      const checked = effective ? checks.get(checkKey(url, effective)) : null;
      const kept = !token && existing?.url === url ? scopeFields(existing) : {};
      const conn = { id, name, url, org, fixPromptTemplate, ...(checked || kept) };
      const next = existing
        ? { ...state, connections: state.connections.map((c) => (c.id === id ? conn : c)) }
        : { connections: [...state.connections, conn], activeId: state.activeId ?? id };
      try {
        await store(next);
      } catch (e) {
        if (!existing) {
          await orca.secrets.delete(tokenKey(id)).catch(() => {});
        }
        throw e;
      }
      changed();
      return { id, ...(await list()) };
    });

  const remove = ({ id } = {}) =>
    exclusive(async () => {
      const state = await load();
      find(state, id);
      const connections = state.connections.filter((c) => c.id !== id);
      const activeId = state.activeId === id ? (connections[0]?.id ?? null) : state.activeId;
      await store({ connections, activeId });
      try {
        await orca.secrets.delete(tokenKey(id));
      } catch (e) {
        orca.log(`secrets.delete: ${e?.message || e}`);
      }
      // Issue ↔ workspace links, the regression state and the merge proposals of the removed connection point to nothing now.
      for (const prefix of [LINKS_PREFIX, REGRESSION_PREFIX, MERGED_PREFIX]) {
        try {
          await orca.storage.delete(`${prefix}${id}`);
        } catch (e) {
          orca.log(`${prefix} cleanup: ${e?.message || e}`);
        }
      }
      changed();
      return list();
    });

  const setActive = ({ id } = {}) =>
    exclusive(async () => {
      const state = await load();
      find(state, id);
      await store({ ...state, activeId: id });
      changed();
      return list();
    });

  /** Without id: by the given url/org/token (before saving); with id: token from secrets, a passed token takes priority. */
  async function test(input = {}) {
    const stored = input.id ? find(await load(), input.id) : null;
    const url = normalizeUrl(input.url ?? stored?.url);
    const org = normalizeOrg(input.org ?? stored?.org);
    const token = (typeof input.token === 'string' && input.token.trim()) || (stored && (await getToken(stored.id)));
    if (!token) {
      throw new SentryError('No token: enter the Sentry token', { errorCode: 'invalid_token' });
    }
    const conn = { url, org, token };
    const orgToken = token.startsWith('sntrys_');

    const root = (await request(conn, '')).data;
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw new SentryError('The response does not look like the Sentry API — check the URL', {
        errorCode: 'bad_response',
      });
    }
    const scopes = Array.isArray(root.auth?.scopes) ? root.auth.scopes.filter((s) => typeof s === 'string') : [];
    const u = root.user;
    const user =
      u && typeof u === 'object' ? { id: String(u.id ?? ''), name: u.name || u.username || u.email || '' } : null;

    const tokenKind = tokenKindOf(token, u);
    const warnings = orgToken
      ? [ORG_TOKEN_WARNING]
      : SCOPES.filter((s) => !scopes.includes(s)).map((s) => `missing scope ${s}`);

    let orgInfo = null;
    try {
      const o = (await request(conn, orgPath(org), { query: { detailed: 0 } })).data;
      orgInfo = { slug: String(o?.slug ?? org), name: String(o?.name ?? o?.slug ?? org) };
    } catch (e) {
      // An org token (org:ci only) is not let into org data; the warning already explains this.
      if (!(orgToken && e?.status === 403)) {
        throw e;
      }
    }
    const fields = { scopes, tokenKind, checkedAt: Date.now() };
    remember(checkKey(url, token), fields);
    if (stored) {
      await storeCheck(stored.id, url, token, fields).catch((e) =>
        orca.log(`connections.test store: ${e?.message || e}`),
      );
    }
    return { ok: !!orgInfo, user, scopes, tokenKind, org: orgInfo, warnings };
  }

  // Write only if the checked token and host are the ones saved now (not values from an open dialog).
  const storeCheck = (id, url, token, fields) =>
    exclusive(async () => {
      const state = await load();
      const conn = state.connections.find((c) => c.id === id);
      if (!conn || conn.url !== url || (await getToken(id)) !== token) {
        return;
      }
      const prev = scopeFields(conn);
      await store({ ...state, connections: state.connections.map((c) => (c.id === id ? { ...c, ...fields } : c)) });
      if (prev.tokenKind !== fields.tokenKind || String(prev.scopes) !== String(fields.scopes)) {
        changed();
      }
    });

  /** Resolve the requested or active connection, including its token for worker use only. */
  async function resolveConnection(input = {}) {
    const state = await load();
    const id = input?.connectionId ?? state.activeId;
    if (!id) {
      throw new SentryError('No active Sentry connection', { errorCode: 'no_active_connection' });
    }
    const conn = find(state, id);
    const token = await getToken(id);
    if (!token) {
      throw new SentryError(`Connection "${conn.name}" has no token — edit the connection`, {
        errorCode: 'invalid_token',
      });
    }
    return { ...conn, token };
  }

  return { list, save, delete: remove, setActive, test, resolveConnection };
}

/** Registers connections.* handlers; returns the connections API (resolveConnection is for the following handlers). */
export function registerConnections(orca, handle) {
  const c = createConnections(orca);
  handle(REQUESTS.connectionsList, () => c.list());
  handle(REQUESTS.connectionsSave, (input) => c.save(input ?? {}));
  handle(REQUESTS.connectionsDelete, (input) => c.delete(input ?? {}));
  handle(REQUESTS.connectionsSetActive, (input) => c.setActive(input ?? {}));
  handle(REQUESTS.connectionsTest, (input) => c.test(input ?? {}));
  return c;
}
