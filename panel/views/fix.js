import { t } from '../i18n.js';
import { Component } from '../../kit/panel/component.js';
import { h, icon } from '../core/dom.js';
import { dialog, toast } from '../core/overlays.js';
import { keys, timeoutOf } from '../core/queries.js';
import { currentConn } from '../core/conn.js';
import { REQ } from '../core/transport.js';
import { errCode, errText } from '../core/errors.js';

// "Fix in worktree" (ORC-49): the worker decides everything that matters (name rules, prompt, remote refusal); this is the form.
// Nothing here launches by itself: only the form's Start button sends fix.start.

/** fix.check is cheap (no host call): re-read it on focus and when the card is drawn, so a permission granted later is picked up. */
export const FIX_CHECK_OPTS = Object.freeze({ staleTime: 15000, refetchOnFocus: true });

const REASONS = ['no_method', 'no_consent'];

/** The button state from the fix.check query result: { enabled, title }. Until the check says "available" it stays disabled. */
export function fixState(result) {
  const data = result?.data;
  if (data?.available === true) {
    return { enabled: true, title: t(data.maybeDenied ? 'fix.hint.maybe_no_consent' : 'fix.buttonHint') };
  }
  if (data) {
    return { enabled: false, title: t(`fix.hint.${REASONS.includes(data.reason) ? data.reason : 'checkFailed'}`) };
  }
  return { enabled: false, title: t(result?.error ? 'fix.hint.checkFailed' : 'fix.hint.checking') };
}

/**
 * The card's "Fix in worktree" button; props: { issue, connectionId }. Disabled (with a hint) until fix.check says the host method
 * and both permissions are there; the check is re-read when the card is drawn and on focus.
 */
export class FixButton extends Component {
  render() {
    return h(
      'button',
      { class: 'btn sm fix-btn', type: 'button', disabled: true, onClick: () => openFixForm(this.ctx, this.props) },
      icon('branch', 13),
      t('fix.button'),
    );
  }

  mounted() {
    this.check = this.query({ key: keys.fixCheck(), ...FIX_CHECK_OPTS }, () => this.sync());
    this.sync();
  }

  sync() {
    const { enabled, title } = fixState(this.check?.result);
    this.root.disabled = !enabled;
    this.root.title = title;
  }
}

// One opening / one launch per issue at a time: a double click must not start two agents.
const opening = new Set();
const starting = new Set();

/** The re-check done by opening the form (fix.defaults), or the host's refusal at launch, updates the button too. */
const publishCheck = (ctx, { available, reason, maybeDenied }) =>
  ctx.query.client.setQueryData(keys.fixCheck(), {
    available: !!available,
    reason: reason ?? null,
    maybeDenied: !!maybeDenied,
  });

function surfacePicker(ctx, { agent, chatAgents = [], preferredSurface }) {
  const label = t('fix.openIn');
  const chat = h('input', { type: 'radio', name: 'surface', value: 'chat' });
  const terminal = h('input', { type: 'radio', name: 'surface', value: 'terminal' });
  const hint = h('div', { class: 'hint' }, t('error.fix_chat_unavailable'));
  const element = h(
    'div',
    { class: 'field' },
    h(
      'div',
      { class: 'surface-row' },
      h('span', null, label),
      h(
        'div',
        { class: 'surface-picker', role: 'radiogroup', 'aria-label': label },
        h('label', null, chat, h('span', null, icon('chat'), t('fix.chat'))),
        h('label', null, terminal, h('span', null, icon('terminal'), t('fix.terminal'))),
      ),
    ),
    hint,
  );
  let preferred = preferredSurface === 'terminal' ? 'terminal' : 'chat';
  const sync = (value) => {
    element.hidden = value === 'none';
    chat.disabled = !chatAgents.includes(value);
    hint.hidden = !chat.disabled;
    chat.checked = !chat.disabled && preferred === 'chat';
    terminal.checked = !chat.checked;
  };
  const remember = () => {
    preferred = chat.checked ? 'chat' : 'terminal';
    ctx.request(REQ.fixSetSurface, { surface: preferred }).catch(() => {});
  };
  chat.addEventListener('change', remember);
  terminal.addEventListener('change', remember);
  sync(agent);
  return {
    key: 'surface',
    element,
    sync,
    get value() {
      return chat.checked ? 'chat' : 'terminal';
    },
  };
}

/**
 * Click on "Fix in worktree": ask the worker for the defaults (this re-checks the permission), show the form with the name,
 * the agent and the full prompt (all editable), and launch only on its Start button. issue: the card's issue.
 */
export async function openFixForm(ctx, { issue, connectionId }) {
  if (!connectionId || currentConn(ctx)?.id !== connectionId || opening.has(issue.id) || starting.has(issue.id)) {
    return;
  }
  opening.add(issue.id);
  let d;
  try {
    d = await ctx.request(REQ.fixDefaults, { connectionId, issueId: issue.id });
  } catch (e) {
    toast(errText(e), 'error');
    return;
  } finally {
    opening.delete(issue.id);
  }
  publishCheck(ctx, d);
  if (!d.available) {
    toast(t(`fix.hint.${REASONS.includes(d.reason) ? d.reason : 'checkFailed'}`), 'error');
    return;
  }
  if (currentConn(ctx)?.id !== connectionId) {
    return;
  }
  let gone = false;
  const surface = surfacePicker(ctx, d);
  dialog({
    title: t('fix.title', { id: issue.shortId }),
    message: t('fix.intro'),
    fields: [
      { key: 'name', label: t('fix.name'), value: d.name, hint: t('fix.nameHint') },
      {
        key: 'agent',
        type: 'select',
        label: t('fix.agent'),
        value: d.agent,
        onInput: surface.sync,
        options: d.agents.map((id) => [id, t(`fix.agents.${id}`)]),
      },
      surface,
      {
        key: 'prompt',
        type: 'textarea',
        rows: 12,
        label: t('fix.prompt'),
        value: d.prompt,
        hint: t('fix.promptHint'),
        visibleWhen: ({ agent }) => agent !== 'none',
      },
    ],
    ok: t('fix.start'),
    // Launch only by a click on Start: Enter in the name field must not submit (Enter in the prompt is a line break).
    enterSubmits: false,
    submit: (v, status) => launch(ctx, { issue, connectionId, values: v, status, isGone: () => gone }),
  }).then(() => {
    gone = true;
  });
}

async function launch(ctx, { issue, connectionId, values, status, isGone }) {
  if (currentConn(ctx)?.id !== connectionId) {
    return null;
  }
  if (starting.has(issue.id)) {
    throw new Error(t('fix.busy'));
  }
  starting.add(issue.id);
  status.show('busy', t('fix.starting'));
  try {
    const input = { connectionId, issueId: issue.id, name: values.name.trim(), agent: values.agent };
    // The prompt is the user's text from the form, sent as typed; without an agent there is nothing to send it to.
    if (values.agent !== 'none') {
      input.surface = values.surface;
      input.prompt = values.prompt;
    }
    const res = await ctx.request(REQ.fixStart, input, timeoutOf(REQ.fixStart));
    const name = { name: res.name };
    if (input.surface === 'chat' && res.surface !== 'chat') {
      toast(t(res.surface === 'terminal' ? 'fix.chatFallback' : 'fix.chatUnconfirmed', name), 'warn', 9000);
    } else if (res.linked) {
      toast(t('fix.started', name));
    }
    if (!res.linked) {
      toast(t('fix.startedNoLink', name), 'warn');
    }
    // The new workspace is focused by Orca: re-read the links so the issue shows as linked there.
    ctx.query.fetch(keys.links(connectionId), { staleTime: 0 }).catch(() => {});
    return res;
  } catch (e) {
    if (errCode(e) === 'fix_unavailable') {
      // Permission denied: say so once, switch the button off (the next fix.check on focus re-reads it), close the form — no retry.
      toast(errText(e), 'error');
      publishCheck(ctx, { available: false, reason: 'no_consent' });
      return { denied: true };
    }
    if (errCode(e) === 'fix_agent_failed') {
      // The worktree exists (and is linked): close the form so a retry does not hit the taken name, and re-read the links.
      toast(errText(e), 'error');
      ctx.query.fetch(keys.links(connectionId), { staleTime: 0 }).catch(() => {});
      return { agentFailed: true };
    }
    if (isGone()) {
      toast(errText(e), 'error');
    }
    throw e;
  } finally {
    starting.delete(issue.id);
  }
}
