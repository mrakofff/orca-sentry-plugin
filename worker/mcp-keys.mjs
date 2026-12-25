// Terminal launches can carry SENTRY_MCP_KEY. Only the digest is persisted, never the key itself.
import { createHash, randomBytes } from 'node:crypto';

export const KEYS_STORAGE = 'mcp.keys.v1';
export const KEY_ENV = 'SENTRY_MCP_KEY';
export const KEY_TTL_MS = 14 * 24 * 3600 * 1000;
export const MAX_KEYS = 1000;
// A storage read that does not answer is treated as a failed read (and retried at the next use).
export const LOAD_TIMEOUT_MS = 3000;
// 32 random bytes as base64url are exactly 43 characters.
export const KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;
// Orca workspace ids look like `<project id>::<absolute path>`: slashes and spaces are normal, only control characters are refused.
const WORKSPACE_ID = /^\P{Cc}{1,1024}$/u;

const hashKey = (key) => createHash('sha256').update(key).digest('hex');

/** From storage only well-formed records with the known fields. */
function sanitize(saved) {
  const out = new Map();
  for (const r of Array.isArray(saved?.entries) ? saved.entries : []) {
    if (r && HASH.test(String(r.h)) && Number.isFinite(r.createdAt)) {
      out.set(r.h, {
        workspaceId: typeof r.workspaceId === 'string' && WORKSPACE_ID.test(r.workspaceId) ? r.workspaceId : null,
        agent: typeof r.agent === 'string' ? r.agent.slice(0, 40) : '',
        createdAt: r.createdAt,
      });
    }
  }
  return out;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function createKeys(
  orca,
  { now = Date.now, ttlMs = KEY_TTL_MS, max = MAX_KEYS, loadTimeoutMs = LOAD_TIMEOUT_MS } = {},
) {
  // Memory is always usable: keys issued before (or without) a successful read stay here and are written after it.
  const entries = new Map();
  let loaded = false;
  let loading = null;
  let dirty = false;
  let epoch = 0;
  let writes = Promise.resolve();

  const live = (r) => now() - r.createdAt < ttlMs;

  function prune() {
    for (const [h, r] of entries) {
      if (!live(r)) {
        entries.delete(h);
      }
    }
    while (entries.size > max) {
      entries.delete(entries.keys().next().value);
    }
  }

  // Never called before a successful read: an unread store must not be overwritten with what memory happens to hold.
  function persist() {
    const snapshot = [...entries].map(([h, r]) => ({ h, ...r }));
    writes = writes
      .then(() => orca.storage.set(KEYS_STORAGE, { entries: snapshot }))
      .catch((e) => orca.log(`mcp keys: storage write failed: ${e?.message || e}`));
  }

  /** Reads the stored hashes once. A failed or stuck read caches nothing and is tried again at the next use. */
  function load() {
    if (loaded) {
      return Promise.resolve(entries);
    }
    loading ??= (async () => {
      const started = epoch;
      try {
        const saved = await withTimeout(orca.storage.get(KEYS_STORAGE), loadTimeoutMs);
        if (started !== epoch) {
          return entries;
        }
        // Stored records first, what was issued meanwhile on top.
        for (const [h, r] of sanitize(saved)) {
          if (!entries.has(h)) {
            entries.set(h, r);
          }
        }
        loaded = true;
        prune();
        if (dirty) {
          dirty = false;
          persist();
        }
      } catch (e) {
        orca.log(`mcp keys: storage read failed: ${e?.message || e}`);
      } finally {
        loading = null;
      }
      return entries;
    })();
    return loading;
  }

  return {
    load,
    /** → a new key (43 chars) at once, whatever the storage does. Keeps at most `max` live records, oldest dropped first. */
    async issue({ workspaceId, agent }) {
      const key = randomBytes(32).toString('base64url');
      entries.set(hashKey(key), {
        workspaceId: typeof workspaceId === 'string' && WORKSPACE_ID.test(workspaceId) ? workspaceId : null,
        agent: String(agent ?? '').slice(0, 40),
        createdAt: now(),
      });
      prune();
      if (loaded) {
        persist();
      } else {
        dirty = true;
        void load();
      }
      return key;
    },
    /** → { workspaceId, agent } for a live key, otherwise null (wrong shape, unknown, expired). */
    async lookup(key) {
      if (typeof key !== 'string' || !KEY_SHAPE.test(key)) {
        return null;
      }
      await load();
      const r = entries.get(hashKey(key));
      return r && live(r) ? { workspaceId: r.workspaceId, agent: r.agent } : null;
    },
    /** Forgets every key, in memory and in storage (the setting turned off, the "Revoke agent keys" command). → how many. */
    async clear() {
      const count = entries.size;
      epoch++;
      entries.clear();
      loaded = true;
      dirty = false;
      writes = writes
        .then(() => orca.storage.delete(KEYS_STORAGE))
        .catch((e) => orca.log(`mcp keys: storage delete failed: ${e?.message || e}`));
      await writes;
      return count;
    },
    /** Resolves when queued writes are done (tests and shutdown). */
    flush: async () => {
      await load();
      await writes;
    },
    size: () => entries.size,
  };
}
