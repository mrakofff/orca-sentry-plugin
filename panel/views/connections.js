import { t } from '../i18n.js';
import { Component } from '../../kit/panel/component.js';
import { h, icon } from '../core/dom.js';
import { pickConn, pinTo, settleConn } from '../core/conn.js';
import { DEFAULT_FIX_PROMPT } from '../core/fix-prompt.js';
import { confirmBox, dialog, menu } from '../core/overlays.js';
import { CONNECTIONS_OPTS, MCP_OPTS, keys } from '../core/queries.js';
import { scopeBadge, scopeHelp, warningLines, warningText } from '../core/scopes.js';
import { REQ } from '../core/transport.js';
import { errText } from '../core/errors.js';
import { Notice, issuesMessage } from './notice.js';

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// Names from REQ are looked up at call time: the module does not depend on load order (REQ is substituted by the build).
// secret: true — the token is in the save/test input: kit drops the entry from MutationCache on success/error (guardrail 2).
// The list is re-read after save/delete/setActive whatever the outcome (on error it may have changed partially). No await:
// query-core waits for onSettled before success/error, and the entry with the token would live in MutationCache until the re-read ends.
const refreshList = (_data, _error, _vars, _rollback, kit) => {
  void kit.invalidate(keys.connections());
};
const SAVE = () => ({ name: REQ.connectionsSave, secret: true, onSettled: refreshList });
const DELETE = () => ({ name: REQ.connectionsDelete, onSettled: refreshList });
const SET_ACTIVE = () => ({ name: REQ.connectionsSetActive, onSettled: refreshList });
const TEST = () => ({ name: REQ.connectionsTest, secret: true });

/** One call — one mutation: the token stays in the observer only for the duration of the call (reset), not for the screen's lifetime. */
async function send(kit, opts, vars) {
  const mutation = kit.mutation(opts);
  try {
    return await mutation.mutate(vars);
  } finally {
    mutation.reset();
  }
}

function showTestResult(status, res) {
  const lines = [
    res.org && t('connections.testOrg', { name: res.org.name, slug: res.org.slug }),
    res.user ? t('connections.testUser', { name: res.user.name || res.user.id }) : t('connections.testNoUser'),
    res.scopes.length > 0 && t('connections.testScopes', { list: res.scopes.join(', ') }),
  ].filter(Boolean);
  if (res.warnings.length > 0) {
    status.show('warn', res.ok ? t('connections.testWarn') : t('connections.testBad'), [
      ...warningLines(res.warnings),
      ...lines,
    ]);
  } else {
    status.show('ok', t('connections.testOk'), lines);
  }
}

/** Failed to read the connections list: title, error text and "Retry". */
function failedView(e, retry) {
  return h(
    'div',
    { class: 'view' },
    issuesMessage(
      'alert',
      t('connections.loadFailed'),
      errText(e),
      h('button', { class: 'btn', onClick: retry }, icon('refresh'), t('common.retry')),
    ),
  );
}

// A re-render is only needed when something visible changed: query-core also notifies about changes of service fields.
const connsChanged = (a, b) => !a || ['data', 'status', 'error'].some((f) => a[f] !== b[f]);

/**
 * Connections screen (ADR 0014 item 13.4): the list comes from the keys.connections() query (shared per page), mutations save / delete /
 * setActive / test. The active connection is pickConn over the query and the `conn` store. The token lives only in the dialog
 * form field: in the mutation input (secret) it goes straight into request and does not reach the store, cache or logs.
 */
export class ConnectionsScreen extends Component {
  render() {
    return h('div', { class: 'view' });
  }

  mounted() {
    this.shown = null;
    this.toasted = null;
    this.mcpNote = h('div', { class: 'mcp-note' });
    this.conns = this.query({ key: keys.connections(), ...CONNECTIONS_OPTS }, () => this.onConns());
    // A failed read (an older worker without the handler) simply shows no note.
    this.mcp = this.query({ key: keys.mcp(), ...MCP_OPTS }, () => this.drawMcp());
    // The active row highlight follows only the list data and the screen remount (router.render after the response), not
    // the conn store: the pin is set before the setActive response, and the highlight must not change meanwhile.
    this.draw();
  }

  onConns() {
    if (connsChanged(this.shown, this.conns.result)) {
      this.draw();
    }
  }

  draw() {
    const r = this.conns.result;
    this.shown = r;
    const data = r.data;
    if (data === undefined) {
      this.root.replaceChildren(...(r.error ? [failedView(r.error, () => this.conns.refetch())] : []));
      return;
    }
    if (r.error && r.error !== this.toasted) {
      // Re-read error with data present: the list stays, a toast on top (one per error).
      this.toasted = r.error;
      this.ctx.overlays.toast(errText(r.error), 'error');
    }
    if (data.connections.length === 0) {
      this.root.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          icon('bug', 28),
          h('div', { class: 'empty-title' }, t('connections.empty')),
          h('p', null, t('connections.emptyText')),
          h('button', { class: 'btn primary', onClick: () => this.edit() }, icon('plus'), t('common.add')),
        ),
      );
      return;
    }
    const activeId = pickConn(data, this.ctx.stores.conn.get())?.id;
    this.root.replaceChildren(
      h(
        'div',
        { class: 'section-head' },
        h('span', { class: 'grow' }, t('connections.title')),
        h('button', { class: 'btn sm', onClick: () => this.edit() }, icon('plus'), t('common.add')),
      ),
      h(
        'div',
        { class: 'conn-list' },
        data.connections.map((c) => this.row(c, c.id === activeId)),
      ),
      this.mcpNote,
    );
    this.drawMcp();
  }

  /** The agent MCP line (ORC-52): "ok" and "off" are informational, a problem carries the worker's concrete reason. */
  drawMcp() {
    const st = this.mcp?.result?.data;
    if (!st || typeof st.state !== 'string') {
      this.mcpNote.replaceChildren();
      return;
    }
    const problem = st.state === 'problem';
    const text = problem
      ? t(`mcp.problem.${st.reason}`, st.params ?? {})
      : t(st.state === 'off' ? 'mcp.off' : 'mcp.ok');
    this.mcpNote.className = `mcp-note ${st.state}`;
    this.mcpNote.replaceChildren(
      icon(problem ? 'alert' : 'plug', 14),
      h(
        'div',
        { class: 'grow' },
        h('div', { class: 'mcp-title' }, t('mcp.title')),
        h('div', { class: 'mcp-text' }, text),
      ),
    );
  }

  row(conn, active) {
    const more = h(
      'button',
      {
        class: 'icon-btn',
        title: t('common.actions'),
        'aria-label': t('common.actions'),
        onClick: (e) => {
          e.stopPropagation();
          menu(more, [
            !active && { label: t('connections.makeActive'), icon: 'check', onClick: () => this.activate(conn) },
            { label: t('common.check'), icon: 'plug', onClick: () => this.check(conn) },
            { label: t('common.edit'), icon: 'edit', onClick: () => this.edit(conn) },
            '-',
            { label: t('common.delete'), icon: 'trash', danger: true, onClick: () => this.confirmDelete(conn) },
          ]);
        },
      },
      icon('more'),
    );
    return h(
      'div',
      {
        class: `conn${active ? ' active' : ''}`,
        role: 'button',
        tabindex: '0',
        title: active ? t('connections.activeTitle') : t('connections.makeActive'),
        onClick: () => !active && this.activate(conn),
        onKeydown: (e) => {
          if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && !active) {
            e.preventDefault();
            this.activate(conn);
          }
        },
      },
      h('span', { class: 'conn-dot', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'grow' },
        h('div', { class: 'conn-name ellipsis' }, conn.name),
        h('div', { class: 'conn-sub dim ellipsis' }, `${conn.org} · ${hostOf(conn.url)}`),
      ),
      !conn.hasToken &&
        h('span', { class: 'badge warn', title: t('connections.noTokenHint') }, t('connections.noToken')),
      conn.hasToken && scopeBadge(conn),
      more,
    );
  }

  /** The "add / edit" form: "Test" and "Save" are the test and save mutations; the error stays in the dialog status. */
  async edit(conn) {
    const isNew = !conn;
    const template = conn?.fixPromptTemplate ?? DEFAULT_FIX_PROMPT;
    const input = (v) => ({ id: conn?.id, name: v.name, url: v.url, org: v.org, token: v.token.trim() || undefined });
    const saved = await dialog({
      title: isNew ? t('connections.newTitle') : t('connections.editTitle'),
      ok: t('common.save'),
      fields: [
        { key: 'name', label: t('connections.fieldName'), value: conn?.name, placeholder: 'Prod' },
        {
          key: 'url',
          label: t('connections.fieldUrl'),
          value: conn?.url ?? 'https://sentry.io',
          placeholder: 'https://sentry.example.com',
          hint: t('connections.urlHint'),
        },
        { key: 'org', label: t('connections.fieldOrg'), value: conn?.org, placeholder: 'my-org' },
        {
          key: 'token',
          label: isNew ? t('connections.fieldToken') : t('connections.fieldTokenNew'),
          type: 'password',
          placeholder: isNew ? 'sntryu_…' : t('connections.tokenKeep'),
          hint: [t('connections.tokenHint'), scopeHelp()],
          onInput: (v, status) => {
            if (v.trim().startsWith('sntrys_')) {
              status.show('warn', warningText('organization token has only org:ci scope'));
            } else {
              status.hide();
            }
          },
        },
        {
          key: 'fixPromptTemplate',
          type: 'textarea',
          rows: 6,
          label: t('connections.fixPrompt'),
          value: template,
          reset: { label: t('connections.resetPrompt'), value: DEFAULT_FIX_PROMPT },
          hint: t('connections.fixPromptHint'),
        },
      ],
      actions: [
        {
          label: t('common.check'),
          run: async (v, status) => {
            status.show('busy', t('connections.testing'));
            showTestResult(status, await this.test(input(v)));
          },
        },
      ],
      submit: (v) =>
        this.save({
          ...input(v),
          ...(v.fixPromptTemplate !== template ? { fixPromptTemplate: v.fixPromptTemplate } : {}),
        }),
    });
    if (saved) {
      this.ctx.overlays.toast(isNew ? t('toast.connectionAdded') : t('toast.connectionSaved'));
      if (isNew && saved.connections.length === 1) {
        this.ctx.router.replace('issues');
      }
      this.ctx.router.render();
    }
  }

  /** connections.save: input { id?, name, url, org, token?, fixPromptTemplate? }. */
  save(input) {
    return send(this.ctx.query, SAVE(), input);
  }

  /** connections.test: by form fields (with the token) or by { id } (the worker takes the token from the keyring). */
  test(input) {
    return send(this.ctx.query, TEST(), input);
  }

  /** "Test" from the row menu. */
  async check(conn) {
    const { toast } = this.ctx.overlays;
    try {
      const res = await this.test({ id: conn.id });
      if (res.warnings.length > 0) {
        toast(`${conn.name}: ${warningLines(res.warnings).join('. ')}`, 'warn', 9000);
      } else if (res.org) {
        toast(t('connections.workingOrg', { name: conn.name, org: res.org.name }));
      } else {
        toast(t('connections.working', { name: conn.name }));
      }
    } catch (e) {
      toast(`${conn.name}: ${errText(e)}`, 'error');
    }
  }

  async confirmDelete(conn) {
    const ok = await confirmBox(
      t('connections.deleteTitle'),
      t('connections.deleteMessage', { name: conn.name }),
      t('common.delete'),
      true,
    );
    if (ok) {
      await this.remove(conn);
    }
  }

  async remove(conn) {
    try {
      await send(this.ctx.query, DELETE(), { id: conn.id });
      this.ctx.overlays.toast(t('toast.connectionDeleted'));
    } catch (e) {
      this.ctx.overlays.toast(errText(e), 'error');
    }
    this.ctx.router.render();
  }

  async activate(conn) {
    // The user's choice: the tab pins this connection (pinnedId is not read in the sidebar).
    pinTo(this.ctx, conn.id);
    try {
      await send(this.ctx.query, SET_ACTIVE(), { id: conn.id });
    } catch (e) {
      this.ctx.overlays.toast(errText(e), 'error');
    }
    this.ctx.router.render();
  }
}

/**
 * The connections route screen (SCREENS.connections): reads the connections list (one request per page) and returns the screen
 * description { Cls, props } — the layout mounts it in main (shell.js showMain). data — connections.list, if the layout
 * has already read it. A read error is a Notice description with "Retry": the slot's previous screen stays while the response is pending.
 */
export async function viewConnections(ctx, data) {
  try {
    data ??= await ctx.query.fetch(keys.connections(), CONNECTIONS_OPTS);
    settleConn(ctx, data);
  } catch (e) {
    return {
      Cls: Notice,
      props: { title: t('connections.loadFailed'), text: errText(e), retry: () => ctx.router.render() },
    };
  }
  return { Cls: ConnectionsScreen, props: {} };
}
