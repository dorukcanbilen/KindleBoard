import { githubConfig } from './config.js';
import { createGitHubStorage } from './github.js';

const github = githubConfig ? createGitHubStorage(githubConfig) : null;
export const storageSuffix = githubConfig ? `.${githubConfig.owner}/${githubConfig.repo}` : '';

export const POLL_INTERVAL = 5000;
export const types = {
  info: 'Information', 'yes-no': 'Yes / No', single: 'Single choice', multiple: 'Multiple choice',
};

export function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2).toLowerCase(), value);
    else if (name === 'className') node.className = value;
    else node.setAttribute(name, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined) node.append(child);
  }
  return node;
}

export function formatTime(value) {
  return new Date(value).toLocaleString();
}

export function timeNode(value) {
  return element('time', { datetime: value, title: value }, formatTime(value));
}

export async function api(path, method = 'GET', body) {
  if (github) return github.api(path, method, body);
  const response = await fetch(`/api/${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? 'Request failed.');
    error.status = response.status;
    throw error;
  }
  return result;
}

export function readLocal(key, fallback) {
  const value = localStorage.getItem(key);
  return value === null ? fallback : JSON.parse(value);
}

export function saveLocal(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function latestResponses(responses) {
  const latest = new Map();
  for (const event of responses) {
    latest.set(`${event.deviceId}:${event.cardId}:${event.cardRevision}`, event);
  }
  return [...latest.values()];
}

export function answerText(event) {
  return event.selectedOptionIds.map((id) =>
    event.question.options.find((option) => option.id === id)?.label ?? id).join(', ');
}

export function status(message, error = false) {
  const node = document.querySelector('#connection');
  node.textContent = github && !github.connected ?
    `Read only / ${error ? message : 'connect a token for 5-second live sync'}` : message;
  node.classList.toggle('error', error);
}

function setupGitHubConnection() {
  if (!github) return;
  const form = element('form', { className: 'github-form', autocomplete: 'off' });
  const input = element('input', {
    id: 'github-token', type: 'password', autocomplete: 'off',
    placeholder: 'Fine-grained GitHub token', spellcheck: 'false',
    'aria-label': 'GitHub token', 'data-1p-ignore': 'true',
  });
  const connection = element('p', { className: 'muted', role: 'status' },
    'Not connected. Public snapshots refresh every 3 minutes; live sync and writes require a token.');
  const disconnect = element('button', { type: 'button', onclick: () => {
    github.setToken('');
    connection.textContent = 'Disconnected. Reloading this page also forgets the token.';
    window.dispatchEvent(new Event('connectionchange'));
  } }, 'Disconnect');
  form.append(
    element('label', { for: 'github-token' }, 'Connect GitHub for live sync'),
    input,
    element('div', { className: 'actions' },
      element('button', { type: 'submit' }, 'Connect token'), disconnect),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!input.value.trim()) {
      connection.textContent = 'Enter a token with Contents read/write permission for this repository.';
      return;
    }
    github.setToken(input.value);
    input.value = '';
    connection.textContent = 'Token set for this page only. The next sync will verify access.';
    window.dispatchEvent(new Event('connectionchange'));
  });
  const panel = element('details', { className: 'github-connection' },
    element('summary', {}, 'GitHub connection / token'),
    element('p', { className: 'muted' },
      `Repository: ${githubConfig.owner}/${githubConfig.repo}. Content and answers are PUBLIC. ` +
      'Use a fine-grained token limited to this repository with Contents read/write access. ' +
      'The token stays in memory in this tab, is sent only to api.github.com, and is forgotten on reload.'),
    element('a', {
      href: `https://github.com/settings/personal-access-tokens/new?name=KindleBoard&target_name=${encodeURIComponent(githubConfig.owner)}`,
      target: '_blank', rel: 'noopener noreferrer',
    }, 'Create a fine-grained token on GitHub'),
    element('p', {}, element('a', {
      href: './kindleboard-koplugin-v0.1.0.zip', download: '',
    }, 'Download the KOReader plugin (first device-test build)')),
    form, connection,
  );
  panel.open = true;
  const anchor = document.querySelector('.status-bar') ?? document.querySelector('.client-status');
  anchor.after(panel);
  for (const note of document.querySelectorAll('[data-storage-note]')) {
    note.textContent = 'Questions and answers are stored publicly in GitHub. Connect a token on each page to publish or submit. No paid backend.';
  }
  for (const badge of document.querySelectorAll('[data-environment]')) {
    badge.textContent = 'KINDLEBOARD / GITHUB EDITION';
  }
}

setupGitHubConnection();

export function historyList(events) {
  return element('ol', { className: 'history' }, [...events].reverse().map((event) =>
    element('li', {},
      element('strong', {}, answerText(event)),
      element('div', { className: 'muted' }, `${event.kind === 'edited' ? 'Edited' : 'Submitted'} `,
        timeNode(event.clientCreatedAt)),
      event.receivedAt ? element('div', { className: 'muted' },
        github ? 'Recorded (client clock) ' : 'Received ', timeNode(event.receivedAt)) :
        element('span', { className: 'badge' }, 'Pending sync'),
    )));
}
