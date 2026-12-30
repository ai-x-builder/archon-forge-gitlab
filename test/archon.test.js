import { expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { forgeResponseSchema, pluginMetadataSchema } from '../vendor/forge/operations';
import { matchesForgeOperationResponse } from '../vendor/forge/response-match';
import { execute } from './cli.js';
import { version } from '../package.json';

const operations = Bun.YAML.parse(
  await Bun.file(new URL('sdlc-operations.yaml', import.meta.url)).text(),
).operations;

async function getMetadata(args = []) {
  const { code, out, err } = await execute([...args, 'metadata']);
  expect(code).toBe(0);
  expect(err).toBe('');
  return pluginMetadataSchema.parse(JSON.parse(out));
}

async function runOperation(input, origin, token = 'fake-token') {
  const host = origin ? new URL(origin).host : 'gitlab.com';
  const args = origin ? ['--host', host, '--api-origin', origin] : [];
  const { code, out, err } = await execute([...args, 'op', input.op], JSON.stringify(input), token);
  const response = forgeResponseSchema.parse(JSON.parse(out));
  expect(err).toBe('');
  expect(out).not.toContain('fake-token');
  expect(code).toBe(response.ok ? 0 : 1);
  expect(response.operationId).toBe(input.operationId);
  const hosts = { selected: host, repository: host, aliased: false };
  expect(matchesForgeOperationResponse(input, response, await getMetadata(args), hosts)).toBe(true);
  return { response };
}

test('metadata covers Archon v0.21 SDLC and declares just the public host by default', async () => {
  const metadata = await getMetadata();
  expect(metadata).toMatchObject({
    name: 'gitlab', forge: 'gitlab', version, protocol: 1,
    hosts: ['gitlab.com'], token_env: ['GITLAB_TOKEN'],
    mutationConditions: { 'pr.merge': ['head'] },
  });
  expect(metadata.capabilities).toEqual(expect.arrayContaining(operations));
  expect(metadata.capabilities).not.toContain('pr.review.submit');
  expect((await getMetadata(['--host', 'code.example.org'])).hosts).toEqual(['code.example.org']);
});

test('the process rejects malformed JSON and mismatched operation names', async () => {
  const bad = await execute(['op', 'resolve'], '{');
  expect(bad.code).toBe(1);
  expect(JSON.parse(bad.out).error.kind).toBe('invalid_request');
  const ref = { repo: { host: 'gitlab.com', path: 'team/project' }, number: 5 };
  const mismatch = await execute(['op', 'resolve'], JSON.stringify({
    operationId: 'bad', op: 'pr.close', ref,
  }));
  expect(mismatch.code).toBe(1);
  expect(JSON.parse(mismatch.out).mutation).toMatchObject({ outcome: 'refused', target: ref });
});

test('API operations require the credential supplied by Archon', async () => {
  const repo = { host: 'gitlab.com', path: 'team/project' };
  const noToken = await runOperation({
    operationId: 'missing', op: 'pr.close', ref: { repo, number: 5 },
  }, undefined, null);
  expect(noToken.response).toMatchObject({
    ok: false, error: { kind: 'no_credential' }, mutation: { outcome: 'refused' },
  });
  const unsupported = await runOperation({
    operationId: 'unsupported', op: 'pr.reviews', ref: { repo, number: 5 },
  }, undefined, null);
  expect(unsupported.response.error.kind).toBe('unsupported_op');
});

test('a rejected pre-read is a refusal and never discloses the response body', async () => {
  const observed = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      observed.push([request.method, request.headers.get('private-token')]);
      return Response.json({ message: 'fake-token' }, { status: 403 });
    },
  });
  try {
    const repo = { host: server.url.host, path: 'group/subgroup/project' };
    const failed = await runOperation({
      op: 'pr.edit-body', operationId: 'denied-write', ref: { repo, number: 1 }, body: 'new',
    }, server.url.origin);
    expect(failed.response).toMatchObject({
      ok: false,
      error: { kind: 'authorization', status: 403 },
      mutation: { outcome: 'refused' },
    });
    expect(observed).toEqual([['GET', 'fake-token']]);
  } finally {
    await server.stop(true);
  }
});

const truncated = { body: '[', length: 500 };
const malformed = { body: '[' };
const labels = { body: JSON.stringify([{ name: 'bug' }]) };

// Send the same bytes with different declared lengths so only the transfer differs.
async function runJsonFixture(prepare) {
  const sockets = new Set();
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const repo = { host: new URL(origin).host, path: 'group/project' };
    const ref = { repo, number: 17 };
    const issue = {
      body: JSON.stringify({
        iid: 17, state: 'opened', web_url: origin + '/group/project/-/issues/17',
        title: 'Fixture issue', description: 'before', labels: [],
      }),
    };
    const { input, exchanges } = prepare({ repo, ref, issue });
    const requests = [];
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let request = '';
      socket.on('data', function receive(chunk) {
        request += chunk;
        if (!request.includes('\r\n\r\n')) return;
        socket.off('data', receive);
        const [method, route] = request.split(' ', 2);
        const page = new URL(route, origin).searchParams.get('page');
        const reply = exchanges[requests.length]?.[1];
        requests.push(page ? method + ' page ' + page : method);
        if (!reply) return socket.destroy();
        const { body, length = Buffer.byteLength(body), next = '' } = reply;
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n' +
          'Content-Length: ' + length + '\r\nX-Next-Page: ' + next + '\r\n\r\n' + body,
        );
        // Let fetch observe the successful headers before cutting the body short.
        if (length > Buffer.byteLength(body)) setTimeout(() => socket.end(), 25);
        else socket.end();
      });
    });
    const { response } = await runOperation({ operationId: 'json', ...input }, origin);
    expect(requests).toEqual(exchanges.map(([request]) => request));
    return response;
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

for (const op of ['workitem.view', 'repo.labels.list']) {
  test(op + ' distinguishes interrupted, malformed and valid JSON', async () => {
    const view = op === 'workitem.view';
    const run = (reply) => runJsonFixture(({ repo, ref, issue }) => view
      ? { input: { op, ref }, exchanges: [['GET', reply ?? issue]] }
      : { input: { op, repo }, exchanges: [['GET page 1', reply ?? labels]] });
    expect(await run(truncated)).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
    expect(await run(malformed)).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    const value = view ? { title: 'Fixture issue', body: 'before' } : { labels: [{ name: 'bug' }] };
    expect(await run()).toMatchObject({ ok: true, result: { op, value } });
  });
}

test('a truncated second page fails the whole label scan', async () => {
  const response = await runJsonFixture(({ repo }) => ({
    input: { op: 'repo.labels.list', repo },
    exchanges: [['GET page 1', { ...labels, next: '2' }], ['GET page 2', truncated]],
  }));
  expect(response).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
});

test('an unreadable edit response or read-back leaves one unverified write', async () => {
  for (const [kind, ...edit] of [
    ['unavailable', ['PUT', truncated]],
    ['invalid_response', ['PUT', malformed]],
    ['unavailable', ['PUT', { body: '{"iid":17,"description":"after"}' }], ['GET', truncated]],
  ]) {
    const response = await runJsonFixture(({ ref, issue }) => ({
      input: { op: 'workitem.edit-body', ref, body: 'after' },
      exchanges: [['GET', issue], ...edit],
    }));
    expect(response).toMatchObject({
      ok: false, error: { kind },
      mutation: { outcome: 'verification_failed', leaveBehind: expect.any(String) },
    });
  }
});

test('the plugin reports verified mutation results and distinguishes failed read-back', async () => {
  let description = 'before';
  let refuseRead = false;
  const methods = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== '/api/v4/projects/group%2Fproject/merge_requests/1') {
        return Response.json(null, { status: 404 });
      }
      methods.push(request.method);
      if (request.method === 'PUT') {
        const input = await request.json();
        description = input.description;
        refuseRead = description === 'force read-back failure';
      } else if (refuseRead) {
        return Response.json(null, { status: 500 });
      }
      return Response.json({
        iid: 1,
        web_url: url.origin + '/group/project/-/merge_requests/1',
        state: 'opened',
        draft: true,
        source_branch: 'feature',
        target_branch: 'main',
        source_project_id: 3,
        target_project_id: 3,
        sha: 'a'.repeat(40),
        description,
      });
    },
  });
  try {
    const host = server.url.host;
    const ref = { repo: { host, path: 'group/project' }, number: 1 };
    const opts = server.url.origin;
    const edit = (body) =>
      runOperation(
        {
          op: 'pr.edit-body',
          operationId: crypto.randomUUID(),
          ref,
          body,
        },
        opts,
      );
    expect((await edit('after')).response).toMatchObject({
      ok: true,
      result: { op: 'pr.edit-body', value: { changed: true, outcome: 'applied', target: ref } },
    });
    expect((await edit('after')).response).toMatchObject({
      ok: true,
      result: { op: 'pr.edit-body', value: { changed: false } },
    });
    expect((await edit('force read-back failure')).response).toMatchObject({
      ok: false,
      mutation: {
        outcome: 'verification_failed',
        leaveBehind: 'The merge request description may have changed',
      },
    });
    expect(methods).toEqual(['GET', 'PUT', 'GET', 'GET', 'GET', 'PUT', 'GET']);
  } finally {
    await server.stop(true);
  }
});

test('reads the pinned revision on stdin and satisfies the Archon contract', async () => {
  const pinned = 'b'.repeat(40);
  const head = 'a'.repeat(40);
  const project = '/api/v4/projects/group%2Fproject';
  const mrPath = project + '/merge_requests/1';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === mrPath) {
        return Response.json({
          iid: 1, sha: head, source_branch: 'feature', source_project_id: 1, target_project_id: 1,
        });
      }
      if (pathname === project + '/repository/commits/' + pinned) {
        return Response.json({ id: pinned });
      }
      if (pathname === project + '/pipelines' && searchParams.get('sha') === pinned) {
        return Response.json([]);
      }
      if (pathname === project + '/repository/commits/' + pinned + '/statuses') {
        return Response.json([{ id: 7, name: 'gate', sha: pinned, ref: 'feature', status: 'failed' }]);
      }
      return Response.json({}, { status: 404 });
    },
  });
  try {
    const host = server.url.host;
    const ref = { repo: { host, path: 'group/project' }, number: 1 };
    const input = { op: 'checks.state', operationId: 'pinned', ref, revision: pinned };
    const { response } = await runOperation(input, server.url.origin);
    expect(response).toMatchObject({
      ok: true,
      result: { value: { ref, revision: pinned, summary: { state: 'red' } } },
    });
  } finally {
    await server.stop(true);
  }
});
