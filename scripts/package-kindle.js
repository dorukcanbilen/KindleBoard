import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import luaparse from 'luaparse';

export const pluginFiles = [
  '_meta.lua', 'main.lua', 'kb_model.lua', 'kb_storage.lua',
  'kb_transport.lua', 'kb_github.lua', 'INSTALL.txt',
];

const directory = resolve('kindle');
const output = resolve('dist/kindleboard-koplugin-v0.1.0.zip');
const temporary = resolve(`dist/kindleboard-koplugin-v0.1.0.${process.pid}.zip`);
for (const file of pluginFiles) {
  const content = await readFile(resolve(directory, 'kindleboard.koplugin', file), 'utf8');
  if (file.endsWith('.lua')) luaparse.parse(content, { luaVersion: '5.1' });
}
await mkdir(resolve('dist'), { recursive: true });
await rm(temporary, { force: true });
try {
  execFileSync('zip', ['-q', '-X', temporary, ...pluginFiles.map((file) => `kindleboard.koplugin/${file}`)], {
    cwd: directory,
  });
  await rename(temporary, output);
} finally {
  await rm(temporary, { force: true });
}
console.log(`Packaged Lua 5.1-compatible plugin: ${output}`);
