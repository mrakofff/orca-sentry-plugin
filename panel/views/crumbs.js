import { t, fmtDate } from '../i18n.js';
import { h, icon } from '../core/dom.js';
import { crumbParts } from '../core/format.js';

const CRUMB_LEVELS = ['fatal', 'error', 'warning', 'info', 'debug'];

const CRUMB_TIME = {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
};

// timestamp is an ISO string; for old SDKs it is seconds as a number.
const crumbDate = (ts) => new Date(typeof ts === 'number' ? ts * 1000 : ts);

const pretty = (label, value) =>
  h(
    'div',
    { class: 'crumb-block' },
    label && h('div', { class: 'crumb-label' }, label),
    h('pre', { class: 'crumb-json' }, JSON.stringify(value, null, 2)),
  );

// Expanding toggles a single row (hidden on the details block) and does not re-render the card; details are built on first click.
function crumbMessage(b) {
  const p = crumbParts(b);
  const summary = h('span', { class: 'c-sum' }, p.summary);
  const cut = p.dataCut && h('span', { class: 'dim crumb-cut' }, t('card.crumbDataCut'));
  if (p.messageJson === null && p.data === null) {
    return h('td', { class: 'c-msg crumb-plain' }, summary, cut);
  }
  let details = null;
  const toggle = h(
    'button',
    { class: 'crumb-toggle', type: 'button', 'aria-expanded': 'false', title: t('card.crumbExpand') },
    icon('chevron', 12),
    summary,
  );
  const td = h('td', { class: 'c-msg' }, toggle, cut);
  // Full text only if summary is the message itself without JSON; otherwise the pre below already shows it.
  const unclamp = p.source === 'message' && p.messageJson === null;
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = t(open ? 'card.crumbCollapse' : 'card.crumbExpand');
    td.classList.toggle('open', open && unclamp);
    if (!details) {
      details = h(
        'div',
        { class: 'crumb-details' },
        p.messageJson !== null && pretty(null, p.messageJson),
        // The "Data" label only when data is separate from summary; summary built from data/arguments has no label.
        p.data !== null && pretty(p.source === 'message' ? t('card.crumbData') : null, p.data),
      );
      td.append(details);
    }
    details.hidden = !open;
  });
  return td;
}

export function crumbRow(b) {
  const d = crumbDate(b.timestamp);
  const valid = !Number.isNaN(d.getTime());
  const level = CRUMB_LEVELS.includes(b.level) ? b.level : 'other';
  return h(
    'tr',
    { class: `crumb lvl-${level}` },
    h('td', { class: 'c-time', title: valid ? fmtDate(d) : null }, valid ? fmtDate(d, CRUMB_TIME) : ''),
    h('td', { class: 'c-cat ellipsis', title: b.category || b.type }, b.category || b.type || ''),
    crumbMessage(b),
  );
}
