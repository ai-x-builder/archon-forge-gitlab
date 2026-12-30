const PAGE_SIZE = 100;
const MAX_PAGES = 1000;

const projectLabelQuery = `query ProjectScopedLabels($path: ID!) {
  project(fullPath: $path) {
    id
    fullPath
    workItemTypes(name: ISSUE, first: 2) {
      nodes {
        widgetDefinitions {
          __typename
          ... on WorkItemWidgetDefinitionLabels { allowsScopedLabels }
        }
      }
    }
  }
}`;

export class ForgeFailure extends Error {
  constructor(kind, message, outcome = 'refused', options = {}) {
    super(message);
    this.name = 'ForgeFailure';
    this.kind = kind;
    this.outcome = outcome;
    this.status = options.status;
    this.retryAt = options.retryAt;
    this.mutation = options.mutation;
  }
}

export function validProjectPath(path) {
  return (
    typeof path === 'string' &&
    path.split('/').length >= 2 &&
    path
      .split('/')
      .every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment) && !['.', '..', '-'].includes(segment))
  );
}

export function assertProjectHost(repo, configuredHost) {
  const host = repo.host.toLowerCase();
  const claim = repo.claimHost?.toLowerCase() ?? (repo.hostClaim ? host.slice(0, -4) : host);
  if (claim !== host && host !== claim + ':443') {
    throw new ForgeFailure('invalid_request', 'GitLab does not support cross-host claims');
  }
  if (configuredHost && configuredHost !== host && configuredHost !== claim) {
    throw new ForgeFailure('invalid_request', 'Repository host does not match the configured GitLab host');
  }
}

function retryTime(headers) {
  const delay = headers.get('retry-after');
  const reset = headers.get('ratelimit-reset');
  const time = delay !== null
    ? (/^\d+$/.test(delay) ? Date.now() + Number(delay) * 1000 : Date.parse(delay))
    : /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
  if (Number.isFinite(new Date(time).getTime())) return new Date(time).toISOString();
}

function failureForHttp({ status, headers }, method) {
  const write = method !== 'GET';
  const kind =
    status === 401 || status === 403
      ? 'authorization'
      : status === 404
        ? 'not_found'
        : status === 409 || status === 412
          ? 'conflict'
          : status === 429
            ? 'rate_limited'
            : status === 408 || status >= 500
              ? 'unavailable'
              : status === 400 || status === 422
                ? 'invalid_request'
                : status >= 300 && status < 400
                  ? 'invalid_response'
                  : 'forge_error';
  const outcome =
    write && (status === 408 || status >= 500 || (status >= 300 && status < 400))
      ? 'outcome_unknown'
      : 'refused';
  const detail =
    status >= 300 && status < 400
      ? 'GitLab returned a redirect; the request was not forwarded'
      : 'GitLab API returned HTTP ' + status;
  return new ForgeFailure(kind, detail, outcome, {
    status,
    retryAt: status === 429 ? retryTime(headers) : undefined,
  });
}

async function responseJson(response, method) {
  if (response.status === 204) return null;
  const outcome = method === 'GET' ? 'refused' : 'verification_failed';
  let text;
  try {
    text = await response.text();
  } catch {
    throw new ForgeFailure('unavailable', 'Could not read the GitLab response body', outcome);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ForgeFailure('invalid_response', 'GitLab returned an invalid JSON response', outcome);
  }
}

export class GitLabClient {
  constructor({ host, origin, token, fetchImpl = fetch }) {
    this.host = host.toLowerCase();
    this.origin = origin;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.writeAcknowledged = false;
    this.deadline = AbortSignal.timeout(25_000);
  }

  project(repo) {
    assertProjectHost(repo, this.host);
    if (!validProjectPath(repo.path)) {
      throw new ForgeFailure('invalid_request', 'Expected a qualified GitLab project path');
    }
    return '/projects/' + encodeURIComponent(repo.path);
  }

  async request(method, path, options) {
    if (
      !path.startsWith('/') ||
      /[\r\n?#\\]/.test(path) ||
      path.split('/').some((segment) => segment === '.' || segment === '..')
    ) {
      throw new ForgeFailure('invalid_request', 'Invalid GitLab API route');
    }
    return this.#fetchRoute(method, '/api/v4' + path, options);
  }

  async #fetchRoute(method, route, { query, body } = {}) {
    if (!this.token) {
      throw new ForgeFailure(
        'no_credential',
        'GitLab API authentication requires a configured token',
      );
    }

    const url = new URL(this.origin + route);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const headers =
      route === '/api/graphql'
        ? { Authorization: 'Bearer ' + this.token }
        : { 'PRIVATE-TOKEN': this.token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const data = body === undefined ? undefined : JSON.stringify(body);

    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: data,
        redirect: 'manual',
        signal: this.deadline,
      });
    } catch {
      throw new ForgeFailure(
        'unavailable',
        'Could not complete the GitLab API request',
        method === 'GET' ? 'refused' : 'outcome_unknown',
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failureForHttp(response, method);
    }
    if (method !== 'GET') this.writeAcknowledged = true;
    return response;
  }

  async json(method, path, options) {
    return responseJson(await this.request(method, path, options), method);
  }

  async projectLabelSettings(repo) {
    this.project(repo);
    const response = await this.#fetchRoute('GET', '/api/graphql', {
      query: { query: projectLabelQuery, variables: JSON.stringify({ path: repo.path }) },
    });
    return responseJson(response, 'GET');
  }

  get(path, query) {
    return this.json('GET', path, { query });
  }

  write(method, path, body) {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      throw new ForgeFailure('invalid_request', 'Unsupported GitLab mutation method');
    }
    return this.json(method, path, { body });
  }

  stream(path, query) {
    return this.request('GET', path, { query });
  }

  async text(path, query) {
    const response = await this.stream(path, query);
    try {
      return await response.text();
    } catch {
      throw new ForgeFailure('unavailable', 'Could not read the GitLab response body');
    }
  }

  async *pages(path, query, requestedPageSize = PAGE_SIZE) {
    const perPage = Math.min(requestedPageSize, PAGE_SIZE);
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await this.stream(path, { ...query, per_page: perPage, page });
      const members = await responseJson(response, 'GET');
      if (!Array.isArray(members)) {
        throw new ForgeFailure('invalid_response', 'Expected a paginated GitLab list');
      }
      const next = response.headers.get('x-next-page');
      if (next !== null && next !== '' && next !== String(page + 1)) {
        throw new ForgeFailure('invalid_response', 'GitLab returned an unexpected next page');
      }
      yield members;
      if (next === '' || (next === null && members.length < perPage)) return;
    }
    throw new ForgeFailure('invalid_response', 'GitLab result exceeded the pagination limit');
  }

  async list(path, query) {
    const items = [];
    for await (const page of this.pages(path, query)) items.push(...page);
    return items;
  }
}
