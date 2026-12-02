import {
  api, element as el, status, POLL_INTERVAL, readLocal, saveLocal,
  types, answerText, historyList, storageSuffix,
} from './shared.js';

const key = `kindleboard.client.v1${storageSuffix}`;
const message = document.querySelector('#client-message');
const feed = document.querySelector('#feed');
let local;
let syncing = false;
let remote;
let storageFailed = false;
let conflict = false;

try {
  local = readLocal(key, null) ?? {
    deviceId: `browser-${crypto.randomUUID().slice(0, 8)}`,
    drafts: {}, outbox: [], filter: 'inbox', cache: { revision: -1, cards: [], responses: [] },
  };
  saveLocal(key, local);
  remote = local.cache;
} catch {
  storageFailed = true;
  message.textContent = 'Browser storage is unavailable or damaged. Enable local storage before answering; nothing will be submitted.';
}

function updateLocal(change) {
  try {
    const next = readLocal(key, local);
    change(next);
    saveLocal(key, next);
    local = next;
    return true;
  } catch {
    storageFailed = true;
    message.textContent = 'Cannot save locally. Free browser storage before answering. Existing saved answers are not discarded.';
    return false;
  }
}

function revisionKey(card) {
  return `${card.id}:${card.revision}`;
}

function events() {
  const pendingIds = new Set(remote.responses.map((event) => event.id));
  return [
    ...remote.responses.filter((event) => event.deviceId === local.deviceId),
    ...local.outbox.filter((event) => !pendingIds.has(event.id)),
  ];
}

function latestFor(card) {
  return events().findLast((event) => event.cardId === card.id && event.cardRevision === card.revision);
}

function hasActiveDraft() {
  return Object.values(local.drafts).some((draft) => draft.editing || draft.selected.length > 0);
}

function setFilter(filter) {
  if (!updateLocal((next) => { next.filter = filter; })) return;
  render();
}

function cardNode(card, historical = false) {
  const current = latestFor(card);
  const draft = local.drafts[revisionKey(card)];
  const editing = !current || draft?.editing;
  const cardEvents = events().filter((event) => event.cardId === card.id &&
    event.cardRevision === card.revision);
  const article = el('article', { className: 'card', 'data-card-id': card.id },
    el('div', { className: 'card-meta' },
      el('span', { className: 'badge' }, types[card.type]),
      `Revision ${card.revision}`, historical ? 'Earlier / archived revision' : null,
      current && !current.receivedAt ? el('span', { className: 'badge' }, 'Pending sync') : null),
    el('h3', {}, card.title),
    card.body ? el('p', { className: 'body-text' }, card.body) : null,
  );
  if (card.type === 'info') return article;
  if (current && !editing) {
    article.append(el('p', {}, 'Your answer: ', el('strong', {}, answerText(current))));
    article.append(el('button', { type: 'button', onclick: () => {
      if (updateLocal((next) => {
        next.drafts[revisionKey(card)] = { selected: [...current.selectedOptionIds], editing: true };
      })) render();
    } }, 'Edit answer'));
  } else {
    const form = el('form');
    const fieldset = el('fieldset', { className: 'answer-options' },
      el('legend', {}, card.type === 'multiple' ? 'Select one or more options' : 'Select one option'));
    for (const option of card.options) {
      const input = el('input', {
        type: card.type === 'multiple' ? 'checkbox' : 'radio',
        name: `answer-${card.id}-${card.revision}`, value: option.id,
      });
      input.checked = (draft?.selected ?? []).includes(option.id);
      input.disabled = storageFailed;
      input.addEventListener('change', () => {
        const selected = [...form.querySelectorAll('input:checked')].map((node) => node.value);
        updateLocal((next) => {
          next.drafts[revisionKey(card)] = { selected, editing: Boolean(current) };
        });
      });
      fieldset.append(el('label', { className: 'answer-option' }, input, option.label));
    }
    const submit = el('button', { type: 'submit', className: 'primary' },
      current ? 'Save changes' : 'Submit answer');
    submit.disabled = storageFailed || conflict;
    const actions = el('div', { className: 'actions' }, submit);
    if (current) actions.append(el('button', { type: 'button', onclick: () => {
      if (updateLocal((next) => { delete next.drafts[revisionKey(card)]; })) render();
    } }, 'Cancel edit'));
    form.append(fieldset, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const selectedOptionIds = [...form.querySelectorAll('input:checked')].map((input) => input.value);
      if (!selectedOptionIds.length) {
        message.textContent = 'Select at least one option before submitting.';
        return;
      }
      if (storageFailed || conflict) return;
      const previous = latestFor(card);
      const response = {
        id: crypto.randomUUID(), deviceId: local.deviceId,
        cardId: card.id, cardRevision: card.revision, selectedOptionIds,
        previousEventId: previous?.id ?? null,
        clientCreatedAt: new Date().toISOString(),
        kind: previous ? 'edited' : 'submitted',
        question: { title: card.title, body: card.body, type: card.type, options: card.options },
      };
      if (!updateLocal((next) => {
        next.outbox.push(response);
        delete next.drafts[revisionKey(card)];
      })) return;
      message.textContent = 'Saved on this browser. Queued for sync.';
      render();
      sync();
    });
    article.append(form);
  }
  if (cardEvents.length) {
    article.append(el('details', {},
      el('summary', {}, `Answer history (${cardEvents.length})`), historyList(cardEvents)));
  }
  return article;
}

function render() {
  if (!local || !remote) return;
  const inbox = [];
  for (const card of remote.cards) {
    if (!card.archived && !latestFor(card)) inbox.push({ card, historical: false });
    for (const version of card.versions) {
      const versionCard = { ...version, id: card.id };
      const draft = local.drafts[revisionKey(versionCard)];
      if ((card.archived || version.revision !== card.revision) && draft &&
          !latestFor(versionCard)) {
        inbox.push({ card: versionCard, historical: true });
      }
    }
  }
  const answered = [];
  for (const card of remote.cards) {
    for (const version of [...card.versions].reverse()) {
      const versionCard = { ...version, id: card.id };
      if (latestFor(versionCard)) answered.push({
        card: versionCard, historical: card.archived || card.revision !== version.revision,
      });
    }
  }
  document.querySelector('#inbox-count').textContent = inbox.length;
  document.querySelector('#answered-count').textContent = answered.length;
  document.querySelector('#inbox-tab').setAttribute('aria-pressed', local.filter === 'inbox');
  document.querySelector('#answered-tab').setAttribute('aria-pressed', local.filter === 'answered');
  const nodes = local.filter === 'inbox' ? inbox.map(({ card, historical }) => cardNode(card, historical)) :
    answered.map(({ card, historical }) => cardNode(card, historical));
  feed.replaceChildren(...nodes);
  if (!nodes.length) feed.append(el('p', { className: 'empty' },
    local.filter === 'inbox' ? 'All caught up. New questions will appear here automatically.' :
      'No answered questions yet. Your submissions and edits will appear here.'));
  document.querySelector('#new-cards').hidden = true;
  document.querySelector('#device-id').textContent = local.deviceId;
}

function showConflict() {
  const container = document.querySelector('#conflict-resolution');
  const pending = local.outbox[0];
  container.hidden = !pending;
  if (!pending) return;
  const latest = remote.responses.findLast((event) => event.deviceId === local.deviceId &&
    event.cardId === pending.cardId && event.cardRevision === pending.cardRevision);
  container.replaceChildren(
    el('p', {}, `Saved answer: ${latest ? answerText(latest) : 'None'}. Queued answer: ${answerText(pending)}.`),
    el('button', { type: 'button', onclick: () => {
      if (!window.confirm('Save the queued answer as a new edit after the currently saved answer? Both remain in history.')) return;
      if (!updateLocal((next) => {
        const first = next.outbox.find((event) => event.id === pending.id);
        if (!first) return;
        const oldId = first.id;
        first.id = crypto.randomUUID();
        first.previousEventId = latest?.id ?? null;
        first.kind = latest ? 'edited' : 'submitted';
        for (const event of next.outbox) {
          if (event.previousEventId === oldId) event.previousEventId = first.id;
        }
      })) return;
      conflict = false;
      container.hidden = true;
      message.textContent = 'Saved on this browser. Queued for sync.';
      render();
      sync();
    } }, 'Save queued answer as a new edit'),
  );
}

async function sync() {
  if (syncing || !local || storageFailed) return;
  syncing = true;
  let writeError = null;
  let sent = false;
  try {
    local = readLocal(key, local);
    for (const event of [...local.outbox]) {
      try {
        const saved = await api('responses', 'POST', event);
        if (!updateLocal((next) => {
          next.outbox = next.outbox.filter((entry) => entry.id !== event.id);
          if (!next.cache.responses.some((entry) => entry.id === saved.id)) {
            next.cache.responses.push(saved);
          }
        })) break;
        remote = local.cache;
        sent = true;
      } catch (error) {
        writeError = error;
        if (error.status === 409) conflict = true;
        break;
      }
    }
    const next = await api('state');
    const changed = next.revision !== remote.revision;
    remote = next;
    updateLocal((value) => { value.cache = next; });
    if (writeError) {
      message.textContent = writeError.status === 409 ?
        `${writeError.message} Review the saved and queued answers below.` :
        `Answers remain queued: ${writeError.message}`;
      if (conflict) showConflict();
    } else {
      conflict = false;
      document.querySelector('#conflict-resolution').hidden = true;
      if (local.outbox.length === 0 && message.textContent.startsWith('Saved on this browser.')) {
        message.textContent = 'All answers synced.';
      }
    }
    if (changed || sent) {
      if (hasActiveDraft()) {
        document.querySelector('#new-cards').hidden = false;
      } else {
        render();
      }
    }
    const pending = local.outbox.length;
    status(`${writeError ? 'Sync needs attention' : 'Connected'} / ${pending} pending / ${new Date().toLocaleTimeString()}`, Boolean(writeError));
  } catch (error) {
    status(`Sync unavailable / ${local.outbox.length} pending / ${error.message} Retrying every 5 seconds.`, true);
  } finally {
    syncing = false;
  }
}

document.querySelector('#inbox-tab').addEventListener('click', () => setFilter('inbox'));
document.querySelector('#answered-tab').addEventListener('click', () => setFilter('answered'));
document.querySelector('#refresh').addEventListener('click', sync);
document.querySelector('#new-cards').addEventListener('click', () => {
  render();
  feed.scrollIntoView();
});
window.addEventListener('online', sync);
window.addEventListener('connectionchange', sync);
window.addEventListener('storage', (event) => {
  if (event.key !== key || syncing) return;
  try {
    local = readLocal(key, local);
    remote = local.cache;
    if (!hasActiveDraft()) render();
    sync();
  } catch {
    message.textContent = 'Could not read changed browser storage. Reload to recover saved data.';
  }
});
render();
await sync();
setInterval(sync, POLL_INTERVAL);
