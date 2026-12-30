// Run the release binary through the Archon CLI. All HTTP traffic goes to the fixture below.
import assert from 'node:assert/strict';
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sdlc from '../test/sdlc-operations.yaml';

const executable = 'archon-forge-gitlab' + (process.platform === 'win32' ? '.exe' : '');
const binary = resolve(process.argv[2] ?? join(import.meta.dir, '..', 'dist', executable));
const archon = Bun.which('archon');
if (!archon) throw new Error('Install the Archon CLI and put archon on PATH');
if (!(await Bun.file(binary).exists())) throw new Error('Build the plugin first or supply its path');

const host = '127.0.0.1';
const repo = { host, path: 'team/subgroup/app' };
const project = '/api/v4/projects/' + encodeURIComponent(repo.path);
const head = 'feature/fix-17';
const base = 'main';
const sha = 'a'.repeat(40);
const token = 'loopback-fixture-only';
const author = { id: 3, username: 'tester' };
const issue = {
  id: 117, iid: 17, state: 'opened', title: 'Fix parser', description: 'Handle empty input.',
  created_at: '2020-05-01T09:00:00Z',
  labels: ['bug'], author, web_url: `https://${host}/${repo.path}/issues/17`,
};
const pipeline = { id: 9, ref: head, sha, status: 'failed' };
const job = { id: 41, stage: 'test', name: 'unit', status: 'failed', commit: { id: sha }, pipeline };
const mr = {
  iid: 21, source_project_id: 1, target_project_id: 1,
  source_branch: head, target_branch: base, sha, state: 'opened', author,
  web_url: `https://${host}/${repo.path}/merge_requests/21`,
  created_at: '2020-05-01T10:00:00Z', work_in_progress: true, head_pipeline: pipeline,
  title: 'WIP: Fix parser', description: 'Closes #17',
};
const notes: { id: number; author: typeof author; body: string }[] = [];
let created = false;
let mrReads = 0;
let fileSizeBytes = 0;
const writes: string[] = [];

// GitLab CE 12.10.8 exposes work_in_progress and legacy web URLs, without a draft flag.
async function gitlab(request: Request) {
  const url = new URL(request.url);
  assert.equal(request.headers.get('PRIVATE-TOKEN'), token);
  if (request.method === 'GET' && url.pathname === '/api/v4/user') {
    return Response.json({ id: 8, username: 'automation' });
  }
  if (request.method === 'GET' && url.pathname === '/api/v4/version') {
    return Response.json({ version: '12.10.8' });
  }
  assert.ok(url.pathname === project || url.pathname.startsWith(project + '/'));
  const route = request.method + ' ' + (url.pathname.slice(project.length) || '/');
  if (request.method !== 'GET') writes.push(route);
  switch (route) {
    case 'GET /':
      return Response.json({ id: 1, path_with_namespace: repo.path, default_branch: base });
    case 'GET /issues':
      assert.equal(url.searchParams.get('state'), 'opened');
      assert.ok(url.searchParams.get('labels') === 'bug' ||
        url.searchParams.get('created_after') === issue.created_at);
      return Response.json([issue]);
    case 'GET /issues/17/resource_label_events':
      return Response.json([{
        id: 49, resource_type: 'Issue', resource_id: issue.id, action: 'add',
        created_at: issue.created_at, label: { name: 'bug' }, user: author,
      }]);
    case 'GET /issues/17':
      return Response.json(issue);
    case 'GET /issues/17/notes':
      return Response.json(notes);
    case 'POST /issues/17/notes': {
      const { body } = await request.json();
      notes.push({ id: 12, body, author });
      return Response.json(notes[0], { status: 201 });
    }
    case 'PUT /issues/17/notes/12':
      notes[0].body = (await request.json()).body;
      return Response.json(notes[0]);
    case 'GET /repository/branches/' + encodeURIComponent(head):
      return Response.json({ name: head, commit: { id: sha } });
    case 'GET /repository/files/demo.txt':
      assert.equal(url.searchParams.get('ref'), sha);
      return Response.json({
        file_path: 'demo.txt', commit_id: sha, encoding: 'base64',
        content: Buffer.alloc(fileSizeBytes, 0x61).toString('base64'),
      });
    case 'POST /merge_requests':
      assert.deepEqual(await request.json(), {
        source_branch: head, target_branch: base, title: mr.title, description: mr.description,
      });
      created = true;
      return Response.json(mr, { status: 201 });
    case 'GET /merge_requests':
      assert.equal(url.searchParams.get('scope'), 'all');
      if (!created) return Response.json([]); // archon forge check probes a synthetic head
      assert.equal(url.searchParams.get('source_branch'), head);
      assert.equal(url.searchParams.get('target_branch'), base);
      return Response.json([mr]);
    case 'GET /merge_requests/21':
      assert.ok(created);
      mrReads++;
      return Response.json(mr);
    case 'GET /pipelines/9/jobs':
      return Response.json([job]);
    case `GET /repository/commits/${sha}/statuses`:
      assert.equal(url.searchParams.get('ref'), head);
      return Response.json([]);
    case 'GET /jobs/41':
      return Response.json(job);
    case 'GET /jobs/41/trace':
      return new Response('start\nfailed\n');
    default:
      throw new Error('Unexpected GitLab request ' + route);
  }
}

const root = mkdtempSync(join(tmpdir(), 'archon-gitlab-'));
const home = join(root, '.archon');
const installed = join(home, 'plugins', executable);
const configure = (hosts: object) => writeFileSync(
  join(home, 'config.yaml'), JSON.stringify({ forge: { scanPath: false, hosts } }),
);
async function forge(op: string, data: object, expectedError?: string) {
  const child = Bun.spawn([archon!, 'forge', op, '--json', '--data-file', '-'], {
    cwd: root, timeout: 45_000,
    env: {
      PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
      HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root,
      ARCHON_HOME: home, ARCHON_TELEMETRY_DISABLED: '1',
      GITLAB_TOKEN: 'public-fixture-only', SELF_MANAGED_TOKEN: token,
    },
    stdin: new Blob([JSON.stringify(data)]), stdout: 'pipe', stderr: 'pipe',
  });
  const [code, out, err] = await Promise.all([
    child.exited, child.stdout.text(), child.stderr.text(),
  ]);
  assert.equal(code, expectedError ? 1 : 0, `${op} failed\n${err}\n${out}`);
  const response = JSON.parse(out);
  if (expectedError) {
    assert.equal(response.ok, false);
    assert.equal(response.error.kind, expectedError);
    return response;
  }
  assert.equal(response.ok, true);
  assert.equal(response.result.op, op);
  return response.result.value;
}

const operations = [...sdlc.operations, 'pr.view:any-state', 'resolve:subject', 'checks.logs'];
try {
  // Discovery only. No GitLab calls are needed for resolve or a host-only check.
  mkdirSync(join(home, 'plugins'), { recursive: true });
  copyFileSync(binary, installed);
  chmodSync(installed, 0o755);
  const privateHost = 'gitlab.example.test';
  const mapping = { plugin: 'gitlab', token_env: 'SELF_MANAGED_TOKEN' };
  configure({ [privateHost]: mapping });
  for (const [name, source] of [['gitlab.com', 'GITLAB_TOKEN'], [privateHost, mapping.token_env]]) {
    const resolved = await forge('resolve', { remote: `git@${name}:${repo.path}.git` });
    assert.deepEqual(resolved.repo, { host: name, path: repo.path });
    assert.equal((await forge('check', { host: name, operations })).credentialSource, source);
  }
  // The GitLab.com credential must never fill in for a missing host-specific one.
  configure({ [privateHost]: { ...mapping, token_env: 'UNSET_TOKEN' } });
  await forge('check', { host: privateHost, operations }, 'no_credential');

  // An explicit command with arguments must not also be discovered in the plugins directory.
  const command = join(root, executable);
  renameSync(installed, command);
  const server = Bun.serve({ hostname: host, port: 0, fetch: gitlab });
  try {
    const args = ['--host', host, '--api-origin', server.url.origin];
    configure({ [host]: { ...mapping, command, args } });
    const resolved = await forge('resolve', { remote: issue.web_url, web: true });
    assert.deepEqual(resolved.subject, { kind: 'issue', number: 17 });
    assert.deepEqual(resolved.repo, repo);
    assert.equal((await forge('check', { repo, operations })).credentialSource, mapping.token_env);
    const fileRequest = { repo, path: 'demo.txt', revision: sha };
    for (const sizeMiB of [5, 6]) {
      fileSizeBytes = sizeMiB * 1024 ** 2;
      const { text, ...identity } = await forge('repo.file', fileRequest);
      assert.deepEqual(identity, fileRequest);
      assert.ok(text === 'a'.repeat(fileSizeBytes), `repo.file text mismatch for ${sizeMiB} MiB`);
    }
    const ref = { repo, number: 17 };
    const subject = { kind: 'issue', ref };
    assert.equal((await forge('actor.self', { repo })).actor.login, 'automation');
    const byLabel = await forge('workitem.list', { repo, label: 'bug' });
    assert.deepEqual(byLabel.items.map(item => item.ref), [ref]);
    const byTime = await forge('workitem.opened', { repo, since: issue.created_at });
    assert.deepEqual(byTime.items.map(item => item.ref), [ref]);
    const event = await forge('workitem.label.added', { subject, name: 'bug' });
    assert.equal(event.added.actor.login, author.username);
    const item = await forge('workitem.view', { ref });
    assert.equal(item.body, issue.description);
    const marker = '<!-- archon:progress -->';
    const progress = (text: string) =>
      forge('workitem.comment.upsert', { subject, marker, body: marker + '\n' + text });
    assert.equal((await progress('Working')).changed, true);
    const lockDir = join(root, '.cache', 'archon-forge-gitlab', 'marker-locks');
    assert.ok(readdirSync(lockDir).some(file => file.endsWith('.sqlite')), 'Expected locks under temporary HOME');
    assert.equal((await progress('Working')).changed, false);
    const create = {
      repo, headRepo: repo, head, headRevision: sha, base, title: item.title,
      body: 'Closes #17', draft: true,
    };
    const stale = await forge('pr.create', { ...create, headRevision: 'b'.repeat(40) }, 'conflict');
    assert.equal(stale.mutation.outcome, 'refused');
    assert.equal(created, false);
    const opened = await forge('pr.create', create);
    assert.ok(mrReads > 0, 'pr.create must read the MR back');
    assert.equal(opened.pr.is_draft, true);
    const selector = { kind: 'head', repo, headRepo: repo, head, base };
    const found = await forge('pr.view', { selector });
    assert.equal(found.title, mr.title);
    assert.equal(found.pr.number, 21);
    const mrRef = { repo, number: found.pr.number };
    assert.deepEqual(await forge('pr.head', { ref: mrRef }), {
      pr: mrRef, revision: sha, ref: 'refs/merge-requests/21/head',
    });
    assert.equal((await progress(found.pr.url)).changed, true);
    const { comments } = await forge('workitem.comments', { subject });
    assert.deepEqual(comments.map(({ body }: { body: string }) => body), [marker + '\n' + mr.web_url]);
    const checks = await forge('checks.state', { ref: { repo, number: found.pr.number } });
    assert.equal(checks.revision, sha);
    assert.equal(checks.summary.state, 'red');
    const { unit } = checks.units.find((row: { unit: { id: string } }) => row.unit.id === 'job:41');
    assert.deepEqual(unit, { kind: 'check', id: 'job:41', name: job.name });
    const { log } = await forge('checks.logs', { repo, unit, maxBytes: 7 });
    assert.deepEqual(log, { kind: 'text', text: 'failed\n', truncated: true, totalBytes: 13 });
    assert.deepEqual(writes, ['POST /issues/17/notes', 'POST /merge_requests', 'PUT /issues/17/notes/12']);
    console.log(`Passed Archon discovery, ${sdlc.operations.length} SDLC capability checks, host credentials and GitLab CE 12.10.8 fixture flow.`);
  } finally {
    await server.stop(true);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
