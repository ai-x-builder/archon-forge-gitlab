// Optional integration test with an Archon 0.21.0 source checkout. Only the
// registry is a fixture. Git, Archon's installer and the release file are real.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import manifest from '../archon-plugin.json';
import { version } from '../package.json';
import { releaseAsset } from './build';

const project = resolve(import.meta.dir, '..');
const source = process.argv[2];
if (!source) throw new Error('Pass the path of an Archon v0.21.0 checkout with dependencies installed');
const id = 'ai-x-builder/archon-forge-gitlab';
const tag = 'v' + version;
const platform = process.platform === 'win32' ? 'windows' : process.platform;
const asset = releaseAsset('bun-' + platform + '-' + process.arch);
const binary = Bun.file(join(project, 'dist', asset));
const checksums = Bun.file(join(project, 'dist/checksums.txt'));
if (!(await binary.exists()) || !(await checksums.exists())) throw new Error('Run bun run build first');

async function verify(root: string, source: string) {
  const cli = join(source, 'packages/cli/src');
  const pkg = await Bun.file(join(source, 'packages/forge/package.json')).json();
  assert.equal(pkg.version, '0.21.0');
  const { pluginCommand } = await import(join(cli, 'commands/plugin.ts'));
  const { createReleaseRepo, serveFixtureGit } = await import(join(cli, 'test-support/plugin-fixture.ts'));
  const { discoverPlugins } = await import(join(source, 'packages/forge/src/discovery.ts'));
  const { receiptPath } = await import(join(source, 'packages/plugin-manifest/src/store.ts'));

  const repo = join(root, 'fixture');
  const commits = await createReleaseRepo(repo, [{ tag, annotated: true }]);
  const commit = commits.get(tag);
  const downloads = '/' + id + '/releases/download/' + tag + '/';
  let corrupt = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/' + id + '/releases/latest') {
        return new Response(null, { status: 302, headers: { location: '/' + id + '/releases/tag/' + tag } });
      }
      if (path === '/raw/' + id + '/' + commit + '/archon-plugin.json') return Response.json(manifest);
      if (path === downloads + 'checksums.txt') return new Response(checksums);
      if (path === downloads + asset) return new Response(corrupt ? 'invalid release' : binary);
      const git = await serveFixtureGit(repo, path, [id]);
      return git ?? new Response(null, { status: 404 });
    },
  });
  try {
    const pluginsDir = join(root, 'plugins');
    const env = {
      configPath: join(root, 'config.yaml'), projectDir: root, pluginsDir,
      archonVersion: pkg.version, githubUrl: server.url.origin, rawUrl: server.url.origin + '/raw',
    };
    const receipt = receiptPath(pluginsDir, id);
    assert.equal(await pluginCommand('add', [id], env), 0);
    const installed = await Bun.file(receipt).json();
    assert.equal(installed.commit, commit);
    assert.equal(installed.tag, tag);
    assert.equal(installed.id, id);
    const found = await discoverPlugins({ config: { scanPath: false }, pluginsDir });
    assert.equal(found.byHost.get('gitlab.com')?.metadata.version, version);
    assert.equal(await pluginCommand('list', [], env), 0);
    assert.equal(await pluginCommand('remove', [id], env), 0);
    assert.ok(!existsSync(receipt));
    corrupt = true;
    const errors: string[] = [];
    const saved = console.error;
    try {
      console.error = (...args) => errors.push(args.join(' '));
      assert.equal(await pluginCommand('add', [id + '@' + tag], env), 1);
    } finally {
      console.error = saved;
    }
    assert.match(errors.join('\n'), /does not match checksums\.txt/);
    assert.ok(!existsSync(receipt));
    console.log('Verified local add, receipt, discovery, list, removal and checksum rejection.');
  } finally {
    await server.stop(true);
  }
}

// This is a standalone CLI. Drop inherited configuration before loading Archon,
// and give git and the installer only disposable directories to write to.
const checkout = resolve(source);
const root = mkdtempSync(join(tmpdir(), 'forge-gitlab-install-'));
const original = process.cwd();
try {
  process.chdir(root);
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'SYSTEMROOT', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP'].includes(key.toUpperCase())) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, ARCHON_HOME: root, ARCHON_TELEMETRY_DISABLED: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
  console.log('Using a loopback release server and a temporary Archon home.');
  await verify(root, checkout);
} finally {
  process.chdir(original);
  rmSync(root, { recursive: true, force: true });
}
