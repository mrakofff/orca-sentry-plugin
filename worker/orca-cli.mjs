import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

// Packaged workers may have only ORCA_APP_RESOURCES_PATH or the app executable. Never search the workspace or PATH.
export function orcaCliCandidates({
  env = process.env,
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
} = {}) {
  const suffix = platform === 'win32' ? '.exe' : '';
  const execDir = execPath && path.dirname(execPath);
  const dirs = [
    env.ORCA_APP_RESOURCES_PATH && path.join(env.ORCA_APP_RESOURCES_PATH, 'bin'),
    resourcesPath && path.join(resourcesPath, 'bin'),
    execDir && path.join(execDir, 'resources', 'bin'),
    execDir && platform === 'darwin' && path.join(execDir, '..', 'Resources', 'bin'),
    execDir && path.join(execDir, '..', 'bin'),
  ];
  const candidates = [
    env.ORCAX_CLI_COMMAND,
    env.ORCA_CLI_COMMAND,
    env.ORCAX_CLI_BIN_DIR && path.join(env.ORCAX_CLI_BIN_DIR, `orcax${suffix}`),
    env.ORCA_CLI_BIN_DIR && path.join(env.ORCA_CLI_BIN_DIR, `orca${suffix}`),
    ...dirs.filter(Boolean).flatMap((dir) => [path.join(dir, `orca${suffix}`), path.join(dir, `orcax${suffix}`)]),
  ];
  return [...new Set(candidates.filter(Boolean))];
}

/** The first absolute existing candidate. Skip .cmd and .bat as they require a shell. */
export function orcaCliBin({ exists = existsSync, ...where } = {}) {
  return (
    orcaCliCandidates(where).find(
      (p) => typeof p === 'string' && path.isAbsolute(p) && !/\.(cmd|bat)$/i.test(p) && exists(p),
    ) ?? null
  );
}

export const runCli = (bin, args, timeout = 15_000) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, windowsHide: true, shell: false }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });
