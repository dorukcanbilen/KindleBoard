import { test, expect } from '@playwright/test';

const hosted = 'http://127.0.0.1:4188/KindleBoard';
const testToken = 'test-token-for-browser-only';

test('Pages subpath supports publishing and live answers without persisting or sharing tokens', async ({ context }) => {
  let state = { schemaVersion: 1, revision: 0, cards: [], responses: [] };
  const authorizationHeaders = [];
  await context.route('https://api.github.com/repos/dorukcanbilen/KindleBoard/contents/data/state.json*', async (route) => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization,accept,if-none-match,x-github-api-version,content-type',
      'access-control-allow-methods': 'GET,PUT,OPTIONS',
      'access-control-expose-headers': 'etag',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const sha = `sha-${state.revision}`;
    authorizationHeaders.push(request.headers().authorization);
    if (request.method() === 'GET') {
      if (request.headers()['if-none-match'] === `"${sha}"`) {
        return route.fulfill({ status: 304, headers });
      }
      return route.fulfill({ json: {
        sha, size: Buffer.byteLength(JSON.stringify(state)), encoding: 'base64',
        content: Buffer.from(JSON.stringify(state)).toString('base64'),
      }, headers: { ...headers, etag: `"${sha}"` } });
    }
    if (request.headers().authorization !== `Bearer ${testToken}`) {
      return route.fulfill({ status: 401, json: {}, headers });
    }
    const body = request.postDataJSON();
    if (body.sha !== sha) return route.fulfill({ status: 409, json: {}, headers });
    state = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
    return route.fulfill({ json: { content: { sha: `sha-${state.revision}` } }, headers });
  });
  const admin = await context.newPage();
  const client = await context.newPage();
  const errors = [];
  for (const page of [admin, client]) page.on('pageerror', (error) => errors.push(error.message));
  await admin.goto(`${hosted}/admin.html`);
  await client.goto(`${hosted}/client.html`);
  await expect(admin.locator('#connection')).toContainText('Read only');
  await admin.getByLabel('Title', { exact: true }).fill('Hosted question');
  await admin.getByRole('button', { name: 'Publish card', exact: true }).click();
  await expect(admin.locator('#form-message')).toContainText('Connect a GitHub token');
  expect(state.cards).toHaveLength(0);
  await admin.getByLabel('GitHub token', { exact: true }).fill(testToken);
  await admin.getByRole('button', { name: 'Connect token', exact: true }).click();
  await expect(admin.getByLabel('GitHub token', { exact: true })).toHaveValue('');
  await expect(client.locator('#connection')).toContainText('Read only');
  await client.getByLabel('GitHub token', { exact: true }).fill(testToken);
  await client.getByRole('button', { name: 'Connect token', exact: true }).click();
  await admin.getByRole('button', { name: 'Publish card', exact: true }).click();
  const question = client.locator('article').filter({ hasText: 'Hosted question' });
  await expect(question).toBeVisible();
  await question.getByLabel('Yes', { exact: true }).check();
  await question.getByRole('button', { name: 'Submit answer' }).click();
  await expect(client.locator('#client-message')).toHaveText('All answers synced.');
  await expect(admin.locator('#responses')).toContainText('Hosted question');
  await expect(admin.locator('#responses')).toContainText('Yes');
  for (const page of [admin, client]) {
    const persisted = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    expect(persisted).not.toContain(testToken);
  }
  expect(JSON.stringify(state)).not.toContain(testToken);
  expect(authorizationHeaders).toContain(`Bearer ${testToken}`);
  const clientLink = await admin.getByRole('link', { name: 'Open client screen' }).getAttribute('href');
  expect(new URL(clientLink, admin.url()).pathname).toBe('/KindleBoard/client.html');
  await admin.reload();
  await expect(admin.locator('#connection')).toContainText('Read only');
  expect(errors).toEqual([]);
});
