import { readFileSync } from 'node:fs';
import { SUPPORTED } from '../panel/i18n.js';

// Panel builds and background notifications must ship the same languages.
export function readCatalogs() {
  return Object.fromEntries(
    SUPPORTED.map((lang) => [
      lang,
      JSON.parse(readFileSync(new URL(`../locales/${lang}.json`, import.meta.url), 'utf8')),
    ]),
  );
}
