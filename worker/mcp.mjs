// Wiring of the agent MCP side of the worker (ORC-52): the per-launch key hook, the loopback server, the setting, the
// diagnostics (an Orca notification once per version and reason + the mcp.status handler for the panel).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORAGE_KEY } from './connections.mjs';
import { createMcpServer, MCP_PORT } from './mcp-http.mjs';
import { createKeys, KEY_ENV } from './mcp-keys.mjs';
import { createStdioBridge, stdioPath } from './mcp-stdio.mjs';
import { createTools } from './mcp-tools.mjs';
import { REQUESTS } from './protocol.mjs';

export const SETTING_KEY = 'mcpAgents';
export const HOOK = 'agent.launch.before';
export const REVOKE_COMMAND = 'revokeMcpKeys';
// Which problem was already shown for which plugin version: { [reason]: version }. Cleared when the setup is fine again.
export const NOTIFIED_KEY = 'mcp.notified.v1';
// A taken port is tried again at these intervals (the last one repeats): the other copy may close.
export const RETRY_MS = [30_000, 45_000, 60_000];
// Orca gives a hook 2 s; the whole body of ours shares one deadline, and a miss means "launch the agent without a key".
const HOOK_BUDGET_MS = 1000;
// Without a settings change event the setting is re-read at most this often (every request must not call the host).
const SETTING_TTL_MS = 2000;
const CHANGE_DEBOUNCE_MS = 500;
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const HASH = /^[0-9a-f]{64}$/;

/** A copy that does not live in Orca's install tree (`<userData>/plugins/<key>/<64-hex>`) is a dev-loaded folder. */
export const isDevCopy = (root) =>
  !(HASH.test(path.basename(root)) && path.basename(path.dirname(path.dirname(root))) === 'plugins');

const within = (promise, ms) =>
  new Promise((resolve, reject) => {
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

/**
 * deps: { connections, issues, links, notifier, version }; options (tests): port, root, startDelayMs, retryMs, hookBudgetMs,
 * callTimeoutMs. The server starts at once: START delay exists only for tests. → { stop() → Promise, … parts for tests }.
 */
export function registerMcp(orca, handle, { connections, issues, links, notifier, version, ...options }) {
  const log = (m) => orca.log(m);
  const root = options.root ?? ROOT;
  const port = options.port ?? MCP_PORT;
  const keys = createKeys(orca);
  let hookReady = false;
  let hook = null;
  let stopped = false;
  let timer = null;
  let retryTimer = null;
  let attempt = 0;
  let changeTimer = null;
  let subscription = null;
  let settingSubscription = null;
  let bridgeError = false;
  let bridgeStart;

  // The setting is read from the host at most once per change (or per TTL without change events), not per request.
  let cached;
  let cachedAt = 0;
  let pending = null;
  const watching = typeof orca.settings?.onDidChange === 'function';
  const enabled = async () => {
    if (cached !== undefined && (watching || Date.now() - cachedAt < SETTING_TTL_MS)) {
      return cached;
    }
    pending ??= (async () => {
      try {
        cached = (await orca.settings.get(SETTING_KEY)) !== false;
      } catch {
        cached = true;
      }
      cachedAt = Date.now();
      pending = null;
      return cached;
    })();
    return pending;
  };

  const tools = createTools({
    orca,
    connections,
    issues,
    links,
    version,
    health: () => ({ server: server.status(), hook: hookReady }),
  });
  const server = createMcpServer({
    tools,
    keys,
    enabled,
    log,
    version,
    port,
    callTimeoutMs: options.callTimeoutMs,
  });
  const bridge = createStdioBridge({
    file: options.socketPath ?? stdioPath(),
    orca,
    keys,
    enabled,
    handleMessage: server.handleMessage,
  });

  async function issueKey(event) {
    if (!(await enabled()) || server.status().error) {
      return null;
    }
    return keys.issue({ workspaceId: event?.workspaceId, agent: event?.agent });
  }

  // Never denies, never throws: any failure launches the agent unchanged (without a key, so it has no Sentry access).
  async function onLaunch(event, next) {
    try {
      const key = await within(issueKey(event), options.hookBudgetMs ?? HOOK_BUDGET_MS);
      return key ? next({ ...event, env: { ...event.env, [KEY_ENV]: key } }) : next();
    } catch (e) {
      log(`mcp hook: ${e?.message || e}`);
      return next();
    }
  }

  // No hooks API (an old host) or a refused registration: hookReady stays false and the status says noHook.
  try {
    hook = orca.hooks?.on?.(HOOK, onLaunch);
    hookReady = hook !== undefined;
  } catch {
    hookReady = false;
  }

  /** → { state: 'ok' | 'off' | 'problem', reason, params, dev }. reason: portBusy | listen | noHook | bridge. */
  async function status() {
    const dev = isDevCopy(root);
    if (!(await enabled())) {
      return { state: 'off', reason: null, params: {}, dev };
    }
    const { error } = server.status();
    if (error) {
      return { state: 'problem', reason: error.code === 'busy' ? 'portBusy' : 'listen', params: { port }, dev };
    }
    if (!hookReady) {
      return { state: 'problem', reason: 'noHook', params: {}, dev };
    }
    if (bridgeError) {
      return { state: 'problem', reason: 'bridge', params: {}, dev };
    }
    return { state: 'ok', reason: null, params: {}, dev };
  }

  async function hasConnections() {
    try {
      const saved = await orca.storage.get(STORAGE_KEY);
      return Array.isArray(saved?.connections) && saved.connections.length > 0;
    } catch {
      return false;
    }
  }

  /** Notifies about a problem once per plugin version and reason; not for a dev copy, not before the first connection. */
  async function run() {
    try {
      const st = await status();
      if (st.state !== 'problem') {
        await orca.storage.delete(NOTIFIED_KEY);
        return st;
      }
      if (st.dev || !(await hasConnections())) {
        return st;
      }
      const marks = (await orca.storage.get(NOTIFIED_KEY)) ?? {};
      if (marks[st.reason] === version) {
        return st;
      }
      await orca.host.call('notifications.show', {
        title: notifier.text.t('mcp.notifyTitle'),
        body: notifier.text.t(`mcp.problem.${st.reason}`, st.params),
      });
      await orca.storage.set(NOTIFIED_KEY, { ...marks, [st.reason]: version });
      return st;
    } catch (e) {
      log(`mcp self-check: ${e?.message || e}`);
      return status();
    }
  }

  // One attempt to open the port; a taken port is retried with a pause (30 s, 45 s, then every 60 s) until it works.
  async function startServer() {
    if (stopped) {
      return;
    }
    const res = await server.start({ quiet: attempt > 0 });
    if (stopped) {
      return;
    }
    if (res.ok) {
      attempt = 0;
      // Only the worker that owns the legacy port can publish the chat bridge.
      bridgeStart = bridge.start().catch(async (e) => {
        bridgeError = true;
        log(`mcp: cannot start local transport (${e.code ?? 'private socket unavailable'})`);
        await bridge.close();
      });
      await bridgeStart;
    } else if (res.code === 'busy' && !stopped) {
      const pauses = options.retryMs ?? RETRY_MS;
      retryTimer = setTimeout(startServer, pauses[Math.min(attempt, pauses.length - 1)]);
      attempt++;
    }
    await run();
  }

  async function begin() {
    timer = null;
    // Not awaited: the first lookup waits for the read itself, and the server must not wait for storage.
    void keys.load();
    if (!(await enabled())) {
      await keys.clear();
    }
    // The launch hook and port keep existing terminal clients working.
    if (hookReady) {
      await startServer();
    } else {
      await run();
    }
  }

  handle(REQUESTS.mcpStatus, () => status());
  orca.commands?.register?.(REVOKE_COMMAND, async () => {
    const count = bridge.revoke() + (await keys.clear());
    return notifier.text.t('mcp.revoked', { count });
  });

  // Turning the setting off revokes every key at once (a key outlives its agent otherwise).
  settingSubscription = orca.settings?.onDidChange?.(async (change) => {
    if (change?.key !== undefined && change.key !== SETTING_KEY) {
      return;
    }
    cached = undefined;
    if (!(await enabled())) {
      bridge.revoke();
      await keys.clear();
    }
  });
  // The first connection is what makes a broken setup worth a notice, so a changed connection set re-runs the check.
  subscription = orca.storage.onDidChange?.((change) => {
    if (change?.key === STORAGE_KEY) {
      clearTimeout(changeTimer);
      changeTimer = setTimeout(run, CHANGE_DEBOUNCE_MS);
    }
  });
  const ready = options.startDelayMs > 0 ? null : begin();
  if (!ready) {
    timer = setTimeout(begin, options.startDelayMs);
  }

  return {
    ready,
    server,
    keys,
    tools,
    run,
    status,
    onLaunch,
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      clearTimeout(changeTimer);
      timer = retryTimer = changeTimer = null;
      subscription?.dispose?.();
      settingSubscription?.dispose?.();
      hook?.dispose?.();
      const closeBridge = Promise.resolve(bridgeStart).then(() => bridge.close());
      return Promise.all([server.close(), closeBridge, keys.flush()]).then(() => {});
    },
  };
}
