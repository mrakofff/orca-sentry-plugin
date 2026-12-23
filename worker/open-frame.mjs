// Stack frame → file of the current workspace in the Orca editor at a line (ORC-14, ADR 0013). Only the CLI
// `orca file open --line` can do a line; the host's `editor.open` opens a file without a position, so it is the fallback.
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { SentryError } from './errors.mjs';
import { orcaCliBin, runCli } from './orca-cli.mjs';
import { REQUESTS } from './protocol.mjs';
import { resolveWorkspace } from './workspace.mjs';

// The frame path is untrusted data: length and depth are bounded, one stat per suffix.
const MAX_PATH_LEN = 2048;
const MAX_SEGMENTS = 32;

/**
 * Sentry frame path → relative path segments: scheme and host (`webpack://ns/`, `app:///`, `file://`, URL) are stripped
 * together with query/hash, then `./`, `~/`, drive letter; `..` drops everything before it, so no suffix escapes the root.
 */
export function pathSegments(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  let s = raw.trim();
  if (!s || s.length > MAX_PATH_LEN) {
    return null;
  }
  const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(.*)$/i.exec(s);
  if (url) {
    s = url[1].replace(/[?#].*$/, '');
    try {
      s = decodeURIComponent(s);
    } catch {}
  }
  if (s.includes('\0')) {
    return null;
  }
  s = s.replace(/\\/g, '/').replace(/^[a-z]:(?=\/)/i, '');
  const segs = s.split('/').filter((x) => x && x !== '.' && x !== '~');
  const rest = segs.slice(segs.lastIndexOf('..') + 1);
  return rest.length > 0 ? rest.slice(-MAX_SEGMENTS) : null;
}

// `com.example.Foo$Inner` + `Foo.java` → `com/example/Foo.java`: for JVM/Python the package is only in module.
function moduleSegments(module, filename) {
  const ext = typeof filename === 'string' ? path.extname(filename) : '';
  if (typeof module !== 'string' || !ext || !/^[\w$]+(\.[\w$]+)+$/.test(module)) {
    return null;
  }
  const parts = module.split('.');
  parts[parts.length - 1] = parts[parts.length - 1].replace(/\$.*$/, '');
  return parts[parts.length - 1] ? [...parts.slice(0, -1), `${parts[parts.length - 1]}${ext}`] : null;
}

/** Candidates from the most precise: absPath, filename, module (+ filename extension). */
export function framePaths({ absPath, filename, module } = {}) {
  return [pathSegments(absPath), pathSegments(filename), moduleSegments(module, filename)].filter(Boolean);
}

const inside = (root, file) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Suffixes of all candidates in one queue from long to short: a same-named file does not outrun the exact path. */
export function frameSuffixes(input) {
  const seen = new Set();
  const out = [];
  for (const segs of framePaths(input)) {
    for (let i = 0; i < segs.length; i++) {
      const suffix = segs.slice(i);
      const rel = suffix.join('/');
      if (!seen.has(rel)) {
        seen.add(rel);
        out.push(suffix);
      }
    }
  }
  // sort is stable: at equal length the absPath → filename → module order is preserved.
  return out.sort((a, b) => b.length - a.length);
}

/**
 * The first existing file among the suffixes whose realpath is inside the root's realpath (a symlink pointing outside is skipped).
 * Only stat/realpath: the tree is not walked, files are not read. Root unavailable: null.
 */
export async function findFrameFile(root, input) {
  const rootReal = await realpath(root).catch(() => null);
  if (!rootReal) {
    return null;
  }
  for (const suffix of frameSuffixes(input)) {
    const full = path.join(root, ...suffix);
    const st = await stat(full).catch(() => null);
    if (!st?.isFile()) {
      continue;
    }
    const real = await realpath(full).catch(() => null);
    if (real && inside(rootReal, real)) {
      return { rel: suffix.join('/'), full };
    }
  }
  return null;
}

const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : null);

export function cliArgs(file, worktree, line, column) {
  return [
    'file',
    'open',
    file,
    '--worktree',
    `path:${worktree}`,
    ...(line ? ['--line', String(line)] : []),
    ...(line && column ? ['--column', String(column)] : []),
    '--focus',
    '--json',
  ];
}

/**
 * frame.open { connectionId?, filename?, absPath?, module?, lineNo?, colNo? } → `{ opened: true, path, line }` |
 * `{ opened: false, reason: 'no_workspace' | 'not_found' }`. If the CLI is not found or fails, `editor.open` without a line
 * (`line: null`). `deps` is for tests: `bin`, `exec(bin, args) → stdout`.
 */
export async function openFrame(orca, input = {}, deps = {}) {
  let ws;
  try {
    ws = await resolveWorkspace(orca);
  } catch (e) {
    if (e?.errorCode === 'workspace_not_found') {
      return { opened: false, reason: 'no_workspace' };
    }
    throw e;
  }
  // A relative or unavailable root: suffixes would be searched from the worker's cwd.
  if (
    !path.isAbsolute(ws.path) ||
    !(await stat(ws.path).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  ) {
    return { opened: false, reason: 'no_workspace' };
  }
  const hit = await findFrameFile(ws.path, input ?? {});
  if (!hit) {
    return { opened: false, reason: 'not_found' };
  }
  const line = posInt(input?.lineNo);
  const column = line ? posInt(input?.colNo) : null;
  const bin = 'bin' in deps ? deps.bin : orcaCliBin();
  if (bin) {
    try {
      const out = await (deps.exec ?? runCli)(bin, cliArgs(hit.full, ws.path, line, column));
      let res = null;
      try {
        res = JSON.parse(out);
      } catch {}
      if (!res?.ok) {
        throw new Error(res?.error?.message || 'no ok in CLI output');
      }
      return { opened: true, path: hit.rel, line };
    } catch (e) {
      orca.log(`frame.open: orca file open failed (${e?.message || e}); falling back to editor.open`);
    }
  }
  if (!orca.host.has?.('editor.open')) {
    throw new SentryError('This Orca version cannot open files', { errorCode: 'file_open_failed' });
  }
  try {
    await orca.host.call('editor.open', { workspaceId: ws.id, path: hit.rel });
  } catch (e) {
    throw new SentryError(`Orca could not open ${hit.rel}: ${e?.message || e}`, { errorCode: 'file_open_failed' });
  }
  return { opened: true, path: hit.rel, line: null };
}

export function registerFrame(orca, handle) {
  handle(REQUESTS.frameOpen, (input) => openFrame(orca, input ?? {}));
}
