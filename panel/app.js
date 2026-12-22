// Orca Sentry panel: plain JS with no dependencies, shared by the sidebar and the tab. Entry point: theme, router, kit ctx,
// layout on slots, worker event subscriptions; screens are views/*.js, shared code is core/*.js (ADR 0011), layouts are
// layouts/*.js (ADR 0012, 0014). tools/build.mjs glues the modules into one <script type="module">: the order is MODULES
// in tools/build.mjs.
import { LOCALE, setPanelLocale, t } from './i18n.js';
import { initTheme } from './core/theme.js';
import { router } from './core/router.js';
import { connState } from './core/conn.js';
import { REQ, hasOrca, request } from './core/transport.js';
import { errCode } from './core/errors.js';
import { cardState, listState, notifyState, timeoutOf } from './core/queries.js';
import { toast } from './core/overlays.js';
import { checkWorker, wireEvents } from './shell.js';
import { SidebarLayout } from './layouts/sidebar.js';
import { TabLayout } from './layouts/tab.js';
import { connectDevtools, connectQueryDevtools } from '../kit/panel/devtools.js';
import { createLogger } from '../kit/panel/logger.js';
import { createQueryKit, retryByCode } from '../kit/panel/query.js';
import { createStore } from '../kit/panel/store.js';

// Worker error codes (ERROR_CODES) after which the request is worth retrying once (ADR 0014 item 5).
const RETRY_CODES = ['network_error', 'sentry_unavailable', 'timeout'];

let layout; // created below: the router calls it only after startup
router.mount(() => layout.show(router.current));

// The fullscreen tab is a custom editor (has document); the sidebar/tab branching lives only here and in layouts/tab.js.
const IN_TAB = hasOrca && !!window.orca.document;

document.documentElement.lang = LOCALE;
initTheme();

// ctx is the shared dependency object for kit components (ADR 0014 item 3).
// Window focus and panel show wake the list through kit (refetchOnFocus + staleTime); the page has no handlers of its own.
const log = createLogger();
const query = createQueryKit({
  request,
  on: hasOrca ? (name, fn) => window.orca.plugin?.on?.(name, fn) : undefined,
  retry: retryByCode({ codeOf: errCode, codes: RETRY_CODES, max: 1 }),
  timeoutOf,
  focus: { window, document },
  log,
});
// Stores hold UI state only (ui.refreshKeys per slot, card, list, conn, notify); worker data lives in the query-core cache.
const ui = createStore({ refreshKeys: {} }, { name: 'ui' });
const cardStore = createStore(cardState(), { name: 'card' });
const listStore = createStore(listState(), { name: 'list' });
const connStore = createStore(connState(), { name: 'conn' });
const notifyStore = createStore(notifyState(), { name: 'notify' });
for (const store of [ui, cardStore, listStore, connStore, notifyStore]) {
  log.attachStore(store);
  connectDevtools(store);
}
log.attachQuery(query);
connectQueryDevtools(query);
const ctx = Object.freeze({
  query,
  log,
  stores: { ui, card: cardStore, list: listStore, conn: connStore, notify: notifyStore },
  router,
  request,
  t,
  overlays: { toast },
});

layout = IN_TAB ? new TabLayout(ctx) : new SidebarLayout(ctx);
if (IN_TAB) {
  layout.start();
} else {
  router.render();
}
if (hasOrca) {
  // Connections and issues are also changed by the other panel (sidebar <-> tab); the worker sends events to all.
  wireEvents(ctx);
  // Before Orca's initial theme arrives, locale can still be the OS language. The first worker reply
  // also covers frames that received the theme before this script ran. There is no locale event.
  let reportedLocale;
  const syncLocale = () => {
    if (setPanelLocale(window.orca.locale)) {
      document.documentElement.lang = LOCALE;
      // The tab normally keeps its list mounted across route changes.
      layout.outlets.side?.clear();
      router.render();
    }
    if (reportedLocale !== LOCALE) {
      reportedLocale = LOCALE;
      request(REQ.notifyLocale, { locale: LOCALE }).catch(() => {});
    }
  };
  window.orca.on?.('theme', syncLocale);
  window.addEventListener('focus', syncLocale);
  document.addEventListener('visibilitychange', () => !document.hidden && syncLocale());
  checkWorker(ctx).then(syncLocale);
}
