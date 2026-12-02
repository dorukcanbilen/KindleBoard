import { cp, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve('dist');
await mkdir(output, { recursive: true });
await cp(resolve('public'), output, { recursive: true });
const config = {
  owner: 'dorukcanbilen', repo: 'KindleBoard', branch: 'main', path: 'data/state.json',
};
await writeFile(resolve(output, 'config.js'), `export const githubConfig = ${JSON.stringify(config)};\n`);
await cp(resolve(output, 'admin.html'), resolve(output, 'index.html'));
await writeFile(resolve(output, '.nojekyll'), '');
console.log(`Built GitHub Pages site in ${output}`);
