export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function requireValue(condition, message, status = 400) {
  if (!condition) throw new InputError(message, status);
}

function text(value, name, maximum, optional = false) {
  requireValue(typeof value === 'string', `${name} must be text.`);
  const result = value.trim();
  requireValue((optional || result.length > 0) && result.length <= maximum,
    `${name} must be ${optional ? '0' : '1'}-${maximum} characters.`);
  return result;
}

function object(value) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value),
    'A JSON object is required.');
}

export function question(input) {
  object(input);
  const title = text(input.title, 'Title', 140);
  const body = text(input.body ?? '', 'Text', 10000, true);
  const type = input.type;
  requireValue(['info', 'yes-no', 'single', 'multiple'].includes(type), 'Unknown card type.');
  let options = [];
  if (type === 'yes-no') {
    options = [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }];
  } else if (type !== 'info') {
    requireValue(Array.isArray(input.options) && input.options.length >= 2 &&
      input.options.length <= 12, 'Provide 2-12 options.');
    options = input.options.map((label, index) => ({
      id: `option-${index + 1}`,
      label: text(label, 'Option', 140),
    }));
    requireValue(new Set(options.map(({ label }) => label.toLowerCase())).size === options.length,
      'Options must have different labels.');
  }
  return { title, body, type, options };
}

export function validateState(state) {
  requireValue(state?.schemaVersion === 1 && Array.isArray(state.cards) &&
    Array.isArray(state.responses) && Number.isSafeInteger(state.revision),
  'Unsupported or invalid data file. Restore a backup before starting.');
  for (const card of state.cards) {
    requireValue(typeof card.id === 'string' && Array.isArray(card.versions) &&
      Array.isArray(card.options) && Number.isSafeInteger(card.revision), 'Invalid card data.');
    for (const version of card.versions) {
      requireValue(typeof version.title === 'string' && typeof version.body === 'string' &&
        Array.isArray(version.options), 'Invalid card revision data.');
    }
  }
  for (const event of state.responses) {
    requireValue(typeof event.id === 'string' && Array.isArray(event.selectedOptionIds) &&
      Array.isArray(event.question?.options), 'Invalid answer history.');
  }
  return state;
}

const identifier = /^[a-zA-Z0-9_-]{1,100}$/;

export function applyMutation(next, path, method, input, metadata) {
  object(input);
  const { id, now } = metadata;
  const prior = next.recentOperations?.find((operation) => operation.id === id);
  if (prior) {
    return {
      value: structuredClone(next.cards.find((card) => card.id === prior.cardId)),
      unchanged: true,
    };
  }
  let value;
  if (path === 'cards' && method === 'POST') {
    const content = question(input);
    const version = { ...content, revision: 1, publishedAt: now };
    value = {
      id, ...content, revision: 1,
      createdAt: now, updatedAt: now, archived: false, versions: [version],
    };
    next.cards.unshift(value);
  } else if (path.startsWith('cards/') && method === 'PATCH') {
    const card = next.cards.find((entry) => entry.id === path.slice('cards/'.length));
    requireValue(card, 'Card not found.', 404);
    requireValue(input.expectedRevision === card.revision,
      'This card changed elsewhere. Reload it before publishing.', 409);
    requireValue(typeof input.archived === 'boolean' || input.archived === undefined,
      'Archived must be true or false.');
    if (input.archived !== undefined) {
      card.archived = input.archived;
    } else {
      Object.assign(card, question(input));
      card.revision += 1;
      card.versions.push({
        title: card.title, body: card.body, type: card.type,
        options: structuredClone(card.options),
        revision: card.revision, publishedAt: now,
      });
    }
    card.updatedAt = now;
    value = card;
  } else if (path === 'responses' && method === 'POST') {
    requireValue(typeof input.id === 'string' && identifier.test(input.id), 'Invalid event ID.');
    requireValue(typeof input.deviceId === 'string' && identifier.test(input.deviceId),
      'Invalid device ID.');
    requireValue(typeof input.cardId === 'string', 'Invalid card ID.');
    requireValue(Number.isSafeInteger(input.cardRevision), 'Invalid card revision.');
    requireValue(input.previousEventId === null ||
      (typeof input.previousEventId === 'string' && identifier.test(input.previousEventId)),
    'Invalid previous event ID.');
    requireValue(Array.isArray(input.selectedOptionIds) && input.selectedOptionIds.length <= 12 &&
      input.selectedOptionIds.every((option) => typeof option === 'string'), 'Invalid answer.');
    requireValue(typeof input.clientCreatedAt === 'string' &&
      Number.isFinite(Date.parse(input.clientCreatedAt)), 'Invalid response timestamp.');
    const duplicate = next.responses.find((event) => event.id === input.id);
    if (duplicate) {
      requireValue(duplicate.deviceId === input.deviceId &&
        duplicate.cardId === input.cardId && duplicate.cardRevision === input.cardRevision &&
        duplicate.previousEventId === input.previousEventId &&
        duplicate.clientCreatedAt === input.clientCreatedAt &&
        JSON.stringify(duplicate.selectedOptionIds) === JSON.stringify(input.selectedOptionIds),
      'This event ID was already used for a different answer.', 409);
      return { value: duplicate, unchanged: true };
    }
    const card = next.cards.find((entry) => entry.id === input.cardId);
    const version = card?.versions.find((entry) => entry.revision === input.cardRevision);
    requireValue(version, 'Question revision not found.', 404);
    requireValue(version.type !== 'info', 'Information cards do not accept answers.');
    const selected = input.selectedOptionIds;
    requireValue(selected.length > 0 && new Set(selected).size === selected.length &&
      selected.every((optionId) => version.options.some((option) => option.id === optionId)),
    'Select valid options.');
    requireValue(version.type === 'multiple' || selected.length === 1,
      'Select exactly one option.');
    const previous = next.responses.findLast((event) =>
      event.deviceId === input.deviceId && event.cardId === input.cardId &&
      event.cardRevision === input.cardRevision);
    requireValue((previous?.id ?? null) === input.previousEventId,
      'This answer changed in another tab. Your draft is kept; review the latest answer before retrying.',
      409);
    value = {
      id: input.id, deviceId: input.deviceId, cardId: input.cardId,
      cardRevision: input.cardRevision, selectedOptionIds: [...selected],
      previousEventId: input.previousEventId,
      clientCreatedAt: input.clientCreatedAt, receivedAt: now,
      sequence: next.responses.length + 1, kind: previous ? 'edited' : 'submitted',
      question: structuredClone(version),
    };
    next.responses.push(value);
  } else {
    throw new InputError('Unknown storage operation.', 404);
  }
  if (path !== 'responses') {
    next.recentOperations = [...(next.recentOperations ?? []), { id, cardId: value.id }].slice(-100);
  }
  next.revision += 1;
  return { value };
}
