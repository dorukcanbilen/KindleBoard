import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createStore } from '../lib/store.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'kindleboard-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'state.json');
  return { store: await createStore(file), file };
}

const question = { title: 'Ready to start?', body: 'A short question.', type: 'yes-no' };

function answer(card, changes = {}) {
  return {
    id: randomUUID(), deviceId: 'test-device', cardId: card.id, cardRevision: card.revision,
    selectedOptionIds: ['yes'], previousEventId: null,
    clientCreatedAt: '2026-12-02T14:00:00.000Z', ...changes,
  };
}

test('published cards and timestamped answer edits survive reopening the store', async (t) => {
  const { store, file } = await setup(t);
  const card = await store.createCard(question);
  const first = await store.respond(answer(card));
  const second = await store.respond(answer(card, {
    selectedOptionIds: ['no'], previousEventId: first.id,
    clientCreatedAt: '2026-12-02T14:01:00.000Z',
  }));
  const restored = await createStore(file);
  assert.equal(restored.snapshot().cards[0].title, question.title);
  assert.deepEqual(restored.snapshot().responses.map((entry) => entry.kind), ['submitted', 'edited']);
  assert.equal(second.previousEventId, first.id);
  assert.equal(second.sequence, 2);
  assert.equal(first.clientCreatedAt, '2026-12-02T14:00:00.000Z');
  assert.ok(Number.isFinite(Date.parse(second.receivedAt)));
});

test('uncertain response retries are idempotent and event IDs cannot overwrite answers', async (t) => {
  const { store } = await setup(t);
  const card = await store.createCard(question);
  const input = answer(card);
  const original = await store.respond(input);
  const revision = store.snapshot().revision;
  assert.deepEqual(await store.respond(input), original);
  assert.equal(store.snapshot().responses.length, 1);
  assert.equal(store.snapshot().revision, revision);
  await assert.rejects(store.respond({ ...input, selectedOptionIds: ['no'] }), { status: 409 });
});

test('revisions preserve question snapshots and accept answers queued against old cards', async (t) => {
  const { store } = await setup(t);
  const card = await store.createCard(question);
  const edited = await store.updateCard(card.id, {
    title: 'A different question', type: 'single', options: ['A', 'B'], expectedRevision: 1,
  });
  assert.equal(edited.revision, 2);
  await store.updateCard(card.id, { archived: true, expectedRevision: 2 });
  const event = await store.respond(answer(card));
  assert.equal(event.question.title, question.title);
  assert.equal(event.cardRevision, 1);
  assert.equal(store.snapshot().cards[0].archived, true);
  await assert.rejects(store.updateCard(card.id, { ...question, expectedRevision: 1 }), { status: 409 });
});

test('choice validation rejects empty, duplicate, foreign and excess selections', async (t) => {
  const { store } = await setup(t);
  const card = await store.createCard(question);
  for (const selectedOptionIds of [[], ['yes', 'yes'], ['other'], ['yes', 'no']]) {
    await assert.rejects(store.respond(answer(card, { selectedOptionIds })), { status: 400 });
  }
  const multiple = await store.createCard({ title: 'Pick fruit', type: 'multiple', options: ['Apple', 'Pear'] });
  const event = await store.respond(answer(multiple, { selectedOptionIds: ['option-1', 'option-2'] }));
  assert.equal(event.selectedOptionIds.length, 2);
  const info = await store.createCard({ title: 'News', type: 'info' });
  await assert.rejects(store.respond(answer(info)), { status: 400 });
});

test('concurrent responses are serialized without losing events or accepting stale edits', async (t) => {
  const { store } = await setup(t);
  const card = await store.createCard(question);
  const outcomes = await Promise.allSettled([store.respond(answer(card)), store.respond(answer(card))]);
  assert.equal(outcomes.filter((entry) => entry.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find((entry) => entry.status === 'rejected').reason.status, 409);
  await Promise.all(Array.from({ length: 10 }, (_, index) =>
    store.respond(answer(card, { deviceId: `device-${index}` }))));
  assert.equal(store.snapshot().responses.length, 11);
});

test('malformed cards are rejected and failed writes do not mutate in-memory state', async (t) => {
  const { store, file } = await setup(t);
  for (const input of [null, [], {}, { title: 'Test', type: 'single', options: ['Same', 'same'] }]) {
    assert.throws(() => store.createCard(input), { status: 400 });
  }
  const { mkdir } = await import('node:fs/promises');
  await mkdir(`${file}.tmp`);
  await assert.rejects(store.createCard(question));
  assert.equal(store.snapshot().revision, 0);
  assert.equal(store.snapshot().cards.length, 0);
});

test('an invalid existing data file is not silently replaced', async (t) => {
  const { file } = await setup(t);
  await writeFile(file, '{"schemaVersion":99}');
  await assert.rejects(createStore(file), /Unsupported or invalid/);
});
