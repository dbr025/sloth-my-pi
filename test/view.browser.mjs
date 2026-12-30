import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

let browser, html;
before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
  html = (await readFile('media/view.html', 'utf8'))
    .replaceAll('{{media}}', '/media')
    .replaceAll('{{dist}}', '/dist')
    .replaceAll('{{nonce}}', 'test')
    .replaceAll('{{source}}', "'self'");
});
after(async () => {
  await browser?.close();
});
async function panel(t, width = 300) {
  const page = await browser.newPage({ viewport: { width, height: 640 } });
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ body: html, contentType: 'text/html' });
    if (['/media/view.css', '/media/questions.css', '/dist/view.js'].includes(path))
      return route.fulfill({ path: '.' + path });
    return route.abort();
  });
  await page.addInitScript(() => {
    window.msgs = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (m) => window.msgs.push(m),
      getState: () => null,
      setState: () => {},
    });
  });
  await page.goto('http://localhost/');
  const render = async (data) =>
    page.evaluate((payload) => window.dispatchEvent(new MessageEvent('message', { data: payload })), {
      type: 'state',
      status: '',
      model: { id: 'unsloth/Qwen4-35B-A3B-GGUF', context: 32768, reasoning: true },
      modelName: 'Qwen4-35B-A3B',
      effort: 'low',
      connection: '',
      workspace: 'extremely-long-project-folder-name',
      items: [],
      rows: [],
      ...data,
    });
  const messages = () => page.evaluate(() => window.msgs);
  return { page, render, messages };
}

test('Enter sends once and Shift+Enter adds a newline. Stop never submits another prompt', async (t) => {
  const { page, render, messages } = await panel(t);
  await render({});
  const input = page.getByRole('textbox');
  await input.fill('One');
  await input.press('Shift+Enter');
  await input.press('T');
  await input.press('Enter');
  assert.equal((await messages()).at(-1).text, 'One\nT');
  await render({ status: 'Waiting for model…' });
  await input.press('Enter');
  await input.press('Escape');
  assert.equal((await messages()).filter((m) => m.type === 'send').length, 1);
  assert.equal((await messages()).at(-1).type, 'stop');
});

test('a streaming update preserves expanded tools, the current answer and the draft', async (t) => {
  const { page, render, messages } = await panel(t);
  const state = {
    status: 'Working…',
    question: {
      id: 'abc',
      questions: [{ id: 'abc', question: 'Choose a file', options: [{ label: 'app.js' }] }],
    },
    rows: [{ id: 'a', kind: 'tool', text: 'Contents', label: 'Read file' }],
  };
  await render(state);
  await page.locator('summary').click();
  await page.getByLabel('Your own answer').fill('main.ts');
  await page.getByLabel('Message Sloth My Pi').fill('next prompt');
  await render({ ...state, rows: [...state.rows, { id: 'b', kind: 'assistant', text: 'Reply' }] });
  assert.equal(await page.locator('details[open]').count(), 1);
  assert.equal(await page.getByLabel('Message Sloth My Pi').inputValue(), 'next prompt');
  await page.getByRole('button', { name: 'Submit' }).click();
  assert.deepEqual((await messages()).at(-1), { type: 'answer', id: 'abc', value: 'main.ts' });
});

test('model Markdown stays inert and the composer fits a narrow sidebar', async (t) => {
  const { page, render, messages } = await panel(t, 230);
  await render({
    items: ['folder/'.repeat(30)],
    rows: [
      {
        id: 'a',
        kind: 'assistant',
        text: '**Example** <img src="test" onerror="alert(1)"> [run](command:danger)\n\n~~~js\nconst test = true\n~~~',
      },
    ],
  });
  assert.equal(await page.locator('.assistant img,.assistant a,.assistant script').count(), 0);
  assert.equal(await page.locator('.assistant strong').textContent(), 'Example');
  await page.getByRole('button', { name: 'Copy code' }).click();
  assert.equal((await messages()).at(-1).text.trim(), 'const test = true');
  assert.ok(await page.locator('footer').evaluate((el) => el.scrollWidth <= el.clientWidth));
});

test('a disconnected Studio exposes secure setup and keeps the draft', async (t) => {
  const { page, render, messages } = await panel(t);
  await render({ model: null, connection: 'Add a valid Studio API key.' });
  await page.getByLabel('Message Sloth My Pi').fill('keep this');
  assert.equal(await page.getByRole('button', { name: 'Send' }).isDisabled(), true);
  await page.getByRole('button', { name: 'Set API key' }).click();
  assert.deepEqual((await messages()).at(-1), { type: 'action', name: 'key' });
  await render({});
  assert.equal(await page.getByLabel('Message Sloth My Pi').inputValue(), 'keep this');
});

test('streaming updates replace only the changed tail of a conversation', async (t) => {
  const { page, render } = await panel(t);
  await render({
    id: 't',
    rows: [
      { id: '1', kind: 'user', text: 'Hello' },
      { id: '2', kind: 'assistant', text: 'A' },
    ],
  });
  await render({ id: 't', start: 1, rows: [{ id: '2', kind: 'assistant', text: 'ABC' }] });
  await render({ id: 't', start: 2, rows: [] });
  assert.equal(await page.locator('.user').textContent(), 'Hello');
  assert.equal(await page.locator('.assistant p').textContent(), 'ABC');
  assert.equal(await page.locator('#welcome').isVisible(), false);
});
