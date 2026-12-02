import { test, expect } from '@playwright/test';

async function publish(request, title, type = 'yes-no', options = []) {
  const response = await request.post('/api/cards', { data: { title, type, options } });
  expect(response.ok()).toBeTruthy();
  return response.json();
}

function cardOn(page, title) {
  return page.locator('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
}

test('author publishes, client auto-receives, and answer edits appear with timestamped history', async ({ page, context }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/admin');
  const client = await context.newPage();
  client.on('pageerror', (error) => errors.push(error.message));
  await client.goto('/client');
  await page.getByLabel('Title', { exact: true }).fill('Would you like tea?');
  await page.getByLabel('Text (optional)').fill('A synchronized question.');
  await page.getByRole('button', { name: 'Publish card', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Published.' })).toBeVisible();
  const card = cardOn(client, 'Would you like tea?');
  await expect(card).toBeVisible();
  await card.getByLabel('Yes', { exact: true }).check();
  await card.getByRole('button', { name: 'Submit answer' }).click();
  await expect(client.locator('#client-message')).toHaveText('All answers synced.');
  await client.getByRole('button', { name: /Answered/ }).click();
  await expect(card).toContainText('Your answer: Yes');
  const response = cardOn(page, 'Would you like tea?').filter({ hasText: 'History (' });
  await expect(response).toContainText('Yes');
  await card.getByRole('button', { name: 'Edit answer' }).click();
  await card.getByLabel('No', { exact: true }).check();
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(card).toContainText('Your answer: No');
  await expect(response).toContainText('History (2 events)');
  await response.getByText('History (2 events)', { exact: true }).click();
  await expect(response.locator('time')).toHaveCount(5);
  await expect(response.getByText('Edited', { exact: false }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('single choice, multiple choice, information, and invalid empty answers work', async ({ page, request }) => {
  await publish(request, 'Choose one fruit', 'single', ['Apple', 'Pear']);
  await publish(request, 'Choose several colors', 'multiple', ['Black', 'Gray', 'White']);
  await publish(request, 'An information card', 'info');
  await page.goto('/client');
  const single = cardOn(page, 'Choose one fruit');
  await single.getByRole('button', { name: 'Submit answer' }).click();
  await expect(page.locator('#client-message')).toContainText('Select at least one');
  await single.getByLabel('Apple', { exact: true }).check();
  await single.getByLabel('Pear', { exact: true }).check();
  await expect(single.getByLabel('Apple', { exact: true })).not.toBeChecked();
  await single.getByRole('button', { name: 'Submit answer' }).click();
  await expect(page.locator('#client-message')).toHaveText('All answers synced.');
  const multiple = cardOn(page, 'Choose several colors');
  await multiple.getByLabel('Black', { exact: true }).check();
  await multiple.getByLabel('White', { exact: true }).check();
  await multiple.getByRole('button', { name: 'Submit answer' }).click();
  await page.getByRole('button', { name: /Answered/ }).click();
  await expect(multiple).toContainText('Your answer: Black, White');
  await page.getByRole('button', { name: /Inbox/ }).click();
  await expect(cardOn(page, 'An information card').getByRole('button')).toHaveCount(0);
});

test('new cards do not discard an active answer draft', async ({ page, request }) => {
  await publish(request, 'Keep my choice', 'single', ['First', 'Second']);
  await page.goto('/client');
  const card = cardOn(page, 'Keep my choice');
  await card.getByLabel('Second', { exact: true }).check();
  await publish(request, 'Arrived during an edit');
  await expect(page.getByRole('button', { name: 'New cards available' })).toBeVisible();
  await expect(card.getByLabel('Second', { exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'New cards available' }).click();
  await expect(cardOn(page, 'Arrived during an edit')).toBeVisible();
  await expect(card.getByLabel('Second', { exact: true })).toBeChecked();
});

test('offline submission and edit survive reload and sync without duplicate events', async ({ page, context, request }) => {
  const card = await publish(request, 'An offline question');
  await page.goto('/client');
  const article = cardOn(page, card.title);
  await expect(article).toBeVisible();
  await context.setOffline(true);
  await article.getByLabel('Yes', { exact: true }).check();
  await article.getByRole('button', { name: 'Submit answer' }).click();
  await page.getByRole('button', { name: /Answered/ }).click();
  await expect(article).toContainText('Pending sync');
  await article.getByRole('button', { name: 'Edit answer' }).click();
  await article.getByLabel('No', { exact: true }).check();
  await article.getByRole('button', { name: 'Save changes' }).click();
  await context.setOffline(false);
  await page.route('**/api/**', (route) => route.abort());
  await page.reload();
  await expect(article).toContainText('Your answer: No');
  await expect(article).toContainText('Pending sync');
  await page.unroute('**/api/**');
  await page.getByRole('button', { name: 'Refresh questions' }).click();
  await expect(article.getByText('Pending sync', { exact: true })).toHaveCount(0);
  const state = await (await request.get('/api/state')).json();
  const responses = state.responses.filter((event) => event.cardId === card.id);
  expect(responses.map((event) => event.kind)).toEqual(['submitted', 'edited']);
  await page.getByRole('button', { name: 'Refresh questions' }).click();
  const again = await (await request.get('/api/state')).json();
  expect(again.responses.filter((event) => event.cardId === card.id)).toHaveLength(2);
});

test('published revisions retain old answers while presenting the new question', async ({ page, request }) => {
  const original = await publish(request, 'Original revision question');
  await page.goto('/client');
  const card = cardOn(page, original.title);
  await card.getByLabel('Yes', { exact: true }).check();
  await card.getByRole('button', { name: 'Submit answer' }).click();
  await expect(page.locator('#client-message')).toHaveText('All answers synced.');
  await request.patch(`/api/cards/${original.id}`, {
    data: { title: 'Revised question', type: 'yes-no', expectedRevision: 1 },
  });
  await expect(cardOn(page, 'Revised question')).toBeVisible();
  await page.getByRole('button', { name: /Answered/ }).click();
  await expect(cardOn(page, original.title)).toContainText('Your answer: Yes');
  await expect(cardOn(page, original.title)).toContainText('Earlier / archived revision');
});

test('author draft survives polling and reload; content is not interpreted as HTML', async ({ page, request }) => {
  await page.goto('/admin');
  await page.getByLabel('Title', { exact: true }).fill('My unfinished draft');
  await page.getByLabel('Card type').selectOption('multiple');
  await page.getByLabel('Options (one per line, 2-12)').fill('One\nTwo');
  await publish(request, '<img src=x onerror=alert(1)>', 'info');
  await expect(page.getByRole('heading', { name: '<img src=x onerror=alert(1)>' })).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('My unfinished draft');
  await page.reload();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('My unfinished draft');
  await expect(page.getByLabel('Options (one per line, 2-12)')).toHaveValue('One\nTwo');
  await expect(page.locator('article img')).toHaveCount(0);
});

test('a revised question does not make an older unanswered draft inaccessible', async ({ page, request }) => {
  const original = await publish(request, 'A draft on revision one');
  await page.goto('/client');
  const older = cardOn(page, original.title);
  await older.getByLabel('Yes', { exact: true }).check();
  await request.patch(`/api/cards/${original.id}`, {
    data: { title: 'The new revision', type: 'yes-no', expectedRevision: 1 },
  });
  await expect(page.getByRole('button', { name: 'New cards available' })).toBeVisible();
  await page.getByRole('button', { name: 'New cards available' }).click();
  await expect(cardOn(page, 'The new revision')).toBeVisible();
  await expect(older.getByLabel('Yes', { exact: true })).toBeChecked();
  await older.getByRole('button', { name: 'Submit answer' }).click();
  await expect(page.locator('#client-message')).toHaveText('All answers synced.');
  await page.getByRole('button', { name: /Answered/ }).click();
  await expect(older).toContainText('Your answer: Yes');
});

test('a lost write acknowledgement is retried once without duplicate history', async ({ page, request }) => {
  const card = await publish(request, 'A response with a lost acknowledgement');
  await page.goto('/client');
  await page.route('**/api/responses', async (route) => {
    await route.fetch();
    await route.abort();
  });
  const article = cardOn(page, card.title);
  await article.getByLabel('Yes', { exact: true }).check();
  await article.getByRole('button', { name: 'Submit answer' }).click();
  await expect(page.locator('#client-message')).toContainText('Answers remain queued');
  await page.getByRole('button', { name: /Answered/ }).click();
  await expect(article).toContainText('Your answer: Yes');
  await page.unroute('**/api/responses');
  await page.getByRole('button', { name: 'Refresh questions' }).click();
  await expect(page.locator('#connection')).toContainText('0 pending');
  const state = await (await request.get('/api/state')).json();
  expect(state.responses.filter((event) => event.cardId === card.id)).toHaveLength(1);
});

test('conflicting queued edits can be reviewed and explicitly saved without losing history', async ({ page, request }) => {
  const card = await publish(request, 'Two conflicting responses');
  await page.goto('/client');
  await page.route('**/api/responses', (route) => route.abort());
  const article = cardOn(page, card.title);
  await article.getByLabel('Yes', { exact: true }).check();
  await article.getByRole('button', { name: 'Submit answer' }).click();
  await expect(page.locator('#client-message')).toContainText('Answers remain queued');
  const deviceId = await page.evaluate(() => JSON.parse(localStorage.getItem('kindleboard.client.v1')).deviceId);
  const competing = await request.post('/api/responses', {
    data: {
      id: 'competing-answer', deviceId, cardId: card.id, cardRevision: 1,
      selectedOptionIds: ['no'], previousEventId: null, clientCreatedAt: new Date().toISOString(),
    },
  });
  expect(competing.ok()).toBeTruthy();
  await page.unroute('**/api/responses');
  await page.getByRole('button', { name: 'Refresh questions' }).click();
  await expect(page.locator('#conflict-resolution')).toContainText('Saved answer: No. Queued answer: Yes.');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Save queued answer as a new edit' }).click();
  await expect(page.locator('#connection')).toContainText('0 pending');
  const state = await (await request.get('/api/state')).json();
  expect(state.responses.filter((event) => event.cardId === card.id)
    .map((event) => event.selectedOptionIds)).toEqual([['no'], ['yes']]);
});
