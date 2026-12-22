import { t } from '../i18n.js';
import { h } from './dom.js';

// Scope map (ORC-10), kept in sync with SCOPES in worker/connections.mjs; section/level match the Sentry token form.
const SCOPE_MAP = [
  {
    scope: 'event:read',
    section: 'Issue & Event',
    level: 'Read',
    gives: 'scopes.eventRead.gives',
    required: true,
  },
  {
    scope: 'event:write',
    section: 'Issue & Event',
    level: 'Read & Write',
    gives: 'scopes.eventWrite.gives',
  },
  {
    scope: 'org:read',
    section: 'Organization',
    level: 'Read',
    gives: 'scopes.orgRead.gives',
    required: true,
  },
  { scope: 'project:read', section: 'Project', level: 'Read', gives: 'scopes.projectRead.gives', required: true },
  { scope: 'member:read', section: 'Member', level: 'Read', gives: 'scopes.memberRead.gives' },
  { scope: 'team:read', section: 'Team', level: 'Read', gives: 'scopes.teamRead.gives' },
];

const scopeInfo = (scope) => SCOPE_MAP.find((s) => s.scope === scope);

/**
 * Contract for issue actions (ORC-7). conn is a connections.list item (currentConn).
 * can(conn, scope) -> true | false | null; null means scopes were not checked: treat the action as allowed.
 * Disabled when can(...) === false: Resolve/Archive/Unresolve/Bookmark/Mark as seen need 'event:write',
 * "Assign -> member" needs 'member:read', "Assign -> team" needs 'team:read'; "Assign to me" only for tokenKind 'user'.
 * scopeHint(scope) -> title text for a disabled item ("needs ..." via the Sentry form section).
 */
export function can(conn, scope) {
  return Array.isArray(conn?.scopes) ? conn.scopes.includes(scope) : null;
}

export function scopeHint(scope) {
  const s = scopeInfo(scope);
  return s
    ? t('scopes.hint', { section: s.section, level: s.level, scope, gives: t(s.gives) })
    : t('scopes.hintUnknown', { scope });
}

/** Missing scopes of the map; null: not checked. */
const missingScopes = (conn) =>
  Array.isArray(conn?.scopes) ? SCOPE_MAP.filter((s) => can(conn, s.scope) === false).map((s) => s.scope) : null;

export function scopeBadge(conn) {
  const missing = missingScopes(conn);
  if (!missing) {
    return h('span', { class: 'badge', title: t('scopes.notCheckedHint') }, t('scopes.notChecked'));
  }
  if (missing.length === 0) {
    return null;
  }
  const required = missing.some((s) => scopeInfo(s).required);
  return h(
    'span',
    { class: `badge scopes${required ? ' warn' : ''}`, title: missing.map(scopeHint).join('\n') },
    t('scopes.missing', { list: missing.join(', ') }),
  );
}

// Worker warning texts are English code phrases (connections.mjs); the panel translates the known ones.
export const warningText = (w) =>
  w === 'organization token has only org:ci scope'
    ? t('scopes.warning.orgToken')
    : w.startsWith('missing scope ')
      ? t('scopes.warning.missingScope', { scope: w.slice(14) })
      : w;

/** warnings -> lines; missing scopes are grouped by Sentry form section with the highest needed level. */
export function warningLines(warnings) {
  const missing = new Set(warnings.filter((w) => w.startsWith('missing scope ')).map((w) => w.slice(14)));
  const sections = new Map();
  for (const s of SCOPE_MAP) {
    if (missing.has(s.scope)) {
      sections.set(s.section, [...(sections.get(s.section) || []), s]);
    }
  }
  return [
    ...warnings.filter((w) => !(w.startsWith('missing scope ') && scopeInfo(w.slice(14)))).map(warningText),
    ...[...sections].map(([section, list]) =>
      t('scopes.sectionNeeds', {
        section,
        level: list.at(-1).level,
        required: list.some((s) => s.required) ? t('scopes.required') : '',
        gives: list.map((s) => t(s.gives)).join('; '),
      }),
    ),
  ];
}

export const scopeHelp = () =>
  h(
    'details',
    { class: 'scope-help' },
    h('summary', null, t('scopes.helpSummary')),
    h(
      'table',
      null,
      h(
        'tr',
        null,
        h('th', null, t('scopes.colSection')),
        h('th', null, t('scopes.colChoose')),
        h('th', null, t('scopes.colGives')),
      ),
      SCOPE_MAP.map((s) =>
        h('tr', null, h('td', null, s.section), h('td', null, s.level, s.required && ' *'), h('td', null, t(s.gives))),
      ),
    ),
    h('div', null, t('scopes.helpNote')),
  );
