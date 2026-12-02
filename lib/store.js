import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { applyMutation, question, validateState } from '../public/model.js';

export { InputError } from '../public/model.js';

export async function createStore(file) {
  let state;
  try {
    state = validateState(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { schemaVersion: 1, revision: 0, cards: [], responses: [] };
  }
  let pending = Promise.resolve();

  function mutate(path, method, input) {
    const metadata = { id: randomUUID(), now: new Date().toISOString() };
    const operation = pending.then(async () => {
      const next = structuredClone(state);
      const result = applyMutation(next, path, method, input, metadata);
      if (result.unchanged) return structuredClone(result.value);
      await mkdir(dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
      state = next;
      return structuredClone(result.value);
    });
    pending = operation.catch(() => {});
    return operation;
  }

  return {
    snapshot() {
      return structuredClone(state);
    },
    createCard(input) {
      question(input);
      return mutate('cards', 'POST', input);
    },
    updateCard(id, input) {
      return mutate(`cards/${id}`, 'PATCH', input);
    },
    respond(input) {
      return mutate('responses', 'POST', input);
    },
  };
}
