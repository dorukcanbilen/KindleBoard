import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createGitHubStorage } from '../public/github.js';

const config = { owner: 'example', repo: 'board', branch: 'main', path: 'data/state.json' };

function fixture({ intercept } = {}) {
  let state = { schemaVersion: 1, revision: 0, cards: [], responses: [] };
  let sha = 'sha-0';
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, ...options });
    const intercepted = await intercept?.({ options, state, setState(value) {
      state = value;
      sha = `sha-${state.revision}`;
    } });
    if (intercepted) return intercepted;
    if (options.method === 'GET') {
      if (options.headers['If-None-Match'] === `"${sha}"`) return new Response(null, { status: 304 });
      return Response.json({
        sha, size: Buffer.byteLength(JSON.stringify(state)), encoding: 'base64',
        content: Buffer.from(JSON.stringify(state)).toString('base64'),
      }, { headers: { etag: `"${sha}"` } });
    }
    const body = JSON.parse(options.body);
    if (body.sha !== sha) return Response.json({}, { status: 409 });
    state = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
    sha = `sha-${state.revision}`;
    return Response.json({ content: { sha } });
  };
  const storage = createGitHubStorage(config, { fetcher, sleep: async () => {}, uuid: randomUUID });
  return { storage, calls, state: () => structuredClone(state) };
}

test('public snapshots are throttled, tokens enable live conditional reads and never enter saved data', async () => {
  const { storage, calls, state } = fixture();
  await storage.api('state');
  await storage.api('state');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, undefined);
  storage.setToken('test-token');
  await storage.api('state');
  await storage.api('state');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers['If-None-Match'], '"sha-0"');
  assert.equal(calls[2].headers.Authorization, 'Bearer test-token');
  assert.equal(calls[2].credentials, 'omit');
  const card = await storage.api('cards', 'POST', { title: 'Unicode: caf\u00e9 \u2615', type: 'yes-no' });
  assert.equal(state().cards[0].title, card.title);
  assert.equal(JSON.stringify(state()).includes('test-token'), false);
  storage.setToken('');
  await assert.rejects(storage.api('cards', 'POST', { title: 'No token', type: 'info' }), { status: 401 });
});

test('GitHub writes re-read and merge a concurrent update on a SHA conflict', async () => {
  let conflicted = false;
  const { storage, state } = fixture({ intercept({ options, state, setState }) {
    if (options.method === 'PUT' && !conflicted) {
      conflicted = true;
      setState({ ...state, revision: state.revision + 1, otherWriter: 'preserved' });
      return Response.json({}, { status: 409 });
    }
  } });
  storage.setToken('test-token');
  await storage.api('cards', 'POST', { title: 'Merged card', type: 'info' });
  assert.equal(state().cards.length, 1);
  assert.equal(state().otherWriter, 'preserved');
  assert.equal(state().revision, 2);
});

test('a committed write with a lost acknowledgement is reconciled without publishing twice', async () => {
  let lost = false;
  const { storage, state } = fixture({ intercept({ options, setState }) {
    if (options.method === 'PUT' && !lost) {
      lost = true;
      setState(JSON.parse(Buffer.from(JSON.parse(options.body).content, 'base64').toString('utf8')));
      throw new TypeError('Network interrupted');
    }
  } });
  storage.setToken('test-token');
  const card = await storage.api('cards', 'POST', { title: 'Only once', type: 'yes-no' });
  assert.equal(card.title, 'Only once');
  assert.equal(state().cards.length, 1);
  assert.equal(state().revision, 1);
});

test('answers and edits use the same validated immutable event model as local mode', async () => {
  const { storage, state } = fixture();
  storage.setToken('test-token');
  const card = await storage.api('cards', 'POST', { title: 'Choose', type: 'yes-no' });
  const answer = {
    id: 'answer-one', deviceId: 'device-one', cardId: card.id, cardRevision: 1,
    previousEventId: null, selectedOptionIds: ['yes'], clientCreatedAt: new Date().toISOString(),
  };
  await storage.api('responses', 'POST', answer);
  await storage.api('responses', 'POST', answer);
  await storage.api('responses', 'POST', {
    ...answer, id: 'answer-two', previousEventId: answer.id, selectedOptionIds: ['no'],
  });
  assert.deepEqual(state().responses.map((entry) => entry.kind), ['submitted', 'edited']);
  await assert.rejects(storage.api('responses', 'POST', {
    ...answer, id: 'answer-three',
  }), { status: 409 });
  assert.equal(state().responses.length, 2);
});

test('GitHub rate limits back off without repeated network requests or losing the pending write', async () => {
  const { storage, calls } = fixture({ intercept() {
    return Response.json({}, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '120' } });
  } });
  storage.setToken('test-token');
  await assert.rejects(storage.api('state'), { status: 429 });
  await assert.rejects(storage.api('state'), { status: 429 });
  assert.equal(calls.length, 1);
});

test('expired tokens and storage capacity errors are reported without attempting a commit', async () => {
  const expired = fixture({ intercept() { return Response.json({}, { status: 401 }); } });
  expired.storage.setToken('expired-test-token');
  await assert.rejects(expired.storage.api('cards', 'POST', { title: 'Not saved', type: 'info' }), { status: 401 });
  assert.equal(expired.calls.length, 1);
  const full = fixture({ intercept() {
    return Response.json({ size: 900000, encoding: 'base64', content: '' });
  } });
  await assert.rejects(full.storage.api('state'), { status: 413 });
});
