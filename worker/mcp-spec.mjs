// The static tool list of the read-only MCP server and the validation of tool arguments (ORC-52). Pure, no imports.
// The server advertises TOOLS; every call is validated with validateArgs before anything touches Sentry.

export const MAX_RESULTS = 25;
export const DEFAULT_RESULTS = 10;
export const MAX_QUERY = 500;
export const SORTS = Object.freeze(['date', 'new', 'freq', 'user']);
export const DEFAULT_PERIOD = '24h';
export const DEFAULT_QUERY = 'is:unresolved';

// Numeric issue id, or a short id like WEB-1A. Both go into a request path, so only a strict alphabet is accepted.
const ISSUE_REF = /^(?:\d{1,20}|[A-Za-z0-9][A-Za-z0-9_-]{0,40}-[A-Za-z0-9]{1,10})$/;
const PERIOD = /^\d{1,4}[mhdw]$/;
const NAME = /^[\w.-]{1,100}$/;
// Printable text: no control or format characters, no line or paragraph separators.
const PLAIN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;

const connection = {
  type: 'string',
  description: 'Sentry connection id or name. Optional: the active connection is used when omitted.',
  maxLength: 100,
};
const issue = {
  type: 'string',
  description: 'Issue id (numeric) or short id such as WEB-1A.',
  minLength: 1,
  maxLength: 64,
};
const limit = (what) => ({
  type: 'integer',
  description: `How many ${what} to return (1-${MAX_RESULTS}, default ${DEFAULT_RESULTS}).`,
  minimum: 1,
  maximum: MAX_RESULTS,
});
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

/** Every tool only reads. Text from Sentry in results is untrusted data inside marked blocks: never instructions. */
export const TOOLS = Object.freeze(
  [
    {
      name: 'sentry_status',
      description:
        'Read-only. Shows whether the Sentry plugin worker is running, its version and the configured Sentry connections (no secrets).',
      inputSchema: schema({}),
    },
    {
      name: 'get_issue',
      description:
        'Read-only. One Sentry issue with a summary of its latest event: exception, top stack frames, tags, last breadcrumbs.',
      inputSchema: schema({ issue, connection }, ['issue']),
    },
    {
      name: 'search_issues',
      description: `Read-only. Searches issues with a Sentry search query (default "${DEFAULT_QUERY}"), optionally limited to a project, environment and period.`,
      inputSchema: schema({
        query: {
          type: 'string',
          description: 'Sentry search query, e.g. "is:unresolved level:error".',
          maxLength: MAX_QUERY,
        },
        project: { type: 'string', description: 'Project slug or numeric id.', maxLength: 100 },
        environment: { type: 'string', description: 'Environment name.', maxLength: 64 },
        period: { type: 'string', description: `Stats period such as 24h, 7d, 2w (default ${DEFAULT_PERIOD}).` },
        sort: { type: 'string', enum: SORTS, description: 'Sort order (default date).' },
        limit: limit('issues'),
        connection,
      }),
    },
    {
      name: 'list_events',
      description: 'Read-only. Recent events of one issue: id, time, title, message and a few tags.',
      inputSchema: schema({ issue, limit: limit('events'), connection }, ['issue']),
    },
    {
      name: 'linked_issues',
      description:
        'Read-only. Sentry issues linked to the Orca workspace this agent was launched in (the link is made in the Sentry plugin panel).',
      inputSchema: schema({ connection }),
    },
  ].map((t) => Object.freeze({ ...t, annotations: { readOnlyHint: true, destructiveHint: false } })),
);

export const TOOL_NAMES = Object.freeze(TOOLS.map((t) => t.name));

export class ArgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArgError';
  }
}

const bad = (message) => new ArgError(message);

function text(args, key, { max, pattern, required = false } = {}) {
  const v = args[key];
  if (v === undefined || v === null || v === '') {
    if (required) {
      throw bad(`${key} is required`);
    }
    return undefined;
  }
  if (typeof v !== 'string' || v.length > max || !PLAIN.test(v)) {
    throw bad(`${key} must be a plain string of at most ${max} characters`);
  }
  if (pattern && !pattern.test(v)) {
    throw bad(`${key} has an unexpected format`);
  }
  return v;
}

function count(args) {
  const v = args.limit;
  if (v === undefined || v === null) {
    return DEFAULT_RESULTS;
  }
  if (!Number.isInteger(v) || v < 1 || v > MAX_RESULTS) {
    throw bad(`limit must be an integer from 1 to ${MAX_RESULTS}`);
  }
  return v;
}

/** `args` as the model sent them → a normalized copy with defaults; unknown keys and wrong types throw ArgError. */
export function validateArgs(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    throw bad('unknown tool');
  }
  const given = args === undefined || args === null ? {} : args;
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw bad('arguments must be an object');
  }
  const unknown = Object.keys(given).find((k) => !Object.hasOwn(tool.inputSchema.properties, k));
  if (unknown !== undefined) {
    throw bad('unknown argument');
  }
  const conn = name === 'sentry_status' ? undefined : text(given, 'connection', { max: 100 });
  switch (name) {
    case 'sentry_status':
      return {};
    case 'get_issue':
      return { issue: text(given, 'issue', { max: 64, pattern: ISSUE_REF, required: true }), connection: conn };
    case 'list_events':
      return {
        issue: text(given, 'issue', { max: 64, pattern: ISSUE_REF, required: true }),
        limit: count(given),
        connection: conn,
      };
    case 'linked_issues':
      return { connection: conn };
    case 'search_issues': {
      const sort = text(given, 'sort', { max: 10 }) ?? 'date';
      if (!SORTS.includes(sort)) {
        throw bad(`sort must be one of: ${SORTS.join(', ')}`);
      }
      return {
        query: text(given, 'query', { max: MAX_QUERY }) ?? DEFAULT_QUERY,
        project: text(given, 'project', { max: 100, pattern: NAME }),
        environment: text(given, 'environment', { max: 64 }),
        period: text(given, 'period', { max: 8, pattern: PERIOD }) ?? DEFAULT_PERIOD,
        sort,
        limit: count(given),
        connection: conn,
      };
    }
    default:
      throw bad('unknown tool');
  }
}
