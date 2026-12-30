import type { Frame } from './rpc';
export type Row = {
  id: string;
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'error' | 'note';
  text: string;
  label?: string;
  pending?: boolean;
};
export type Attachment = { label: string; text: string };

const prefix = 'Request: ';
const separator = '\n\n--- Sloth My Pi context ---\n';

export function prompt(text: string, items: Attachment[]) {
  // Keep leading slash, @ and ! characters in prose, outside OMP's command position.
  const context = items.map((item) => 'File: ' + item.label + '\n' + item.text).join('\n\n');
  return (
    prefix +
    text +
    (items.length ? separator + JSON.stringify(items.map((i) => i.label)) + '\n' + context : '')
  );
}

function userMessage(text: string) {
  const [question, context] = text.split(separator);
  let label = '';
  if (context) {
    try {
      label = JSON.parse(context.split('\n')[0]).join(' · ');
    } catch {
      return { text };
    }
  }
  return { text: question.startsWith(prefix) ? question.slice(prefix.length) : question, label };
}

function toolLabel(name: string, args: Frame = {}) {
  switch (name) {
    case 'read_file':
      return 'Read ' + (args.path || 'file');
    case 'search_files':
      return 'Search for “' + (args.query || '') + '”';
    case 'list_files':
      return 'List ' + (args.path || 'project files');
    case 'ask_user':
      return args.question || 'Question';
    default:
      return name;
  }
}

export function transcript(messages: Frame[], busy: boolean): Row[] {
  const rows: Row[] = [];
  const calls = new Map<string, Row>();
  const questions = new Set<string>();
  for (const [i, m] of messages.entries()) {
    const parts: Frame[] = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }];
    const text = parts
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const id = String(i);
    if (m.role === 'user') rows.push({ id, kind: 'user', ...userMessage(text) });
    if (m.role === 'assistant') {
      for (const [j, block] of parts.entries()) {
        const key = id + '-' + j;
        if (block.type === 'text' && block.text) rows.push({ id: key, kind: 'assistant', text: block.text });
        if (block.type === 'thinking' && block.thinking)
          rows.push({ id: key, kind: 'thinking', text: block.thinking, label: 'Reasoning' });
        if (block.type === 'toolCall' && block.name) {
          const row: Row = {
            id: key,
            kind: 'tool',
            text: '',
            label: toolLabel(block.name, block.arguments || {}),
            pending: busy,
          };
          rows.push(row);
          calls.set(block.id, row);
          if (block.name === 'ask_user') questions.add(key);
        }
      }
      if (m.stopReason === 'error' && m.errorMessage)
        rows.push({ id: id + '-error', kind: 'error', text: m.errorMessage });
      if (m.stopReason === 'aborted') rows.push({ id: id + '-abort', kind: 'note', text: 'Stopped' });
    }
    if (m.role === 'toolResult') {
      const row = calls.get(m.toolCallId);
      if (row) {
        row.pending = false;
        row.text = text;
        if (m.isError) row.label = 'Failed · ' + row.label;
      }
    }
  }
  // The live form already shows the question. Keep its tool result in history.
  return rows.filter((row) => !(row.pending && row.label && questions.has(row.id)));
}
