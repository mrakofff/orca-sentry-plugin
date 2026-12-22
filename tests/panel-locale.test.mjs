import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { build } from '../tools/build.mjs';
import { REQUESTS } from '../worker/protocol.mjs';
import { FakeEl, installFakePage } from './helpers/fake-page.mjs';

// Run the bundled app so the real catalogs, cached labels and worker messages are all exercised.
for (const [page, html] of Object.entries(build())) {
  test(`${page}: follows the Orca language on startup, theme delivery and focus`, async (ctx) => {
    const { doc, slots } = installFakePage();
    doc.documentElement = new FakeEl('html');
    doc.removeEventListener = () => {};
    const tab = page === 'tab-built.html';
    const reported = [];
    const window = new FakeEl();
    window.innerWidth = 1200;
    window.orca = {
      locale: 'en-US',
      on: (name, fn) => window.addEventListener(name, fn),
      document: tab ? { get: async () => null } : undefined,
      plugin: {
        async request(name, input) {
          if (name === REQUESTS.notifyLocale) {
            reported.push(input.locale);
          }
          if (name === REQUESTS.connectionsList) {
            return { activeId: 'c1', connections: [{ id: 'c1', name: 'Demo' }] };
          }
          return name === REQUESTS.issuesList ? { items: [], next: null } : {};
        },
      },
    };
    const script = html.match(/<script type="module">\n([\s\S]*)\n<\/script>/)[1];
    const { layout, query } = runInNewContext(`${script}\n;({layout, query})`, {
      document: doc,
      window,
      Node: globalThis.Node,
      MutationObserver: class {
        observe() {}
      },
      getComputedStyle: () => ({ backgroundColor: 'rgb(0,0,0)' }),
      // Long-lived query cache timers must not keep the test process alive.
      setTimeout: (...args) => setTimeout(...args).unref(),
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      URLSearchParams,
      console,
    });
    ctx.after(() => {
      for (const slot of Object.values(layout.outlets)) {
        slot.clear();
      }
      query.destroy();
    });
    const list = tab ? slots.side : slots.main;
    await setImmediate();
    assert.match(list.text, /24 hours/);
    window.orca.locale = 'zh-CN';
    window.emit('theme');
    await setImmediate();
    assert.equal(doc.documentElement.lang, 'zh');
    assert.match(list.text, /24 小时/);
    assert.match(list.text, /立即检查/);
    window.orca.locale = 'zh-Hant';
    window.emit('focus');
    window.emit('focus');
    await setImmediate();
    assert.equal(doc.documentElement.lang, 'zh-Hant');
    assert.match(list.text, /24 小時/);
    assert.match(list.text, /立即檢查/);
    assert.deepEqual(reported, ['en', 'zh', 'zh-Hant']);
  });
}
