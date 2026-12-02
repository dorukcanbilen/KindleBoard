import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { createServer } from 'node:http';
import { startServer } from '../server.js';

const directory = await mkdtemp(join(tmpdir(), 'kindleboard-browser-'));
const staticServer = createServer(async (request, response) => {
  const match = new URL(request.url, 'http://localhost').pathname.match(/^\/KindleBoard\/([\w.-]+)$/);
  try {
    if (!match) throw new Error('Not found');
    const content = await readFile(resolve('dist', match[1]));
    const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };
    response.writeHead(200, { 'Content-Type': types[extname(match[1])] ?? 'text/plain' });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolveListen, reject) => {
  staticServer.once('error', reject);
  staticServer.listen(4188, '127.0.0.1', resolveListen);
});
const server = await startServer({ port: 4187, dataFile: join(directory, 'state.json') });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.closeAllConnections();
    staticServer.closeAllConnections();
    staticServer.close();
    server.close(async () => {
      await rm(directory, { recursive: true, force: true });
      process.exit(0);
    });
  });
}
