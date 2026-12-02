import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { startServer } from '../server.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'kindleboard-http-'));
  const server = await startServer({ port: 0, dataFile: join(directory, 'state.json') });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, method, data, headers = {}) => fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { base, request };
}

test('author and client pages use one persistent API state', async (t) => {
  const { base, request } = await setup(t);
  for (const path of ['/admin', '/client']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await response.text(), /KindleBoard/);
  }
  const published = await request('/api/cards', 'POST', { title: 'A live question', type: 'yes-no' });
  assert.equal(published.status, 201);
  const card = await published.json();
  const event = await request('/api/responses', 'POST', {
    id: 'test-event', deviceId: 'browser-one', cardId: card.id, cardRevision: 1,
    selectedOptionIds: ['no'], previousEventId: null, clientCreatedAt: new Date().toISOString(),
  });
  assert.equal(event.status, 200);
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.cards[0].title, 'A live question');
  assert.deepEqual(state.responses[0].selectedOptionIds, ['no']);
  assert.equal(state.revision, 2);
});

test('requests reject cross-origin writes, unknown hosts, invalid JSON and private files', async (t) => {
  const { base, request } = await setup(t);
  assert.equal((await request('/api/cards', 'POST', {}, { Origin: 'https://other.invalid' })).status, 403);
  const invalidHost = await new Promise((resolve, reject) => {
    const request = httpRequest(`${base}/api/state`, { headers: { Host: 'attacker.invalid' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(invalidHost, 403);
  assert.equal((await fetch(`${base}/api/cards`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  })).status, 400);
  assert.equal((await fetch(`${base}/api/cards`, { method: 'POST', body: 'text' })).status, 415);
  assert.equal((await request('/api/cards', 'POST', null)).status, 400);
  assert.equal((await request('/api/cards', 'POST', { title: 'x'.repeat(70000) })).status, 413);
  for (const path of ['/data/local/state.json', '/server.js', '/package.json', '/unknown']) {
    assert.equal((await fetch(`${base}${path}`)).status, 404);
  }
  assert.equal((await fetch(`${base}/api/state`)).status, 200);
});
