// "Fix in worktree" (ORC-49): one explicit workspace.create call creates a worktree and starts the chosen agent there.
// Templates expand only the checked short id and a permalink built by the plugin, never Sentry titles, tags or messages.
// The host receives a fixed set of keys and launches the agent in normal mode. Nothing is written to Sentry.
import { DEFAULT_FIX_PROMPT, MAX_PROMPT } from '../panel/core/fix-prompt.js';
import { SentryError } from './errors.mjs';
import { issuePermalink } from './permalink.mjs';
import { REQUESTS } from './protocol.mjs';
import { resolveWorkspace } from './workspace.mjs';

export const CAPABILITIES = Object.freeze(['workspace:create', 'agent:launch']);
// Agent ids as the host knows them (`agent.resume` lists them); anything else is refused. `none` — create the worktree only.
export const AGENTS = Object.freeze(['claude', 'codex']);
export const DEFAULT_AGENT = 'claude';
export const MAX_NAME = 100;
export { MAX_PROMPT };
const MAX_HOST_MESSAGE = 300;
const ISSUE_ID = /^\d{1,20}$/;
const MAX_CONNECTION_ID = 100;
// Sentry short id is SLUG-COUNTER: the upper-cased project slug, a dash, a base-32 counter. Stricter than links.mjs and short,
// because it goes into a git ref name and a prompt (a lowercase sentence or a long phrase is not a short id).
const SHORT_ID = /^[A-Z0-9][A-Z0-9_-]*-[A-Z0-9]{1,10}$/;
const MAX_SHORT_ID = 40;
const SEGMENT = /^[a-z0-9_][a-z0-9._-]*$/;
// By error code only: the text of a host error is not evidence of a missing permission.
const DENIED_CODES = new Set(['capability_denied', 'consent_required', 'unknown_method']);
// Candidate workspace ids inside a host error text (the agent failing after the workspace exists names the id).
const ID_TOKEN = /[\w.:-]{8,200}/g;

const invalid = (message) => {
  const e = new SentryError(message, { errorCode: 'invalid_params' });
  e.code = 'invalid_params';
  return e;
};

/**
 * Worktree name (becomes a git branch): lowercase `[a-z0-9/_.-]`, at most MAX_NAME, no leading dash, no `..`, no empty,
 * dot-leading or `.lock`/`.`-ending segment, no leading/trailing slash. Returns the name unchanged or throws.
 */
export function checkWorktreeName(name) {
  if (typeof name !== 'string' || name === '' || name.length > MAX_NAME) {
    throw invalid(`The worktree name must be 1–${MAX_NAME} characters`);
  }
  if (!/^[a-z0-9/_.-]+$/.test(name)) {
    throw invalid('The worktree name may only contain lowercase letters, digits and / _ . -');
  }
  const segments = name.split('/');
  const bad = segments.some((s) => !SEGMENT.test(s) || s.endsWith('.') || s.endsWith('.lock') || s.includes('..'));
  if (bad) {
    throw invalid('The worktree name is not a valid git branch name');
  }
  return name;
}

/** Short id from Sentry → a safe one or throws: it is the only Sentry-originated value that reaches the name and the prompt. */
export function checkShortId(value) {
  if (typeof value !== 'string' || value.length > MAX_SHORT_ID || !SHORT_ID.test(value)) {
    throw new SentryError('Sentry returned an unexpected issue id', { errorCode: 'bad_response' });
  }
  return value;
}

/** `sentry/<shortid>` lowercased; no title slug (a title is untrusted text and would go into a git ref). */
export const defaultWorktreeName = (shortId) => checkWorktreeName(`sentry/${checkShortId(shortId).toLowerCase()}`);

// The issue page URL comes from the connection (not from the Sentry response); kept exported here for existing callers.
export { issuePermalink };

/** A single pass keeps literal dollar signs and other template syntax in the user's text intact. */
export function buildPrompt({ shortId, permalink, template = DEFAULT_FIX_PROMPT }) {
  const values = { shortId: checkShortId(shortId), permalink };
  const prompt = template.replace(/\{\{\s*(shortId|permalink)\s*\}\}/g, (_, key) => values[key]);
  if (prompt.length > MAX_PROMPT) {
    throw new SentryError('The expanded prompt exceeds 8000 characters', { errorCode: 'fix_prompt_too_long' });
  }
  return prompt;
}

function connectionPrompt(conn, issueId, shortId) {
  return buildPrompt({ shortId, permalink: issuePermalink(conn, issueId), template: conn.fixPromptTemplate });
}

/** Whether a host error means "this plugin may not do it" (no consent / method missing) — by its code, never by its text. */
export const isDenied = (e) => DENIED_CODES.has(e?.code);

const unavailable = (reason) =>
  new SentryError(
    reason === 'no_method'
      ? 'This Orca version cannot create workspaces from plugins'
      : 'The plugin has no permission to create workspaces and launch agents',
    { errorCode: 'fix_unavailable' },
  );

const checkConnectionId = (v) => {
  if (typeof v !== 'string' || v === '' || v.length > MAX_CONNECTION_ID) {
    throw invalid('connectionId must be a non-empty string');
  }
  return v;
};
const checkIssueId = (v) => {
  const id = typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  if (!ISSUE_ID.test(id)) {
    throw invalid('issueId must be a numeric issue id');
  }
  return id;
};

/** The only keys fix.start accepts: nothing else (a permission mode, setup skipping…) can be passed through. */
const START_KEYS = new Set(['connectionId', 'issueId', 'name', 'agent', 'prompt']);

/** fix.start input → { connectionId, issueId, name | null, agent | null, prompt | null }; no I/O. */
export function parseStart(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('The request must be an object');
  }
  const extra = Object.keys(input).find((k) => !START_KEYS.has(k));
  if (extra) {
    throw invalid(`Unknown option: ${extra.slice(0, 40)}`);
  }
  const connectionId = checkConnectionId(input.connectionId);
  const issueId = checkIssueId(input.issueId);
  const name = input.name == null || input.name === '' ? null : checkWorktreeName(input.name);
  const { agent, prompt } = input;
  if (agent != null && agent !== 'none' && !AGENTS.includes(agent)) {
    throw invalid('Unknown agent');
  }
  if (prompt != null && (typeof prompt !== 'string' || prompt.length > MAX_PROMPT)) {
    throw invalid(`The prompt must be a string of at most ${MAX_PROMPT} characters`);
  }
  return { connectionId, issueId, name, agent: AGENTS.includes(agent) ? agent : null, prompt: prompt ?? null };
}

export function createFix(orca, connections, { issues, links, resolveFocused = resolveWorkspace } = {}) {
  /**
   * { available, reason: null | 'no_method', maybeDenied }; no host call, so it is safe to run as often as needed. Only the host
   * method is a gate: `grantedCapabilities` is informational (read when the worker starts), so a missing kind there just sets
   * `maybeDenied` (a hint); the real answer is the host's refusal of the call, which the panel shows after Start.
   */
  function availability() {
    if (!orca.host?.has?.('workspace.create')) {
      return { available: false, reason: 'no_method', maybeDenied: false };
    }
    const granted = orca.grantedCapabilities;
    const maybeDenied = Array.isArray(granted) && CAPABILITIES.some((k) => !granted.includes(k));
    return { available: true, reason: null, maybeDenied };
  }

  const requireAvailable = () => {
    const a = availability();
    if (!a.available) {
      throw unavailable(a.reason);
    }
  };

  /** The new workspace named by a failed `workspace.create` (the agent failed after it existed): an id of the list, not the focused one. */
  async function createdWorkspaceId(e, focusedId) {
    const list = await orca.host.call('workspace.list', {}).catch(() => null);
    const known = new Set((list?.workspaces ?? []).map((w) => w.id));
    // Punctuation after the id in a sentence ("…<id>: spawn error") is not part of it.
    const tokens = [e?.workspaceId, ...(String(e?.message ?? '').match(ID_TOKEN) ?? [])]
      .filter((v) => typeof v === 'string')
      .map((v) => v.replace(/[.:-]+$/, ''));
    return tokens.find((id) => id !== focusedId && known.has(id)) ?? null;
  }

  /** The Orca project of the focused workspace; a remote (SSH) workspace and a non-git project are refused. */
  async function focusedProject() {
    const ws = await resolveFocused(orca);
    const list = await orca.host.call('workspace.list', {}).catch(() => null);
    const projectId = list?.workspaces?.find((w) => w.id === ws.id)?.projectId;
    if (typeof projectId !== 'string' || !projectId) {
      throw new SentryError('The focused workspace does not belong to a Git project', { errorCode: 'fix_no_project' });
    }
    if (orca.host.has?.('project.list')) {
      const project = (await orca.host.call('project.list', {}).catch(() => null))?.projects?.find(
        (p) => p.id === projectId,
      );
      if (project?.hostId && project.hostId !== 'local') {
        throw new SentryError('The project is on another host', { errorCode: 'workspace_remote' });
      }
      if (project && project.kind !== 'git') {
        throw new SentryError('The focused workspace does not belong to a Git project', {
          errorCode: 'fix_no_project',
        });
      }
    }
    return { projectId, focusedId: ws.id };
  }

  async function shortIdOf(connectionId, issueId) {
    const issue = await issues.issue({ connectionId, id: issueId });
    return checkShortId(issue?.shortId);
  }

  /** fix.defaults { connectionId, issueId }: what the form shows before launch. Never launches anything. */
  async function defaults(input = {}) {
    const connectionId = checkConnectionId(input?.connectionId);
    const issueId = checkIssueId(input?.issueId);
    const a = availability();
    if (!a.available) {
      return { ...a, agents: [], agent: null, name: null, prompt: null };
    }
    await focusedProject();
    const conn = await connections.resolveConnection({ connectionId });
    const shortId = await shortIdOf(connectionId, issueId);
    return {
      ...a,
      agents: [...AGENTS, 'none'],
      agent: DEFAULT_AGENT,
      name: defaultWorktreeName(shortId),
      prompt: connectionPrompt(conn, issueId, shortId),
    };
  }

  /** fix.start: the one place that creates a workspace; it runs only when the panel calls it after the user's click. */
  async function start(input) {
    const req = parseStart(input);
    requireAvailable();
    const { projectId, focusedId } = await focusedProject();
    const conn = await connections.resolveConnection({ connectionId: req.connectionId });
    const shortId = await shortIdOf(req.connectionId, req.issueId);
    const name = req.name ?? defaultWorktreeName(shortId);
    // The host call gets a fixed set of keys; the agent starts in its normal mode (no permission-bypass flag exists here).
    const params = { projectId, name, open: true };
    if (req.agent) {
      params.agent = req.agent;
      const prompt = req.prompt ?? connectionPrompt(conn, req.issueId, shortId);
      if (prompt !== '') {
        params.prompt = prompt;
      }
    }
    const link = async (workspaceId) => {
      // The worktree exists: a link failure (e.g. the store is full) must not hide that.
      try {
        await links.add({ connectionId: req.connectionId, issueId: req.issueId, shortId, workspaceId });
        return true;
      } catch (e) {
        orca.log(`fix.start: link not saved: ${e?.message || e}`);
        return false;
      }
    };
    let created;
    try {
      created = await orca.host.call('workspace.create', params);
    } catch (e) {
      if (isDenied(e)) {
        throw unavailable('no_consent');
      }
      const text = String(e?.message ?? e).slice(0, MAX_HOST_MESSAGE);
      // The agent failing after the worktree exists is not a failed launch: keep the worktree linked and say so (a retry with
      // the same name would only hit the existing worktree).
      const existing = req.agent ? await createdWorkspaceId(e, focusedId) : null;
      if (existing) {
        await link(existing);
        throw new SentryError(`The agent did not start in ${name}`, { errorCode: 'fix_agent_failed' });
      }
      throw new SentryError(`Orca could not create the worktree: ${text}`, { errorCode: 'fix_failed' });
    }
    const workspaceId = created?.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId) {
      throw new SentryError('Orca did not return the new workspace', { errorCode: 'fix_failed' });
    }
    return { workspaceId, name, agent: req.agent, linked: await link(workspaceId) };
  }

  return { availability, defaults, start };
}

/** Registers fix.check / fix.defaults / fix.start; `issues` is the createIssues API, `links` the createLinks API. */
export function registerFix(orca, handle, connections, deps) {
  const fix = createFix(orca, connections, deps);
  handle(REQUESTS.fixCheck, () => fix.availability());
  handle(REQUESTS.fixDefaults, (input) => fix.defaults(input ?? {}));
  handle(REQUESTS.fixStart, (input) => fix.start(input));
  return fix;
}
