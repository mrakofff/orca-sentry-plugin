import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  cliArgs,
  findFrameFile,
  framePaths,
  frameSuffixes,
  openFrame,
  pathSegments,
  registerFrame,
} from '../worker/open-frame.mjs';
import { orcaCliBin, orcaCliCandidates } from '../worker/orca-cli.mjs';
import { REQUESTS } from '../worker/protocol.mjs';

async function tempDir(t, prefix = 'orca-sentry-frame-') {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function touch(root, rel) {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '// x\n');
  return file;
}

/** Fake orca: the focused workspace is `root`; editor.open is recorded, `editorFails` makes it throw. */
function fakeOrca(root, { editorFails = false, has = () => true, ctx, hostId = 'local' } = {}) {
  const calls = [];
  const logs = [];
  const orca = {
    host: {
      has,
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === 'workspace.readContext') {
          return ctx === undefined ? { workspaceId: 'ws-1', displayName: 'orc-14', branch: 'orc-14' } : ctx;
        }
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-1', path: root, name: 'orc-14', branch: 'orc-14', hostId }] };
        }
        if (method === 'editor.open' && editorFails) {
          throw new Error('renderer gone');
        }
        return {};
      },
    },
    log: (m) => logs.push(m),
  };
  return { orca, calls, logs };
}

test('pathSegments: schemes, hosts, prefixes and query are stripped', () => {
  const cases = [
    ['webpack:///./src/a.ts', 'src/a.ts'],
    ['webpack://my-app/./src/a.ts', 'src/a.ts'],
    ['app:///src/a.ts', 'src/a.ts'],
    ['file:///home/ci/build/src/a.ts', 'home/ci/build/src/a.ts'],
    ['https://cdn.example.com:8443/static/js/main.js?v=3#x', 'static/js/main.js'],
    ['/home/ci/build/src/a.py', 'home/ci/build/src/a.py'],
    ['./src/a.ts', 'src/a.ts'],
    ['~/src/a.ts', 'src/a.ts'],
    ['C:\\build\\src\\A.cs', 'build/src/A.cs'],
    ['app:///src/my%20file.ts', 'src/my file.ts'],
    ['webpack:///../../outside/../src/a.ts', 'src/a.ts'],
  ];
  for (const [raw, want] of cases) {
    assert.equal(pathSegments(raw)?.join('/'), want, raw);
  }
});

test('pathSegments: empty, non-string, NUL, only .. give null', () => {
  for (const raw of [undefined, null, 42, '', '   ', 'a\0b', 'app:///a%00b', '../..', 'x'.repeat(5000)]) {
    assert.equal(pathSegments(raw), null, String(raw).slice(0, 20));
  }
});

test('framePaths: absPath → filename → module with the filename extension', () => {
  const got = framePaths({ absPath: '/ci/src/Foo.java', filename: 'Foo.java', module: 'com.example.Foo$Inner' });
  assert.deepEqual(
    got.map((s) => s.join('/')),
    ['ci/src/Foo.java', 'Foo.java', 'com/example/Foo.java'],
  );
  assert.deepEqual(framePaths({ module: 'app.views' }), []);
  assert.deepEqual(framePaths({}), []);
});

test('findFrameFile: the longest existing suffix', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'src/a.ts');
  await touch(root, 'lib/src/a.ts');
  assert.deepEqual(await findFrameFile(root, { absPath: 'webpack:///./lib/src/a.ts' }), {
    rel: 'lib/src/a.ts',
    full: path.join(root, 'lib/src/a.ts'),
  });
  assert.equal((await findFrameFile(root, { absPath: '/home/ci/build/src/a.ts' }))?.rel, 'src/a.ts');
  assert.equal((await findFrameFile(root, { filename: './src/a.ts' }))?.rel, 'src/a.ts');
  assert.equal(await findFrameFile(root, { absPath: 'app:///nope/b.ts' }), null);
  // A directory named like a file is not a file.
  await mkdir(path.join(root, 'dir.ts'));
  assert.equal(await findFrameFile(root, { filename: 'dir.ts' }), null);
});

test('findFrameFile: module → package path (JVM)', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'com/example/Foo.java');
  const hit = await findFrameFile(root, { filename: 'Foo.java', module: 'com.example.Foo' });
  assert.equal(hit?.rel, 'com/example/Foo.java');
  assert.equal(await findFrameFile(root, { filename: 'Foo.kt', module: 'com.example.Foo' }), null);
});

test('findFrameFile: an outward symlink and .. do not escape the root', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t, 'orca-sentry-outside-');
  await touch(outside, 'secret.ts');
  await symlink(path.join(outside, 'secret.ts'), path.join(root, 'secret.ts'));
  await symlink(outside, path.join(root, 'linked'));
  assert.equal(await findFrameFile(root, { absPath: '/x/secret.ts' }), null);
  assert.equal(await findFrameFile(root, { absPath: '/x/linked/secret.ts' }), null);
  // `..` drops the prefix: a file outside the root with the same suffix is not found, one inside is.
  assert.equal(await findFrameFile(root, { filename: `../${path.basename(outside)}/secret.ts` }), null);
  await touch(root, 'ok.ts');
  await symlink(path.join(root, 'ok.ts'), path.join(root, 'alias.ts'));
  assert.equal((await findFrameFile(root, { filename: '../../alias.ts' }))?.rel, 'alias.ts');
});

test('findFrameFile: suffixes of all candidates by length; a same-named file in the root does not outrun the exact path', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'Foo.java');
  await touch(root, 'com/example/Foo.java');
  await touch(root, 'a.ts');
  await touch(root, 'src/a.ts');
  // Previously filename `Foo.java` (1 segment) was checked before module `com/example/Foo.java` (3).
  assert.equal(
    (await findFrameFile(root, { filename: 'Foo.java', module: 'com.example.Foo' }))?.rel,
    'com/example/Foo.java',
  );
  // absPath with a foreign prefix: its tail `a.ts` is shorter than `src/a.ts` from filename.
  assert.equal((await findFrameFile(root, { absPath: '/ci/x/a.ts', filename: './src/a.ts' }))?.rel, 'src/a.ts');
  assert.deepEqual(
    frameSuffixes({ absPath: '/ci/a.ts', filename: 'src/a.ts' }).map((s) => s.join('/')),
    ['ci/a.ts', 'src/a.ts', 'a.ts'],
  );
});

test('findFrameFile: an encoded and a backslash .. do not escape the root', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t, 'orca-sentry-outside-');
  await touch(outside, 'secret.ts');
  const out = path.basename(outside);
  for (const raw of [
    `app:///..%2F..%2F${out}%2Fsecret.ts`,
    `app:///x%5C..%5C..%5C${out}%5Csecret.ts`,
    `..\\..\\${out}\\secret.ts`,
  ]) {
    assert.deepEqual(pathSegments(raw), [out, 'secret.ts'], raw);
    assert.equal(await findFrameFile(root, { absPath: raw }), null, raw);
  }
  // Without a scheme %2F is not decoded: it is the literal name of one segment, not a traversal.
  assert.deepEqual(pathSegments('..%2Fsecret.ts'), ['..%2Fsecret.ts']);
});

test('findFrameFile: an unavailable root gives null, not a raw ENOENT', async (t) => {
  const root = await tempDir(t);
  assert.equal(await findFrameFile(path.join(root, 'gone'), { filename: 'a.ts' }), null);
});

test('orcaCliCandidates: env, resourcesPath, relative to execPath: resources/bin and ../bin; no cwd', () => {
  const where = {
    platform: 'darwin',
    env: { ORCA_CLI_COMMAND: '/env/orca', ORCA_CLI_BIN_DIR: '/bindir' },
    resourcesPath: '/App/Contents/Resources',
    execPath: '/App/Contents/MacOS/Orca',
  };
  assert.deepEqual(orcaCliCandidates(where), [
    '/env/orca',
    '/bindir/orca',
    '/App/Contents/Resources/bin/orca',
    '/App/Contents/Resources/bin/orcax',
    '/App/Contents/MacOS/resources/bin/orca',
    '/App/Contents/MacOS/resources/bin/orcax',
    '/App/Contents/bin/orca',
    '/App/Contents/bin/orcax',
  ]);
  assert.deepEqual(orcaCliCandidates({ platform: 'win32', env: {}, resourcesPath: null, execPath: null }), []);
  assert.ok(!orcaCliCandidates({ env: {} }).some((p) => p.startsWith(path.join(process.cwd(), 'bin'))));
});

test('orcaCliBin: the first existing absolute candidate; .cmd is skipped', () => {
  const have = new Set(['/env/orca', '/bindir/orca', '/res/bin/orca']);
  const exists = (p) => have.has(p);
  const base = { platform: 'darwin', exists, resourcesPath: '/res', execPath: null };
  assert.equal(
    orcaCliBin({ ...base, env: { ORCA_CLI_COMMAND: '/env/orca', ORCA_CLI_BIN_DIR: '/bindir' } }),
    '/env/orca',
  );
  assert.equal(
    orcaCliBin({ ...base, env: { ORCA_CLI_COMMAND: '/missing/orca', ORCA_CLI_BIN_DIR: '/bindir' } }),
    '/bindir/orca',
  );
  assert.equal(orcaCliBin({ ...base, env: {} }), '/res/bin/orca');
  assert.equal(orcaCliBin({ ...base, env: { ORCA_CLI_COMMAND: 'orca' }, resourcesPath: null }), null, 'not absolute');
  assert.equal(
    orcaCliBin({
      platform: 'win32',
      exists: () => true,
      env: { ORCA_CLI_COMMAND: 'C:\\Orca\\orca.cmd' },
      resourcesPath: null,
      execPath: null,
    }),
    null,
  );
});

test('cliArgs: an array without a shell, a column only together with a line', () => {
  assert.deepEqual(cliArgs('/w/a b.ts', '/w', 12, 5), [
    'file',
    'open',
    '/w/a b.ts',
    '--worktree',
    'path:/w',
    '--line',
    '12',
    '--column',
    '5',
    '--focus',
    '--json',
  ]);
  assert.deepEqual(cliArgs('/w/a.ts', '/w', null, 5), [
    'file',
    'open',
    '/w/a.ts',
    '--worktree',
    'path:/w',
    '--focus',
    '--json',
  ]);
});

test('openFrame: the CLI opens at a line, arguments as an array', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'worker/open-frame.mjs');
  const { orca, calls } = fakeOrca(root);
  const runs = [];
  const exec = async (bin, args) => {
    runs.push({ bin, args });
    return JSON.stringify({ ok: true });
  };
  const res = await openFrame(
    orca,
    { absPath: 'webpack:///./worker/open-frame.mjs', lineNo: 42, colNo: 7 },
    { bin: '/orca/bin/orca', exec },
  );
  assert.deepEqual(res, { opened: true, path: 'worker/open-frame.mjs', line: 42 });
  assert.deepEqual(runs, [
    {
      bin: '/orca/bin/orca',
      args: cliArgs(path.join(root, 'worker/open-frame.mjs'), root, 42, 7),
    },
  ]);
  assert.ok(!calls.some((c) => c.method === 'editor.open'));
  assert.deepEqual(JSON.parse(JSON.stringify(res)), res);
});

test('openFrame: invalid lineNo/colNo do not reach the CLI', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'a.ts');
  const { orca } = fakeOrca(root);
  let args = null;
  const res = await openFrame(
    orca,
    { filename: 'a.ts', lineNo: -1, colNo: 3 },
    {
      bin: '/orca',
      exec: async (_b, a) => {
        args = a;
        return '{"ok":true}';
      },
    },
  );
  assert.equal(res.line, null);
  assert.ok(!args.includes('--line') && !args.includes('--column'));
});

test('openFrame: no CLI or it failed → editor.open without a line', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'src/a.ts');
  for (const deps of [
    { bin: null },
    {
      bin: '/orca',
      exec: async () => {
        throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      },
    },
    { bin: '/orca', exec: async () => '{"ok":false,"error":{"message":"renderer_unavailable"}}' },
    { bin: '/orca', exec: async () => 'not json' },
  ]) {
    const { orca, calls, logs } = fakeOrca(root);
    const res = await openFrame(orca, { absPath: 'app:///src/a.ts', lineNo: 3 }, deps);
    assert.deepEqual(res, { opened: true, path: 'src/a.ts', line: null });
    assert.deepEqual(calls.at(-1), { method: 'editor.open', params: { workspaceId: 'ws-1', path: 'src/a.ts' } });
    assert.equal(logs.length, deps.bin ? 1 : 0);
  }
});

test('openFrame: editor.open failed or is missing → [file_open_failed]', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'a.ts');
  await assert.rejects(openFrame(fakeOrca(root, { editorFails: true }).orca, { filename: 'a.ts' }, { bin: null }), {
    message: /^\[file_open_failed\] /,
  });
  const has = (m) => m !== 'editor.open';
  await assert.rejects(openFrame(fakeOrca(root, { has }).orca, { filename: 'a.ts' }, { bin: null }), {
    message: /^\[file_open_failed\] /,
  });
});

test('openFrame: not_found and no_workspace are returned as a response, not an error', async (t) => {
  const root = await tempDir(t);
  const exec = async () => assert.fail('the CLI must not be called');
  assert.deepEqual(await openFrame(fakeOrca(root).orca, { filename: 'nope.ts' }, { bin: '/orca', exec }), {
    opened: false,
    reason: 'not_found',
  });
  assert.deepEqual(await openFrame(fakeOrca(root, { ctx: null }).orca, { filename: 'a.ts' }, { bin: '/orca', exec }), {
    opened: false,
    reason: 'no_workspace',
  });
});

test('openFrame: a relative or nonexistent workspace root → no_workspace', async (t) => {
  const root = await tempDir(t);
  const exec = async () => assert.fail('the CLI must not be called');
  for (const wsPath of ['tests', path.join(root, 'gone')]) {
    assert.deepEqual(
      await openFrame(fakeOrca(wsPath).orca, { filename: 'open-frame.test.mjs' }, { bin: '/orca', exec }),
      {
        opened: false,
        reason: 'no_workspace',
      },
    );
  }
});

test('openFrame: workspace on another host gives [workspace_remote], the text is not only about the tab', async (t) => {
  const root = await tempDir(t);
  await touch(root, 'a.ts');
  await assert.rejects(openFrame(fakeOrca(root, { hostId: 'ssh:box' }).orca, { filename: 'a.ts' }, { bin: null }), {
    message: /^\[workspace_remote\] /,
  });
  const en = JSON.parse(await readFile(new URL('../locales/en.json', import.meta.url), 'utf8'));
  const ru = JSON.parse(await readFile(new URL('../locales/ru.json', import.meta.url), 'utf8'));
  assert.match(en.error.workspace_remote, /files/);
  assert.match(ru.error.workspace_remote, /файлы/);
});

test('registerFrame: the frame.open handler', async () => {
  const names = [];
  registerFrame({}, (name) => names.push(name));
  assert.deepEqual(names, [REQUESTS.frameOpen]);
  assert.equal(REQUESTS.frameOpen, 'frame.open');
});
