import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, InputError } from './lib/store.js';

const root = dirname(fileURLToPath(import.meta.url));
const files = new Map([
  ['/', ['admin.html', 'text/html']],
  ['/admin', ['admin.html', 'text/html']],
  ['/admin.html', ['admin.html', 'text/html']],
  ['/client', ['client.html', 'text/html']],
  ['/client.html', ['client.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/shared.js', ['shared.js', 'text/javascript']],
  ['/admin.js', ['admin.js', 'text/javascript']],
  ['/client.js', ['client.js', 'text/javascript']],
  ['/config.js', ['config.js', 'text/javascript']],
  ['/github.js', ['github.js', 'text/javascript']],
  ['/model.js', ['model.js', 'text/javascript']],
]);

async function jsonBody(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) {
    throw new InputError('Send application/json.', 415);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) throw new InputError('Request is too large.', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('Invalid JSON.');
  }
}

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

export async function startServer({ port = 4173, dataFile = resolve(root, 'data/local/state.json') } = {}) {
  const store = await createStore(dataFile);
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
    try {
      const host = request.headers.host;
      const actualPort = server.address().port;
      if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) {
        throw new InputError('Use the localhost address printed by the server.', 403);
      }
      if (request.headers.origin && request.headers.origin !== `http://${host}`) {
        throw new InputError('Cross-origin requests are not allowed.', 403);
      }
      const path = new URL(request.url, `http://${host}`).pathname;
      if (path === '/api/state' && request.method === 'GET') {
        return send(response, 200, store.snapshot());
      }
      if (path === '/api/cards' && request.method === 'POST') {
        return send(response, 201, await store.createCard(await jsonBody(request)));
      }
      const cardMatch = path.match(/^\/api\/cards\/([a-zA-Z0-9-]+)$/);
      if (cardMatch && request.method === 'PATCH') {
        return send(response, 200, await store.updateCard(cardMatch[1], await jsonBody(request)));
      }
      if (path === '/api/responses' && request.method === 'POST') {
        return send(response, 200, await store.respond(await jsonBody(request)));
      }
      if (request.method === 'GET' && files.has(path)) {
        const [file, type] = files.get(path);
        const content = await readFile(resolve(root, 'public', file));
        response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
        return response.end(content);
      }
      send(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (!(error instanceof InputError)) console.error('Request failed:', error.message);
      send(response, error instanceof InputError ? error.status : 500, {
        error: error instanceof InputError ? error.message : 'Storage or server error. Your draft is not discarded.',
      });
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolveListen);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startServer({
    port: Number(process.env.PORT ?? 4173),
    ...(process.env.KINDLEBOARD_DATA_FILE ? { dataFile: resolve(process.env.KINDLEBOARD_DATA_FILE) } : {}),
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log(`KindleBoard author: ${base}/admin\nKindleBoard client: ${base}/client`);
  console.log('Local prototype only. Data stays on this Mac; no authentication or GitHub sync.');
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => process.exit(0)));
  }
}
