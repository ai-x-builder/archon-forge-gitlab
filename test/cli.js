import { resolve } from 'node:path';

// Run current sources even if an older binary exists in dist. The release and
// CLI smoke tests exercise the compiled executable separately.
export const plugin = [process.execPath, '--no-env-file', resolve(import.meta.dir, '../src/index.ts')];

export async function execute(args, input, token) {
  const child = Bun.spawn([...plugin, ...args], {
    env: {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      SYSTEMROOT: process.env.SYSTEMROOT,
      ...(token ? { ARCHON_FORGE_TOKEN: token } : {}),
    },
    stdin: new Blob([input ?? '']),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, out, err };
}
