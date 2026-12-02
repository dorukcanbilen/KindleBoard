import { applyMutation, InputError, validateState } from './model.js';

const MAX_BYTES = 850000;
const SNAPSHOT_INTERVAL = 180000;

function encode(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decode(value) {
  return new TextDecoder().decode(Uint8Array.from(atob(value.replace(/\s/g, '')), (char) => char.charCodeAt(0)));
}

export function createGitHubStorage(config, { fetcher = fetch, sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms)), uuid = () => crypto.randomUUID() } = {}) {
  const endpoint = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${config.path.split('/').map(encodeURIComponent).join('/')}`;
  let token = '';
  let cached = null;
  let etag = null;
  let snapshotTime = 0;
  let blockedUntil = 0;
  let pending = Promise.resolve();

  async function request(method, body, conditional = false) {
    if (Date.now() < blockedUntil) {
      throw new InputError(`GitHub rate limit. Retry after ${new Date(blockedUntil).toLocaleTimeString()}.`, 429);
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (conditional && etag) headers['If-None-Match'] = etag;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetcher(`${endpoint}${method === 'GET' ? `?ref=${encodeURIComponent(config.branch)}` : ''}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000), cache: 'no-store', credentials: 'omit',
      redirect: 'error', referrerPolicy: 'no-referrer',
    });
    if (response.status === 304 && cached) return { state: structuredClone(cached.state), sha: cached.sha };
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 429 || (response.status === 403 &&
          (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.get('retry-after')))) {
        const retryAfter = response.headers.get('retry-after');
        const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
        blockedUntil = Math.max(Date.now() + 60000,
          retryAfter ? Date.now() + Number(retryAfter) * 1000 : reset || 0);
        throw new InputError(`GitHub rate limit. Retry after ${new Date(blockedUntil).toLocaleTimeString()}.`, 429);
      }
      const messages = {
        401: 'GitHub token is invalid or expired. Connect a valid token.',
        403: 'GitHub denied access. Give this token Contents read/write permission for this repository.',
        404: 'GitHub data file not found or token cannot access this repository.',
        409: 'The repository changed during saving.',
        422: 'GitHub rejected the update. Check repository permissions and retry.',
      };
      throw new InputError(messages[response.status] ?? 'GitHub is unavailable. Your draft and queued answers are kept.',
        response.status);
    }
    if (method === 'GET') {
      if (result.size > MAX_BYTES || result.encoding !== 'base64' || typeof result.content !== 'string') {
        throw new InputError('Repository data exceeds the POC capacity or has an unsupported format.', 413);
      }
      const state = validateState(JSON.parse(decode(result.content)));
      cached = { state, sha: result.sha };
      etag = response.headers.get('etag');
      snapshotTime = Date.now();
      return { state: structuredClone(state), sha: result.sha };
    }
    return result;
  }

  async function mutate(path, method, input, metadata) {
    if (!token) throw new InputError('Connect a GitHub token to publish or sync answers. Queued answers stay in this browser.', 401);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { state, sha } = await request('GET');
      const result = applyMutation(state, path, method, input, metadata);
      if (result.unchanged) return structuredClone(result.value);
      const serialized = `${JSON.stringify(state, null, 2)}\n`;
      if (new TextEncoder().encode(serialized).length > MAX_BYTES) {
        throw new InputError('Repository data reached the POC storage limit. Back up or split the data before adding more.', 413);
      }
      try {
        await request('PUT', {
          message: `KindleBoard: ${path === 'responses' ? 'record answer' : 'publish card'} [skip ci]`,
          content: encode(serialized), sha, branch: config.branch,
        });
        cached = { state, sha: null };
        etag = null;
        return structuredClone(result.value);
      } catch (error) {
        if ([401, 403, 404, 413, 429].includes(error.status)) throw error;
        // A failed acknowledgement may still have committed; reconcile the same operation ID.
        if (attempt === 3) {
          const current = await request('GET');
          const confirmed = applyMutation(current.state, path, method, input, metadata);
          if (confirmed.unchanged) return structuredClone(confirmed.value);
          throw error;
        }
        await sleep(250 * 2 ** attempt);
      }
    }
  }

  return {
    config,
    get connected() { return Boolean(token); },
    setToken(value) {
      token = value.trim();
      etag = null;
      snapshotTime = 0;
      blockedUntil = 0;
    },
    async api(path, method = 'GET', input) {
      if (path === 'state' && method === 'GET') {
        if (!token && cached && Date.now() - snapshotTime < SNAPSHOT_INTERVAL) {
          return structuredClone(cached.state);
        }
        return (await request('GET', undefined, true)).state;
      }
      const metadata = { id: uuid(), now: new Date().toISOString() };
      const operation = pending.then(() => mutate(path, method, input, metadata));
      pending = operation.catch(() => {});
      return operation;
    },
  };
}
