import { expect, test } from 'bun:test';
import { checkHandlers } from '../src/checks.js';
import { ForgeFailure } from '../src/client.js';
import {
  checksObservationSchema, commitChecksObservationSchema, settledChecks,
} from '../vendor/forge/operations';
import { matchesCommitChecks } from '../vendor/forge/response-match';

const repo = { host: 'gitlab.example', path: 'team/app' };
const ref = { repo, number: 42 };
const revision = 'a'.repeat(40);
const project = '/projects/team%2Fapp';
const mrPath = `${project}/merge_requests/42`;
const pipelinesPath = `${project}/pipelines`;
const statusesPath = `${project}/repository/commits/${revision}/statuses`;
const pipeline = { id: 118, project_id: 1, sha: revision, ref: 'feature', status: 'failed' };
const mr = {
  iid: ref.number,
  sha: revision,
  source_branch: 'feature',
  source_project_id: 1,
  target_project_id: 1,
  head_pipeline: pipeline,
};
const failed = {
  id: 51,
  name: 'unit tests',
  status: 'failed',
  stage: 'test',
  commit: { id: revision },
  pipeline: { id: pipeline.id, sha: revision },
};
const retried = { ...failed, id: 52, status: 'pending' };
const jobsPath = `${pipelinesPath}/${pipeline.id}/jobs`;

function fixture(overrides = {}) {
  const reads = {
    [mrPath]: mr,
    [jobsPath]: [failed],
    [statusesPath]: [],
    [`${project}/jobs/52`]: retried,
    [`${project}/jobs/51`]: failed,
    ...overrides,
  };
  const calls = [];
  const read = (method, path, query) => {
    calls.push({ method, path, query });
    if (!(path in reads)) throw new Error(`Unexpected GitLab request ${path}`);
    return structuredClone(reads[path]);
  };
  return {
    calls,
    client: {
      project: () => project,
      get: async (path, query) => read('GET', path, query),
      list: async (path, query) => read('GET', path, query),
      write: async (method, path) => {
        calls.push({ method, path });
        expect(path).toBe(`${project}/jobs/51/retry`);
        return { id: 52 };
      },
      stream: async (path) => {
        calls.push({ method: 'GET', path });
        expect(path).toBe(`${project}/jobs/51/trace`);
        return new Response('prefix: αβγ');
      },
    },
  };
}

test('reads exact MR CI, classifies optional failures and deduplicates native job statuses', async () => {
  const { client, calls } = fixture({
    [jobsPath]: [failed, { ...failed, id: 49, name: 'optional', allow_failure: true }],
    [statusesPath]: [
      { id: 51, name: 'unit tests', status: 'failed', sha: revision, ref: 'feature' },
      { id: 53, name: 'external gate', status: 'pending', sha: revision, ref: 'feature' },
    ],
  });
  const result = await checkHandlers['checks.state'](client, { ref });
  expect(result.revision).toBe(revision);
  expect(result.summary).toEqual({
    state: 'red',
    counts: { total: 4, green: 1, red: 2, pending: 1, gated: 0, unknown: 0 },
  });
  expect(result.units.map((item) => item.unit.id)).toEqual([
    'pipeline:118',
    'job:51',
    'job:49',
    'status:53',
  ]);
  expect(calls.find((call) => call.path === statusesPath).query).toEqual({ ref: 'feature' });
});

test.each(['failed', 'canceled'])('only blocking %s jobs offer an actionable retry', async (status) => {
  const { client, calls } = fixture({
    [jobsPath]: [
      { ...failed, status },
      { ...failed, id: 49, name: 'optional', status, allow_failure: true },
    ],
  });
  const { units } = await checkHandlers['checks.state'](client, { ref });
  const optional = units.find((item) => item.unit.id === 'job:49');
  expect(optional).toMatchObject({ state: 'green', result: 'neutral', rerun: null });

  const blocking = units.find((item) => item.unit.id === 'job:51');
  expect(blocking).toMatchObject({ state: 'red', rerun: { attempt: 51 } });
  const { unit, rerun } = blocking;
  const result = await checkHandlers['checks.rerun'](client, { ref, revision, units: [{ unit, rerun }] });
  expect(result).toMatchObject({
    outcome: 'applied',
    units: [{ unit, rerun: { id: rerun.id, attempt: 52 } }],
  });
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    { method: 'POST', path: `${project}/jobs/51/retry` },
  ]);
});

test('checks.commit reports the SHA obtained from the default branch', async () => {
  const { client, calls } = fixture({
    [project]: { default_branch: 'release/main' },
    [`${project}/repository/branches/release%2Fmain`]: {
      name: 'release/main',
      commit: { id: revision },
    },
    [pipelinesPath]: [{ ...pipeline, ref: 'release/main' }],
  });
  expect(
    await checkHandlers['checks.commit'](client, { repo, at: { kind: 'default_branch' } }),
  ).toMatchObject({ repo, branch: 'release/main', revision, summary: { state: 'red' } });
  expect(calls.find((call) => call.path === pipelinesPath).query).toEqual({
    sha: revision,
    ref: 'release/main',
  });
});

test('named branch checks isolate pushes at that head while retaining external statuses', async () => {
  const name = 'release/v1';
  const request = { operationId: 'branch', op: 'checks.commit', repo, at: { kind: 'branch', name } };
  const pushed = { ...pipeline, ref: name, source: 'push', status: 'success' };
  const gate = { id: 60, name: 'gate', sha: revision, ref: name, status: 'success' };
  const { client, calls } = fixture({
    [`${project}/repository/branches/release%2Fv1`]: { name, commit: { id: revision } },
    [pipelinesPath]: [
      { ...pushed, id: 124, source: 'schedule', status: 'pending' },
      { ...pushed, id: 123, source: 'web', status: 'failed' },
      { ...pushed, id: 122, ref: 'another-branch', status: 'pending' },
      { ...pushed, id: 121, tag: true, status: 'failed' },
      { ...pushed, id: 120, sha: 'b'.repeat(40), status: 'failed' },
      { ...pushed, id: 119, status: 'failed' },
      pushed,
      { ...pushed, id: 117, status: 'failed' },
    ],
    [`${pipelinesPath}/119`]: { ...pushed, id: 119, tag: true, status: 'failed' },
    [`${pipelinesPath}/118`]: { ...pushed, tag: false },
    [jobsPath]: [{ ...failed, status: 'success' }],
    [statusesPath]: [
      gate,
      { ...gate, id: 61, ref: 'another-branch', status: 'failed' },
      { ...gate, id: 62, stage: 'test', status: 'pending' },
    ],
  });
  const result = commitChecksObservationSchema.parse(await checkHandlers[request.op](client, request));
  expect(matchesCommitChecks(request, result)).toBe(true);
  expect(result).toMatchObject({ repo, revision, branch: name, required: null, summary: { state: 'green' } });
  expect(result.requiredUnknownReason).toBeTruthy();
  expect(settledChecks(result)).toBeNull();
  expect(result.units.map(({ unit }) => unit.id)).toEqual(['pipeline:118', 'job:51', 'status:60']);
  expect(calls.find(({ path }) => path === pipelinesPath).query).toEqual({
    sha: revision, ref: name, source: 'push',
  });
  expect(calls.find(({ path }) => path === statusesPath).query).toEqual({
    ref: name, stage: 'external',
  });
});

test('named branch checks accept legacy GitLab results without a pipeline source', async () => {
  const { client } = fixture({
    [`${project}/repository/branches/feature`]: { name: 'feature', commit: { id: revision } },
    [pipelinesPath]: [pipeline],
    [`${pipelinesPath}/118`]: { ...pipeline, tag: false },
  });
  const result = await checkHandlers['checks.commit'](client, {
    repo, at: { kind: 'branch', name: 'feature' },
  });
  expect(result).toMatchObject({ branch: 'feature', revision, required: null, summary: { state: 'red' } });
});

test('a branch lookup cannot substitute a different branch or a full ref for a short name', async () => {
  const { client, calls } = fixture({
    [`${project}/repository/branches/feature`]: { name: 'another', commit: { id: revision } },
  });
  const run = (name) => checkHandlers['checks.commit'](client, { repo, at: { kind: 'branch', name } });
  await expect(run('refs/heads/feature')).rejects.toMatchObject({ kind: 'invalid_request' });
  await expect(run('..')).rejects.toMatchObject({ kind: 'invalid_request' });
  expect(calls).toHaveLength(0);
  await expect(run('feature')).rejects.toMatchObject({ kind: 'invalid_response' });
  expect(calls).toHaveLength(1);
});

test('GitLab CE 12.10 pipeline fields work and pending callback or cancellation is never final', async () => {
  const { client } = fixture({
    [mrPath]: { ...mr, head_pipeline: undefined, pipeline: { ...pipeline, status: 'canceling' } },
    [jobsPath]: [{ ...failed, status: 'waiting_for_callback' }],
  });
  const result = checksObservationSchema.parse(await checkHandlers['checks.state'](client, { ref }));
  expect(result).toMatchObject({ required: null, summary: { state: 'pending' } });
  expect(result.units.map(({ phase }) => phase)).toEqual(['running', 'pending']);
  expect(settledChecks(result)).toBeNull();
});

test('a conflicting job pipeline SHA cannot identify a check or a retry target', async () => {
  const { client } = fixture({
    [jobsPath]: [{ ...failed, pipeline: { ...failed.pipeline, sha: 'b'.repeat(40) } }],
  });
  await expect(checkHandlers['checks.state'](client, { ref })).rejects.toMatchObject({
    kind: 'invalid_response',
  });
});

test('a pinned MR check keeps only pipelines and statuses for the requested revision', async () => {
  const pinned = 'b'.repeat(40);
  const { client, calls } = fixture({
    [`${project}/repository/commits/${pinned}`]: { id: pinned },
    [pipelinesPath]: [pipeline, { ...pipeline, id: 88, sha: pinned, status: 'success' }],
    [`${pipelinesPath}/88/jobs`]: [],
    [`${project}/repository/commits/${pinned}/statuses`]: [
      { id: 10, name: 'gate', status: 'pending', sha: pinned, ref: 'release' },
      { id: 11, name: 'current gate', status: 'failed', sha: revision, ref: 'feature' },
    ],
  });
  const result = await checkHandlers['checks.state'](client, { ref, revision: pinned });
  expect(result).toMatchObject({
    ref, revision: pinned, required: null, summary: { state: 'pending' },
  });
  expect(result.units.map(({ unit }) => unit.id)).toEqual(['pipeline:88', 'status:10']);
  expect(calls.find(({ path }) => path === pipelinesPath).query).toEqual({ sha: pinned });
  expect(calls.some(({ path }) => path === jobsPath || path === statusesPath)).toBe(false);
});

test('a pinned fork check reads only MR-linked aggregates for foreign pipelines', async () => {
  const pinned = 'b'.repeat(40);
  const { client, calls } = fixture({
    [mrPath]: { ...mr, source_project_id: 2 },
    [`${mrPath}/pipelines`]: [pipeline, { ...pipeline, project_id: 2, sha: pinned, id: 70 }],
  });
  const result = await checkHandlers['checks.state'](client, { ref, revision: pinned });
  expect(result.revision).toBe(pinned);
  expect(result.units.map(({ unit }) => unit.id)).toEqual(['pipeline:70']);
  expect(calls.map(({ path }) => path)).toEqual([mrPath, `${mrPath}/pipelines`]);
});

test('fork checks retain the latest pipeline in each project and offer only local jobs for retry', async () => {
  const target = { ...pipeline, source: 'merge_request_event' };
  const fork = { ...target, project_id: 2, id: 119, status: 'success' };
  const olderTarget = { ...target, id: 115, status: 'failed' };
  const { client, calls } = fixture({
    [mrPath]: { ...mr, source_project_id: 2, head_pipeline: fork },
    [`${mrPath}/pipelines`]: [target, fork, olderTarget],
  });
  const result = await checkHandlers['checks.state'](client, { ref });
  expect(result.summary).toEqual({
    state: 'red', counts: { total: 3, green: 1, red: 2, pending: 0, gated: 0, unknown: 0 },
  });
  const job = result.units.find(({ unit }) => unit.id === 'job:51');
  expect(job.rerun).toMatchObject({ attempt: 51 });
  expect(result.units.filter(({ rerun }) => rerun)).toHaveLength(1);
  const jobReads = calls.filter(({ path }) => path.endsWith('/jobs')).map(({ path }) => path);
  expect(jobReads).toEqual([jobsPath]);
});

test('fork checks combine an unlisted head with the available list and fail when the list cannot be read', async () => {
  const fork = { ...pipeline, project_id: 2, id: 120, status: 'failed', source: 'merge_request_event' };
  const details = { ...mr, source_project_id: 2, head_pipeline: fork };
  const { client } = fixture({
    [mrPath]: details,
    [`${mrPath}/pipelines`]: [{ ...pipeline, source: 'merge_request_event', status: 'success' }],
    [jobsPath]: [],
  });
  const result = await checkHandlers['checks.state'](client, { ref });
  expect(result.units.map(({ unit }) => unit.id).sort()).toEqual(['pipeline:118', 'pipeline:120']);
  expect(result.summary.state).toBe('red');
  const incomplete = fixture({
    [mrPath]: { ...details, head_pipeline: { ...fork, status: 'success' } },
  });
  await expect(checkHandlers['checks.state'](incomplete.client, { ref })).rejects.toThrow();
});

test('a merged-results head stays unknown beside exact fork checks', async () => {
  const source = { ...pipeline, project_id: 2, status: 'success' };
  const synthetic = { ...source, id: 123, sha: 'c'.repeat(40) };
  const { client } = fixture({
    [mrPath]: { ...mr, source_project_id: 2, head_pipeline: synthetic },
    [`${mrPath}/pipelines`]: [source, synthetic],
  });
  const result = await checkHandlers['checks.state'](client, { ref });
  expect(result.summary).toEqual({
    state: 'unknown', counts: { total: 2, green: 1, red: 0, pending: 0, gated: 0, unknown: 1 },
  });
  expect(result.units.find(({ unit }) => unit.id === 'pipeline:123').state).toBe('unknown');
});

test('fork checks refuse contradictory ownership or SHA for the same pipeline ID', async () => {
  const fork = { ...pipeline, project_id: 2, status: 'failed' };
  const alternate = 'b'.repeat(40);
  for (const [head, row] of [
    [fork, { ...fork, sha: alternate }],
    [{ ...fork, sha: alternate }, fork],
    [fork, { ...fork, project_id: 1 }],
  ]) {
    const { client, calls } = fixture({
      [mrPath]: { ...mr, source_project_id: 2, head_pipeline: head },
      [`${mrPath}/pipelines`]: [row],
    });
    await expect(checkHandlers['checks.state'](client, { ref })).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    expect(calls.some(({ path }) => path.endsWith('/jobs'))).toBe(false);
  }
});

test('legacy fork rows without an owner or a source keep distinct failures at the requested SHA', async () => {
  const pinned = 'b'.repeat(40);
  const old = { id: 7, sha: pinned, ref: 'feature', status: 'failed' };
  const newer = { ...old, id: 8, status: 'success' };
  const synthetic = { ...newer, id: 9, sha: 'c'.repeat(40) };
  for (const partial of [{}, { project_id: 2 }, { source: 'merge_request_event' }]) {
    const { client, calls } = fixture({
      [mrPath]: { ...mr, source_project_id: 2, head_pipeline: synthetic },
      [`${mrPath}/pipelines`]: [{ ...old, ...partial }, { ...newer, ...partial }, synthetic, pipeline],
    });
    const result = await checkHandlers['checks.state'](client, { ref, revision: pinned });
    expect(result.summary.state).toBe('red');
    expect(result.units.map(({ unit }) => unit.id).sort()).toEqual(['pipeline:7', 'pipeline:8']);
    expect(result.units.every(({ rerun }) => rerun === null)).toBe(true);
    expect(calls.some(({ path }) => path.endsWith('/jobs'))).toBe(false);
  }
});

test('only MR-head observations offer to retry a failed job from an MR check', async () => {
  const pinned = 'b'.repeat(40);
  const historicalPipeline = { ...pipeline, sha: pinned };
  const job = { ...failed, commit: { id: pinned }, pipeline: { id: pipeline.id, sha: pinned } };
  const setup = {
    [`${project}/repository/commits/${pinned}`]: { id: pinned },
    [`${project}/repository/commits/${pinned}/statuses`]: [],
    [pipelinesPath]: [historicalPipeline],
    [jobsPath]: [job],
  };
  const selected = (result) => result.units.find(({ unit }) => unit.id === 'job:51');
  for (const sourceProject of [1, 2]) {
    const { client } = fixture({
      ...setup,
      [mrPath]: { ...mr, source_project_id: sourceProject, head_pipeline: { ...pipeline, id: 119 } },
      [`${mrPath}/pipelines`]: [historicalPipeline],
    });
    const state = await checkHandlers['checks.state'](client, { ref, revision: pinned });
    expect(selected(state)).toMatchObject({ state: 'red', rerun: null });
  }
  const { client } = fixture(setup);
  const commit = await checkHandlers['checks.commit'](client, {
    repo, at: { kind: 'revision', revision: pinned },
  });
  expect(selected(commit).rerun).toMatchObject({ attempt: 51 });
  const head = await checkHandlers['checks.state'](fixture().client, { ref, revision });
  expect(selected(head).rerun).toMatchObject({ attempt: 51 });
});

test('a pinned MR check rejects an invalid Git object ID before reading GitLab', async () => {
  const { client, calls } = fixture();
  await expect(
    checkHandlers['checks.state'](client, { ref, revision: 'feature' }),
  ).rejects.toMatchObject({ kind: 'invalid_request' });
  expect(calls).toHaveLength(0);
});

test('a merged-result pipeline for another commit supplies no proof about the MR head', async () => {
  const { client } = fixture({
    [mrPath]: { ...mr, head_pipeline: { ...pipeline, status: 'success', sha: 'b'.repeat(40) } },
    [`${mrPath}/pipelines`]: [],
  });
  expect(await checkHandlers['checks.state'](client, { ref })).toMatchObject({
    revision,
    summary: { state: 'unknown' },
  });
});

test('a rerun validates the full batch before posting and reads the new native attempt', async () => {
  const { client, calls } = fixture();
  const state = await checkHandlers['checks.state'](client, { ref });
  const { unit, rerun } = state.units.find((item) => item.unit.id === 'job:51');
  const input = { ref, revision, units: [{ unit, rerun }] };
  const stale = { unit: { ...unit, id: 'job:50' }, rerun: { ...rerun, attempt: 50 } };
  await expect(
    checkHandlers['checks.rerun'](client, { ...input, units: [...input.units, stale] }),
  ).rejects.toThrow('no longer matches');
  expect(calls.filter((call) => call.method === 'POST')).toEqual([]);

  expect(await checkHandlers['checks.rerun'](client, input)).toMatchObject({
    target: ref,
    outcome: 'applied',
    changed: true,
    ref,
    revision,
    units: [{ unit, rerun: { id: rerun.id, attempt: 52 } }],
  });
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    { method: 'POST', path: `${project}/jobs/51/retry` },
  ]);
  expect(calls.at(-1).path).toBe(`${project}/jobs/52`);
});

test('reads the selected job log and bounds a UTF-8 tail to the requested bytes', async () => {
  const { client } = fixture();
  const unit = { kind: 'check', id: 'job:51', name: failed.name };
  expect(await checkHandlers['checks.logs'](client, { repo, unit, maxBytes: 5 })).toEqual({
    repo,
    unit,
    log: {
      kind: 'text',
      text: 'βγ',
      truncated: true,
      totalBytes: Buffer.byteLength('prefix: αβγ'),
    },
  });
});

test('log reads distinguish unsupported units, expired traces and forbidden traces', async () => {
  const { client, calls } = fixture();
  const read = (unit) => checkHandlers['checks.logs'](client, { repo, unit });
  for (const unit of [
    { kind: 'commit_status', id: 'status:53', name: 'external' },
    { kind: 'check', id: 'pipeline:118', name: 'GitLab pipeline #118' },
  ]) {
    expect((await read(unit)).log).toEqual({ kind: 'none', reason: 'unit_has_no_log' });
  }
  const job = { kind: 'check', id: 'job:51', name: failed.name };
  await expect(read({ ...job, kind: 'commit_status' })).rejects.toMatchObject({
    kind: 'invalid_request',
  });
  expect(calls).toHaveLength(0);
  await expect(read({ ...job, name: 'unrelated' })).rejects.toMatchObject({ kind: 'conflict' });
  client.stream = async () => { throw new ForgeFailure('not_found', 'expired'); };
  expect((await read(job)).log).toEqual({ kind: 'none', reason: 'log_unavailable' });
  client.stream = async () => { throw new ForgeFailure('authorization', 'denied'); };
  await expect(read(job)).rejects.toMatchObject({ kind: 'authorization' });
});

test('a lost retry response preserves the uncertain outcome and never repeats the write', async () => {
  const { client } = fixture();
  const state = await checkHandlers['checks.state'](client, { ref });
  const { unit, rerun } = state.units.find((item) => item.unit.id === 'job:51');
  const units = [{ unit, rerun }];
  let attempts = 0;
  client.write = async () => {
    attempts++;
    throw new ForgeFailure('unavailable', 'uncertain', 'outcome_unknown', { status: 502 });
  };
  await expect(checkHandlers['checks.rerun'](client, { ref, revision, units })).rejects.toMatchObject({
    kind: 'unavailable',
    status: 502,
    outcome: 'outcome_unknown',
    mutation: { rerun: { revision, requested: units, observed: [] } },
  });
  expect(attempts).toBe(1);
});

test('an accepted retry without matching read-back reports uncertain completion without retrying the POST', async () => {
  const { client, calls } = fixture({
    [`${project}/jobs/52`]: { ...retried, commit: { id: 'b'.repeat(40) } },
  });
  const { units } = await checkHandlers['checks.state'](client, { ref });
  const { unit, rerun } = units.find((item) => item.unit.id === 'job:51');
  const selected = [{ unit, rerun }];
  await expect(
    checkHandlers['checks.rerun'](client, { ref, revision, units: selected }),
  ).rejects.toMatchObject({
    kind: 'invalid_response',
    outcome: 'verification_failed',
    mutation: { rerun: { revision, requested: selected, observed: [] } },
  });
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
});
