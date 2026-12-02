import {
  api, element as el, types, status, POLL_INTERVAL, readLocal, saveLocal,
  latestResponses, answerText, historyList, timeNode, storageSuffix,
} from './shared.js';

const form = document.querySelector('#card-form');
const message = document.querySelector('#form-message');
const draftKey = `kindleboard.author.v1${storageSuffix}`;
let editing = null;
let state = { revision: -1, cards: [], responses: [] };
let refreshing = false;
let publishing = false;

function showOptions() {
  document.querySelector('#options-field').hidden = !['single', 'multiple'].includes(form.elements.type.value);
}

function draft() {
  return {
    title: form.elements.title.value, body: form.elements.body.value,
    type: form.elements.type.value, options: form.elements.options.value, editing,
  };
}

function saveDraft() {
  try {
    saveLocal(draftKey, draft());
  } catch {
    message.textContent = 'Browser storage is unavailable or full. Keep this page open to preserve your draft.';
  }
}

function setForm(value = {}) {
  editing = value.editing ?? null;
  form.elements.title.value = value.title ?? '';
  form.elements.body.value = value.body ?? '';
  form.elements.type.value = value.type ?? 'yes-no';
  form.elements.options.value = value.options ?? '';
  document.querySelector('#composer-title').textContent = editing ? 'Edit published card' : 'Create a card';
  document.querySelector('#publish').textContent = editing ? 'Publish new revision' : 'Publish card';
  document.querySelector('#cancel-edit').hidden = !editing;
  document.querySelector('#edit-note').textContent = editing ?
    'Publishing creates a new revision. Previous answers stay in history.' :
    'Published cards appear on connected client screens.';
  showOptions();
}

try {
  setForm(readLocal(draftKey, {}));
} catch {
  message.textContent = 'The saved draft could not be loaded. Browser storage may be unavailable.';
}

form.addEventListener('input', () => { showOptions(); saveDraft(); });
document.querySelector('#cancel-edit').addEventListener('click', () => {
  setForm();
  saveDraft();
  message.textContent = '';
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (publishing) return;
  publishing = true;
  const controls = [...form.elements];
  const payload = {
    title: form.elements.title.value,
    body: form.elements.body.value,
    type: form.elements.type.value,
    options: form.elements.options.value.split('\n').map((line) => line.trim()).filter(Boolean),
    ...(editing ? { expectedRevision: editing.revision } : {}),
  };
  controls.forEach((control) => { control.disabled = true; });
  try {
    await api(editing ? `cards/${editing.id}` : 'cards', editing ? 'PATCH' : 'POST', payload);
    setForm();
    saveDraft();
    message.textContent = 'Published. Client screens check for updates every 5 seconds.';
    await refresh();
  } catch (error) {
    message.textContent = `${error.message} Your draft is kept.`;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
    publishing = false;
  }
});

function renderCards() {
  const container = document.querySelector('#published-cards');
  document.querySelector('#card-count').textContent = state.cards.filter((card) => !card.archived).length;
  container.replaceChildren(...state.cards.map((card) => {
    const edit = el('button', { type: 'button', onclick: () => {
      if (publishing) return;
      if ((form.elements.title.value.trim() || form.elements.body.value.trim()) &&
          !window.confirm('Replace the current author draft with this card?')) return;
      setForm({
        ...card, options: card.options.map((option) => option.label).join('\n'),
        editing: { id: card.id, revision: card.revision },
      });
      saveDraft();
      message.textContent = '';
      form.elements.title.focus();
    } }, 'Edit');
    const archive = el('button', { type: 'button', onclick: async () => {
      archive.disabled = true;
      try {
        await api(`cards/${card.id}`, 'PATCH', {
          expectedRevision: card.revision, archived: !card.archived,
        });
        await refresh();
      } catch (error) {
        message.textContent = error.message;
      } finally {
        archive.disabled = false;
      }
    } }, card.archived ? 'Restore' : 'Archive');
    return el('article', { className: `card${card.archived ? ' archived' : ''}` },
      el('div', { className: 'card-meta' },
        el('span', { className: 'badge' }, types[card.type]),
        `Revision ${card.revision}`, card.archived ? 'Archived' : 'Published'),
      el('h3', {}, card.title),
      card.body ? el('p', { className: 'body-text' }, card.body) : null,
      card.options.length ? el('ul', { className: 'option-list' },
        card.options.map((option) => el('li', {}, option.label))) : null,
      el('div', { className: 'muted' }, 'Updated ', timeNode(card.updatedAt)),
      el('div', { className: 'actions' }, edit, archive),
    );
  }));
  if (!state.cards.length) container.append(el('p', { className: 'empty' }, 'No cards yet. Publish your first question.'));
}

function renderResponses() {
  const container = document.querySelector('#responses');
  const opened = new Set([...container.querySelectorAll('details[open]')].map((node) => node.dataset.key));
  const latest = latestResponses(state.responses).reverse();
  document.querySelector('#response-count').textContent =
    `${latest.length} answers / ${state.responses.length} events`;
  container.replaceChildren(...latest.map((event) => {
    const key = `${event.deviceId}:${event.cardId}:${event.cardRevision}`;
    const history = state.responses.filter((entry) => entry.deviceId === event.deviceId &&
      entry.cardId === event.cardId && entry.cardRevision === event.cardRevision);
    const details = el('details', { 'data-key': key },
      el('summary', {}, `History (${history.length} ${history.length === 1 ? 'event' : 'events'})`),
      historyList(history));
    details.open = opened.has(key);
    return el('article', { className: 'card' },
      el('div', { className: 'card-meta' }, `Revision ${event.cardRevision}`, event.deviceId),
      el('h3', {}, event.question.title),
      el('p', {}, el('strong', {}, answerText(event))),
      el('div', { className: 'muted' }, 'Last answer ', timeNode(event.clientCreatedAt)),
      details,
    );
  }));
  if (!latest.length) container.append(el('p', { className: 'empty' },
    'No answers yet. Open the client screen and respond to a question.'));
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const next = await api('state');
    if (next.revision !== state.revision) {
      state = next;
      renderCards();
      renderResponses();
    }
    status(`Connected / checked ${new Date().toLocaleTimeString()}`);
  } catch (error) {
    status(`Sync unavailable / ${error.message} Retrying every 5 seconds.`, true);
  } finally {
    refreshing = false;
  }
}

await refresh();
setInterval(refresh, POLL_INTERVAL);
window.addEventListener('online', refresh);
window.addEventListener('connectionchange', refresh);
