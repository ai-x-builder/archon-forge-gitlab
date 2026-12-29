import { createHash } from 'node:crypto';
import {
  copyFileSync, createReadStream, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import manifest from '../archon-plugin.json';
import { version } from '../package.json';

// Match the native builds in Archon's release workflow.
const targets = [
  'bun-darwin-arm64', 'bun-darwin-x64',
  'bun-linux-arm64', 'bun-linux-x64', 'bun-windows-x64',
];
const native = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
const root = resolve(import.meta.dir, '..');
const dist = join(root, 'dist');

export function releaseAsset(target: string): string {
  if (!targets.includes(target)) throw new Error(`Unsupported build target: ${target}`);
  return `${manifest.executable}-${target.slice(4)}${target.startsWith('bun-windows-') ? '.exe' : ''}`;
}

export function buildTargets(args: string[]): string[] {
  if (!args.length) return [native];
  if (args.length === 1 && args[0] === '--all') return targets;
  if (args.length === 1 && args[0].startsWith('--target=')) return [args[0].slice('--target='.length)];
  throw new Error('Usage: bun run build [--all | --target=bun-<os>-<arch>]');
}

// Run the compiled plugin in its staging directory, without a token.
function smoke(binary: string, cwd: string) {
  const env = { ...process.env };
  delete env.ARCHON_FORGE_TOKEN;
  const run = (args: string[], input?: object) => {
    const child = spawnSync(binary, args, {
      cwd, env, timeout: 10_000, encoding: 'utf8', input: JSON.stringify(input),
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `Failed smoke test: ${args.join(' ')}`);
    return JSON.parse(child.stdout);
  };
  const metadata = run(['metadata']);
  assert.equal(metadata.protocol, 1);
  assert.equal(metadata.name, 'gitlab');
  assert.equal(metadata.forge, 'gitlab');
  assert.equal(metadata.version, version);
  assert.ok(metadata.capabilities.includes('resolve'));
  const reply = run(['op', 'resolve'], {
    operationId: 'smoke', op: 'resolve', remote: 'git@gitlab.com:group/subgroup/app.git',
  });
  assert.equal(reply.operationId, 'smoke');
  assert.equal(reply.ok, true);
  assert.equal(reply.result.op, 'resolve');
  assert.equal(reply.result.value.kind, 'resolved');
  assert.deepEqual(reply.result.value.repo, { host: 'gitlab.com', path: 'group/subgroup/app' });
}

async function build(selected: string[]) {
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.kind, 'forge');
  assert.equal(manifest.name, 'forge-gitlab');
  assert.equal(manifest.executable, 'archon-forge-gitlab');
  mkdirSync(dist, { recursive: true });
  const stage = mkdtempSync(join(dist, '.build-'));
  try {
    const files: string[] = [];
    const checksums: string[] = [];
    for (const target of selected) {
      const asset = releaseAsset(target);
      const binary = join(stage, asset);
      const result = Bun.spawnSync([
        process.execPath, '--no-env-file', 'build', '--compile', '--no-compile-autoload-dotenv',
        '--no-compile-autoload-bunfig', `--target=${target}`, 'src/index.ts', '--outfile', binary,
      ], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
      if (!result.success) throw new Error(`Failed to compile ${target}`);
      if (target === native) {
        smoke(binary, stage);
        const local = manifest.executable + (process.platform === 'win32' ? '.exe' : '');
        copyFileSync(binary, join(stage, local));
        files.push(local);
      }
      files.push(asset);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(binary)) hash.update(chunk);
      checksums.push(`${hash.digest('hex')}  ${asset}\n`);
    }
    writeFileSync(join(stage, 'checksums.txt'), checksums.join(''));
    for (const file of [...files, 'checksums.txt']) renameSync(join(stage, file), join(dist, file));
    console.log(checksums.join('').trimEnd());
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) await build(buildTargets(Bun.argv.slice(2)));
