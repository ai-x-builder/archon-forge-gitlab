import { assertProjectHost, ForgeFailure, validProjectPath } from './client.js';
import { parseRemoteUrl } from '../vendor/forge/remote-url';

function validAuthority(value) {
  if (typeof value !== 'string' || !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(value))
    return false;
  try {
    const url = new URL('https://' + value);
    const port = /:(\d+)$/.exec(value)?.[1];
    // Reject ambiguous IP spellings, empty ports and names changed by the URL parser.
    return value.toLowerCase() === url.hostname + (port ? ':' + Number(port) : '') && port !== '0';
  } catch {
    return false;
  }
}

export function parseArguments(argv) {
  let host;
  let origin;
  let index = 0;
  const seen = new Set();
  while (argv[index]?.startsWith('--')) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (seen.has(flag) || !['--host', '--api-origin'].includes(flag) || !value) {
      throw new ForgeFailure(
        'invalid_request',
        'Use optional --host and --api-origin before the plugin command',
      );
    }
    seen.add(flag);
    if (flag === '--host') host = value.toLowerCase();
    else origin = value;
    index += 2;
  }
  if (!host && !origin) return { command: argv.slice(index) };
  if (!validAuthority(host))
    throw new ForgeFailure('invalid_request', 'Invalid configured GitLab host');
  const hostUrl = new URL('https://' + host);
  let apiUrl;
  try {
    apiUrl = new URL(origin ?? hostUrl.origin);
  } catch {
    throw new ForgeFailure('invalid_request', 'Invalid configured GitLab API origin');
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(apiUrl.hostname);
  if (
    apiUrl.hostname !== hostUrl.hostname ||
    apiUrl.pathname !== '/' ||
    apiUrl.username ||
    apiUrl.password ||
    apiUrl.search ||
    apiUrl.hash ||
    (apiUrl.protocol !== 'https:' && !(loopback && apiUrl.protocol === 'http:'))
  ) {
    throw new ForgeFailure(
      'invalid_request',
      'GitLab API origin must be HTTPS on the configured hostname (HTTP is allowed on loopback)',
    );
  }
  return { host, origin: apiUrl.origin, command: argv.slice(index) };
}

// Archon dispatches only to hosts it selected via metadata or forge.hosts.
// Always take the authority from the *target* of the operation, never a fork,
// an API response, a free-form URL, or a claim carried by the repository.
export function connectionFor(request, config) {
  const repo = request.repo ?? request.selector?.repo ?? request.selector?.ref?.repo ??
    request.subject?.ref?.repo ?? request.ref?.repo;
  const host = repo?.host.toLowerCase();
  if (!validAuthority(host) || !validProjectPath(repo.path)) {
    throw new ForgeFailure('invalid_request', 'Expected a GitLab host and a qualified project');
  }
  assertProjectHost(repo, config.host);
  return config.host ? config : { host, origin: new URL('https://' + host).origin };
}

function parseRemote(remote, web) {
  if (!remote || remote !== remote.trim() || /[\\\r\n]/.test(remote)) return null;
  if (!web && /[?#]/.test(remote)) return null;
  const address = web ? remote.split(/[?#]/, 1)[0] : remote;
  if (!web && !address.includes('://')) {
    const match = /^(?:[A-Za-z0-9_.-]+@)?([A-Za-z0-9.-]+):([^:\s]+)$/.exec(address);
    if (match) return { host: match[1].toLowerCase(), path: match[2].replace(/^\/+/, '') };
    return null;
  }

  try {
    const { url, host, pathname } = parseRemoteUrl(address);
    const http = ['https:', 'http:'].includes(url.protocol);
    if (!http && (web || !['ssh:', 'git:'].includes(url.protocol))) return null;
    if (url.password || (url.username && http) || !pathname.startsWith('/')) return null;
    return { host, path: pathname.slice(1) };
  } catch {
    return null;
  }
}

export function parseSubjectPath(path, { allowLegacy = false } = {}) {
  const match =
    /^(.+)\/-\/(issues|work_items|merge_requests)\/([1-9]\d*)$/.exec(path) ??
    (allowLegacy && /^(.+)\/(issues|merge_requests)\/([1-9]\d*)$/.exec(path));
  if (!match) return null;
  const project = match[1];
  if (
    /^(?:groups|api)\//i.test(project) ||
    !validProjectPath(project)
  ) {
    return null;
  }
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return null;
  return { path: project, kind: match[2] === 'merge_requests' ? 'pr' : 'issue', number };
}

export function resolveGitLabRequest(request, selectedHost, plugin) {
  const none = { kind: 'none', forge: 'none' };
  const parsed = parseRemote(request.remote, request.web === true);
  if (
    !parsed || !validAuthority(parsed.host) ||
    (selectedHost && parsed.host !== selectedHost &&
      !(parsed.host === selectedHost + ':443' && /^https:\/\//i.test(request.remote)))
  )
    return none;
  let path = parsed.path.replace(/\/$/, '');
  let subject;
  if (request.web) {
    const item = parseSubjectPath(path, { allowLegacy: true });
    if (!item) return none;
    path = item.path;
    subject = { kind: item.kind, number: item.number };
  } else {
    path = path.replace(/\.git$/, '');
    if (!validProjectPath(path)) return none;
  }

  return {
    kind: 'resolved',
    forge: 'gitlab',
    plugin,
    repo: { host: parsed.host, path },
    ...(subject ? { subject } : {}),
  };
}
