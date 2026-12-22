import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createI18n, pickLocale } from '../panel/i18n.js';
import { KIT, MODULES, readCatalogs } from '../tools/build.mjs';
import { ERROR_CODES } from '../worker/protocol.mjs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const catalogs = readCatalogs();

function flat(tree, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(tree)) {
    if (v && typeof v === 'object') {
      flat(v, `${prefix}${k}.`, out);
    } else {
      out.set(`${prefix}${k}`, v);
    }
  }
  return out;
}
const maps = Object.entries(catalogs).map(([name, tree]) => [name, flat(tree)]);
const en = flat(catalogs.en);
const PLURAL = /^(.+)_(zero|one|two|few|many|other)$/;
const base = (key) => PLURAL.exec(key)?.[1] ?? key;
const placeholders = (text) => [...text.matchAll(/\{\{[^}]+\}\}/g)].map((m) => m[0]).sort();

test('pickLocale: supported BCP-47 tags, unknown or empty -> en', () => {
  assert.equal(pickLocale('ru-RU'), 'ru');
  assert.equal(pickLocale('ru'), 'ru');
  assert.equal(pickLocale('RU_ru'), 'ru');
  assert.equal(pickLocale('en-GB'), 'en');
  assert.equal(pickLocale('de'), 'en');
  assert.equal(pickLocale('invalid tag'), 'en');
  assert.equal(pickLocale(undefined), 'en');
  assert.equal(pickLocale(null), 'en');
  assert.equal(pickLocale(''), 'en');
});

test('pickLocale: Orca Chinese locales, region aliases and explicit scripts', () => {
  for (const tag of ['zh', 'zh-CN', 'zh_SG', 'zh-Hans', 'ZH_hans_TW', 'zh-Hans-CN']) {
    assert.equal(pickLocale(tag), 'zh', tag);
  }
  for (const tag of ['zh-Hant', 'zh-TW', 'zh_HK', 'zh-MO', 'ZH_hant_CN']) {
    assert.equal(pickLocale(tag), 'zh-Hant', tag);
  }
});

test('Chinese uses only the other plural form and formats counts and relative time in the panel language', () => {
  const zh = createI18n('zh-CN', catalogs);
  const hant = createI18n('zh-Hant', catalogs);
  assert.equal(zh.t('issues.eventsIn24h', { count: 1 }), '24 小时内发生 1 次事件');
  assert.equal(hant.t('issues.eventsIn24h', { count: 1234 }), '24 小時內發生 1,234 次事件');
  assert.equal(zh.t('notify.checkDone', { count: 0 }), '发现 0 个新问题');
  assert.equal(zh.fmtRelative(0, 1000), '刚刚');
  assert.match(hant.fmtRelative(0, 300000), /^5\s*分鐘前$/);
});

test('t: placeholders {{name}}, {{count, number}}, an unknown parameter stays as is', () => {
  const { t } = createI18n('en', { en: { a: { hi: 'Hi {{name}}!', n: '{{count, number}} items', x: '{{who}}' } } });
  assert.equal(t('a.hi', { name: '<b>Bob</b>' }), 'Hi <b>Bob</b>!', 'no escaping: only textContent goes into the DOM');
  assert.equal(t('a.n', { count: 1234567 }), '1,234,567 items');
  assert.equal(t('a.x'), '{{who}}');
});

test('t: key missing in ru -> en is used; missing everywhere -> key and one console.warn per key', (ctx) => {
  const warn = ctx.mock.method(console, 'warn', () => {});
  const { t } = createI18n('ru', { en: { only: { en: 'English' } }, ru: { other: 'Русский' } });
  assert.equal(t('only.en'), 'English');
  assert.equal(t('other'), 'Русский');
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(t('no.such.key'), 'no.such.key');
  assert.equal(t('no.such.key'), 'no.such.key');
  assert.equal(t('no.other'), 'no.other');
  assert.equal(warn.mock.callCount(), 2);
});

test('pluralization by Intl.PluralRules: ru 1/2/5/21, en 1/2', () => {
  const ruI = createI18n('ru', catalogs);
  const enI = createI18n('en', catalogs);
  const ruText = (n) => ruI.t('issues.eventsIn24h', { count: n });
  assert.equal(ruText(1), '1 событие за 24 ч');
  assert.equal(ruText(2), '2 события за 24 ч');
  assert.equal(ruText(5), '5 событий за 24 ч');
  assert.equal(ruText(21), '21 событие за 24 ч');
  assert.equal(enI.t('issues.eventsIn24h', { count: 1 }), '1 event in 24 h');
  assert.equal(enI.t('issues.eventsIn24h', { count: 2 }), '2 events in 24 h');
  assert.equal(
    enI.t('issues.eventsTitle', { count: 5 }),
    'Events: 5',
    'a key without plural forms is looked up by the key itself',
  );
});

test('Intl formatting with the chosen language: numbers, dates, relative time', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  const ago = (s) => new Date(now - s * 1000).toISOString();
  const ruI = createI18n('ru-RU', catalogs);
  const enI = createI18n('en-GB', catalogs);
  assert.equal(enI.locale, 'en');
  assert.equal(enI.fmtNumber(1234.5), '1,234.5');
  assert.notEqual(ruI.fmtNumber(1234.5), enI.fmtNumber(1234.5));
  assert.equal(ruI.fmtRelative(ago(10), now), 'только что');
  assert.equal(enI.fmtRelative(ago(10), now), 'just now');
  assert.match(ruI.fmtRelative(ago(5 * 60), now), /^5 мин\.? назад$/);
  assert.match(enI.fmtRelative(ago(5 * 60), now), /^5 min\.? ago$/);
  assert.match(ruI.fmtRelative(ago(3 * 86400), now), /^3 дн\.? назад$/);
  assert.equal(enI.fmtRelative('не дата', now), '');
  assert.match(enI.fmtDate('2026-12-17T10:00:00Z'), /2026/);
  assert.equal(ruI.fmtDate('мусор'), '');
});

test('catalogs: all English keys have the correct plural forms for each language', () => {
  for (const [name, map] of maps) {
    const forms = new Intl.PluralRules(name).resolvedOptions().pluralCategories;
    const expected = new Set();
    for (const key of en.keys()) {
      if (PLURAL.test(key)) {
        for (const form of forms) {
          expected.add(`${base(key)}_${form}`);
        }
      } else {
        expected.add(key);
      }
    }
    assert.deepEqual([...map.keys()].sort(), [...expected].sort(), name);
  }
});

test('catalogs: every translation preserves placeholders and their formats', () => {
  for (const [name, map] of maps) {
    for (const [key, text] of map) {
      const reference = en.get(key) ?? en.get(`${base(key)}_other`);
      assert.equal(typeof text, 'string', `${name} ${key}`);
      assert.ok(text.trim(), `${name} ${key} is empty`);
      assert.deepEqual(placeholders(text), placeholders(reference), `${name} ${key}`);
    }
  }
});

test('catalogs: every worker error code has error.<code> in all languages', () => {
  for (const [name, map] of maps) {
    for (const code of ERROR_CODES) {
      assert.ok(map.has(`error.${code}`), `${name} error.${code}`);
    }
  }
  for (const k of en.keys()) {
    if (k.startsWith('error.')) {
      assert.ok(ERROR_CODES.includes(k.slice(6)), `${k}: the code is in ERROR_CODES`);
    }
  }
});

// Comments are stripped: only code is checked, and UI strings must go through t() only.
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;{}(),])\/\/.*$/gm, '$1');

// All panel modules from MODULES (tools/build.mjs); i18n.js is a separate module with its own tests.
test('panel modules: no Cyrillic outside comments; all literal t() keys exist in en', () => {
  const keys = [];
  for (const file of MODULES) {
    const code = stripComments(read(`panel/${file}`));
    assert.deepEqual(code.match(/^.*[А-Яа-яЁё].*$/gm) ?? [], [], `Cyrillic in lines of panel/${file}`);
    keys.push(...[...code.matchAll(/\bt\('([A-Za-z][\w.]*)'/g)].map((m) => m[1]));
  }
  assert.ok(keys.length > 50, 'keys found');
  for (const key of keys) {
    assert.ok(en.has(key) || [...en.keys()].some((k) => base(k) === key), `t('${key}') is missing from en.json`);
  }
});

// A key is alive when its full name (or the plural base) appears as a string literal in the panel or worker code, or
// belongs to a family built at runtime (the prefixes are the places that compose the key from a value).
const DYNAMIC_PREFIXES = [
  'error.',
  'mcp.problem.',
  'card.statuses.',
  'card.substatuses.',
  'card.priorities.',
  'periods.',
  'sorts.',
  'fix.hint.',
  'fix.agents.',
];

test('catalogs: every key is referenced in the code (literal or a dynamic family)', () => {
  const files = [
    'panel/i18n.js',
    ...MODULES.map((f) => `panel/${f}`),
    ...readdirSync(new URL('../worker/', import.meta.url))
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => `worker/${f}`),
  ];
  const literals = new Set();
  for (const file of files) {
    for (const m of stripComments(read(file)).matchAll(/(['"`])([A-Za-z][\w]*(?:\.[\w]+)+)\1/g)) {
      literals.add(m[2]);
    }
  }
  const dead = maps
    .flatMap(([, map]) => [...map.keys()])
    .filter((k) => !literals.has(k) && !literals.has(base(k)) && !DYNAMIC_PREFIXES.some((p) => k.startsWith(p)));
  assert.deepEqual([...new Set(dead)], [], 'keys with no reference in the code (delete them or add a reference)');
});

test('catalogs: no word mixes Latin and Cyrillic letters', () => {
  const mixed = /(?=\p{L}*\p{Script=Latin})(?=\p{L}*\p{Script=Cyrillic})\p{L}+/gu;
  for (const [name, map] of maps) {
    for (const [k, v] of map) {
      const text = v.replace(/\{\{[^}]*\}\}/g, ' ');
      assert.deepEqual(text.match(mixed) ?? [], [], `${name} ${k}: Latin and Cyrillic in one word`);
    }
  }
});

// kit has no user strings: labels come from outside, exception messages are for developers, in English.
test('kit: no t() and no Cyrillic outside comments', () => {
  for (const file of KIT) {
    const code = stripComments(read(file));
    assert.deepEqual(code.match(/^.*[А-Яа-яЁё].*$/gm) ?? [], [], `Cyrillic in lines of ${file}`);
    assert.deepEqual(code.match(/(^|[^\w$.])t\(/gm) ?? [], [], `t() in ${file}`);
  }
});

test('worker/*.mjs: error messages are in English (Cyrillic only in comments)', () => {
  for (const f of ['errors', 'connections', 'issues', 'sentry-api', 'main', 'chunk', 'protocol']) {
    const left = stripComments(read(`worker/${f}.mjs`)).match(/^.*[А-Яа-яЁё].*$/gm) ?? [];
    assert.deepEqual(left, [], `worker/${f}.mjs`);
  }
});
