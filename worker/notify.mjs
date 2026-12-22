// Background polling for new issues of the active connection: Orca notifications, status bar, notify.check (ADR 0009).
import { createI18n, pickLocale } from '../panel/i18n.js';
import { readCatalogs } from './catalogs.mjs';
import { SentryError } from './errors.mjs';
import { DEFAULT_QUERY, LIST_REQUEST_TIMEOUT_MS, MAX_GROUP_IDS, toIssue } from './issues.mjs';
import { diffNew, diffRegressed, FIRST_DELAY_MS, MAX_NOTIFY, POLL_MS } from './poller.mjs';
import { EVENTS, REQUESTS } from './protocol.mjs';
import { orgPath, request } from './sentry-api.mjs';

export const STORAGE_PREFIX = 'notify.v1:';
export const REGRESSION_PREFIX = 'regressions.v1:';
const regressionKey = (id) => `${REGRESSION_PREFIX}${id}`;
export const LOCALE_KEY = 'notify.locale';
export const SETTING_KEY = 'notifyNewIssues';
export const STATUS_ID = 'sentry';
export const LIST_LIMIT = 25;
// Orca may lose status bar items on a window reload, so we resend them periodically.
const STATUS_REFRESH_MS = 60_000;
const CONSENT_RETRY_MS = 10_000;
const MAX_PAUSE_MS = 3_600_000;
const TOOLTIP_MAX = 256;
const TITLE_MAX = 160;

// Sentry text and the connection name go into the notification and tooltip only as a flat string of bounded length.
const clean = (s, max) => {
  const text = String(s ?? '')
    .replace(/[\p{Cc}\p{Cf}\u00a0\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// Cuts at the last space; a single long word with no usable space is cut hard.
const cutAtWord = (text, max) => {
  if (text.length <= max) {
    return text;
  }
  const part = text.slice(0, max - 1);
  const space = part.lastIndexOf(' ');
  return `${(space > max / 2 ? part.slice(0, space) : part).trimEnd()}…`;
};

export function createNotifier(orca, connections, options = {}) {
  const env = Number(process.env.ORCA_SENTRY_POLL_MS);
  const override = Number.isFinite(env) && env > 0 ? env : null;
  const pollMs = options.pollMs ?? override ?? POLL_MS;
  const firstDelayMs = options.firstDelayMs ?? override ?? FIRST_DELAY_MS;
  const now = options.now ?? Date.now;

  let catalogs = null;
  let i18n = null;
  let locale = 'en';
  let panelLocaleReceived = false;
  let busy = false;
  let stopped = true;
  let firstTimer = null;
  let pollTimer = null;
  let statusTimer = null;
  let retryTimer = null;
  // State for the status bar; `unseen` accumulates until the list is shown (issues.list without cursor).
  // `regressed` — how many linked issues of the connection are regressed now (ORC-48).
  const last = { connId: null, connName: '', checkedAt: 0, error: null, pausedUntil: 0, unseen: 0, regressed: 0 };
  const links = options.links ?? null;

  function setLocale(value) {
    locale = pickLocale(value);
    catalogs ??= readCatalogs();
    i18n = createI18n(locale, catalogs);
  }
  const tr = () => {
    if (!i18n) {
      setLocale(locale);
    }
    return i18n;
  };

  const errorText = (e) => {
    const { t, exists } = tr();
    const code = e?.errorCode;
    if (code && exists(`error.${code}`)) {
      return t(`error.${code}`);
    }
    return clean(String(e?.message ?? e).replace(/^\[\w+\]\s*/, ''), 120);
  };
  // Keep just the code for a known error so the status bar can translate it again after a language change.
  const statusError = (e) =>
    e?.errorCode && tr().exists(`error.${e.errorCode}`) ? { errorCode: e.errorCode } : errorText(e);

  function statusParams() {
    const { t, fmtDate } = tr();
    const name = clean(last.connName, 60);
    let tooltip = t('notify.tooltipIdle');
    if (last.pausedUntil > now()) {
      tooltip = t('notify.tooltipPaused', { connection: name, time: fmtDate(last.pausedUntil) });
    } else if (last.error) {
      tooltip = t('notify.tooltipError', {
        connection: name,
        time: fmtDate(last.checkedAt),
        error: errorText(last.error),
      });
    } else if (last.checkedAt) {
      tooltip = t('notify.tooltipChecked', { connection: name, time: fmtDate(last.checkedAt) });
    }
    let text = last.unseen > 0 ? t('notify.statusNew', { count: last.unseen }) : t('notify.status');
    if (last.regressed > 0) {
      text = `${text} · ${t('notify.statusRegressed', { count: last.regressed })}`;
      tooltip = `${tooltip} · ${t('notify.tooltipRegressed', { count: last.regressed })}`;
    }
    let tone = last.unseen > 0 ? 'accent' : 'neutral';
    if (last.regressed > 0) {
      tone = 'warning';
    }
    return { id: STATUS_ID, text, tooltip: clean(tooltip, TOOLTIP_MAX), tone, visible: true };
  }

  async function updateStatus() {
    if (stopped) {
      return;
    }
    try {
      await orca.host.call('statusBar.update', statusParams());
    } catch (e) {
      orca.log(`statusBar.update: ${e?.message || e}`);
      // Orca restarts the plugin after consent/enabling, so retry once a bit later.
      if (/consent|not enabled/i.test(String(e?.message)) && !stopped) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(updateStatus, CONSENT_RETRY_MS);
      }
    }
  }

  const storageKey = (id) => `${STORAGE_PREFIX}${id}`;

  async function loadKnown(id) {
    const value = await orca.storage.get(storageKey(id));
    return value && typeof value.knownIds === 'object' && value.knownIds && !Array.isArray(value.knownIds)
      ? value.knownIds
      : null;
  }

  async function notifyEnabled() {
    try {
      return (await orca.settings.get(SETTING_KEY)) !== 'off';
    } catch {
      return true;
    }
  }

  async function show(issue, kind = 'new') {
    const { t } = tr();
    const title = t(kind === 'regressed' ? 'notify.regressed.title' : 'notify.title');
    // Orca prefixes the title with the plugin id itself. The only line breaks are ours, joined after each part went through clean;
    // the title goes last because it may be long.
    const head = [clean(issue.project.slug, 40), clean(issue.shortId, 40), clean(issue.level, 20)]
      .filter(Boolean)
      .join(' · ');
    const body = [head, cutAtWord(clean(issue.title, 4 * TITLE_MAX), TITLE_MAX)].filter(Boolean).join('\n');
    try {
      await orca.host.call('notifications.show', { title, body });
    } catch (e) {
      orca.log(`notifications.show: ${e?.message || e}`);
    }
  }

  function pauseOn429(e) {
    if (e?.status === 429) {
      // Sentry sends the window reset; with no header we skip one regular interval.
      const until = e.resetAt > now() ? e.resetAt : now() + pollMs;
      last.pausedUntil = Math.min(until, now() + MAX_PAUSE_MS);
    }
  }

  /**
   * Linked issues that regressed (ORC-48): one more read of the same issues endpoint for the linked ids only (the new-issues
   * list holds the newest 25 by first seen, so an old regressed issue is not in it). Failures are logged, they do not fail the cycle.
   */
  async function checkRegressions(conn) {
    if (!links) {
      return;
    }
    try {
      const ids = (await links.issueIds(conn.id)).slice(0, MAX_GROUP_IDS);
      const stored = await orca.storage.get(regressionKey(conn.id));
      if (!ids.length) {
        last.regressed = 0;
        if (stored) {
          await orca.storage.delete(regressionKey(conn.id));
        }
        return;
      }
      const res = await request(conn, orgPath(conn.org, 'issues/'), {
        query: { query: '', group: ids, limit: MAX_GROUP_IDS, collapse: 'stats' },
      });
      const items = Array.isArray(res.data) ? res.data.map((it) => toIssue(it, conn)) : [];
      const { fresh, current, known } = diffRegressed(stored?.known, ids, items);
      // Write first: if storage failed, better to skip the notification than to send it every cycle.
      await orca.storage.set(regressionKey(conn.id), { known });
      last.regressed = current.length;
      if (fresh.length && (await notifyEnabled())) {
        for (const issue of fresh.slice(0, MAX_NOTIFY)) {
          await show(issue, 'regressed');
        }
      }
    } catch (e) {
      // A 429 here pauses the next cycles just like in the main request; other errors are only logged.
      pauseOn429(e);
      orca.log(`regressions: ${e?.message || e}`);
    }
  }

  /** One cycle; errors are written to the status bar state and rethrown (the scheduler swallows them). */
  async function runCycle() {
    let conn;
    try {
      conn = await connections.resolveConnection({});
    } catch (e) {
      if (e?.errorCode === 'no_active_connection') {
        Object.assign(last, {
          connId: null,
          connName: '',
          checkedAt: 0,
          error: null,
          pausedUntil: 0,
          unseen: 0,
          regressed: 0,
        });
        throw e;
      }
      last.error = statusError(e);
      last.checkedAt = now();
      throw e;
    }
    if (last.connId !== conn.id) {
      Object.assign(last, { connId: conn.id, unseen: 0, pausedUntil: 0, error: null, regressed: 0 });
    }
    last.connName = conn.name;
    try {
      const res = await request(conn, orgPath(conn.org, 'issues/'), {
        query: { query: DEFAULT_QUERY, sort: 'new', limit: LIST_LIMIT, collapse: 'stats' },
        timeoutMs: LIST_REQUEST_TIMEOUT_MS,
      });
      const items = Array.isArray(res.data) ? res.data.map((it) => toIssue(it, conn)) : [];
      const t = now();
      const { fresh, known } = diffNew(await loadKnown(conn.id), items, t);
      // Write first: if storage failed, better to skip the notification than to send it every cycle.
      await orca.storage.set(storageKey(conn.id), { knownIds: known, checkedAt: t });
      last.checkedAt = t;
      last.error = null;
      last.pausedUntil = 0;
      last.unseen += fresh.length;
      if (fresh.length && (await notifyEnabled())) {
        for (const issue of fresh.slice(0, MAX_NOTIFY)) {
          await show(issue);
        }
      }
      if (fresh.length) {
        try {
          orca.panels.post(EVENTS.issuesChanged, { fresh: fresh.length, checkedAt: t });
        } catch (e) {
          orca.log(`panels.post ${EVENTS.issuesChanged}: ${e?.message || e}`);
        }
      }
      await checkRegressions(conn);
      return { fresh: fresh.length, checkedAt: t };
    } catch (e) {
      last.checkedAt = now();
      last.error = statusError(e);
      pauseOn429(e);
      throw e;
    }
  }

  /** Out-of-schedule cycle (checkNow / notify.check); if a cycle is busy or paused by 429, the last state / error. */
  async function check() {
    if (busy) {
      return { fresh: 0, checkedAt: last.checkedAt };
    }
    if (last.pausedUntil > now()) {
      throw new SentryError('Sentry rate limit — the next check is postponed', { errorCode: 'sentry_rate_limited' });
    }
    busy = true;
    try {
      return await runCycle();
    } finally {
      busy = false;
      updateStatus();
    }
  }

  async function tick() {
    if (busy || last.pausedUntil > now()) {
      return;
    }
    try {
      await check();
    } catch (e) {
      if (e?.errorCode !== 'no_active_connection') {
        orca.log(`poll: ${e?.message || e}`);
      }
    }
  }

  async function loadSavedLocale() {
    try {
      const saved = await orca.storage.get(LOCALE_KEY);
      if (!stopped && !panelLocaleReceived && typeof saved === 'string' && pickLocale(saved) !== locale) {
        setLocale(saved);
        updateStatus();
      }
    } catch (e) {
      orca.log(`notify.locale: ${e?.message || e}`);
    }
  }

  function start() {
    stopped = false;
    updateStatus();
    clearInterval(statusTimer);
    statusTimer = setInterval(updateStatus, STATUS_REFRESH_MS);
    clearTimeout(firstTimer);
    firstTimer = setTimeout(() => {
      tick();
      clearInterval(pollTimer);
      pollTimer = setInterval(tick, pollMs);
    }, firstDelayMs);
    loadSavedLocale();
  }

  function stop() {
    stopped = true;
    clearTimeout(firstTimer);
    clearTimeout(retryTimer);
    clearInterval(pollTimer);
    clearInterval(statusTimer);
    firstTimer = retryTimer = pollTimer = statusTimer = null;
  }

  /** The list was shown to the user, so the "N new" counter is reset. */
  function seen() {
    if (last.unseen) {
      last.unseen = 0;
      updateStatus();
    }
  }

  async function setPanelLocale({ locale: value } = {}) {
    const next = pickLocale(value);
    if (next !== locale || !panelLocaleReceived) {
      panelLocaleReceived = true;
      setLocale(next);
      try {
        await orca.storage.set(LOCALE_KEY, next);
      } catch (e) {
        orca.log(`notify.locale: ${e?.message || e}`);
      }
      updateStatus();
    }
    return { locale: next };
  }

  /** handle for issues.*: the first list page (without cursor) counts as a "show" and resets the counter. */
  const seenOnList = (handle) => (name, fn) =>
    handle(
      name,
      name === REQUESTS.issuesList
        ? (input, ctx) => {
            if (!input?.cursor) {
              seen();
            }
            return fn(input, ctx);
          }
        : fn,
    );

  // text is a translator in the panel's language for other worker commands (the openTab result, ORC-6).
  const text = { t: (key, params) => tr().t(key, params), errorText };
  return { start, stop, check, seen, seenOnList, setLocale: setPanelLocale, updateStatus, state: last, text };
}

/** Registers notify.check / notify.locale and the checkNow command; returns the notifier (start/stop are in main.mjs). */
export function registerNotify(orca, handle, notifier) {
  handle(REQUESTS.notifyCheck, () => notifier.check());
  handle(REQUESTS.notifyLocale, (input) => notifier.setLocale(input ?? {}));
  orca.commands.register('checkNow', () => notifier.check());
  return notifier;
}
