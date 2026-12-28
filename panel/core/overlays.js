import { t } from '../i18n.js';
import { $, clear, h, icon } from './dom.js';
import { errText } from './errors.js';

export function toast(msg, kind = 'ok', ms, action) {
  const el = h(
    'div',
    { class: `toast ${kind}` },
    icon(kind === 'ok' ? 'check' : 'alert'),
    h('div', { class: 'grow' }, msg),
    action &&
      h(
        'button',
        {
          class: 'toast-act',
          onClick: (e) => {
            e.stopPropagation();
            el.remove();
            action.run();
          },
        },
        action.label,
      ),
  );
  el.addEventListener('click', () => el.remove());
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms ?? (kind === 'error' ? 9000 : 2600));
}

// Every overlay and menu has a dispose (removes listeners, resolves the promise): closing leaves no dangling waits.
function closeOverlays(sel = '.menu, .overlay') {
  document.querySelectorAll(sel).forEach((e) => {
    const d = e.dispose;
    e.dispose = null;
    if (d) {
      d();
    }
    e.remove();
  });
}

/** Keys are handled only by the top overlay and only if no menu is above it. */
const isTopOverlay = (o) => {
  if (document.querySelector('.menu')) {
    return false;
  }
  const all = document.querySelectorAll('.overlay');
  return all[all.length - 1] === o;
};

/**
 * fields: [{ key, label, value, placeholder, hint, rows (textarea), type: 'text'|'password'|'textarea'|'select'|'check', options: [[value, label]],
 * reset?: { label, value }, onInput(value, status) }] -> values or null. actions: [{ label, run(values, status) }] are extra buttons on the left;
 * enterSubmits: false — Enter in an input/select does not submit. submit(values, status) is async: if it throws, the error goes to the status block and the dialog stays open; otherwise its result.
 */
export function dialog({
  title,
  message,
  fields = [],
  ok = t('common.ok'),
  danger = false,
  cancel = t('common.cancel'),
  stack = false,
  actions = [],
  enterSubmits = true,
  submit,
}) {
  closeOverlays(stack ? '.menu' : undefined);
  return new Promise((resolve) => {
    const inputs = {};
    let closed = false;
    const values = () => {
      const out = {};
      for (const [k, el] of Object.entries(inputs)) {
        out[k] = el.type === 'checkbox' ? el.checked : el.value;
      }
      return out;
    };
    const done = (confirmed, result) => {
      if (closed) {
        return;
      }
      closed = true;
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (!confirmed) {
        return resolve(null);
      }
      resolve(result === undefined ? values() : result);
    };
    const statusEl = h('div', { class: 'dialog-status', hidden: true });
    /** kind: ok|warn|error|busy; lines are the rows under the title (Sentry text only as text). */
    const status = {
      show(kind, text, lines = []) {
        statusEl.hidden = false;
        statusEl.className = `dialog-status ${kind}`;
        clear(statusEl).append(
          icon(kind === 'ok' ? 'check' : kind === 'busy' ? 'refresh' : 'alert'),
          h(
            'div',
            { class: 'grow' },
            h('div', null, text),
            lines.map((l) => h('div', { class: 'status-line' }, l)),
          ),
        );
      },
      hide() {
        statusEl.hidden = true;
        clear(statusEl);
      },
    };
    const busy = (on) => {
      for (const b of form.querySelectorAll('button')) {
        b.disabled = on;
      }
    };
    const run = async (fn) => {
      busy(true);
      try {
        return { value: await fn(values(), status) };
      } catch (e) {
        status.show('error', errText(e));
        return null;
      } finally {
        busy(false);
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && isTopOverlay(overlay)) {
        e.preventDefault();
        done(false);
      }
    };
    const form = h(
      'form',
      {
        class: 'dialog',
        // enterSubmits: false — Enter in a single-line field or a select must not submit (only a click on the OK button does).
        onKeydown: (e) => {
          const tag = String(e.target?.tagName ?? '').toUpperCase();
          if (!enterSubmits && e.key === 'Enter' && (tag === 'INPUT' || tag === 'SELECT')) {
            e.preventDefault();
          }
        },
        onSubmit: async (e) => {
          e.preventDefault();
          if (!submit) {
            return done(true);
          }
          const r = await run(submit);
          if (r) {
            done(true, r.value);
          }
        },
      },
      h('h3', null, title),
      message && h('p', null, message),
    );
    for (const f of fields) {
      let el;
      if (f.type === 'check') {
        el = h('input', { type: 'checkbox', checked: !!f.value });
        form.append(h('label', { class: 'check' }, el, f.label));
      } else {
        if (f.type === 'select') {
          el = h(
            'select',
            null,
            f.options.map(([v, l]) => h('option', { value: v, selected: v === f.value }, l)),
          );
        } else if (f.type === 'textarea') {
          el = h('textarea', { placeholder: f.placeholder || '', rows: f.rows, 'aria-label': f.label }, f.value || '');
        } else {
          el = h('input', {
            type: f.type === 'password' ? 'password' : 'text',
            value: f.value || '',
            placeholder: f.placeholder || '',
            spellcheck: 'false',
            autocomplete: 'off',
          });
        }
        const label = h('label', null, f.label);
        const reset =
          f.reset &&
          h(
            'button',
            {
              type: 'button',
              class: 'field-reset',
              onClick: () => {
                el.value = f.reset.value;
                el.focus();
                el.setSelectionRange?.(0, 0);
                el.scrollTop = 0;
                f.onInput?.(el.value, status);
              },
            },
            f.reset.label,
          );
        form.append(
          h(
            'div',
            { class: 'field' },
            reset ? h('div', { class: 'field-head' }, label, reset) : label,
            el,
            f.hint && h('div', { class: 'hint' }, f.hint),
          ),
        );
      }
      if (f.onInput) {
        el.addEventListener('input', () => f.onInput(el.value, status));
      }
      inputs[f.key] = el;
    }
    form.append(
      statusEl,
      h(
        'div',
        { class: 'buttons' },
        actions.map((a) => h('button', { type: 'button', class: 'btn', onClick: () => run(a.run) }, a.label)),
        actions.length > 0 && h('span', { class: 'grow' }),
        cancel && h('button', { type: 'button', class: 'btn', onClick: () => done(false) }, cancel),
        h('button', { type: 'submit', class: `btn ${danger ? 'danger solid' : 'primary'}` }, ok),
      ),
    );
    const overlay = h(
      'div',
      { class: `overlay${stack ? ' stacked' : ''}`, onMousedown: (e) => e.target === overlay && done(false) },
      form,
    );
    overlay.dispose = () => done(false);
    document.body.append(overlay);
    document.addEventListener('keydown', onKey);
    const first =
      form.querySelector('input:not([type=checkbox]), textarea, select') || form.querySelector('button[type=submit]');
    first?.focus();
    first?.select?.();
  });
}

/** A confirmation over an open dialog is stacked: "Cancel" returns to the dialog untouched. */
export const confirmBox = (title, message, ok = t('common.confirm'), danger = false) =>
  dialog({ title, message, ok, danger, stack: !!document.querySelector('.overlay') }).then((r) => r !== null);

/**
 * items: { label, icon, onClick, danger, disabled, hint, badge, title, search } | '-' | { header }; anchor is an element
 * or { x, y }. opts.search is a filter field on top: items are matched by `search ?? label`.
 */
export function menu(anchor, items, opts = {}) {
  closeOverlays('.menu'); // a menu may open from a dialog: leave dialogs alone
  const el = h('div', { class: `menu${opts.search ? ' searchable' : ''}`, role: 'menu' });
  const filter = opts.search && h('input', { type: 'search', class: 'menu-search', placeholder: opts.search });
  if (filter) {
    el.append(filter);
    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      for (const b of el.querySelectorAll(':scope > button[data-search]')) {
        b.hidden = !!q && !b.dataset.search.includes(q);
      }
    });
    filter.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        el.querySelector(':scope > button:not(:disabled):not([hidden])')?.click();
      }
    });
  }
  for (const it of items) {
    if (!it) {
      continue;
    }
    if (it === '-') {
      el.append(h('hr'));
    } else if (it.header) {
      el.append(h('div', { class: 'label' }, it.header));
    } else {
      el.append(
        h(
          'button',
          {
            class: it.danger ? 'danger' : null,
            disabled: !!it.disabled,
            title: it.title,
            'data-search': filter ? String(it.search ?? it.label).toLowerCase() : null,
            role: 'menuitem',
            onClick: () => {
              close();
              it.onClick();
            },
          },
          it.icon ? icon(it.icon) : h('span', { style: { width: '14px' } }),
          h('span', { class: 'grow ellipsis' }, it.label),
          it.badge != null && h('span', { class: 'menu-badge' }, it.badge),
          it.hint && h('span', { class: 'dim' }, it.hint),
        ),
      );
    }
  }
  document.body.append(el);
  const r =
    anchor instanceof Element
      ? anchor.getBoundingClientRect()
      : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const mw = el.offsetWidth;
  const mh = el.offsetHeight;
  let top = r.bottom + 4;
  if (top + mh > innerHeight - 8) {
    top = Math.max(8, r.top - mh - 4);
  }
  el.style.left = `${Math.max(8, Math.min(r.right - mw, innerWidth - mw - 8))}px`;
  el.style.top = `${top}px`;

  const off = (e) => !el.contains(e.target) && close();
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      if (anchor instanceof Element) {
        anchor.focus?.();
      }
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const btns = [...el.querySelectorAll(':scope > button:not(:disabled):not([hidden])')];
      if (!btns.length) {
        return;
      }
      e.preventDefault();
      const i = btns.indexOf(document.activeElement);
      btns[e.key === 'ArrowDown' ? (i + 1) % btns.length : i <= 0 ? btns.length - 1 : i - 1].focus();
    }
  };
  // The outside-click listener starts on the next tick, otherwise the opening click would trigger it.
  const timer = setTimeout(() => document.addEventListener('mousedown', off, true));
  document.addEventListener('keydown', onKey, true);
  function close() {
    clearTimeout(timer);
    document.removeEventListener('mousedown', off, true);
    document.removeEventListener('keydown', onKey, true);
    el.dispose = null;
    el.remove();
  }
  el.dispose = close;
  filter?.focus();
  return el;
}
