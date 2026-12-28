// Builds self-contained panel pages: panel/sidebar.html from index.html + styles (STYLES) + i18n.js + modules.
// Non-desktop Orca clients (phone, browser fallback) get only the entry text in a document with a CSP without 'self'
// (ADR 0011, ORC-21 addendum), so CSS (one <style> with @layer layers), JS (all modules in one
// <script type="module">) and translation catalogs (locales/*.json) are inlined; every file is a block with a banner.
// Vendors (panel/vendor/) go through bundleVendor, each in its own scope; kit/ has its own __kit scope
// (bundleKit); the panel and kit receive foreign names via a single destructuring (ADR 0014 item 7).
// Run: node tools/build.mjs. The output is not in git (ADR 0011, ORC-32): it lands in a commit only in the release one (tools/release.mjs).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REQUESTS } from '../worker/protocol.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const panel = path.join(root, 'panel');
const read = (f) => readFileSync(path.join(panel, f), 'utf8');
const readRoot = (f) => readFileSync(path.join(root, f), 'utf8');
export const LANGS = ['en', 'ru'];

/** locales/<lang>.json → { en: {…}, ru: {…} } (nested objects as in the files). */
export const readCatalogs = () =>
  Object.fromEntries(LANGS.map((l) => [l, JSON.parse(readFileSync(path.join(root, 'locales', `${l}.json`), 'utf8'))]));

// Panel modules in concatenation order (ADR 0011): dependencies before dependents, the entry (app.js) last. Order matters
// only for top-level code (const initializers); functions are visible across modules regardless of order.
// i18n.js always goes before them (prepareAssets). build rejects a new module without a line here.
export const MODULES = [
  'core/dom.js',
  'core/errors.js',
  'core/overlays.js',
  'core/transport.js',
  'core/queries.js',
  'core/conn.js',
  'core/fix-prompt.js',
  'core/external.js',
  'core/theme.js',
  'core/router.js',
  'core/format.js',
  'core/scopes.js',
  'views/notice.js',
  'views/connections.js',
  'views/notify-bar.js',
  'views/frame-open.js',
  'views/crumbs.js',
  'views/issue-sections.js',
  'views/event-head.js',
  'views/fix.js',
  'views/actions.js',
  'views/merge-bar.js',
  'views/issue-row.js',
  'views/issues.js',
  'views/tag-dist.js',
  'views/issue-graph.js',
  'views/issue.js',
  'layouts/header.js',
  'shell.js',
  'layouts/sidebar.js',
  'layouts/tab.js',
  'app.js',
];

// Vendors (ADR 0014 item 7): packages under panel/<dir>/, each in its own scope, exposing a single exports object
// `__vendor_<name>`. Page: vendors → i18n.js → MODULES. Update a package with node tools/vendor.mjs.
export const VENDORS = [{ name: 'query-core', dir: 'vendor/query-core', entry: 'index.js' }];

// kit (ADR 0014 item 7): the universal core of Orca plugin panels, paths from the repo root; dependencies before dependents.
// Page: vendors → kit → i18n.js → MODULES. A kit module without a line here is rejected (test).
export const KIT = [
  'kit/panel/report.js',
  'kit/panel/store.js',
  'kit/panel/component.js',
  'kit/panel/logger.js',
  'kit/panel/devtools.js',
  'kit/panel/query.js',
];

const KIT_VAR = '__kit';
const vendorVar = (v) => `__vendor_${v.name.replace(/\W/g, '_')}`;

// Panel cascade layers in priority order (ADR 0011): a later-declared layer overrides an earlier one regardless of
// selector specificity. theme — colors only, tokens — sizes and fonts, base — reset, header, animations,
// overlays — toasts/dialogs/menus, views — shared components and screens (a component lives in the same layer as those it
// overrides by specificity), layout — the tab layout.
export const LAYERS = ['theme', 'tokens', 'base', 'overlays', 'views', 'layout'];

// Styles in concatenation order: [layer, file]. Within a layer, file order = rule order. A file has no @layer wrapper;
// build adds it. A new screen is a views/<name>.css next to the module plus a line here; build rejects a .css without a line.
export const STYLES = [
  ['theme', 'styles/theme.css'],
  ['tokens', 'styles/tokens.css'],
  ['base', 'styles/base.css'],
  ['overlays', 'styles/overlays.css'],
  ['views', 'styles/components.css'],
  ['views', 'views/connections.css'],
  ['views', 'views/issues.css'],
  ['views', 'views/notify-bar.css'],
  ['views', 'views/merge-bar.css'],
  ['views', 'views/issue.css'],
  ['views', 'views/issue-sections.css'],
  ['views', 'views/crumbs.css'],
  ['views', 'views/event-head.css'],
  ['views', 'views/tag-dist.css'],
  ['views', 'views/issue-graph.css'],
  ['layout', 'layouts/tab.css'],
];

// Source → output: sidebar and fullscreen tab (custom editor) — the same module code, different layout (ADR 0012).
export const PAGES = [
  ['index.html', 'sidebar.html'],
  ['tab.html', 'tab-built.html'],
];

const LINK_TAG = /<link rel="stylesheet" href="app\.css"\s*\/?>/;
const CATALOGS = /\/\*@catalogs\*\/[\s\S]*?\/\*@end\*\//;
const SCRIPT_TAG = /<script type="module" src="app\.js"><\/script>/;
const PROTOCOL = /\/\*@protocol\*\/[\s\S]*?\/\*@end\*\//;
const IMPORT = /^import\b([^;]*?)\bfrom\s+'([^']+)';[ \t]*\r?\n/gm;
const EXPORT = /^export (?=(?:async function|function|const|let|class)\b)/gm;
const TOP_DECL = /^(?:async function|function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_NAME = /^export (?:async function|function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm;

/** Header of a source block in the built page: shows where a chunk came from and where to edit it. */
export const banner = (file) => `/* ==== ${file.startsWith('kit/') ? file : `panel/${file}`} ==== */`;

/**
 * Modules → one piece of code: each module is a block under a banner, source formatting preserved; `import`s are
 * stripped (all modules share one scope, names must not repeat), and so are `export`s. Imports from `externals`
 * ({ module path → scope variable name }: kit for the panel, a vendor for kit) are stripped, and their names are put
 * at the top of the code in one destructuring `const { … } = <scope>;`; these names are registered in `declared` before
 * the modules, so a clash with a top-level name is a build error, not a SyntaxError in the page.
 * Errors: an import of a module outside the list, alias/default/namespace in an import from externals, a duplicate top-level name.
 * @param {{ file: string, source: string }[]} modules in concatenation order
 * @param {{ externals?: Record<string, string> }} [opts]
 */
export function bundleModules(modules, { externals = {} } = {}) {
  const known = new Set(modules.map((m) => path.posix.normalize(m.file)));
  const declared = new Map();
  const outer = new Map();
  for (const { file, source } of modules) {
    for (const [, clause, spec] of source.matchAll(IMPORT)) {
      const target = path.posix.join(path.posix.dirname(file), spec);
      if (!Object.hasOwn(externals, target)) {
        if (!known.has(target) && target !== 'i18n.js') {
          throw new Error(`${file}: import '${spec}' — module is not in MODULES (tools/build.mjs)`);
        }
        continue;
      }
      const list = clause.match(/^\s*\{([^}]*)\}\s*$/);
      if (!list) {
        throw new Error(`${file}: import '${spec}' — only { names } allowed: no default or namespace`);
      }
      for (const [from, to] of specifiers(list[1])) {
        if (from !== to) {
          throw new Error(`${file}: alias '${from} as ${to}' in import '${spec}' is not supported — only { names }`);
        }
        if (declared.has(from) && declared.get(from) !== target) {
          throw new Error(`${file}: ${from} already declared in ${declared.get(from)} — import '${spec}' conflicts`);
        }
        declared.set(from, target);
        outer.set(externals[target], [...(outer.get(externals[target]) ?? []), from]);
      }
    }
  }
  const parts = modules.map(({ file, source }) => {
    const code = source.replace(IMPORT, '').replace(EXPORT, '');
    for (const [, name] of code.matchAll(TOP_DECL)) {
      if (declared.has(name)) {
        throw new Error(`${file}: ${name} already declared in ${declared.get(name)} — modules share one scope`);
      }
      declared.set(name, file);
    }
    return `${banner(file)}\n${code.trim()}`;
  });
  const heads = [...outer].map(([area, names]) => `const { ${[...new Set(names)].sort().join(', ')} } = ${area};`);
  return `${[...heads, ...parts].join('\n\n')}\n`;
}

/**
 * kit → `const __kit = (() => { …modules…; return { exports }; })();`: its own scope (a duplicate name inside kit is
 * an error), the vendor arrives via destructuring at the top of the scope. Exports — only the forms `export function|const|class`.
 * @param {{ file: string, source: string }[]} modules KIT modules with paths from the repo root
 * @param {Record<string, string>} externals vendors: entry path from the repo root → variable name
 */
export function bundleKit(modules, externals) {
  const body = bundleModules(modules, { externals });
  if (/^(?:export|import)\b/m.test(body)) {
    throw new Error('kit: export/import not in the form build understands (export function|const|class, import { … })');
  }
  const names = modules.flatMap(({ source }) => [...source.matchAll(EXPORT_NAME)].map((m) => m[1]));
  return `const ${KIT_VAR} = (() => {\n${body}\nreturn { ${names.join(', ')} };\n})();\n`;
}

const V_IMPORT = /^import \{([^}]*)\} from "([^"]+)";[ \t]*\r?\n/gm;
const V_EXPORT = /^export \{([^}]*)\};[ \t]*(?:\r?\n|$)/gm;
const V_LEFTOVER = /^(?:import|export)\b/m;
const SOURCE_MAP = /^\/\/# sourceMappingURL=.*$/gm;
const NODE_ENV = /\bprocess\.env\.NODE_ENV\b/g;

/** `a, b as c` → [['a', 'a'], ['b', 'c']] (source name, name on the other side). */
const specifiers = (list) =>
  list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [from, to = from] = s.split(/\s+as\s+/);
      return [from, to];
    });

const escapeRe = (s) => s.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&');

/**
 * Vendor → `const __vendor_<name> = (() => { … return <entry exports>; })();`. Each package file is a module function
 * (`const __m_<file> = (() => { const { imports } = __m_<other>; …code; return { exports }; })();`) in import-graph
 * order, so same-named `getDefaultState` and `isServer` from different files do not collide and stay hidden. Understands
 * only the ESM form from build/modern: `import { a, b as c } from "./x.js";` and `export { a, b as c };` — anything else is an error.
 * `process.env.NODE_ENV` → `"production"`, the sourceMappingURL comment is stripped, source formatting preserved.
 * @param {{ name: string, dir: string, entry: string }} vendor a VENDORS entry
 * @param {{ file: string, source: string }[]} files all .js files of the package (posix paths from the vendor directory)
 * @param {string} license LICENSE text: MIT requires the notice in copies, so it rides in the page as a comment
 */
export function bundleVendor({ name, dir, entry }, files, license) {
  const varOf = (file) => `__m_${file.replace(/\.js$/, '').replace(/\W/g, '_')}`;
  const mods = new Map();
  for (const { file, source } of files) {
    const where = `${dir}/${file}`;
    const imports = [...source.matchAll(V_IMPORT)].map((m) => ({
      names: specifiers(m[1]),
      target: path.posix.join(path.posix.dirname(file), m[2]),
    }));
    const exports = [...source.matchAll(V_EXPORT)].flatMap((m) => specifiers(m[1]));
    const code = source
      .replace(V_IMPORT, '')
      .replace(V_EXPORT, '')
      .replace(SOURCE_MAP, '')
      .replace(NODE_ENV, '"production"')
      .trim();
    if (V_LEFTOVER.test(code)) {
      throw new Error(
        `${where}: import/export not in the { a, b as c } form — support it in bundleVendor (tools/build.mjs)`,
      );
    }
    if (/\bprocess\.env\b/.test(code)) {
      throw new Error(`${where}: process.env other than NODE_ENV — it does not exist in the browser`);
    }
    // Import destructuring is a value snapshot; a reassignable export would silently go stale (n++, n = 1 in a function…).
    // So only immutable declarations are allowed as exports; re-exporting an imported name is allowed too.
    for (const [local] of exports) {
      const name = escapeRe(local);
      const declared = new RegExp(
        `^(?:(?:async )?function\\*? |const |class )${name}\\b|^var ${name} = (?:class\\b|(?:async )?function\\b|\\{)`,
        'm',
      );
      if (!imports.some(({ names }) => names.some(([, to]) => to === local)) && !declared.test(code)) {
        throw new Error(
          `${where}: export ${local} — not const/function/class/var X = class|function|{: import destructuring would lose the live binding`,
        );
      }
    }
    mods.set(file, { imports, exports, code });
  }
  if (!mods.has(entry)) {
    throw new Error(`${dir}/${entry}: entry of vendor ${name} not found`);
  }

  const order = [];
  const state = new Map();
  const visit = (file, chain) => {
    if (state.get(file) === 'done') {
      return;
    }
    if (state.get(file) === 'open') {
      throw new Error(
        `${dir}: import cycle ${[...chain, file].join(' → ')} — a vendor in module functions cannot hold it`,
      );
    }
    state.set(file, 'open');
    for (const { target } of mods.get(file).imports) {
      if (!mods.has(target)) {
        throw new Error(`${dir}/${file}: import ${target} — no such file in the vendor`);
      }
      visit(target, [...chain, file]);
    }
    state.set(file, 'done');
    order.push(file);
  };
  visit(entry, []);
  const unreachable = [...mods.keys()].filter((f) => !state.has(f));
  if (unreachable.length) {
    throw new Error(`${dir}: ${unreachable.join(', ')} not reachable from ${entry} — extra files, rebuild the vendor`);
  }

  const blocks = order.map((file) => {
    const { imports, exports, code } = mods.get(file);
    const head = imports.map(({ names, target }) => {
      const have = new Set(mods.get(target).exports.map(([, outer]) => outer));
      for (const [outer] of names) {
        if (!have.has(outer)) {
          throw new Error(`${dir}/${file}: ${target} does not export ${outer}`);
        }
      }
      const list = names.map(([outer, local]) => (outer === local ? outer : `${outer}: ${local}`));
      return `const { ${list.join(', ')} } = ${varOf(target)};`;
    });
    const tail = exports.length
      ? [`return { ${exports.map(([local, outer]) => (local === outer ? local : `${outer}: ${local}`)).join(', ')} };`]
      : [];
    return `${banner(`${dir}/${file}`)}\nconst ${varOf(file)} = (() => {\n${[...head, code, ...tail].join('\n')}\n})();`;
  });
  if (license.includes('*/')) {
    throw new Error(`${dir}/LICENSE: "*/" would cut the comment short`);
  }
  const v = vendorVar({ name });
  return `${banner(`${dir}/LICENSE`)}\n/*\n${license.trim()}\n*/\nconst ${v} = (() => {\n${blocks.join('\n\n')}\n\nreturn ${varOf(entry)};\n})();\n`;
}

/** All vendor files: .js (posix paths from its directory) and LICENSE. */
export function readVendor({ dir }) {
  const list = (rel = '') =>
    readdirSync(path.join(panel, dir, rel), { withFileTypes: true }).flatMap((e) => {
      const p = path.posix.join(rel, e.name);
      return e.isDirectory() ? list(p) : e.name.endsWith('.js') ? [p] : [];
    });
  return { files: list().map((file) => ({ file, source: read(`${dir}/${file}`) })), license: read(`${dir}/LICENSE`) };
}

/** All .css files under panel/ (posix paths relative to panel/). */
export function listCss(dir = panel, rel = '') {
  return readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = path.posix.join(rel, e.name);
    return e.isDirectory() ? listCss(dir, p) : e.name.endsWith('.css') ? [p] : [];
  });
}

/**
 * Styles → one CSS: the layer order on the first line, then each file in its own `@layer`. Errors: unknown layer,
 * duplicate file, a .css on disk without a STYLES entry, an entry without a file.
 * @param {[string, string][]} styles [layer, file] pairs
 * @param {Record<string, string>} sources file → text (everything on disk)
 */
export function bundleStyles(styles, sources, layers = LAYERS) {
  const seen = new Set();
  for (const [layer, file] of styles) {
    if (!layers.includes(layer)) {
      throw new Error(`${file}: layer '${layer}' is not declared in LAYERS (tools/build.mjs)`);
    }
    if (seen.has(file)) {
      throw new Error(`${file}: listed twice in STYLES — a file lives in exactly one layer`);
    }
    seen.add(file);
    if (!Object.hasOwn(sources, file)) {
      throw new Error(`${file}: STYLES entry without a file`);
    }
  }
  const orphan = Object.keys(sources).filter((f) => !seen.has(f));
  if (orphan.length) {
    throw new Error(`${orphan.join(', ')}: .css without a STYLES entry (tools/build.mjs)`);
  }
  const blocks = styles.map(([layer, file]) => `${banner(file)}\n@layer ${layer} {\n${sources[file].trim()}\n}`);
  return `@layer ${layers.join(', ')};\n\n${blocks.join('\n\n')}\n`;
}

/**
 * Substitute the protocol into the module code; with `i18n`, put the catalogs into i18n.js (without `export`) ahead of it in the same module;
 * with `vendor` and `kit`, put their code first (vendors, then kit); and escape closing tags that would cut an inline block short.
 */
export function prepareAssets(css, js, requests = REQUESTS, i18n, vendor = '', kit = '') {
  if (!PROTOCOL.test(js)) {
    throw new Error('panel modules: no placeholder /*@protocol*/ … /*@end*/ (core/transport.js)');
  }
  let code = js.replace(PROTOCOL, () => `/*@protocol*/ ${JSON.stringify(requests)} /*@end*/`);
  if (i18n) {
    if (!CATALOGS.test(i18n.js)) {
      throw new Error('i18n.js: no placeholder /*@catalogs*/ … /*@end*/');
    }
    const head = i18n.js
      .replace(CATALOGS, () => `/*@catalogs*/ ${JSON.stringify(i18n.catalogs, null, 2)} /*@end*/`)
      .replace(EXPORT, '');
    code = `${banner('i18n.js')}\n${head.trim()}\n\n${code}`;
  }
  const head = [vendor, kit].filter(Boolean).join('\n');
  if (head) {
    code = `${head}\n${code}`;
  }
  return {
    css: css.replace(/<\/style/gi, '<\\/style'),
    js: code.replace(/<\/script/gi, '<\\/script'),
  };
}

export function inlinePage(html, css, js, src) {
  if (!LINK_TAG.test(html) || !SCRIPT_TAG.test(html)) {
    throw new Error(`${src}: expected app.css / app.js tags are missing`);
  }
  return html
    .replace(LINK_TAG, () => `<style>\n${css}\n</style>`)
    .replace(SCRIPT_TAG, () => `<script type="module">\n${js}\n</script>`)
    .replace(
      '<head>',
      () =>
        `<head>\n    <!-- Generated by tools/build.mjs from ${src}, styles (STYLES), vendors (VENDORS), kit (KIT), i18n.js, locales/*.json and panel modules (MODULES). Do not edit. -->`,
    );
}

/** Built pages { 'sidebar.html': html } without writing to disk. */
export function build() {
  const modules = MODULES.map((file) => ({ file, source: read(file) }));
  const sources = Object.fromEntries(listCss().map((f) => [f, read(f)]));
  const vendor = VENDORS.map((v) => {
    const { files, license } = readVendor(v);
    return bundleVendor(v, files, license);
  }).join('\n');
  const kit = bundleKit(
    KIT.map((file) => ({ file, source: readRoot(file) })),
    Object.fromEntries(VENDORS.map((v) => [`panel/${v.dir}/${v.entry}`, vendorVar(v)])),
  );
  const fromKit = Object.fromEntries(KIT.map((file) => [path.posix.relative('panel', file), KIT_VAR]));
  const { css, js } = prepareAssets(
    bundleStyles(STYLES, sources),
    bundleModules(modules, { externals: fromKit }),
    REQUESTS,
    { js: read('i18n.js'), catalogs: readCatalogs() },
    vendor,
    kit,
  );
  return Object.fromEntries(
    PAGES.map(([src, out]) => {
      return [out, inlinePage(read(src), css, js, src)];
    }),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [out, html] of Object.entries(build())) {
    writeFileSync(path.join(panel, out), html);
    console.log(`panel/${out}: ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
  }
}
