import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { Outlet } from '../kit/panel/component.js';
import { createQueryKit } from '../kit/panel/query.js';
import { createStore } from '../kit/panel/store.js';
import { REQUESTS } from '../worker/protocol.mjs';
import { FakeEl, installFakePage } from './helpers/fake-page.mjs';

const { doc, slots } = installFakePage();
console.warn = () => {};
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  const timer = realSetTimeout(fn, ms, ...rest);
  if (ms > 1000) {
    timer.unref();
  }
  return timer;
};
const toastsEl = new FakeEl('div');
doc.querySelector = (sel) => (sel === '#toasts' ? toastsEl : null);
doc.querySelectorAll = (sel) => (sel.includes('.overlay') ? doc.body.querySelectorAll('.overlay') : []);
doc.removeEventListener = () => {};

const { REQ } = await import('../panel/core/transport.js');
Object.assign(REQ, REQUESTS);
const { cardState, keys, listState, notifyState, timeoutOf } = await import('../panel/core/queries.js');
const { connState } = await import('../panel/core/conn.js');
const { createRouter } = await import('../panel/core/router.js');
const { FixButton, fixState, openFixForm } = await import('../panel/views/fix.js');

globalThis.window = { innerWidth: 1200 };

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const fail = (code, text = 'boom') => Object.assign(new Error(`[${code}] ${text}`), { code });
const CONN = { id: 'c1', name: 'Self', url: 'https://sentry.example', org: 'acme' };
const ISSUE = { id: '10', shortId: 'WEB-1A' };
const DEFAULTS = {
  available: true,
  reason: null,
  agents: ['claude', 'codex', 'none'],
  agent: 'claude',
  chatAgents: ['claude', 'codex'],
  name: 'sentry/web-1a',
  prompt: 'DEFAULT PROMPT',
};
const OK = { available: true, reason: null };

const kits = [];
after(() => {
  for (const kit of kits) {
    kit.destroy();
  }
});

function setup(handlers = {}) {
  const calls = [];
  const all = {
    [REQ.fixCheck]: () => OK,
    [REQ.fixDefaults]: () => DEFAULTS,
    [REQ.fixSetSurface]: (input) => input,
    [REQ.linksList]: () => ({ items: [], current: 'ws-new' }),
    ...handlers,
  };
  const request = async (name, input, timeoutMs) => {
    calls.push([name, input, timeoutMs]);
    return all[name](input, calls.filter((c) => c[0] === name).length);
  };
  const query = createQueryKit({ request, timeoutOf, focus: false });
  kits.push(query);
  const ctx = Object.freeze({
    query,
    request,
    router: createRouter('issues'),
    stores: {
      ui: createStore({ refreshKeys: {} }, { name: 'ui' }),
      card: createStore({ ...cardState(), connectionId: 'c1' }, { name: 'card' }),
      list: createStore(listState(), { name: 'list' }),
      conn: createStore(connState(), { name: 'conn' }),
      notify: createStore(notifyState(), { name: 'notify' }),
    },
  });
  query.client.setQueryData(keys.connections(), { connections: [CONN], activeId: 'c1' });
  const of = (name) => calls.filter((c) => c[0] === name);
  return { ctx, calls, of, query };
}

const reset = () => {
  slots.main.replaceChildren();
  toastsEl.replaceChildren();
  doc.body.replaceChildren();
};
const toastTexts = () => toastsEl.children.map((t) => t.querySelector('.grow').text);
const findAll = (node, pred) => [...(pred(node) ? [node] : []), ...node.children.flatMap((c) => findAll(c, pred))];
const overlays = () => doc.body.querySelectorAll('.overlay');

/** The fake DOM does not toggle grouped radio buttons or bubble change events. */
function form() {
  const overlay = overlays()[0];
  const root = overlay.children[0];
  const [name] = findAll(root, (n) => n.tag === 'input');
  const [agent] = findAll(root, (n) => n.tag === 'select');
  const [chat, terminal] = findAll(root, (n) => n.attrs?.type === 'radio');
  const [prompt] = findAll(root, (n) => n.tag === 'textarea');
  const buttons = findAll(root, (n) => n.tag === 'button');
  return {
    root,
    name,
    agent,
    chat,
    terminal,
    selectAgent(value) {
      agent.value = value;
      agent.emit('change');
      root.emit('change');
    },
    selectSurface(radio) {
      chat.checked = radio === chat;
      terminal.checked = radio === terminal;
      radio.emit('change');
      root.emit('change');
    },
    prompt,
    buttons,
    status: overlay.querySelector('.dialog-status'),
    submit: () => root.emit('submit', { preventDefault() {} }),
  };
}

// The jsdom-free fake does not mirror textarea text / select state into `.value`: the test sets what a person would have typed.
const fill = (f, { name = DEFAULTS.name, agent = DEFAULTS.agent, prompt = DEFAULTS.prompt } = {}) => {
  f.name.value = name;
  f.agent.value = agent;
  f.prompt.value = prompt;
};

const closeForm = () => {
  for (const o of overlays()) {
    o.dispose?.();
    o.remove();
  }
};

test('fixState: disabled until the check says "available"; each reason has its own hint', () => {
  assert.equal(fixState(undefined).enabled, false);
  assert.equal(fixState({ data: undefined, error: new Error('x') }).enabled, false);
  assert.equal(fixState({ data: OK }).enabled, true);
  const off = (reason) => fixState({ data: { available: false, reason } });
  assert.equal(off('no_method').enabled, false);
  assert.equal(off('no_consent').enabled, false);
  assert.notEqual(off('no_method').title, off('no_consent').title, 'a different hint for a different reason');
  assert.notEqual(off('no_consent').title, fixState({ data: OK }).title);
  assert.equal(off('something_new').enabled, false, 'an unknown reason still disables');
});

test('FixButton: off while loading and on an unavailable check, on when available; a later "available" re-enables it', async () => {
  reset();
  const check = { value: { available: false, reason: 'no_consent' } };
  const { ctx, query } = setup({ [REQ.fixCheck]: () => check.value });
  const main = new Outlet(slots.main, 'main');
  main.show(FixButton, ctx, { issue: ISSUE, connectionId: 'c1' });
  assert.equal(main.current.root.disabled, true, 'disabled before the answer');
  await tick();
  assert.equal(main.current.root.disabled, true, 'no permission → disabled, with a hint');
  assert.ok(main.current.root.title, 'the hint is in the title');
  // The permission is granted later: the next re-check (focus / card draw) turns the button on without reloading the panel.
  check.value = OK;
  await query.fetch(keys.fixCheck(), { staleTime: 0 });
  await tick();
  assert.equal(main.current.root.disabled, false);
  main.clear();
});

test('FixButton: a failed check keeps the button off and the rest of the card alone', async () => {
  reset();
  const { ctx } = setup({
    [REQ.fixCheck]: () => {
      throw fail('timeout', 'slow');
    },
  });
  const main = new Outlet(slots.main, 'main');
  main.show(FixButton, ctx, { issue: ISSUE, connectionId: 'c1' });
  await tick();
  assert.equal(main.current.root.disabled, true);
  main.clear();
});

test('opening the form selects Chat by default and never launches until Start', async () => {
  reset();
  const { ctx, of } = setup();
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  assert.deepEqual(of(REQ.fixDefaults)[0][1], { connectionId: 'c1', issueId: '10' });
  assert.equal(overlays().length, 1, 'the form is open');
  const f = form();
  assert.equal(f.name.attrs.value, 'sentry/web-1a');
  assert.equal(f.prompt.children[0].text, 'DEFAULT PROMPT', 'the prompt is shown in an editable textarea');
  assert.equal(f.agent.children.length, 3, 'Claude Code / Codex / none');
  assert.equal(f.terminal.checked, false);
  assert.equal(f.chat.checked, true);
  assert.equal(f.chat.disabled, false);
  assert.deepEqual(of(REQ.fixSetSurface), []);
  await tick();
  assert.deepEqual(of(REQ.fixStart), [], 'no launch without Start');
  closeForm();
  await tick();
  assert.deepEqual(of(REQ.fixStart), [], 'Cancel does not launch either');
});

test('manual changes are remembered on cancel, including switching back to Chat', async () => {
  reset();
  let preferredSurface;
  const { ctx, of } = setup({
    [REQ.fixDefaults]: () => ({ ...DEFAULTS, preferredSurface }),
    [REQ.fixSetSurface]: ({ surface }) => {
      preferredSurface = surface;
    },
  });
  const open = () => openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  await open();
  let f = form();
  f.selectSurface(f.terminal);
  closeForm();
  await open();
  f = form();
  assert.equal(f.terminal.checked, true);
  f.selectSurface(f.chat);
  closeForm();
  await open();
  assert.equal(form().chat.checked, true);
  assert.deepEqual(
    of(REQ.fixSetSurface).map(([, data]) => data),
    [{ surface: 'terminal' }, { surface: 'chat' }],
  );
  assert.deepEqual(of(REQ.fixStart), []);
  closeForm();
});

test('Start sends exactly what the form holds (trimmed name, edited prompt), then a toast and a links re-read', async () => {
  reset();
  const { ctx, of, query } = setup({
    [REQ.fixStart]: () => ({ workspaceId: 'ws-new', name: 'fix/mine', agent: 'codex', linked: true }),
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f, { name: '  fix/mine  ', agent: 'codex', prompt: 'my edited prompt' });
  f.selectSurface(f.terminal);
  f.submit();
  await tick();
  assert.deepEqual(of(REQ.fixStart), [
    [
      REQ.fixStart,
      {
        connectionId: 'c1',
        issueId: '10',
        name: 'fix/mine',
        agent: 'codex',
        surface: 'terminal',
        prompt: 'my edited prompt',
      },
      120000,
    ],
  ]);
  assert.equal(overlays().length, 0, 'the form is closed');
  assert.equal(toastTexts().length, 1);
  assert.ok(toastTexts()[0].includes('fix.started'), 'a success toast');
  assert.ok(of(REQ.linksList).length >= 1, 'the links are re-read: the issue shows as linked');
  assert.deepEqual(query.get(keys.links('c1')), { items: [], current: 'ws-new' });
});

test('switching agents offers only supported surfaces and preserves the prompt and chat preference', async () => {
  reset();
  const { ctx, of } = setup({
    [REQ.fixDefaults]: () => ({ ...DEFAULTS, chatAgents: ['claude'] }),
    [REQ.fixStart]: () => ({ workspaceId: 'w', name: 'n', agent: 'claude', surface: 'chat', linked: true }),
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f, { prompt: 'draft' });
  f.selectAgent('codex');
  assert.equal(f.chat.disabled, true);
  assert.equal(f.terminal.checked, true);
  f.selectAgent('none');
  assert.equal(f.root.querySelector('.surface-row').parent.hidden, true);
  assert.equal(f.prompt.parent.hidden, true);
  f.selectAgent('claude');
  assert.equal(f.root.querySelector('.surface-row').parent.hidden, false);
  assert.equal(f.prompt.parent.hidden, false);
  assert.equal(f.chat.disabled, false);
  assert.equal(f.chat.checked, true);
  assert.deepEqual(of(REQ.fixStart), []);
  assert.deepEqual(of(REQ.fixSetSurface), [], 'automatic fallbacks leave the preference untouched');
  f.submit();
  await tick();
  assert.equal(of(REQ.fixStart)[0][1].surface, 'chat');
  assert.equal(of(REQ.fixStart)[0][1].prompt, 'draft');
  assert.deepEqual(toastTexts(), ['fix.started']);
});

test('an unconfirmed chat or terminal fallback warns once and refreshes links without retrying', async () => {
  for (const [surface, message] of [
    [null, 'fix.chatUnconfirmed'],
    ['terminal', 'fix.chatFallback'],
  ]) {
    reset();
    const { ctx, of } = setup({
      [REQ.fixStart]: () => ({ workspaceId: 'w', name: 'n', agent: 'claude', surface, linked: true }),
    });
    await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
    const f = form();
    fill(f);
    f.submit();
    await tick();
    assert.equal(overlays().length, 0);
    assert.equal(of(REQ.fixStart).length, 1);
    assert.equal(of(REQ.linksList).length, 1);
    assert.deepEqual(toastTexts(), [message]);
    assert.ok(toastsEl.children[0].cls.includes('warn'));
  }
});

test('no agent: the prompt and surface are not sent', async () => {
  reset();
  const { ctx, of } = setup({ [REQ.fixStart]: () => ({ workspaceId: 'w', name: 'n', agent: null, linked: true }) });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  f.selectAgent('none');
  f.submit();
  await tick();
  assert.deepEqual(of(REQ.fixStart)[0][1], { connectionId: 'c1', issueId: '10', name: 'sentry/web-1a', agent: 'none' });
});

test('a link that was not saved is a warning toast, not a failure', async () => {
  reset();
  const { ctx } = setup({
    [REQ.fixStart]: () => ({ workspaceId: 'w', name: 'n', agent: 'claude', surface: 'chat', linked: false }),
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  f.submit();
  await tick();
  assert.ok(toastTexts()[0].includes('fix.startedNoLink'));
  assert.ok(toastsEl.children[0].cls.includes('warn'));
});

test('permission denied at launch: one toast, the form closes, the button turns off, nothing is retried; a later re-check re-reads the host', async () => {
  reset();
  const { ctx, of, query } = setup({
    [REQ.fixStart]: () => {
      throw fail('fix_unavailable', 'no permission');
    },
  });
  const main = new Outlet(slots.main, 'main');
  main.show(FixButton, ctx, { issue: ISSUE, connectionId: 'c1' });
  await tick();
  assert.equal(main.current.root.disabled, false, 'the button was on');
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const checks = of(REQ.fixCheck).length;
  const f = form();
  fill(f);
  f.submit();
  await tick();
  assert.equal(of(REQ.fixStart).length, 1, 'one attempt, no retry loop');
  assert.equal(overlays().length, 0, 'the form is closed, not stuck busy');
  assert.equal(toastTexts().length, 1);
  assert.deepEqual(query.get(keys.fixCheck()), { available: false, reason: 'no_consent', maybeDenied: false });
  await tick();
  assert.equal(main.current.root.disabled, true, 'the button turns off');
  await tick(100);
  assert.equal(of(REQ.fixStart).length, 1, 'still one attempt after a while');
  assert.equal(of(REQ.fixCheck).length, checks, 'no automatic request either');
  // The permission is approved later: the next re-check (focus / form opening) asks the host again and turns the button on.
  await query.fetch(keys.fixCheck(), { staleTime: 0 });
  await tick();
  assert.equal(main.current.root.disabled, false);
  main.clear();
});

test('the agent failed after the worktree was created: one toast, the form closes (no retry on the taken name), the links are re-read', async () => {
  reset();
  const { ctx, of } = setup({
    [REQ.fixStart]: () => {
      throw fail('fix_agent_failed', 'The agent did not start in sentry/web-1a');
    },
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  f.submit();
  await tick();
  assert.equal(overlays().length, 0);
  assert.equal(of(REQ.fixStart).length, 1);
  assert.equal(toastTexts().length, 1);
  assert.ok(toastTexts()[0].includes('fix_agent_failed'));
  assert.ok(of(REQ.linksList).length >= 1, 'the issue shows as linked to the new worktree');
});

test('Enter in the name field or the agent select does not start the launch; in the prompt it is a line break; only Start submits', async () => {
  reset();
  const { ctx, of } = setup({ [REQ.fixStart]: () => ({ workspaceId: 'w', name: 'n', agent: 'claude', linked: true }) });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  const press = (target, key = 'Enter') => {
    const ev = { key, target, defaultPrevented: false, preventDefault: () => (ev.defaultPrevented = true) };
    f.root.emit('keydown', ev);
    return ev.defaultPrevented;
  };
  assert.equal(press({ tagName: 'INPUT' }), true, 'the implicit submit of the name field is cancelled');
  assert.equal(press({ tagName: 'SELECT' }), true);
  assert.equal(press({ tagName: 'TEXTAREA' }), false, 'a line break in the prompt');
  assert.equal(press({ tagName: 'BUTTON' }), false, 'Enter on a button still presses it');
  assert.equal(press({ tagName: 'INPUT' }, 'a'), false, 'other keys are untouched');
  await tick();
  assert.deepEqual(of(REQ.fixStart), [], 'nothing was sent');
  f.submit();
  await tick();
  assert.equal(of(REQ.fixStart).length, 1, 'the submit of the Start button sends it');
});

test('every text key the button and the form use exists in the real en and ru catalogs', async () => {
  reset();
  const read = (f) => JSON.parse(readFileSync(new URL(`../locales/${f}.json`, import.meta.url), 'utf8'));
  const flat = (tree, prefix = '', out = new Set()) => {
    for (const [k, v] of Object.entries(tree)) {
      if (v && typeof v === 'object') {
        flat(v, `${prefix}${k}.`, out);
      } else {
        out.add(`${prefix}${k}`);
      }
    }
    return out;
  };
  const catalogs = { en: flat(read('en')), ru: flat(read('ru')) };
  // Without a catalog `t` returns the key itself, so what the code asks for is visible as text.
  const used = new Set();
  const note = (text) => {
    if (typeof text === 'string' && /^(fix|error|common)\./.test(text)) {
      used.add(text);
    }
  };
  const states = [
    undefined,
    { error: new Error('x') },
    { data: OK },
    { data: { ...OK, maybeDenied: true } },
    { data: { available: false, reason: 'no_method' } },
    { data: { available: false, reason: 'no_consent' } },
    { data: { available: false, reason: 'surprise' } },
  ];
  for (const s of states) {
    note(fixState(s).title);
  }
  const { ctx } = setup({
    [REQ.fixStart]: () => ({ workspaceId: 'w', name: 'n', agent: 'claude', linked: false }),
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  f.submit();
  await tick();
  const texts = (node) => [node.value, ...node.children.flatMap(texts)];
  for (const text of [...texts(f.root), ...toastsEl.children.flatMap(texts)]) {
    note(text);
  }
  for (const id of DEFAULTS.agents) {
    note(`fix.agents.${id}`); // the option labels are built from the agent ids
  }
  note('fix.starting');
  note('fix.busy');
  note('fix.started');
  note('fix.startedNoLink');
  assert.ok(used.size >= 15, `the keys were collected (${used.size})`);
  for (const key of used) {
    assert.ok(catalogs.en.has(key), `en: ${key}`);
    assert.ok(catalogs.ru.has(key), `ru: ${key}`);
  }
  for (const code of ['fix_unavailable', 'fix_no_project', 'fix_failed', 'fix_agent_failed']) {
    assert.ok(catalogs.en.has(`error.${code}`) && catalogs.ru.has(`error.${code}`), code);
  }
});

test('another launch error stays in the form (status), the form is not stuck busy and Start can be pressed again', async () => {
  reset();
  let n = 0;
  const { ctx, of } = setup({
    [REQ.fixStart]: () => {
      n += 1;
      if (n === 1) {
        throw fail('invalid_params', 'The worktree name is not a valid git branch name');
      }
      return { workspaceId: 'w', name: 'fix/ok', agent: 'claude', linked: true };
    },
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f, { name: 'Bad Name' });
  f.submit();
  await tick();
  assert.equal(overlays().length, 1, 'the form stays open');
  assert.ok(f.status.text.includes('not a valid git branch name'), 'the worker error is shown in the form');
  assert.deepEqual(toastTexts(), [], 'not in a toast while the form is visible');
  fill(f, { name: 'fix/ok' });
  f.submit();
  await tick();
  assert.equal(of(REQ.fixStart).length, 2);
  assert.equal(overlays().length, 0);
});

test('opening the form when the worker says unavailable: a hint toast, no form, the button state follows', async () => {
  reset();
  const { ctx, of, query } = setup({
    [REQ.fixDefaults]: () => ({
      available: false,
      reason: 'no_method',
      agents: [],
      agent: null,
      name: null,
      prompt: null,
    }),
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  assert.equal(overlays().length, 0, 'no form');
  assert.equal(toastTexts().length, 1);
  assert.deepEqual(query.get(keys.fixCheck()), { available: false, reason: 'no_method', maybeDenied: false });
  assert.deepEqual(of(REQ.fixStart), []);
});

test('opening the form: a worker error (remote workspace) is a toast and no form', async () => {
  reset();
  const { ctx, of } = setup({
    [REQ.fixDefaults]: () => {
      throw fail('workspace_remote', 'Workspace "x" is on another host');
    },
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  assert.equal(overlays().length, 0);
  assert.equal(toastTexts().length, 1);
  assert.deepEqual(of(REQ.fixStart), []);
});

test('the form is not opened for another connection than the one the card was drawn for', async () => {
  reset();
  const { ctx, calls } = setup();
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'other' });
  assert.deepEqual(calls, []);
  assert.equal(overlays().length, 0);
});

test('a second Start for the same issue while one is running is refused, not sent', async () => {
  reset();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const { ctx, of } = setup({
    [REQ.fixStart]: () =>
      gate.then(() => ({ workspaceId: 'w', name: 'n', agent: 'claude', surface: 'chat', linked: true })),
  });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  f.submit();
  await tick();
  // The person closes the form mid-flight and opens it again: the launch is still running.
  closeForm();
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  assert.equal(overlays().length, 0, 'no second form while the first launch runs');
  release();
  await tick();
  assert.equal(of(REQ.fixStart).length, 1);
  assert.ok(
    toastTexts().some((x) => x.includes('fix.started')),
    'the result still arrives as a toast',
  );
});

test('a launch error after the form was closed arrives as a toast', async () => {
  reset();
  let fails;
  const gate = new Promise((_, reject) => {
    fails = reject;
  });
  const { ctx } = setup({ [REQ.fixStart]: () => gate });
  await openFixForm(ctx, { issue: ISSUE, connectionId: 'c1' });
  const f = form();
  fill(f);
  f.submit();
  await tick();
  closeForm();
  await tick();
  fails(fail('fix_failed', 'agent failed'));
  await tick();
  assert.equal(toastTexts().length, 1);
});
