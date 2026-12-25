// Orca starts the stdio client in the agent's workspace, including chats that never run the terminal launch hook.
import { once } from 'node:events';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { MAX_BODY } from './mcp-http.mjs';
import { KEY_TTL_MS } from './mcp-keys.mjs';

// Codex changes HOME for each provider. The OS account directory is stable in both the worker and the client.
export const stdioPath = () =>
  process.platform === 'win32'
    ? '\\\\.\\pipe\\orca-sentry-mcp-v1'
    : path.join(userInfo().homedir, '.orca-sentry-mcp', 'v1.sock');

async function prepareSocket(file) {
  const folder = path.dirname(file);
  await mkdir(folder, { mode: 0o700 }).catch((e) => {
    if (e.code !== 'EEXIST') {
      throw e;
    }
  });
  const dir = await lstat(folder);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0) {
    throw new Error('unsafe socket directory');
  }
  // libuv can truncate a long socket name. Never bind a different path from the one we checked.
  if (Buffer.byteLength(file) > 103) {
    throw new Error('socket path too long');
  }
  const old = await lstat(file).catch((e) => {
    if (e.code !== 'ENOENT') {
      throw e;
    }
  });
  if (!old) {
    return;
  }
  if (!old.isSocket() || old.uid !== process.getuid()) {
    throw new Error('unsafe socket path');
  }
  // A worker killed by the OS can leave a dead socket behind. Never replace a live worker.
  await new Promise((resolve, reject) => {
    const probe = connect(file);
    probe.once('connect', () => {
      probe.destroy();
      reject(new Error('socket busy'));
    });
    probe.once('error', (e) => (e.code === 'ECONNREFUSED' ? resolve() : reject(e)));
  });
  await unlink(file);
}

export function localWorkspace(workspaces, cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
    return null;
  }
  let best = null;
  let depth = 0;
  for (const ws of workspaces) {
    if ((ws.hostId && ws.hostId !== 'local') || !ws.path || !path.isAbsolute(ws.path)) {
      continue;
    }
    const relative = path.relative(ws.path, cwd);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      continue;
    }
    const length = path.resolve(ws.path).length;
    if (length >= depth) {
      best = length === depth ? null : ws.id;
      depth = length;
    }
  }
  return best;
}

// Only a private Unix socket can authorize a keyless local chat. Windows pipe clients need a terminal launch key.
export function createStdioBridge({ file, orca, keys, enabled, handleMessage }) {
  const clients = new Map();
  const windows = process.platform === 'win32';
  const server = createServer((socket) => {
    clients.set(socket, false);
    socket.once('close', () => clients.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10_000, () => socket.destroy());
    void serve(socket).catch(() => socket.destroy());
  });
  server.maxConnections = 64;

  async function serve(socket) {
    let hello;
    let identity = null;
    const expires = Date.now() + KEY_TTL_MS;
    let buffered = '';
    socket.setEncoding('utf8');
    for await (const chunk of socket) {
      buffered += chunk;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_BODY || Date.now() >= expires || !(await enabled())) {
          return;
        }
        const msg = JSON.parse(line);
        if (!hello) {
          if (msg?.protocol !== 1 || typeof msg.cwd !== 'string') {
            return;
          }
          hello = msg;
          socket.setTimeout(0);
          if (hello.key !== undefined) {
            identity = await keys.lookup(hello.key);
            if (!identity) {
              return;
            }
          } else if (!windows) {
            const list = await orca.host.call('workspace.list', {}).catch(() => null);
            const workspaceId = localWorkspace(list?.workspaces ?? [], hello.cwd);
            if (workspaceId) {
              identity = { workspaceId };
              if (!socket.destroyed) {
                clients.set(socket, true);
              }
            }
          }
        } else {
          // Settings checks run outside a workspace. They can discover schemas but never read connection or issue data.
          if (hello.key !== undefined && !(await keys.lookup(hello.key))) {
            return;
          }
          if (socket.destroyed) {
            return;
          }
          const { body } = await handleMessage(msg, identity);
          if (body && !socket.destroyed && !socket.write(`${JSON.stringify(body)}\n`)) {
            await once(socket, 'drain');
          }
        }
        newline = buffered.indexOf('\n');
      }
      if (Buffer.byteLength(buffered) > MAX_BODY) {
        return;
      }
    }
  }

  function revoke() {
    // Keyed clients are already counted by keys.clear(). A discovery-only check holds no grant.
    let count = 0;
    for (const [socket, chat] of clients) {
      if (chat) {
        count++;
      }
      socket.destroy();
    }
    clients.clear();
    return count;
  }

  return {
    revoke,
    async start() {
      if (!windows) {
        await prepareSocket(file);
      }
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(file, () => {
          server.off('error', reject);
          resolve();
        });
      });
      server.on('error', (e) => orca.log(`mcp: local transport failed (${e.code})`));
      if (!windows) {
        await chmod(file, 0o600);
      }
    },
    async close() {
      revoke();
      if (server.listening) {
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}
