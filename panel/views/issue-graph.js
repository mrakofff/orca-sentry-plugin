import { t, fmtDate } from '../i18n.js';
import { Component } from '../../kit/panel/component.js';
import { append, clear, h, icon } from '../core/dom.js';
import { fmtCount } from '../core/format.js';
import { keys } from '../core/queries.js';
import { errText } from '../core/errors.js';
import { section } from './issue-sections.js';

const GRAPH_SVG_NS = 'http://www.w3.org/2000/svg';
// Bucket width and scale height in viewBox units: the SVG stretches by width (preserveAspectRatio none), it has no text.
const BAR_W = 10;
const BAR_GAP = 2;
const SCALE_H = 100;
const MIN_BAR_H = 2;
const GRAPH_PERIODS = [
  ['1h', 'periods.h1'],
  ['24h', 'periods.h24'],
  ['7d', 'periods.d7'],
  ['14d', 'periods.d14'],
  ['30d', 'periods.d30'],
  ['90d', 'periods.d90'],
];
const GRAPH_METRICS = [
  ['events', 'card.events'],
  ['users', 'card.users'],
];
const GRAPH_UNIT_SECONDS = { m: 60, h: 3600, d: 86400 };
const AXIS_TIME = { timeStyle: 'short' };

/** Sentry interval (`5m`, `6h`, `1d`) → seconds; unrecognized → 0. */
export function intervalSeconds(interval) {
  const m = /^(\d+)([mhd])$/.exec(String(interval));
  return m ? Number(m[1]) * GRAPH_UNIT_SECONDS[m[2]] : 0;
}

/** Scale top: the series maximum rounded up to 1/2/5 × 10^n (1…10 for an empty series). */
export function niceMax(max) {
  const v = Math.max(1, Number(max) || 0);
  const pow = 10 ** Math.floor(Math.log10(v));
  const step = [1, 2, 5, 10].find((s) => v <= s * pow);
  return step * pow;
}

/** Series [[ts, n]…] → bars { i, ts, value, x, y, w, h } in the viewBox `${points × BAR_W} × SCALE_H`; top — the scale top. */
export function barsOf(points) {
  const top = niceMax(Math.max(0, ...points.map((p) => p[1])));
  const bars = points.map(([ts, value], i) => {
    const bh = value > 0 ? Math.max(MIN_BAR_H, (value / top) * SCALE_H) : 0;
    return { i, ts, value, x: i * BAR_W + BAR_GAP / 2, y: SCALE_H - bh, w: BAR_W - BAR_GAP, h: bh };
  });
  return { top, bars };
}

/** Index of the bucket under the cursor: x — offset from the graph's left edge, width — its width; outside the graph → -1. */
export function bucketAt(x, width, count) {
  if (!(width > 0) || count <= 0 || x < 0 || x > width) {
    return -1;
  }
  return Math.min(count - 1, Math.floor((x / width) * count));
}

// Sentry buckets are aligned to UTC midnight: dates from 6 h up are shown in UTC, otherwise west of UTC the date shifts by a day.
const UTC = { timeZone: 'UTC' };
const DAY = { dateStyle: 'medium', ...UTC };
const DAY_SHORT = { day: 'numeric', month: 'short', ...UTC };

/** Bucket label: an interval of a day or more — date only, otherwise date and time; Sentry seconds → ms. */
export function fmtBucket(ts, interval) {
  const ms = ts * 1000;
  return fmtDate(ms, intervalSeconds(interval) < GRAPH_UNIT_SECONDS.d ? undefined : DAY);
}

// Axis label: up to 6 h — time, beyond that — day and month (large buckets cannot be told apart by hour).
function fmtAxis(ts, interval) {
  const fmt = intervalSeconds(interval) < 6 * GRAPH_UNIT_SECONDS.h ? AXIS_TIME : DAY_SHORT;
  return fmtDate(ts * 1000, fmt);
}

const graphSvg = (tag, attrs) => {
  const el = document.createElementNS(GRAPH_SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  return el;
};

const graphCount = (metric, n) =>
  t(metric === 'users' ? 'card.graphUsersCount' : 'card.graphEventsCount', { count: n });

function plotView(data, metric) {
  const points = data[metric];
  const { top, bars } = barsOf(points);
  const svg = graphSvg('svg', {
    class: 'graph-svg',
    viewBox: `0 0 ${points.length * BAR_W} ${SCALE_H}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });
  for (const y of [0, SCALE_H / 2]) {
    svg.append(graphSvg('line', { class: 'graph-grid', x1: 0, x2: points.length * BAR_W, y1: y, y2: y }));
  }
  const rects = bars.map((b) =>
    graphSvg('rect', { class: 'graph-bar', x: b.x, y: b.y, width: b.w, height: b.h, rx: 1 }),
  );
  svg.append(
    graphSvg('line', { class: 'graph-base', x1: 0, x2: points.length * BAR_W, y1: SCALE_H, y2: SCALE_H }),
    ...rects,
  );

  const tip = h('div', { class: 'graph-tip', 'aria-live': 'polite', hidden: true });
  // A label without a number: the users total may be unknown (events/ did not answer) — "0" would be a lie.
  const known = Number.isFinite(graphTotal(data, metric));
  const wrap = h('div', {
    class: 'graph-plot',
    tabindex: '0',
    role: 'group',
    'aria-label': known ? `${t('card.graph')}: ${graphCount(metric, graphTotal(data, metric))}` : t('card.graph'),
  });
  let hot = -1;
  const show = (i) => {
    rects[hot]?.classList.remove('hot');
    hot = i;
    tip.hidden = i < 0;
    if (i < 0) {
      return;
    }
    rects[i].classList.add('hot');
    tip.replaceChildren(
      h('b', null, graphCount(metric, bars[i].value)),
      h('span', null, fmtBucket(bars[i].ts, data.interval)),
    );
    // Clamp to 15–85%: the tooltip does not run past the card edge at the first and last bars.
    tip.style.left = `${Math.min(85, Math.max(15, ((i + 0.5) / bars.length) * 100))}%`;
  };
  wrap.addEventListener('pointermove', (e) => {
    const r = wrap.getBoundingClientRect();
    show(bucketAt(e.clientX - r.left, r.width, bars.length));
  });
  wrap.addEventListener('pointerleave', () => show(-1));
  wrap.addEventListener('blur', () => show(-1));
  wrap.addEventListener('keydown', (e) => {
    const last = bars.length - 1;
    const next = {
      ArrowLeft: hot < 0 ? last : hot - 1,
      ArrowRight: hot < 0 ? 0 : hot + 1,
      Home: 0,
      End: last,
    }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      show(Math.min(last, Math.max(0, next)));
    }
  });
  wrap.append(svg, h('span', { class: 'graph-ymax dim' }, fmtCount(top)), tip);

  const mid = points[Math.floor(points.length / 2)][0];
  const axis = h(
    'div',
    { class: 'graph-axis dim', 'aria-hidden': 'true' },
    h('span', null, fmtAxis(points[0][0], data.interval)),
    points.length > 2 && h('span', null, fmtAxis(mid, data.interval)),
    h('span', null, fmtAxis(points.at(-1)[0], data.interval)),
  );
  return [wrap, axis];
}

function graphTotal(data, metric) {
  const v = data.totals?.[metric];
  return Number.isFinite(v) ? v : null;
}

function chartView(data, metric) {
  if (!data) {
    return h('div', { class: 'graph-skel', 'aria-hidden': 'true' });
  }
  const total = graphTotal(data, metric);
  // An empty series and zero buckets both mean "no events": a frame without bars says nothing.
  const empty = data[metric].every((p) => p[1] === 0);
  return [
    h('div', { class: 'graph-total' }, total === null ? '—' : graphCount(metric, total)),
    empty
      ? h('p', { class: 'hint', role: 'status' }, t(metric === 'users' ? 'card.graphNoUsers' : 'card.graphNoEvents'))
      : plotView(data, metric),
  ];
}

// Worker series for non-error categories differ by dataset; null and 'error' are the same request.
const statsCategory = (category) => (category && category !== 'error' ? category : null);

/**
 * Issue graph (ADR 0014 item 11): the series is the keys.stats query, the metric and period are component state.
 * props: { connectionId, issueId, period, category, failed: () => boolean } — period defaults from the list, category
 * is known if the issue is already cached; failed() — the issue's own error is already on screen, so no second graph error line.
 */
export class IssueGraph extends Component {
  render() {
    return h('div', { class: 'slot-root' });
  }

  mounted() {
    this.metric = 'events';
    this.period = this.props.period;
    this.category = statsCategory(this.props.category);
    this.refocus = false;
    this.stats = this.query({ key: this.key() }, () => this.onResult());
    this.draw();
  }

  key() {
    const { connectionId, issueId } = this.props;
    return keys.stats(connectionId, issueId, this.period, this.category);
  }

  /** The issue arrived after the graph and turned out not to be error — the errors series is empty, take the series of its category. */
  setCategory(category) {
    const next = statsCategory(category);
    if (next && next !== this.category) {
      this.category = next;
      this.stats.setKey(this.key());
      this.draw();
    }
  }

  onResult() {
    this.draw();
    if (!this.stats.result.fetching) {
      this.refocus = false;
    }
  }

  setPeriod(period) {
    this.period = period;
    this.refocus = true;
    this.stats.setKey(this.key());
    this.draw();
  }

  /** Re-render from state: the query response, a metric/period/category change, an issue error. */
  draw() {
    if (this.destroyed) {
      return;
    }
    const { status, data, error } = this.stats.result;
    let view = null;
    if (!this.props.failed()) {
      if (status === 'error') {
        // The period stays above the error: changing the period retries without reloading the card.
        const msg = h('p', { class: 'hint', role: 'status' }, t('card.graphFailed', { error: errText(error) }));
        view = section(this.ctx, 'graph', t('card.graph'), [this.controls(h('div', { class: 'graph-chart' })), msg]);
      } else {
        const chart = h('div', { class: 'graph-chart' }, chartView(data, this.metric));
        view = section(this.ctx, 'graph', t('card.graph'), [this.controls(chart), chart]);
      }
    }
    this.root.replaceChildren(...[view].filter(Boolean));
    // renderGraph recreates the control panel — focus goes back to the new period selector, not the detached one.
    if (this.refocus) {
      this.$('.graph-period')?.focus();
    }
  }

  controls(chart) {
    const tabs = GRAPH_METRICS.map(([metric, key]) => {
      const btn = h(
        'button',
        {
          class: 'graph-tab',
          type: 'button',
          'aria-pressed': String(this.metric === metric),
          onClick: () => {
            this.metric = metric;
            for (const el of tabs) {
              el.setAttribute('aria-pressed', String(el === btn));
            }
            // chartView returns a nested array (plot: [graph, axis]) — append flattens it to any depth.
            clear(chart);
            append(chart, chartView(this.stats.result.data, metric));
          },
        },
        t(key),
      );
      return btn;
    });
    const select = h(
      'select',
      {
        class: 'filter graph-period',
        title: t('issues.period'),
        'aria-label': t('issues.period'),
        onChange: () => this.setPeriod(select.value),
      },
      GRAPH_PERIODS.map(([value, key]) => h('option', { value, selected: value === this.period }, t(key))),
    );
    const wrapped = h('span', { class: 'filter-wrap' }, select, icon('chevron', 12));
    return h('div', { class: 'graph-bar-row' }, h('div', { class: 'graph-tabs', role: 'group' }, tabs), wrapped);
  }
}
