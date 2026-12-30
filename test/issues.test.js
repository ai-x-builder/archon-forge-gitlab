import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeFailure, GitLabClient } from '../src/client.js';
import { issueHandlers } from '../src/issues.js';

import { contentDigest, forgeResponseSchema } from '../vendor/forge/operations';
import { matchesForgeOperationResponse } from '../vendor/forge/response-match';
import { plugin } from './cli.js';

const repo = { host: 'gitlab.example', path: 'group/subgroup/project' };
const metadata = {
  name: 'gitlab',
  version: '0.1.0',
  forge: 'gitlab',
  protocol: 1,
  hosts: [repo.host],
  capabilities: Object.keys(issueHandlers),
  token_env: [],
};
const ref = { repo, number: 17 };
const issue = { kind: 'issue', ref };
const issuesPath = '/api/v4/projects/group%2Fsubgroup%2Fproject/issues';
const itemPath = issuesPath + '/17';
const notesPath = itemPath + '/notes';
const labelsPath = '/api/v4/projects/group%2Fsubgroup%2Fproject/labels';
const user = { id: 1, username: 'operator' };
const webUrl = 'https://gitlab.example/group/subgroup/project/-/issues/17';

function issueData(fields = {}) {
  return {
    iid: 17,
    state: 'opened',
    web_url: webUrl,
    description: '',
    title: 'Problem',
    labels: [],
    author: user,
    ...fields,
  };
}

function fixture(handle) {
  return new GitLabClient({
    host: repo.host,
    origin: 'https://' + repo.host,
    token: 'placeholder',
    async fetchImpl(url, options) {
      const next = handle(
        options.method,
        url,
        options.body === undefined ? null : JSON.parse(options.body),
        options,
      );
      if (next instanceof Response) return next;
      return Response.json(next);
    },
  });
}

async function call(client, op, args) {
  const operationId = 'issue-fixture';
  const request = { operationId, op, ...args };
  const value = await issueHandlers[op](client, request);
  const response = forgeResponseSchema.parse({ operationId, ok: true, result: { op, value } });
  expect(matchesForgeOperationResponse(request, response, metadata, { repository: repo.host, selected: repo.host, aliased: false })).toBe(true);
  return value;
}

test('reads a project work item URL only for the requested issue', async () => {
  const url = webUrl.replace('/-/issues/', '/-/work_items/');
  const view = (web_url) => call(fixture(() => issueData({ web_url })), 'workitem.view', { ref });
  expect((await view(url)).url).toBe(url);
  const legacy = webUrl.replace('/-/issues/', '/issues/');
  expect((await view(legacy)).url).toBe(legacy);
  for (const mismatch of [
    url.replace(repo.host, 'other.example'),
    url.replace(repo.path, 'other/project'),
    url.replace('/17', '/18'),
    url.replace('/work_items/', '/merge_requests/'),
  ]) {
    await expect(view(mismatch)).rejects.toMatchObject({ kind: 'invalid_response' });
  }
});

test('creates an issue once and independently verifies its marked description', async () => {
  const marker = '<!-- archon-create:item -->';
  const body = marker + '\nProblem';
  let stored = null;
  let posts = 0;
  const client = fixture((method, url, json) => {
    if (url.pathname === issuesPath && method === 'GET') {
      expect(url.searchParams.get('scope')).toBe('all');
      return stored ? [stored] : [];
    }
    if (url.pathname === issuesPath && method === 'POST') {
      posts++;
      expect(json).toEqual({ title: 'Problem', description: body });
      stored = issueData({ description: json.description });
      return stored;
    }
    if (url.pathname === itemPath && method === 'GET' && stored) return stored;
    throw new Error('Unexpected API request');
  });
  const args = { repo, title: 'Problem', marker, body };
  expect(await call(client, 'workitem.create', args)).toMatchObject({
    changed: true,
    markerDigest: contentDigest(marker),
    bodyDigest: contentDigest(body),
  });
  expect(await call(client, 'workitem.create', args)).toMatchObject({ changed: false });
  expect(posts).toBe(1);
});

for (const op of ['workitem.create', 'workitem.comment.upsert']) {
  test(op + ' creates one marked record across two plugin processes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'archon-gitlab-marker-'));
    const creatingIssue = op === 'workitem.create';
    const collection = creatingIssue ? issuesPath : notesPath;
    const stored = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname.toLowerCase();
        const localIssue = (fields) =>
          issueData({ web_url: webUrl.replace(repo.host, '127.0.0.1'), ...fields });
        if (path === collection.toLowerCase()) {
          if (request.method === 'GET') {
            // Hold the first empty snapshot open so an unlocked competitor can
            // also receive it, even if the subprocesses start slightly apart.
            const result = Response.json(stored);
            if (!stored.length) await Bun.sleep(200);
            return result;
          }
          if (request.method === 'POST') {
            const payload = await request.json();
            const row = creatingIssue ? localIssue(payload) : { id: stored.length + 1, ...payload };
            stored.push(row);
            return Response.json(row, { status: 201 });
          }
        }
        if (path === itemPath.toLowerCase()) {
          return Response.json(creatingIssue && stored.length ? stored[0] : localIssue({}));
        }
        return new Response(null, { status: 404 });
      },
    });
    const marker = '<!-- concurrent -->';
    async function run(alias) {
      const host = '127.0.0.1';
      const target = alias
        ? { host: host + ':443', hostClaim: true, path: repo.path.toUpperCase() }
        : { host, path: repo.path };
      const args = creatingIssue
        ? { repo: target, title: 'Problem' }
        : { subject: { kind: 'issue', ref: { repo: target, number: 17 } } };
      const command = [...plugin, '--host', host, '--api-origin', server.url.origin, 'op', op];
      const request = { op, operationId: 'create', marker, body: marker, ...args };
      const child = Bun.spawn(command, {
        env: { SYSTEMROOT: process.env.SYSTEMROOT, HOME: directory, USERPROFILE: directory, ARCHON_FORGE_TOKEN: 'test' },
        stdin: new Blob([JSON.stringify(request)]),
        stdout: 'pipe',
      });
      const answer = await new Response(child.stdout).json();
      expect(await child.exited).toBe(0);
      expect(answer.ok).toBe(true);
      return answer.result.value.changed;
    }
    try {
      const changed = await Promise.all([run(false), run(true)]);
      expect(changed.sort()).toEqual([false, true]);
      expect(stored).toHaveLength(1);
    } finally {
      server.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test(op + ' reports a duplicate from a concurrent remote writer during read-back', async () => {
    const marker = '<!-- duplicate -->';
    const creatingIssue = op === 'workitem.create';
    const collection = creatingIssue ? issuesPath : notesPath;
    const createdAt = '2026-01-01T00:00:02Z';
    const newest = issueData({ created_at: '2026-01-01T00:00:01Z' });
    const older = issueData({ iid: 16, created_at: '2025-05-01T00:00:00Z' });
    const created = creatingIssue
      ? issueData({ iid: 18, created_at: createdAt, description: marker })
      : { id: 18, body: marker };
    let posts = 0;
    const client = fixture((method, url) => {
      if (url.pathname === collection) {
        if (method === 'POST') {
          posts++;
          return created;
        }
        if (posts) {
          if (creatingIssue) {
            expect(url.searchParams.get('updated_after')).toBe(newest.created_at);
            return [created, { ...older, description: marker, updated_at: createdAt }];
          }
          return [created, { ...created, id: 19 }];
        }
        return creatingIssue ? [newest, older] : [];
      }
      if (url.pathname === itemPath) return issueData();
      throw new Error('Unexpected API request');
    });
    const args = creatingIssue ? { repo, title: 'Problem' } : { subject: issue };
    await expect(call(client, op, { marker, body: marker, ...args })).rejects.toMatchObject({
      kind: 'conflict',
      outcome: 'verification_failed',
    });
    expect(posts).toBe(1);
  });
}

test('editing a marked note reports a concurrent duplicate even if the edit was applied', async () => {
  const marker = '<!-- edited -->';
  const note = { id: 18, body: marker + '\nBefore' };
  const notes = [note];
  const client = fixture((method, url, body) => {
    if (url.pathname === itemPath && method === 'GET') return issueData();
    if (url.pathname === notesPath && method === 'GET') return notes;
    if (url.pathname === notesPath + '/18' && method === 'PUT') {
      note.body = body.body;
      notes.push({ id: 19, body: marker });
      return note;
    }
    if (url.pathname === notesPath + '/18' && method === 'GET') return note;
    throw new Error('Unexpected API request');
  });
  await expect(call(client, 'workitem.comment.upsert', {
    subject: issue, marker, body: marker + '\nAfter',
  })).rejects.toMatchObject({ kind: 'conflict', outcome: 'verification_failed' });
  expect(note.body).toBe(marker + '\nAfter');
});

test('applies label deltas without overwriting concurrent labels', async () => {
  let storedLabels = ['keep'];
  const client = fixture((method, url, json) => {
    if (url.pathname === labelsPath && method === 'GET') return [{ name: 'queue' }];
    if (url.pathname === itemPath && method === 'GET') return issueData({ labels: storedLabels });
    if (url.pathname === itemPath && method === 'PUT') {
      expect(json).toEqual({ add_labels: 'queue' });
      storedLabels = [...storedLabels, 'concurrent', 'queue'];
      return issueData({ labels: storedLabels });
    }
    throw new Error('Unexpected API request');
  });
  expect(await call(client, 'workitem.label.add', { subject: issue, name: 'queue' })).toMatchObject(
    {
      labels: ['keep', 'concurrent', 'queue'],
    },
  );
});

test('refuses a scoped label addition that would remove another label', async () => {
  const current = ['priority::low', 'keep'];
  let writes = 0;
  const client = fixture((method, url) => {
    if (url.pathname === itemPath && method === 'GET') return issueData({ labels: current });
    if (url.pathname === labelsPath) return [{ name: 'priority::high' }];
    if (url.pathname === '/api/graphql') return scopedLabelsResponse(true);
    if (url.pathname === itemPath && method === 'PUT') {
      writes++;
      // GitLab replaces the existing label when the new label shares its scope.
      current.splice(0, 1, 'priority::high');
      return issueData({ labels: current });
    }
    throw new Error('Unexpected API request');
  });
  await expect(call(client, 'workitem.label.add', { subject: issue, name: 'priority::high' }))
    .rejects.toMatchObject({ kind: 'conflict', outcome: 'refused' });
  expect(current).toEqual(['priority::low', 'keep']);
  expect(writes).toBe(0);
});

function scopedLabelsResponse(enabled) {
  return {
    data: {
      project: {
        id: 'gid://gitlab/Project/17',
        fullPath: repo.path,
        workItemTypes: {
          nodes: [{
            widgetDefinitions: [{
              __typename: 'WorkItemWidgetDefinitionLabels',
              allowsScopedLabels: enabled,
            }],
          }],
        },
      },
    },
  };
}

function scopedLabelFixture({ name, current, settings, version, onPut }) {
  const requests = [];
  const client = fixture((method, url, body, options) => {
    requests.push(method + ' ' + url.pathname);
    if (url.pathname === itemPath && method === 'GET') {
      return issueData({ project_id: 17, labels: current });
    }
    if (url.pathname === labelsPath && method === 'GET') return [{ name }];
    if (url.pathname === '/api/graphql' && settings) {
      expect(method).toBe('GET');
      expect(url.origin).toBe('https://' + repo.host);
      expect(JSON.parse(url.searchParams.get('variables'))).toEqual({ path: repo.path });
      expect(url.searchParams.get('query')).toContain('allowsScopedLabels');
      expect(url.href).not.toContain('placeholder');
      expect(options.headers.Authorization).toBe('Bearer placeholder');
      expect(options.redirect).toBe('manual');
      expect(options.signal).toBe(client.deadline);
      return settings();
    }
    if (url.pathname === '/api/v4/version' && version) return version;
    if (url.pathname === itemPath && method === 'PUT' && onPut) {
      onPut(current, body);
      return issueData({ labels: current });
    }
    throw new Error('Unexpected API request: ' + method + ' ' + url.pathname);
  });
  return { client, requests };
}

test('an enabled scope cannot evict a label assigned after the item was read', async () => {
  const name = 'team::frontend::ready';
  const current = ['team::backend::ready', 'Team::frontend::review'];
  const { client, requests } = scopedLabelFixture({
    name, current,
    settings: () => {
      current.push('team::frontend::review');
      return scopedLabelsResponse(true);
    },
  });
  await expect(call(client, 'workitem.label.add', { subject: issue, name }))
    .rejects.toMatchObject({ kind: 'unsupported_op', outcome: 'refused' });
  expect(current).toContain('team::frontend::review');
  expect(requests).not.toContain('PUT ' + itemPath);
});

for (const ce of [false, true]) {
  test('double-colon labels coexist with scoped labels disabled by ' + (ce ? 'edition' : 'project settings'), async () => {
    const name = 'priority::high';
    const current = ['priority::low', 'keep'];
    const { client, requests } = scopedLabelFixture({
      name, current,
      settings: () => ce ? { errors: [{ message: 'Unknown type' }] } : scopedLabelsResponse(false),
      version: ce ? { enterprise: false } : undefined,
      onPut: (labels, body) => labels.push(body.add_labels),
    });
    expect(await call(client, 'workitem.label.add', { subject: issue, name }))
      .toMatchObject({ changed: true, labels: ['priority::low', 'keep', name] });
    expect(requests.includes('GET /api/v4/version')).toBe(ce);
  });
}

test('detects loss of an existing same-scope label on read-back', async () => {
  const name = 'priority::high';
  const { client } = scopedLabelFixture({
    name, current: ['priority::low'], settings: () => scopedLabelsResponse(false),
    onPut: (labels) => labels.splice(0, 1, name),
  });
  await expect(call(client, 'workitem.label.add', { subject: issue, name }))
    .rejects.toMatchObject({ outcome: 'verification_failed' });
});

test('a scoped no-op or removal needs no project capability query', async () => {
  const name = 'priority::high';
  const { client, requests } = scopedLabelFixture({
    name, current: [name, 'keep'], onPut: (labels, body) => {
      expect(body).toEqual({ remove_labels: name });
      labels.splice(labels.indexOf(name), 1);
    },
  });
  expect(await call(client, 'workitem.label.add', { subject: issue, name }))
    .toMatchObject({ changed: false });
  expect(await call(client, 'workitem.label.remove', { subject: issue, name }))
    .toMatchObject({ changed: true, labels: ['keep'] });
  expect(requests).not.toContain('GET /api/graphql');
  expect(requests).not.toContain('GET /api/v4/version');
});

test('unknown, ambiguous or partial capability evidence cannot authorize a scoped add', async () => {
  const wrongProject = scopedLabelsResponse(false);
  wrongProject.data.project.fullPath = 'another/project';
  const wrongId = scopedLabelsResponse(false);
  wrongId.data.project.id = 'gid://gitlab/Project/18';
  const ambiguous = scopedLabelsResponse(false);
  ambiguous.data.project.workItemTypes.nodes[0].widgetDefinitions.push({
    __typename: 'WorkItemWidgetDefinitionLabels', allowsScopedLabels: true,
  });
  const name = 'priority::high';
  for (const result of [
    { errors: [{ message: 'Unknown type' }] },
    { ...scopedLabelsResponse(false), errors: [{ message: 'Partial result' }] },
    scopedLabelsResponse('false'), wrongProject, wrongId, ambiguous,
  ]) {
    const { client, requests } = scopedLabelFixture({
      name, current: [], settings: () => result, version: { enterprise: true },
    });
    await expect(call(client, 'workitem.label.add', { subject: issue, name }))
      .rejects.toMatchObject({ outcome: 'refused' });
    expect(requests).not.toContain('PUT ' + itemPath);
  }
});

test('a disabled GraphQL route can fall back to CE while transient failures stay retryable', async () => {
  const name = 'priority::high';
  for (const status of [403, 405, 429, 503]) {
    const { client, requests } = scopedLabelFixture({
      name, current: [], settings: () => new Response(null, { status }), version: { enterprise: false },
      onPut: (labels) => labels.push(name),
    });
    const add = call(client, 'workitem.label.add', { subject: issue, name });
    if (status === 403 || status === 405) {
      expect(await add).toMatchObject({ changed: true, labels: [name] });
      expect(requests).toContain('GET /api/v4/version');
    } else {
      await expect(add).rejects.toMatchObject({ status, outcome: 'refused' });
      expect(requests).not.toContain('GET /api/v4/version');
      expect(requests).not.toContain('PUT ' + itemPath);
    }
  }
});

test('stores, reads back, and idempotently reuses a close reason on the same closure', async () => {
  const closed = { state: 'closed', closed_at: '2026-11-25T00:00:01Z', closed_by: user };
  let state = {};
  const notes = [];
  const writes = [];
  const client = fixture((method, url, json) => {
    if (url.pathname === itemPath && method === 'GET') return issueData(state);
    if (url.pathname === '/api/v4/user' && method === 'GET') return user;
    if (url.pathname === itemPath && method === 'PUT') {
      expect(json).toEqual({ state_event: 'close' });
      writes.push('close');
      state = closed;
      return issueData(state);
    }
    if (url.pathname === notesPath && method === 'GET') return notes;
    if (url.pathname === notesPath && method === 'POST') {
      writes.push('reason');
      const note = { id: 30, author: user, body: json.body };
      notes.push(note);
      return note;
    }
    if (url.pathname === notesPath + '/30' && method === 'GET') return notes[0];
    throw new Error('Unexpected API request');
  });
  const [first, competing] = await Promise.allSettled([
    call(client, 'workitem.close', { ref, reason: 'duplicate' }),
    call(client, 'workitem.close', { ref, reason: 'completed' }),
  ]);
  expect(first).toMatchObject({
    status: 'fulfilled',
    value: { changed: true, reason: 'duplicate', workitem: { state: 'closed' } },
  });
  expect(competing).toMatchObject({
    status: 'rejected',
    reason: { kind: 'conflict', outcome: 'refused' },
  });
  expect(await call(client, 'workitem.close', { ref, reason: 'duplicate' })).toMatchObject({
    changed: false,
    reason: 'duplicate',
  });
  await expect(call(client, 'workitem.close', { ref, reason: 'completed' })).rejects.toMatchObject({
    kind: 'conflict',
    outcome: 'refused',
  });
  state = { ...closed, closed_at: '2026-11-25T00:00:03Z' };
  await expect(call(client, 'workitem.close', { ref, reason: 'duplicate' })).rejects.toMatchObject({
    kind: 'conflict',
    outcome: 'refused',
  });
  expect(writes).toEqual(['close', 'reason']);
});

test('reports reconciliation when an acknowledged issue edit cannot be read back', async () => {
  const client = fixture((method, url) => {
    expect(url.pathname).toBe(itemPath);
    if (method === 'PUT') return issueData({ description: 'Written' });
    return issueData({ description: 'Unchanged' });
  });
  await expect(call(client, 'workitem.edit-body', { ref, body: 'Written' })).rejects.toMatchObject({
    name: 'ForgeFailure',
    outcome: 'verification_failed',
    mutation: { leaveBehind: 'the GitLab issue description may have changed' },
  });
});

test('rejects quick actions and lossy note bodies before reaching GitLab', async () => {
  const marker = '<!-- marker -->';
  const client = fixture(() => {
    throw new Error('The malformed request should be refused before GitLab access');
  });
  const closeRequest = { subject: issue, marker, body: marker + '\n /close' };
  await expect(call(client, 'workitem.comment.upsert', closeRequest)).rejects.toMatchObject({
    kind: 'invalid_request',
    outcome: 'refused',
  });
  const trailingNewline = { subject: issue, marker, body: marker + '\nComment\n' };
  await expect(call(client, 'workitem.comment.upsert', trailingNewline)).rejects.toBeInstanceOf(
    ForgeFailure,
  );
});

function readRepoFile(fields) {
  const path = 'src/example.js';
  const revision = 'a'.repeat(40);
  const client = fixture((method, url) => {
    expect(method).toBe('GET');
    expect(url.pathname).toBe(
      '/api/v4/projects/group%2Fsubgroup%2Fproject/repository/files/src%2Fexample.js',
    );
    expect(url.searchParams.get('ref')).toBe(revision);
    return { file_path: path, commit_id: revision, encoding: 'base64', content: 'YQ==', ...fields };
  });
  return call(client, 'repo.file', { repo, path, revision });
}

test.each([
  ['', ''],
  ['YQ==', 'a'],
  ['YWI=', 'ab'],
  ['YWJj', 'abc'],
  ['Pz8/Pj4+', '???>>>'],
  ['YR==', 'a'], // Unused padding bits need not be zero.
  ['Ly8gQ2xpY2sg4oCcU2F2ZeKAnQ==', '// Click “Save”'],
])('repo.file decodes %j as UTF-8', async (content, text) => {
  expect((await readRepoFile({ content })).text).toBe(text);
});

test.each([5, 6])('repo.file returns all %i MiB at the pinned revision', async (sizeMiB) => {
  const bytes = Buffer.alloc(sizeMiB * 1024 ** 2, 0x61);
  const { text } = await readRepoFile({ content: bytes.toString('base64') });
  expect(text === bytes.toString('utf8')).toBe(true);
});

test.each([
  'YQ', 'YQ=', 'YWJjZ', 'YW!J', 'YW-J', 'YW_J', 'YW J', 'YWJ\n',
  '=AAA', 'AA=A', 'YQ=A', 'A===', 'YQ==AAAA',
])('repo.file rejects malformed Base64 %j before decoding', async (content) => {
  await expect(readRepoFile({ content })).rejects.toMatchObject({
    kind: 'invalid_response',
    message: 'GitLab file read-back did not match its path, commit, or encoding',
  });
});

test.each([
  ['invalid UTF-8', { content: Buffer.from([0xc3, 0x28]).toString('base64') }],
  ['embedded NUL', { content: Buffer.from([0x61, 0, 0x62]).toString('base64') }],
  ['a mismatched path', { file_path: 'src/other.js' }],
  ['a mismatched revision', { commit_id: 'b'.repeat(40) }],
  ['the wrong encoding', { encoding: 'text' }],
  ['non-string content', { content: null }],
])('repo.file rejects %s', async (_, fields) => {
  await expect(readRepoFile(fields)).rejects.toMatchObject({ kind: 'invalid_response' });
});

test('lists user notes, then upserts the canonical note and independently reads it back', async () => {
  const marker = '<!-- canonical -->';
  const note = { id: 55, body: marker + '\nOld', author: user };
  const notes = [note, { id: 56, body: 'closed', system: true }];
  const body = marker + '\nNew';
  const client = fixture((method, url, json) => {
    if (url.pathname === itemPath && method === 'GET') return issueData();
    if (url.pathname === notesPath && method === 'GET') return notes;
    if (url.pathname === notesPath + '/55' && method === 'GET') return note;
    if (url.pathname === notesPath + '/55' && method === 'PUT') {
      expect(json).toEqual({ body });
      note.body = json.body;
      return note;
    }
    throw new Error('Unexpected API request');
  });
  const listed = await call(client, 'workitem.comments', { subject: issue });
  expect(listed.comments).toEqual([
    {
      id: '55',
      url: webUrl + '#note_55',
      body: marker + '\nOld',
      author: { host: repo.host, id: '1', login: user.username },
    },
  ]);
  const args = { subject: issue, marker, body };
  expect(await call(client, 'workitem.comment.upsert', args)).toMatchObject({
    changed: true,
    comment: { bodyDigest: contentDigest(body) },
  });
  expect(await call(client, 'workitem.comment.upsert', args)).toMatchObject({ changed: false });
});

test('lists labels, ensures a label by name, and removes exactly one Issue label', async () => {
  const label = { id: 5, name: 'planned', color: '#FF0000', description: 'Roadmap' };
  const args = { repo, name: label.name, color: 'ff0000', description: label.description };
  const stored = [];
  let itemLabels = [label.name, 'keep'];
  const client = fixture((method, url, json) => {
    if (url.pathname === labelsPath && method === 'GET') return stored;
    if (url.pathname === labelsPath && method === 'POST') {
      expect(json).toEqual({ name: label.name, color: '#ff0000', description: label.description });
      stored.push(label);
      return label;
    }
    if (url.pathname === labelsPath + '/5' && method === 'GET') return label;
    if (url.pathname === itemPath && method === 'GET') return issueData({ labels: itemLabels });
    if (url.pathname === itemPath && method === 'PUT') {
      expect(json).toEqual({ remove_labels: 'planned' });
      itemLabels = itemLabels.filter((name) => name !== 'planned');
      return issueData({ labels: itemLabels });
    }
    throw new Error('Unexpected API request');
  });
  expect(await call(client, 'repo.label.ensure', args)).toMatchObject({
    changed: true,
    label: {
      name: label.name,
      color: 'ff0000',
      descriptionDigest: contentDigest(label.description),
    },
  });
  expect(await call(client, 'repo.labels.list', { repo })).toEqual({
    repo,
    labels: [{ name: label.name }],
  });
  expect(await call(client, 'repo.label.ensure', args)).toMatchObject({ changed: false });
  expect(
    await call(client, 'workitem.label.remove', { subject: issue, name: 'planned' }),
  ).toMatchObject({
    changed: true,
    labels: ['keep'],
  });
});

test('normalizes the Issue and MR search result and includes merged items as closed', async () => {
  const mrPath = '/api/v4/projects/group%2Fsubgroup%2Fproject/merge_requests';
  const closed = '2026-11-24T00:00:02Z';
  const merged = '2026-11-25T00:00:01Z';
  const client = fixture((method, url) => {
    expect(method).toBe('GET');
    expect(url.searchParams.get('search')).toBe('Problem');
    if (url.pathname === issuesPath && url.searchParams.get('state') === 'closed') {
      return [issueData({ state: 'closed', updated_at: closed })];
    }
    if (url.pathname === mrPath && url.searchParams.get('state') === 'closed') return [];
    if (url.pathname === mrPath && url.searchParams.get('state') === 'merged') {
      return [
        issueData({
          iid: 18,
          state: 'merged',
          updated_at: merged,
          web_url: 'https://gitlab.example/group/subgroup/project/-/merge_requests/18',
        }),
      ];
    }
    throw new Error('Unexpected API request');
  });
  const result = await call(client, 'workitem.search', {
    repo,
    state: 'closed',
    text: 'Problem',
    limit: 1,
  });
  expect(result).toMatchObject({
    items: [{ kind: 'pr', state: 'closed', updatedAt: merged }],
    truncated: true,
  });
});

test('search stops after one extra distinct match, even when an IID repeats across pages', async () => {
  const requests = [];
  const row = (iid) => issueData({
    iid,
    web_url: webUrl.replace(/17$/, String(iid)),
    updated_at: new Date(Date.UTC(2026, 10, 30 - iid)).toISOString(),
  });
  const client = fixture((method, url) => {
    const page = Number(url.searchParams.get('page'));
    requests.push(page);
    expect(method).toBe('GET');
    expect(url.pathname).toBe(issuesPath);
    expect(url.searchParams.get('per_page')).toBe('3');
    expect(url.searchParams.get('order_by')).toBe('updated_at');
    expect(url.searchParams.get('sort')).toBe('desc');
    const rows = page === 1 ? [row(1), row(2)] : [row(2), row(3)];
    return Response.json(rows, { headers: { 'x-next-page': String(page + 1) } });
  });
  const result = await call(client, 'workitem.search', {
    repo, kind: 'issue', text: 'Problem', limit: 2,
  });
  expect(requests).toEqual([1, 2]);
  expect(result.items.map((item) => item.ref.number)).toEqual([1, 2]);
  expect(result.truncated).toBe(true);
});

test('search at the maximum limit reports an exact fit without pagination headers', async () => {
  const pageSizes = [];
  const client = fixture((_method, url) => {
    pageSizes.push(Number(url.searchParams.get('per_page')));
    if (url.searchParams.get('page') === '2') return [];
    return Array.from({ length: 100 }, (_, index) => issueData({
      iid: index + 1,
      web_url: webUrl.replace(/17$/, String(index + 1)),
      updated_at: '2026-11-25T00:00:01Z',
    }));
  });
  const result = await call(client, 'workitem.search', {
    repo, kind: 'issue', text: 'Problem', limit: 100,
  });
  expect(pageSizes).toEqual([100, 100]);
  expect(result.items).toHaveLength(100);
  expect(result.truncated).toBe(false);
});

test('lists exact labels across pages, keeping equal issue and MR IIDs distinct', async () => {
  const client = fixture((method, url) => {
    expect(method).toBe('GET');
    expect(url.searchParams.get('scope')).toBe('all');
    expect(url.searchParams.get('labels')).toBe('factory');
    expect(url.searchParams.get('state')).toBe('opened');
    const labels = ['factory'];
    if (url.pathname === issuesPath && url.searchParams.get('page') === '1') {
      return Response.json([issueData({ labels: ['Factory'] })], { headers: { 'X-Next-Page': '2' } });
    }
    if (url.pathname === issuesPath) return [issueData({ labels }), issueData({ labels })];
    expect(url.pathname).toBe(issuesPath.replace('/issues', '/merge_requests'));
    return [issueData({ labels, web_url: webUrl.replace('/issues/', '/merge_requests/') })];
  });
  const { items } = await call(client, 'workitem.list', { repo, label: 'factory' });
  expect(items.map(({ kind, ref }) => [kind, ref.number])).toEqual([['issue', 17], ['pr', 17]]);
  await expect(call(client, 'workitem.list', { repo, label: 'factory,review' }))
    .rejects.toMatchObject({ kind: 'invalid_request' });
});

test('opened issues include the boundary and report their author, not the API account', async () => {
  const since = '2026-01-01T00:00:00Z';
  const client = fixture((method, url) => {
    if (url.pathname === '/api/v4/user') return { id: 3, username: 'bot' };
    expect(url.pathname).toBe(issuesPath);
    expect(url.searchParams.get('created_after')).toBe(since);
    return [
      issueData({ created_at: '2025-12-31T23:59:59.000Z' }),
      issueData({ created_at: '2026-01-01T01:00:00+01:00' }),
    ];
  });
  const { items } = await call(client, 'workitem.opened', { repo, since });
  expect(items).toHaveLength(1);
  expect(items[0].author).toEqual({ host: repo.host, id: '1', login: 'operator' });
  expect((await call(client, 'actor.self', { repo })).actor)
    .toEqual({ host: repo.host, id: '3', login: 'bot' });
});

test('label additions use the latest matching GitLab event and its actor, never the issue author', async () => {
  const name = 'factory';
  const at = '2026-01-01T00:00:00Z';
  const event = {
    resource_id: 250, resource_type: 'Issue', action: 'add', label: { name },
    created_at: at, user: { id: 4, username: 'reviewer' }, id: 11,
  };
  const read = (events) => call(fixture((method, url) => {
    if (url.pathname === itemPath) return issueData({ id: 250, labels: [name] });
    expect(url.pathname).toBe(itemPath + '/resource_label_events');
    return events;
  }), 'workitem.label.added', { subject: issue, name });
  const result = await read([
    { ...event, id: 15, action: 'remove' }, event,
    { ...event, id: 14, label: { name: 'Factory' } },
    { ...event, id: 13, created_at: '2025-12-31T23:59:59Z' },
    { ...event, id: 10, user: null },
  ]);
  expect(result.added).toEqual({ id: '11', at, actor: { host: repo.host, id: '4', login: 'reviewer' } });
  expect((await read([])).added).toBeNull();
  expect((await read([{ ...event, user: null }])).added.actor).toBeNull();
  await expect(read([{ ...event, resource_id: 17 }])).rejects.toMatchObject({ kind: 'invalid_response' });
  await expect(read([{ ...event, resource_type: 'MergeRequest' }]))
    .rejects.toMatchObject({ kind: 'invalid_response' });
});

test('creates with existing labels and never repairs missing labels on marker recovery', async () => {
  const marker = '<!-- request:labels -->';
  const request = { repo, title: 'Problem', marker, body: marker, labels: ['bug', 'ready'] };
  const writes = [];
  let existing;
  const client = fixture((method, url, payload) => {
    if (method === 'GET' && url.pathname === labelsPath) return [{ name: 'bug' }, { name: 'ready' }];
    if (method === 'GET' && url.pathname === issuesPath) return existing ? [existing] : [];
    if (method === 'GET' && url.pathname === itemPath) return existing;
    writes.push([method, url.pathname, payload]);
    return existing = issueData({ description: marker, labels: ['ready', 'bug'] });
  });
  await expect(call(client, 'workitem.create', { ...request, labels: ['missing'] }))
    .rejects.toMatchObject({ outcome: 'refused', kind: 'not_found' });
  await expect(call(client, 'workitem.create', { ...request, labels: ['bug,ready'] }))
    .rejects.toMatchObject({ outcome: 'refused', kind: 'invalid_request' });
  expect(await call(client, 'workitem.create', request))
    .toMatchObject({ changed: true, labels: ['ready', 'bug'] });
  expect(await call(client, 'workitem.create', request)).toMatchObject({ changed: false });
  existing.labels = ['bug'];
  await expect(call(client, 'workitem.create', request))
    .rejects.toMatchObject({ outcome: 'refused', kind: 'conflict', message: expect.stringContaining('ready') });
  expect(writes).toEqual([['POST', issuesPath, {
    title: 'Problem', description: marker, labels: 'bug,ready',
  }]]);
});

test('an issue created without its requested labels remains unverified', async () => {
  const marker = '<!-- missing-after-write -->';
  let created;
  const client = fixture((method, url) => {
    if (url.pathname === labelsPath) return [{ name: 'ready' }];
    if (method === 'GET') return created ? [created] : [];
    return created = issueData({ description: marker });
  });
  await expect(call(client, 'workitem.create', {
    repo, title: 'Problem', marker, body: marker, labels: ['ready'],
  })).rejects.toMatchObject({ kind: 'conflict', outcome: 'verification_failed' });
});
