// Panel translations: an i18next subset without npm (ADR 0007). Catalogs are locales/*.json; tools/build.mjs
// substitutes them into the placeholder below and inserts this file before app.js (`export` is stripped there).
// In Node (tests/i18n.test.mjs) the module is imported as is: createI18n(locale, catalogs), no window.

const FALLBACK = 'en';
export const SUPPORTED = ['en', 'ru', 'zh', 'zh-Hant'];

// Substituted by tools/build.mjs from locales/*.json: do not edit by hand.
const I18N_CATALOGS = /*@catalogs*/ {} /*@end*/;

/** Orca uses zh for Simplified Chinese and zh-Hant for Traditional. Explicit script takes priority over region. */
export function pickLocale(tag) {
  try {
    const locale = new Intl.Locale(
      String(tag ?? '')
        .trim()
        .replaceAll('_', '-'),
    );
    if (locale.language === 'zh' && locale.maximize().script === 'Hant') {
      return 'zh-Hant';
    }
    return SUPPORTED.includes(locale.language) ? locale.language : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

/** { a: { b: 'x' } } -> Map('a.b' -> 'x'): a key in code is a dotted path, plural forms are `key_one` etc. */
function flatten(tree, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(tree || {})) {
    if (v && typeof v === 'object') {
      flatten(v, `${prefix}${k}.`, out);
    } else {
      out.set(`${prefix}${k}`, String(v));
    }
  }
  return out;
}

const PLACEHOLDER = /\{\{\s*(\w+)\s*(?:,\s*(\w+)\s*)?\}\}/g;

export function createI18n(locale, catalogs) {
  const lang = pickLocale(locale);
  const dicts = [lang, FALLBACK]
    .filter((l, i, a) => a.indexOf(l) === i)
    .map((l) => ({ lang: l, map: flatten(catalogs?.[l]), rules: new Intl.PluralRules(l) }));
  const warned = new Set();
  const numberFormats = new Map();

  function fmtNumber(n, options) {
    const key = JSON.stringify(options ?? null);
    if (!numberFormats.has(key)) {
      numberFormats.set(key, new Intl.NumberFormat(lang, options));
    }
    return numberFormats.get(key).format(Number(n) || 0);
  }

  /** i18next v4: with a numeric count, `key_<category>`, then `key_other`, then `key`. */
  function lookup(key, params) {
    for (const { map, rules } of dicts) {
      const candidates =
        typeof params?.count === 'number' ? [`${key}_${rules.select(params.count)}`, `${key}_other`, key] : [key];
      for (const c of candidates) {
        if (map.has(c)) {
          return map.get(c);
        }
      }
    }
    return undefined;
  }

  /** Whether the key exists (in any plural form) in the language or in en. */
  const exists = (key) => lookup(key, { count: 1 }) !== undefined || lookup(key) !== undefined;

  /** `{{name}}` is substituted as text; `{{count, number}}` goes through Intl.NumberFormat. */
  function t(key, params) {
    const raw = lookup(key, params);
    if (raw === undefined) {
      if (!warned.has(key)) {
        warned.add(key);
        console.warn(`i18n: missing key "${key}"`);
      }
      return key;
    }
    return raw.replace(PLACEHOLDER, (whole, name, format) => {
      const v = params?.[name];
      if (v === undefined || v === null) {
        return whole;
      }
      return format === 'number' ? fmtNumber(v) : String(v);
    });
  }

  const dateFormats = new Map();
  const defaultDate = { dateStyle: 'medium', timeStyle: 'short' };
  const relativeFormat = new Intl.RelativeTimeFormat(lang, { numeric: 'always', style: 'short' });

  /** ISO string | ms -> "Dec 17, 2026, 10:30"; invalid -> ''. */
  function fmtDate(ts, options = defaultDate) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) {
      return '';
    }
    if (!dateFormats.has(options)) {
      dateFormats.set(options, new Intl.DateTimeFormat(lang, options));
    }
    return dateFormats.get(options).format(d);
  }

  const UNITS = [
    [60, 'minute'],
    [3600, 'hour'],
    [86400, 'day'],
    [30 * 86400, 'month'],
    [365 * 86400, 'year'],
  ];
  /** Elapsed time: "5 min. ago"; under a minute -> `time.justNow`; invalid -> ''. */
  function fmtRelative(ts, now = Date.now()) {
    const ms = new Date(ts).getTime();
    if (!Number.isFinite(ms)) {
      return '';
    }
    const s = Math.max(0, (now - ms) / 1000);
    if (s < 60) {
      return t('time.justNow');
    }
    let i = 0;
    while (i < UNITS.length - 1 && s >= UNITS[i + 1][0]) {
      i++;
    }
    return relativeFormat.format(-Math.floor(s / UNITS[i][0]), UNITS[i][1]);
  }

  return { locale: lang, t, exists, fmtDate, fmtRelative, fmtNumber };
}

export let LOCALE = pickLocale(globalThis.window?.orca?.locale);
let panelI18n = createI18n(LOCALE, I18N_CATALOGS);

// Keep references held by components valid if Orca supplies its UI language after the module has loaded.
export const t = (...args) => panelI18n.t(...args);
export const tExists = (...args) => panelI18n.exists(...args);
export const fmtDate = (...args) => panelI18n.fmtDate(...args);
export const fmtRelative = (...args) => panelI18n.fmtRelative(...args);
export const fmtNumber = (...args) => panelI18n.fmtNumber(...args);

export function setPanelLocale(tag) {
  const next = pickLocale(tag);
  if (next === LOCALE) {
    return false;
  }
  LOCALE = next;
  panelI18n = createI18n(next, I18N_CATALOGS);
  return true;
}
