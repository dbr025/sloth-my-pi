import { marked } from 'marked';
import purify from 'dompurify';
import { renderQuestion } from './questions';
import type { Row } from './transcript';
import type { Frame } from './rpc';

declare function acquireVsCodeApi(): {
  postMessage(m: Frame): void;
  setState(m: Frame): void;
  getState(): Frame | undefined;
};
const api = acquireVsCodeApi();
const send = (type: string, body: Frame = {}) => api.postMessage({ type, ...body });
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const input = find<HTMLTextAreaElement>('#input');
const submit = find<HTMLButtonElement>('#send');
const thread = find('#thread');
const scroll = find('#scroll');
let busy = false,
  enabled = false,
  sending = false,
  pendingText = '',
  lastQuestion = '',
  lastSession = '';
const cache = new Map<string, string>();

function icon(name: string) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + name);
  svg.append(use);
  return svg;
}
function copyButton(text: string, label: string) {
  const button = document.createElement('button');
  button.setAttribute('aria-label', 'Copy ' + label);
  button.title = 'Copy ' + label;
  button.append(icon('copy'), 'Copy');
  button.onclick = () => {
    send('copy', { text });
    button.textContent = 'Copied';
    setTimeout(() => button.replaceChildren(icon('copy'), 'Copy'), 1400);
  };
  return button;
}
function draw(row: Row, node: HTMLElement) {
  node.className = 'row ' + row.kind;
  if (row.kind === 'assistant') {
    const html = marked.parse(row.text, { async: false, gfm: true });
    node.replaceChildren(
      purify.sanitize(html, {
        ALLOWED_TAGS: [
          'p',
          'ul',
          'ol',
          'li',
          'h1',
          'h2',
          'h3',
          'h4',
          'h5',
          'h6',
          'strong',
          'em',
          'b',
          'i',
          'del',
          'code',
          'pre',
          'table',
          'thead',
          'tbody',
          'th',
          'tr',
          'td',
          'blockquote',
          'br',
          'hr',
          'sub',
          'sup',
        ],
        ALLOWED_ATTR: [],
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false,
        RETURN_DOM_FRAGMENT: true,
      }) ?? document.createTextNode(row.text),
    );
    for (const pre of node.querySelectorAll('pre')) pre.append(copyButton(pre.textContent || '', 'code'));
    node.append(copyButton(row.text, 'response'));
  } else if (row.kind === 'tool' || row.kind === 'thinking') {
    let details = node.querySelector('details');
    if (!details) {
      details = document.createElement('details');
      details.append(document.createElement('summary'), document.createElement('div'));
      node.append(details);
    }
    details.firstElementChild!.textContent = (row.label || '') + (row.pending ? '…' : '');
    details.lastElementChild!.textContent = row.text || (row.pending ? 'Waiting for result…' : 'No result');
  } else {
    node.textContent = row.text;
    if (row.label) {
      const small = document.createElement('small');
      small.textContent = row.label;
      node.append(small);
    }
  }
}
function renderRows(rows: Row[], start = 0) {
  for (const [i, row] of rows.entries()) {
    let node = thread.children[start + i] as HTMLElement;
    const value = JSON.stringify(row);
    if (node && cache.get(row.id) === value && node.dataset.id === row.id) continue;
    if (!node) {
      node = document.createElement('div');
      thread.append(node);
    }
    if (node.dataset.id !== row.id) node.replaceChildren();
    node.dataset.id = row.id;
    cache.set(row.id, value);
    draw(row, node);
  }
  while (thread.children.length > start + rows.length) thread.lastElementChild!.remove();
}
function updateSend() {
  submit.disabled = !busy && (sending || !enabled || !input.value.trim());
}
function save() {
  api.setState({ draft: input.value });
  updateSend();
}
function sendPrompt() {
  if (busy) {
    send('stop');
    return;
  }
  if (submit.disabled) return;
  sending = true;
  pendingText = input.value;
  send('send', { text: pendingText });
  updateSend();
}
function render(s: Frame) {
  const change = s.id !== lastSession;
  const follow = change || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 56;
  if (change) {
    cache.clear();
    thread.replaceChildren();
    lastSession = s.id;
  }
  busy = !!s.status;
  enabled = !!s.model && !s.connection && !s.workspaceError;
  const showConnection = !!s.connection && !s.workspaceError;
  find('#welcome').hidden = !!s.rows.length || !!s.start || busy;
  find('#heading').textContent = s.workspaceError
    ? 'Open a project folder'
    : showConnection
      ? 'Connect to Unsloth'
      : 'Ask about your code';
  find('#suggestions').hidden = showConnection || !!s.workspaceError;
  find('#connect').hidden = !showConnection;
  find('#connection').textContent = s.connection;
  const keyNeeded = /API key/.test(s.connection);
  find('.setup').classList.toggle('key-needed', keyNeeded);
  find('#welcome').classList.toggle('offline', showConnection);
  find('.setup').hidden = s.connection === 'Checking Studio…';
  find('#alert').hidden = !s.error;
  find('#alert span').textContent = s.error;
  find('#root').textContent = s.workspace || '';
  find('#root').title = s.workspace || '';
  find('#model span').textContent = s.modelName;
  find('#model').classList.toggle('online', enabled);
  find('#model').title = s.model
    ? [s.model.id, s.model.quant, 'Choose a loaded model'].filter(Boolean).join(' · ')
    : 'Choose a loaded model';
  find('#effort').hidden = !s.model?.reasoning || !/qwen4/i.test(s.model.id);
  find('#effort span').textContent = s.effort;
  for (const el of document.querySelectorAll<HTMLButtonElement>('#model,#effort,.setup button'))
    el.disabled = busy || !!s.workspaceError;
  find<HTMLButtonElement>('#attach').disabled = !!s.workspaceError;
  const total = s.usage?.contextWindow || s.model?.context || 0;
  const tokens = s.usage?.tokens;
  const percent = total && tokens != null ? Math.min(100, Math.round((tokens * 100) / total)) : 0;
  find('#context').hidden = !total;
  find('#context span').textContent = tokens != null ? percent + '%' : Math.round(total / 1024) + 'K';
  find('#context').title =
    (tokens == null ? '' : tokens.toLocaleString() + ' / ') + total.toLocaleString() + ' context tokens';
  find('#meter').setAttribute('stroke-dasharray', percent + ' 100');
  find('#files').replaceChildren(
    ...s.items.map((label: string, index: number) => {
      const btn = document.createElement('button');
      btn.title = 'Remove ' + label;
      const name = document.createElement('span');
      name.textContent = label;
      btn.append(icon('code'), name, icon('close'));
      btn.onclick = () => send('remove', { index });
      return btn;
    }),
  );
  submit.title = busy ? 'Stop (Esc)' : 'Send (Enter)';
  submit.setAttribute('aria-label', busy ? 'Stop' : 'Send');
  submit.replaceChildren(icon(busy ? 'square' : 'up'));
  updateSend();
  renderRows(s.rows, s.start);
  find('#progress').hidden = !busy || !!s.question;
  find('#progress').textContent = s.status;
  const next = s.question?.id || '';
  const ask = next !== lastQuestion;
  if (ask) {
    lastQuestion = next;
    const panel = find('#questionPanel');
    panel.replaceChildren();
    if (s.question)
      panel.append(
        renderQuestion(s.question, (reply) => {
          const answer = (reply.answers as Frame[] | undefined)?.[0];
          send('answer', { id: reply.id, value: answer?.customInput || answer?.selectedOptions?.[0] });
        }),
      );
  }
  if (ask || follow) scroll.scrollTop = scroll.scrollHeight;
}

input.value = api.getState()?.draft || '';
input.addEventListener('input', save);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!busy) sendPrompt();
  }
});
document.addEventListener('keydown', (e) => {
  if (busy && e.key === 'Escape') send('stop');
});
submit.onclick = sendPrompt;
find('#dismiss').onclick = () => send('dismiss');
for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-action]'))
  btn.onclick = () => send('action', { name: btn.dataset.action });
for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-prompt]'))
  btn.onclick = () => {
    input.value = btn.dataset.prompt!;
    save();
    input.focus();
  };
window.addEventListener('message', (event) => {
  const m = event.data;
  if (m.type === 'state') render(m);
  if (m.type === 'focus') input.focus();
  if (m.type === 'accepted' || m.type === 'rejected') {
    if (m.type === 'accepted' && input.value === pendingText) input.value = '';
    sending = false;
    save();
    input.focus();
  }
});
send('ready');
input.focus();
