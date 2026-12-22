import { t } from '../i18n.js';
import { Component } from '../../kit/panel/component.js';
import { clear, h, icon } from '../core/dom.js';
import { errCode, errText, isStaleError } from '../core/errors.js';
import {
  CONNECTIONS_OPTS,
  keys,
  listCursor,
  listItems,
  linkSets,
  listState,
  notifyState,
  splitSkipped,
} from '../core/queries.js';
import { settleConn } from '../core/conn.js';
import { route } from '../core/router.js';
import { viewConnections } from './connections.js';
import { IssueRow } from './issue-row.js';
import { MergeBar } from './merge-bar.js';
import { NotifyBar } from './notify-bar.js';
import { Notice, issuesMessage } from './notice.js';

const periodOptions = () => [
  ['1h', t('periods.h1')],
  ['24h', t('periods.h24')],
  ['7d', t('periods.d7')],
  ['14d', t('periods.d14')],
  ['30d', t('periods.d30')],
  ['90d', t('periods.d90')],
];

const sortOptions = () => [
  ['date', t('sorts.date')],
  ['new', t('sorts.new')],
  ['freq', t('sorts.freq')],
  ['user', t('sorts.user')],
];

const SEARCH_DEBOUNCE_MS = 300;

// The worker takes at most 100 ids for issues.list (MAX_GROUP_IDS).
const MAX_LINKED_IDS = 100;

// Window focus and panel show fire on every return — do not poke Sentry more often (ADR 0014 item 5: the list's staleTime).
const FOCUS_REFRESH_MS = 15000;

// The worker already caches the project and environment directories for 60 s (LOOKUP_TTL_MS).
const LOOKUPS_STALE_MS = 60000;

// Going into a card and "Back" must not lose the "More" pages and the position: the list lives in the cache longer than the query-core default.
const LIST_GC_MS = 60 * 60 * 1000;

// A selected value that is (not yet) in the directory stays as an option — the filter is not silently reset.
const withCurrent = (opts, value) => (value && !opts.some(([v]) => v === value) ? [...opts, [value, value]] : opts);

const projectOptions = (data, current) =>
  withCurrent(
    [['', t('issues.allProjects')], ...(Array.isArray(data) ? data : []).map((p) => [p.id, p.slug || p.name])],
    current,
  );

const environmentOptions = (data, current) =>
  withCurrent(
    [['', t('issues.allEnvironments')], ...(Array.isArray(data) ? data : []).map((e) => [e.name, e.name])],
    current,
  );

function fillSelect(el, options, error) {
  const value = el.value;
  clear(el).append(...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
  el.title = error ? t('issues.lookupFailed', { error: errText(error) }) : el.getAttribute('aria-label');
}

// A re-render is only needed when something visible changed: query-core also notifies about changes of service fields.
const resultChanged = (a, b) => !a || ['data', 'status', 'error', 'updatedAt'].some((f) => a[f] !== b[f]);

/** The header button refreshes and spins by the screen slot's keys; on destroy the keys are removed (the header knows no screens). */
export function publishRefresh(view, prefixes) {
  const ui = view.ctx.stores.ui;
  const put = (v) => ui.set((s) => ({ refreshKeys: { ...s.refreshKeys, [view.slotName]: v } }), 'screen/refresh');
  put(prefixes);
  view.track(() => put([]));
}

/** From the list into a card: the `card` store remembers the connection it is opened with (the route does not have it). */
export function openIssue(ctx, connectionId, id) {
  ctx.stores.card.set({ connectionId }, 'card/open');
  ctx.router.go(route('issue', { id, event: 'latest' }));
}

/**
 * Issues list (ADR 0014 item 13.3): the filter bar and rows (IssueRow); pages are observeInfinite under the key
 * keys.issues(connection, filters). A filter change is setKey: the previous list stays until the response, a stale response lands in
 * the cache of its own key. props: { connectionId }. Filters, selection and scroll live in the `list` store and survive going into a card.
 */
export class IssueList extends Component {
  constructor(ctx, props) {
    super(ctx, props);
    // Another connection is another org: the previous one's filters, selection, scroll and "N new" counter are not carried over.
    if (ctx.stores.list.get().connectionId !== props.connectionId) {
      ctx.stores.list.set({ ...listState(), connectionId: props.connectionId }, 'list/reset');
      ctx.stores.notify.set(notifyState(), 'notify/reset');
    }
  }

  render() {
    const f = this.ctx.stores.list.get().filters;
    const search = h('input', {
      type: 'search',
      value: f.query,
      placeholder: 'is:unresolved level:error …',
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': t('issues.search'),
      title: t('issues.searchHint'),
    });
    const apply = () => {
      clearTimeout(this.searchTimer);
      const q = search.value.trim();
      if (q !== this.ctx.stores.list.get().filters.query) {
        this.setFilter('query', q);
      }
    };
    search.addEventListener('input', () => {
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(apply, SEARCH_DEBOUNCE_MS);
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        apply();
      }
    });
    this.selects = {};
    // The system select arrow eats the right padding (the right padding is larger than the left) — our own arrow on top, appearance: none.
    const select = (key, options, label) => {
      const el = h(
        'select',
        {
          id: `f-${key}`,
          class: 'filter',
          title: label,
          'aria-label': label,
          onChange: () => this.setFilter(key, el.value),
        },
        options.map(([v, l]) => h('option', { value: v, selected: v === f[key] }, l)),
      );
      this.selects[key] = el;
      return h('span', { class: 'filter-wrap' }, el, icon('chevron', 12));
    };
    this.moreBtn = h(
      'button',
      { class: 'btn sm', type: 'button', onClick: () => this.loadMore() },
      t('issues.loadMore'),
    );
    this.more = h('div', { class: 'more-row' }, this.moreBtn);
    // "N skipped · Show": locally hidden issues (ORC-53); a click shows them dimmed, a second one hides them again.
    this.skipBtn = h('button', {
      class: 'skip-toggle',
      type: 'button',
      onClick: () => this.ctx.stores.list.set((s) => ({ showSkipped: !s.showSkipped }), 'list/showSkipped'),
    });
    this.skipBar = h('div', { class: 'skip-bar', hidden: true }, this.skipBtn);
    // A failed background refresh with rows on screen (ORC-58): the click re-reads the list; draw hides it after a success.
    this.staleBar = h(
      'div',
      { class: 'stale-bar', role: 'status', hidden: true },
      h('span', {}, t('issues.stale')),
      h(
        'button',
        { class: 'btn sm', type: 'button', onClick: () => this.issues.refetch() },
        icon('refresh', 12),
        t('common.refresh'),
      ),
    );
    // "Linked" (ORC-48): only issues linked to the current workspace; the search text is not used while it is on.
    this.linkedChip = h(
      'button',
      {
        class: 'filter-chip',
        type: 'button',
        title: t('links.filterHint'),
        onClick: () => this.ctx.stores.list.set((s) => ({ linkedOnly: !s.linkedOnly }), 'list/linkedOnly'),
      },
      icon('link', 11),
      t('links.filter'),
    );
    this.search = search;
    return h(
      'div',
      { class: 'view issues-view' },
      h(
        'div',
        { class: 'toolbar' },
        h('label', { class: 'search' }, icon('search', 13), search),
        h(
          'div',
          { class: 'filters' },
          select('project', projectOptions([], f.project), t('issues.project')),
          select('environment', environmentOptions([], f.environment), t('issues.environment')),
          select('statsPeriod', periodOptions(), t('issues.period')),
          select('sort', sortOptions(), t('issues.sort')),
          this.linkedChip,
        ),
        h('div', { class: 'slot-root notify-slot' }),
        h('div', { class: 'slot-root merge-slot' }),
      ),
      this.skipBar,
      this.staleBar,
      h('div', { class: 'issue-list' }),
    );
  }

  mounted() {
    const { connectionId } = this.props;
    const list = this.ctx.stores.list;
    this.listEl = this.$('.issue-list');
    this.rows = new Map(); // id → { wrap, item, row }: a row is recreated only when its issue is replaced in the cache
    this.shown = null;
    this.loadingMore = false;
    this.moreGen = 0;
    this.toasted = null;
    this.moreError = null;
    this.pendingScroll = list.get().scroll;
    this.track(() => clearTimeout(this.searchTimer));
    this.track(() => list.set({ scroll: this.slot.scrollTop }, 'list/scroll'));
    publishRefresh(this, [keys.issuesOf(connectionId)]);
    // Query listeners are not called synchronously: the initial state is handle.result (draw* below).
    // Links first: in the "Linked" mode the list key depends on them. A failure leaves the list without badges, as for skips.
    this.links = this.query({ key: keys.links(connectionId), staleTime: FOCUS_REFRESH_MS, refetchOnFocus: true }, () =>
      this.onLinks(),
    );
    this.listKey = this.currentKey();
    this.issues = this.infinite(
      {
        key: this.listKey,
        cursorField: 'cursor',
        next: listCursor,
        refetchOnFocus: true,
        staleTime: FOCUS_REFRESH_MS,
        gcTime: LIST_GC_MS,
        keepPrevious: true,
      },
      () => this.onIssues(),
    );
    this.clearedAt = this.issues.result.updatedAt;
    this.projects = this.query({ key: keys.projects(connectionId), staleTime: LOOKUPS_STALE_MS }, () =>
      this.drawLookups(),
    );
    this.environments = this.query({ key: keys.environments(connectionId), staleTime: LOOKUPS_STALE_MS }, () =>
      this.drawLookups(),
    );
    // A skips failure is not shown: the list then simply has nothing hidden (the next focus refresh retries).
    this.skips = this.query({ key: keys.skips(connectionId), staleTime: FOCUS_REFRESH_MS, refetchOnFocus: true }, () =>
      this.onSkips(),
    );
    this.watch(
      list,
      (s) => s.filters,
      (filters) => this.onFilters(filters),
    );
    this.watch(
      list,
      (s) => s.showSkipped,
      () => this.draw(),
    );
    this.watch(
      list,
      (s) => s.linkedOnly,
      () => this.onLinkedMode(),
    );
    this.syncChip();
    this.child(NotifyBar, { connectionId }, this.$('.notify-slot'));
    this.child(MergeBar, { connectionId }, this.$('.merge-slot'));
    this.draw();
    this.drawLookups();
  }

  setFilter(key, value) {
    this.ctx.stores.list.set(
      (s) => (s.filters[key] === value ? {} : { filters: { ...s.filters, [key]: value } }),
      'list/filters',
    );
  }

  onFilters() {
    this.syncKey();
  }

  /** List key for the current filters; in the "Linked" mode (with links to this workspace) — for exactly those issues. */
  currentKey() {
    const { filters, linkedOnly } = this.ctx.stores.list.get();
    const here = linkSets(this.links.result.data).here.slice(0, MAX_LINKED_IDS);
    return linkedOnly && here.length
      ? keys.issues(this.props.connectionId, filters, here)
      : keys.issues(this.props.connectionId, filters);
  }

  syncKey() {
    const key = this.currentKey();
    if (JSON.stringify(key) === JSON.stringify(this.listKey)) {
      return;
    }
    this.listKey = key;
    // "More" from the previous key is not appended: its response will land in the cache of the previous key.
    this.moreGen++;
    this.loadingMore = false;
    this.drawMore();
    this.issues.setKey(key);
  }

  onLinks() {
    if (this.links.result.data !== this.shownLinks) {
      this.syncKey();
      this.draw();
    }
  }

  onLinkedMode() {
    this.syncChip();
    this.syncKey();
    this.draw();
  }

  syncChip() {
    const on = this.ctx.stores.list.get().linkedOnly;
    this.linkedChip.setAttribute('aria-pressed', String(on));
    this.search.disabled = on;
  }

  onIssues() {
    if (resultChanged(this.shown, this.issues.result)) {
      this.draw();
    }
  }

  onSkips() {
    if (this.skips.result.data !== this.shownSkips) {
      this.draw();
    }
  }

  drawSkipBar(count) {
    const showing = this.ctx.stores.list.get().showSkipped;
    this.skipBar.hidden = count === 0;
    this.skipBtn.replaceChildren(t(showing ? 'issues.skippedHide' : 'issues.skippedShow', { count }));
  }

  draw() {
    const r = this.issues.result;
    this.shown = r;
    this.shownSkips = this.skips.result.data;
    this.shownLinks = this.links.result.data;
    const sets = linkSets(this.shownLinks);
    const linkedOnly = this.ctx.stores.list.get().linkedOnly;
    // "Linked" mode: until the links are known, or with none for this workspace, the list is not asked at all (an empty `ids` would be "everything").
    if (linkedOnly && (this.shownLinks === undefined || sets.here.length === 0)) {
      this.staleBar.hidden = true;
      this.drawSkipBar(0);
      this.dropRows();
      clear(this.listEl);
      if (this.shownLinks !== undefined) {
        this.listEl.append(issuesMessage('link', t('links.emptyLinked'), t('links.emptyLinkedHint')));
      } else {
        this.listEl.append(
          ...(this.links.result.error ? [this.linksFailedView(this.links.result.error)] : this.skeleton()),
        );
      }
      return;
    }
    if (r.data === undefined) {
      this.staleBar.hidden = true;
      this.drawSkipBar(0);
      this.dropRows();
      clear(this.listEl);
      this.listEl.append(...(r.error ? [this.failedView(r.error)] : this.skeleton()));
      return;
    }
    // The previous key's rows stay on screen while the "Linked" list loads (keepPrevious): only the linked ones are kept.
    const here = new Set(sets.here);
    const items = listItems(r.data).filter((it) => !linkedOnly || here.has(it.id));
    // A background refetch that timed out or lost the network (ORC-58): rows stay, a quiet "may be stale" bar instead of a toast.
    // A "More" error is told apart by loadingMore (the listener fires before fetchNext settles) and stays a toast.
    if (r.error && this.loadingMore) {
      this.moreError = r.error;
    }
    const stale = !!r.error && items.length > 0 && isStaleError(r.error) && r.error !== this.moreError;
    this.staleBar.hidden = !stale;
    if (r.error && !stale) {
      // A refetch or "More" error with data present: the list stays, a toast on top (one per error).
      if (r.error !== this.toasted) {
        this.toasted = r.error;
        this.ctx.overlays.toast(errText(r.error), 'error');
      }
    } else if (r.status === 'success' && r.updatedAt > this.clearedAt) {
      // A fresh list load — "N new" are accounted for (the poller counts from the previous check).
      this.clearedAt = r.updatedAt;
      this.ctx.stores.notify.set({ unseen: 0 }, 'notify/seen');
    }
    // Locally skipped issues (ORC-53) are hidden; "N skipped" counts those of the loaded list only, so it matches the rows hidden here.
    const { shown, skipped } = splitSkipped(items, this.skips.result.data);
    this.drawSkipBar(skipped.length);
    const rows = this.ctx.stores.list.get().showSkipped ? items : shown;
    // All loaded rows skipped but more pages exist: no "empty" message, the bar and "More" stay (the rest may be visible).
    if (rows.length === 0 && !this.issues.hasNext) {
      this.dropRows();
      clear(this.listEl).append(issuesMessage('check', t('issues.empty'), t('issues.emptyHint')));
      return;
    }
    this.syncRows(rows, new Set(skipped.map((it) => it.id)), new Set(sets.any));
    this.drawMore();
    if (this.pendingScroll != null) {
      this.slot.scrollTop = this.pendingScroll;
      this.pendingScroll = null;
    }
  }

  skeleton() {
    return Array.from({ length: 6 }, () => h('div', { class: 'issue-skel', 'aria-hidden': 'true' }));
  }

  failedView(e) {
    const denied = e?.status === 403 || errCode(e) === 'sentry_forbidden';
    return issuesMessage(
      'alert',
      t('issues.loadFailed'),
      errText(e),
      denied && h('p', { class: 'hint' }, t('issues.scopesHint')),
      h('button', { class: 'btn', onClick: () => this.issues.refetch() }, icon('refresh'), t('common.retry')),
    );
  }

  linksFailedView(e) {
    return issuesMessage(
      'alert',
      t('links.loadFailed'),
      errText(e),
      h('button', { class: 'btn', onClick: () => this.links.refetch() }, icon('refresh'), t('common.retry')),
    );
  }

  dropRows() {
    for (const { row } of this.rows.values()) {
      row.destroy();
    }
    this.rows.clear();
  }

  /** Rows in data order; the same issue (identity from the cache) — the same node, a changed one — a new row in place of the old. */
  syncRows(items, skippedIds, linkedIds) {
    const next = new Map();
    for (const it of items) {
      const e = this.rows.get(it.id) ?? { wrap: h('div', { class: 'slot-root' }) };
      e.wrap.classList.toggle('skipped', skippedIds.has(it.id));
      e.wrap.classList.toggle('linked', linkedIds.has(it.id));
      if (e.item !== it) {
        e.row?.destroy();
        e.item = it;
        e.row = this.child(IssueRow, { item: it, onPick: (id) => this.pick(id) }, e.wrap);
      }
      next.set(it.id, e);
    }
    for (const [id, e] of this.rows) {
      if (!next.has(id)) {
        e.row.destroy();
        e.wrap.remove();
      }
    }
    this.rows = next;
    const want = [...[...next.values()].map((e) => e.wrap), ...(this.issues.hasNext ? [this.more] : [])];
    const have = [...this.listEl.childNodes];
    // Reordering nodes drops focus inside rows — only when the set or the order really changed.
    if (want.length !== have.length || want.some((n, i) => n !== have[i])) {
      this.listEl.replaceChildren(...want);
    }
  }

  drawMore() {
    this.moreBtn.disabled = this.loadingMore;
    this.moreBtn.replaceChildren(t(this.loadingMore ? 'issues.loadingMore' : 'issues.loadMore'));
  }

  async loadMore() {
    if (this.loadingMore || !this.issues.hasNext) {
      return;
    }
    const gen = this.moreGen;
    this.loadingMore = true;
    this.drawMore();
    try {
      // The page error is shown by draw (a toast when data is present): fetchNext does not throw it.
      await this.issues.fetchNext();
    } finally {
      if (gen === this.moreGen && !this.destroyed) {
        this.loadingMore = false;
        this.drawMore();
        // The query listener is batched and may run after this point: mark the page error as ours and redraw, so it
        // is a toast whenever draw ran, not the "stale" bar of a refresh.
        const { error } = this.issues.result;
        if (error && error !== this.moreError) {
          this.moreError = error;
          this.draw();
        }
      }
    }
  }

  drawLookups() {
    const { filters } = this.ctx.stores.list.get();
    const failed = [this.projects, this.environments].find((q) => q.result.error)?.result.error;
    fillSelect(this.selects.project, projectOptions(this.projects.result.data, filters.project), failed);
    fillSelect(
      this.selects.environment,
      environmentOptions(this.environments.result.data, filters.environment),
      failed,
    );
  }

  pick(id) {
    this.ctx.stores.list.set({ selectedId: id, scroll: this.slot.scrollTop }, 'list/select');
    openIssue(this.ctx, this.props.connectionId, id);
  }
}

/**
 * The issues route screen (SCREENS.issues): checks the connection and returns the list description { Cls, props } — the layout
 * mounts it in main (shell.js showMain). data — connections.list, if the layout has already read it.
 */
export async function viewIssues(ctx, data) {
  try {
    data ??= await ctx.query.fetch(keys.connections(), CONNECTIONS_OPTS);
  } catch (e) {
    return {
      Cls: Notice,
      props: { title: t('connections.loadFailed'), text: errText(e), retry: () => ctx.router.render() },
    };
  }
  const conn = settleConn(ctx, data);
  if (!conn) {
    ctx.router.replace('connections');
    return viewConnections(ctx, data);
  }
  return { Cls: IssueList, props: { connectionId: conn.id } };
}
