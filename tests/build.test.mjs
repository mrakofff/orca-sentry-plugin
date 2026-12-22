import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  KIT,
  LAYERS,
  MODULES,
  PAGES,
  STYLES,
  banner,
  build,
  bundleKit,
  bundleModules,
  bundleStyles,
  inlinePage,
  listCss,
  prepareAssets,
  readCatalogs,
} from '../tools/build.mjs';
import { REQUESTS } from '../worker/protocol.mjs';

const HTML =
  '<html><head></head><body><link rel="stylesheet" href="app.css" /><script type="module" src="app.js"></script></body></html>';

test('build: one page per PAGES entry, the build is deterministic', () => {
  const pages = build();
  assert.deepEqual(
    Object.keys(pages),
    PAGES.map(([, out]) => out),
  );
  assert.deepEqual(build(), pages, 'the build is deterministic');
});

test('build: each source is a block under its own banner, in the order of STYLES, vendors, kit, i18n.js and MODULES', () => {
  for (const [out, html] of Object.entries(build())) {
    const order = [...html.matchAll(/^\/\* ==== (\S+) ==== \*\/$/gm)].map((m) => m[1].replace(/^panel\//, ''));
    const vendors = order.filter((f) => f.startsWith('vendor/'));
    const kit = order.filter((f) => f.startsWith('kit/'));
    assert.deepEqual(
      order.filter((f) => !f.startsWith('vendor/') && !f.startsWith('kit/')),
      [...STYLES.map(([, f]) => f), 'i18n.js', ...MODULES],
      `${out}: banners`,
    );
    assert.deepEqual(kit, KIT, `${out}: kit — in KIT order, paths from the repo root`);
    const vendorsAt = order.indexOf(vendors[0]);
    assert.deepEqual(order.slice(vendorsAt, vendorsAt + vendors.length), vendors, `${out}: vendors are contiguous`);
    assert.deepEqual(
      order.slice(vendorsAt + vendors.length, vendorsAt + vendors.length + kit.length),
      kit,
      `${out}: kit right after the vendors`,
    );
    assert.ok(order.indexOf('i18n.js') === vendorsAt + vendors.length + kit.length, `${out}: i18n.js right after kit`);
  }
  assert.equal(banner('views/issues.js'), '/* ==== panel/views/issues.js ==== */');
  assert.equal(banner('kit/panel/store.js'), '/* ==== kit/panel/store.js ==== */');
});

test('build: module source formatting is preserved — the module body in the build matches the file without import/export', () => {
  const html = build()['sidebar.html'];
  const source = readFileSync(new URL('../panel/views/issues.js', import.meta.url), 'utf8');
  const body = source
    .replace(/^import\b[^;]*?\bfrom\s+'[^']+';[ \t]*\r?\n/gm, '')
    .replace(/^export (?=(?:async function|function|const|let|class)\b)/gm, '')
    .trim();
  assert.ok(html.includes(`${banner('views/issues.js')}\n${body}\n`), 'views/issues.js — as in the source');
});

test('build: the page is self-contained — no external app.css/app.js, the protocol is substituted', () => {
  const html = build()['sidebar.html'];
  assert.doesNotMatch(html, /href="app\.css"|src="app\.js"/);
  assert.match(html, /<style>[\s\S]*--orca-background[\s\S]*<\/style>/);
  assert.ok(html.includes(`/*@protocol*/ ${JSON.stringify(REQUESTS)} /*@end*/`));
  assert.match(html, /Do not edit/);
});

test('build: </style and </script inside sources are escaped', () => {
  const { css, js } = prepareAssets(
    'a::after { content: "</style>" }',
    'const R = /*@protocol*/ {} /*@end*/\nconst s = "</SCRIPT>"',
    { ping: 'ping' },
  );
  const html = inlinePage(HTML, css, js, 'x.html');
  assert.equal(html.match(/<\/style/gi).length, 1);
  assert.equal(html.match(/<\/script/gi).length, 1);
  assert.ok(html.includes('<\\/style>') && html.includes('"<\\/script>"'));
  assert.ok(js.includes('/*@protocol*/ {"ping":"ping"} /*@end*/'));
});

test('build: fails if the source lacks the expected tags or placeholder', () => {
  assert.throws(() => inlinePage('<html><head></head></html>', '', '', 'bad.html'), /bad\.html/);
  assert.throws(() => prepareAssets('', 'const R = {}'), /placeholder/);
});

test('build: i18n.js and all translation catalogs are inlined into every built page', () => {
  const catalogs = readCatalogs();
  for (const [out, html] of Object.entries(build())) {
    assert.doesNotMatch(html, /src="i18n\.js"/, `${out}: no external i18n.js`);
    assert.match(html, /function pickLocale\(/, `${out}: i18n.js inside`);
    assert.doesNotMatch(html, /^export /m, `${out}: export stripped`);
    const embedded = html.match(/\/\*@catalogs\*\/ ([\s\S]*?) \/\*@end\*\//);
    assert.deepEqual(JSON.parse(embedded[1]), catalogs, out);
    assert.ok(html.indexOf('function pickLocale(') < html.indexOf('const REQ ='), `${out}: i18n.js before app.js`);
  }
});

const panelDir = new URL('../panel/', import.meta.url);
const listJs = (dir) =>
  readdirSync(new URL(`${dir}/`, panelDir))
    .filter((f) => f.endsWith('.js'))
    .map((f) => `${dir}/${f}`);

test('build: MODULES — all modules of core/, views/ and layouts/ plus shell.js and app.js, nothing extra; entry last', () => {
  const onDisk = [...listJs('core'), ...listJs('views'), ...listJs('layouts'), 'shell.js', 'app.js'].sort();
  assert.deepEqual([...MODULES].sort(), onDisk, 'a new module is a line in MODULES (tools/build.mjs)');
  assert.equal(MODULES.at(-1), 'app.js');
});

test('build: a panel module is at most 700 lines (single responsibility)', () => {
  for (const file of MODULES) {
    const lines = readFileSync(new URL(file, panelDir), 'utf8').split('\n').length;
    assert.ok(lines <= 700, `panel/${file}: ${lines} lines`);
  }
});

test('build: import/export are stripped, module code is one piece without duplicate names', () => {
  const html = build()['sidebar.html'];
  assert.doesNotMatch(html, /^import\b/m, 'import stripped');
  assert.doesNotMatch(html, /^export\b/m, 'export stripped');
  const modules = [
    {
      file: 'core/a.js',
      source: "import { b } from './b.js';\nimport { t } from '../i18n.js';\nexport const a = () => b();\n",
    },
    { file: 'core/b.js', source: 'export function b() {}\nexport async function c() {}\n' },
  ];
  const code = bundleModules(modules);
  assert.equal(
    code,
    '/* ==== panel/core/a.js ==== */\nconst a = () => b();\n\n/* ==== panel/core/b.js ==== */\nfunction b() {}\nasync function c() {}\n',
  );
  assert.throws(
    () => bundleModules([...modules, { file: 'views/x.js', source: 'const a = 1;\n' }]),
    /a already declared in core\/a\.js/,
  );
  assert.throws(
    () => bundleModules([{ file: 'views/x.js', source: "import { z } from '../core/z.js';\n" }]),
    /not in MODULES/,
  );
});

// Import graph (ADR 0014 item 8): nodes are panel modules (MODULES, i18n.js) and kit (KIT), edges are their imports; paths from the repo root.
const repoRoot = new URL('../', import.meta.url);
const IMPORT_SPEC = /^\s*import\b[^;'"`]*?\bfrom\s+'([^']+)'|^\s*import\s+'([^']+)'/gm;

const importGraph = () => {
  const files = [...MODULES.map((m) => `panel/${m}`), 'panel/i18n.js', ...KIT];
  return new Map(
    files.map((file) => {
      const source = readFileSync(new URL(file, repoRoot), 'utf8');
      const deps = [...source.matchAll(IMPORT_SPEC)].map((m) =>
        path.posix.join(path.posix.dirname(file), m[1] ?? m[2]),
      );
      return [file, deps];
    }),
  );
};

/** The first cycle of the graph (Map node → dependencies) as a chain a → b → … → a; null if there are no cycles. */
function findCycle(graph) {
  const state = new Map(); // 1 — being visited, 2 — done
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      if (state.get(dep) === 1) {
        return [...stack.slice(stack.indexOf(dep)), dep];
      }
      if (!state.has(dep)) {
        const cycle = visit(dep);
        if (cycle) {
          return cycle;
        }
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };
  for (const node of graph.keys()) {
    if (!state.has(node)) {
      const cycle = visit(node);
      if (cycle) {
        return cycle;
      }
    }
  }
  return null;
}

test('findCycle: finds a cycle and a self-import, does not complain about a diamond', () => {
  const g = (o) => new Map(Object.entries(o));
  assert.deepEqual(findCycle(g({ a: ['b'], b: ['c'], c: ['a'] })), ['a', 'b', 'c', 'a']);
  assert.deepEqual(findCycle(g({ a: ['a'] })), ['a', 'a']);
  assert.equal(findCycle(g({ a: ['b', 'c'], b: ['d'], c: ['d'], d: [] })), null);
});

test('panel import graph: no cycles; an import resolves to a known module (kit takes nothing from the plugin — kit-boundary)', () => {
  const graph = importGraph();
  for (const [file, deps] of graph) {
    for (const dep of deps) {
      assert.ok(
        graph.has(dep) || dep.startsWith('panel/vendor/'),
        `${file}: import ${dep} — the module is not in MODULES/KIT`,
      );
    }
  }
  const cycle = findCycle(graph);
  assert.equal(cycle, null, `import cycle: ${cycle?.join(' → ')}`);
});

test('panel import graph: in MODULES a dependency comes before its dependent', () => {
  const order = MODULES.map((m) => `panel/${m}`);
  const late = [];
  for (const [file, deps] of importGraph()) {
    for (const dep of deps.filter((d) => order.includes(d) && order.includes(file))) {
      if (order.indexOf(dep) > order.indexOf(file)) {
        late.push(`${file} → ${dep}`);
      }
    }
  }
  assert.deepEqual(late, []);
});

test('build: concatenation order — the top-level code of the built page runs without ReferenceError/TDZ', () => {
  // A const of one module needed by another at evaluation time must not be in the TDZ. Run everything before the start in app.js (DOM
  // is already used there): top-level const and function bodies do not touch document/window.
  const script = build()['sidebar.html'].match(/<script type="module">\n([\s\S]*)\n<\/script>/)[1];
  const marker = 'router.mount(() => layout.show(router.current));';
  assert.ok(script.includes(marker), 'start marker in app.js');
  assert.doesNotThrow(() => new Function(script.slice(0, script.indexOf(marker)))());
});

test('panel: modules have no import side effects — they load in Node without a DOM', async (ctx) => {
  ctx.mock.method(console, 'warn', () => {}); // translation catalogs are empty in the sources — t() warns about keys
  for (const file of MODULES.filter((f) => f !== 'app.js')) {
    await import(new URL(file, panelDir));
  }
});

const readPanel = (file) => readFileSync(new URL(file, panelDir), 'utf8');
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const cssSources = () => Object.fromEntries(STYLES.map(([, file]) => [file, readPanel(file)]));

test('build: STYLES — all .css under panel/, nothing extra; layers declared, theme first, layout last', () => {
  assert.deepEqual(
    STYLES.map(([, f]) => f).sort(),
    listCss().sort(),
    'a new .css is a line in STYLES (tools/build.mjs)',
  );
  assert.equal(new Set(STYLES.map(([, f]) => f)).size, STYLES.length, 'a file is in exactly one layer');
  assert.equal(LAYERS[0], 'theme');
  assert.equal(LAYERS.at(-1), 'layout');
  const rank = STYLES.map(([layer]) => LAYERS.indexOf(layer));
  assert.ok(!rank.includes(-1), 'the layer of a STYLES entry is in LAYERS');
  assert.deepEqual(
    rank,
    [...rank].sort((a, b) => a - b),
    'files go by layer — concatenation order = cascade order',
  );
  for (const layer of LAYERS) {
    assert.ok(
      STYLES.some(([l]) => l === layer),
      `layer ${layer} has no files`,
    );
  }
});

test('build: layer order is declared once on the first line, each file is in one @layer, no rules outside layers', () => {
  const css = build()['sidebar.html'].match(/<style>\n([\s\S]*?)\n<\/style>/)[1];
  assert.ok(css.startsWith(`@layer ${LAYERS.join(', ')};\n`));
  assert.equal(css.match(/@layer [\w, ]+;/g).length, 1, 'layer order — a single declaration');
  const blocks = [...css.matchAll(/^@layer (\w+) \{$/gm)].map((m) => m[1]);
  assert.deepEqual(
    blocks,
    STYLES.map(([layer]) => layer),
  );
  // Top level (bracket depth 0) — only @layer statements and their blocks.
  let depth = 0;
  let head = '';
  const tops = [];
  for (const ch of stripComments(css)) {
    if (ch === '{' && depth++ === 0) {
      tops.push(head.trim());
      head = '';
    } else if (ch === '}') {
      depth--;
    } else if (depth === 0) {
      head += ch;
    }
  }
  assert.equal(depth, 0, 'brackets are balanced');
  assert.equal(head.trim().replace(/@layer [\w, ]+;/, ''), '', 'nothing after the blocks');
  assert.ok(
    tops.every((t) => /^(?:@layer [\w, ]+;\s*)?@layer \w+$/.test(t)),
    `unlayered rules: ${tops}`,
  );
  for (const [, file] of STYLES) {
    assert.doesNotMatch(
      readPanel(file),
      /@layer|@import|@scope/,
      `${file}: build adds the layer, @import/@scope are not needed`,
    );
  }
});

test('build: a .css outside STYLES and a STYLES entry without a file are build errors', () => {
  const sources = { 'styles/a.css': 'a {}', 'views/b.css': 'b {}' };
  assert.equal(
    bundleStyles(
      [
        ['theme', 'styles/a.css'],
        ['views', 'views/b.css'],
      ],
      sources,
      ['theme', 'views'],
    ),
    '@layer theme, views;\n\n/* ==== panel/styles/a.css ==== */\n@layer theme {\na {}\n}\n\n/* ==== panel/views/b.css ==== */\n@layer views {\nb {}\n}\n',
  );
  const one = [['theme', 'styles/a.css']];
  assert.throws(() => bundleStyles(one, sources, ['theme']), /views\/b\.css: \.css without a STYLES entry/);
  assert.throws(
    () => bundleStyles([...one, ['theme', 'styles/gone.css']], sources, ['theme']),
    /gone\.css: STYLES entry/,
  );
  assert.throws(() => bundleStyles([['nope', 'styles/a.css']], sources, ['theme']), /layer 'nope'/);
  assert.throws(() => bundleStyles([...one, ...one], sources, ['theme']), /twice/);
});

test('build: a style file is at most 400 lines (single area)', () => {
  for (const [, file] of STYLES) {
    const lines = readPanel(file).split('\n').length;
    assert.ok(lines <= 400, `panel/${file}: ${lines} lines`);
  }
});

test('styles: color and --orca-* only in the theme layer; variables are declared by theme.css and tokens.css', () => {
  const NAMED =
    /\b(white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|silver|navy|teal|maroon|olive|lime|aqua|fuchsia|brown|gold|cyan|magenta)\b/i;
  // --lvl is a parameter of one component (.issue sets the level stripe color), not a token: declared where it is used.
  const LOCAL_VARS = new Set(['--lvl']);
  for (const [layer, file] of STYLES) {
    const css = stripComments(readPanel(file));
    if (file !== 'styles/theme.css') {
      assert.doesNotMatch(css, /--orca-/, `${file}: --orca-* only in theme.css`);
      assert.doesNotMatch(
        css,
        /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i,
        `${file}: color literal`,
      );
      const values = [...css.matchAll(/:\s*([^;{}]+)[;}]/g)].map((m) => m[1]).join('\n');
      assert.doesNotMatch(values, NAMED, `${file}: named color`);
    }
    if (layer !== 'theme' && layer !== 'tokens') {
      const declared = [...css.matchAll(/(?:^|[;{\s])(--[\w-]+)\s*:/g)]
        .map((m) => m[1])
        .filter((v) => !LOCAL_VARS.has(v));
      assert.deepEqual(declared, [], `${file}: variables are declared only by theme.css and tokens.css`);
    }
  }
  assert.ok(cssSources()['styles/theme.css'].includes('--orca-background'));
});

const rootDir = new URL('../', import.meta.url);
const kitFiles = readdirSync(new URL('kit/panel/', rootDir))
  .filter((f) => f.endsWith('.js'))
  .map((f) => `kit/panel/${f}`);

test('build: KIT — all files of kit/panel/, nothing extra; kit/worker is reserved and empty; a module is ≤ 400 lines', () => {
  assert.deepEqual([...KIT].sort(), kitFiles.sort(), 'a new kit module is a line in KIT (tools/build.mjs)');
  // git does not store an empty directory: kit/worker is either absent or empty.
  assert.deepEqual(
    readdirSync(new URL('kit/', rootDir)).includes('worker') ? readdirSync(new URL('kit/worker/', rootDir)) : [],
    [],
  );
  for (const file of KIT) {
    const lines = readFileSync(new URL(file, rootDir), 'utf8').split('\n').length;
    assert.ok(lines <= 400, `${file}: ${lines} lines`);
  }
});

test('kit: modules load in Node without a DOM or window', async () => {
  for (const file of KIT) {
    await import(new URL(file, rootDir));
  }
});

test('build: imports from externals are stripped, names go in one destructuring; aliases, default and conflicts are errors', () => {
  const ext = { externals: { '../kit/panel/c.js': '__kit', '../kit/panel/q.js': '__kit' } };
  const a = {
    file: 'views/a.js',
    source: "import {\n  Outlet,\n  Component,\n} from '../../kit/panel/c.js';\nexport class A extends Component {}\n",
  };
  const b = {
    file: 'app.js',
    source:
      "import { Component } from '../kit/panel/c.js';\nimport { createStore } from '../kit/panel/q.js';\nconst s = 1;\n",
  };
  assert.equal(
    bundleModules([a, b], ext),
    'const { Component, Outlet, createStore } = __kit;\n\n/* ==== panel/views/a.js ==== */\nclass A extends Component {}\n\n/* ==== panel/app.js ==== */\nconst s = 1;\n',
  );
  const one = (source) => bundleModules([{ file: 'app.js', source }], ext);
  assert.throws(() => one("import { Component as C } from '../kit/panel/c.js';\n"), /alias 'Component as C'/);
  assert.throws(() => one("import Component from '../kit/panel/c.js';\n"), /only \{ names \}/);
  assert.throws(() => one("import * as k from '../kit/panel/c.js';\n"), /only \{ names \}/);
  assert.throws(() => one("import { x } from '../kit/panel/other.js';\n"), /not in MODULES/);
  // TOP_DECL does not see the destructuring — without pre-registration a kit name and a panel top-level name would give a SyntaxError.
  assert.throws(
    () => bundleModules([a, { file: 'core/x.js', source: 'function Outlet() {}\n' }], ext),
    /core\/x\.js: Outlet already declared in \.\.\/kit\/panel\/c\.js/,
  );
  assert.throws(
    () => bundleModules([{ file: 'core/x.js', source: 'const Component = 1;\n' }, a], ext),
    /Component already declared/,
  );
  assert.throws(
    () =>
      bundleModules([a, { file: 'app.js', source: "import { Outlet } from '../kit/panel/q.js';\nconst k = 1;\n" }], {
        externals: { '../kit/panel/c.js': '__kit', '../kit/panel/q.js': '__other' },
      }),
    /Outlet already declared/,
  );
});

test('build: bundleKit — its own __kit scope, the vendor via destructuring at the top, duplicate names and an unknown export are errors', () => {
  const ext = { 'panel/vendor/v/index.js': '__vendor_v' };
  const code = bundleKit(
    [
      { file: 'kit/panel/a.js', source: 'export function a() {}\nexport const B = 1;\n' },
      {
        file: 'kit/panel/q.js',
        source: "import { V } from '../../panel/vendor/v/index.js';\nexport class Q extends V {}\n",
      },
    ],
    ext,
  );
  assert.equal(
    code,
    'const __kit = (() => {\nconst { V } = __vendor_v;\n\n/* ==== kit/panel/a.js ==== */\nfunction a() {}\nconst B = 1;\n\n/* ==== kit/panel/q.js ==== */\nclass Q extends V {}\n\nreturn { a, B, Q };\n})();\n',
  );
  assert.throws(
    () =>
      bundleKit(
        [
          { file: 'kit/panel/a.js', source: 'export function a() {}\n' },
          { file: 'kit/panel/b.js', source: 'const a = 1;\n' },
        ],
        ext,
      ),
    /a already declared in kit\/panel\/a\.js/,
  );
  assert.throws(
    () => bundleKit([{ file: 'kit/panel/a.js', source: 'const a = 1;\nexport { a };\n' }], ext),
    /export\/import not in the form/,
  );
  assert.throws(
    () =>
      bundleKit([{ file: 'kit/panel/a.js', source: "import { V as W } from '../../panel/vendor/v/index.js';\n" }], ext),
    /alias/,
  );
  assert.throws(
    () => bundleKit([{ file: 'kit/panel/a.js', source: "import { x } from '../../panel/core/dom.js';\n" }], ext),
    /not in MODULES/,
    'kit does not import the plugin',
  );
});

test('build: in the page kit is a separate scope: kit internal names are not visible to the panel, the vendor does not leak out', () => {
  const script = build()['sidebar.html'].match(/<script type="module">\n([\s\S]*)\n<\/script>/)[1];
  const marker = 'router.mount(() => layout.show(router.current));';
  const kit = new Function(`${script.slice(0, script.indexOf(marker))}\nreturn __kit;`)();
  assert.deepEqual(
    Object.keys(kit).sort(),
    [
      'Component',
      'Outlet',
      'connectDevtools',
      'connectQueryDevtools',
      'createLogger',
      'createQueryKit',
      'createStore',
      'isSerializable',
      'report',
      'retryByCode',
    ].sort(),
  );
  const s = kit.createStore({ n: 1 }, { name: 't' });
  s.set({ n: 2 });
  assert.equal(s.get().n, 2);
  const probe = new Function(
    `${script.slice(0, script.indexOf(marker))}\nreturn [typeof lossless, typeof QueryClient, typeof compact, typeof resultReader];`,
  )();
  assert.deepEqual(probe, ['undefined', 'undefined', 'undefined', 'undefined'], 'kit and vendor names are not global');
});
