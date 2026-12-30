import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

let browser;
let script;
before(async () => {
  script = (
    await build({
      entryPoints: ['src/questions.ts'],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'Questions',
      platform: 'browser',
    })
  ).outputFiles[0].text;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
});
after(async () => {
  await browser?.close();
});
async function render(overrides = {}) {
  const request = {
    id: 'question-1',
    method: 'ask',
    title: 'Your input',
    questions: [
      {
        id: 'database',
        question: 'Which database?',
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
        recommended: 0,
      },
    ],
    ...overrides,
  };
  const page = await browser.newPage();
  await page.addScriptTag({ content: script });
  await page.evaluate((request) => {
    window.replies = [];
    document.body.append(Questions.renderQuestion(request, (reply) => window.replies.push(reply)));
  }, request);
  return page;
}
const replies = (page) => page.evaluate(() => window.replies);

test('no selection is prefilled and empty answers cannot be submitted', async () => {
  const page = await render();
  assert.equal(await page.locator('input:checked').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Submit' }).isDisabled(), true);
  await page.getByRole('textbox').fill('   ');
  assert.equal(await page.getByRole('button', { name: 'Submit' }).isDisabled(), true);
  await page
    .locator('form')
    .evaluate((form) => form.dispatchEvent(new Event('submit', { cancelable: true })));
  assert.deepEqual(await replies(page), []);
  await page.close();
});

test('one selected option produces a correctly identified wire answer once', async () => {
  const page = await render();
  await page.getByLabel('Postgres', { exact: true }).check();
  await page.getByRole('button', { name: 'Submit' }).click();
  assert.deepEqual(await replies(page), [
    {
      type: 'extension_ui_response',
      id: 'question-1',
      answers: [{ id: 'database', selectedOptions: ['Postgres'] }],
    },
  ]);
  assert.equal(await page.getByRole('button', { name: 'Submit' }).isDisabled(), true);
  await page
    .locator('form')
    .evaluate((form) => form.dispatchEvent(new Event('submit', { cancelable: true })));
  assert.equal((await replies(page)).length, 1);
  await page.close();
});

test('typing a custom answer clears selection and switching back clears text', async () => {
  const page = await render();
  await page.getByLabel('SQLite', { exact: true }).check();
  await page.getByRole('textbox').fill('DuckDB');
  assert.equal(await page.locator('input:checked').count(), 0);
  await page.getByLabel('Postgres', { exact: true }).check();
  assert.equal(await page.getByRole('textbox').inputValue(), '');
  await page.getByRole('textbox').fill(' DuckDB ');
  await page.getByRole('button', { name: 'Submit' }).click();
  assert.deepEqual(await replies(page), [
    {
      type: 'extension_ui_response',
      id: 'question-1',
      answers: [{ id: 'database', selectedOptions: [], customInput: 'DuckDB' }],
    },
  ]);
  await page.close();
});

test('freeform question works without options and dismissal sends cancellation', async () => {
  const page = await render({ questions: [{ id: 'idea', question: 'What should we build?' }] });
  await page.getByRole('textbox').fill('A quiet place');
  await page.getByRole('button', { name: 'Submit' }).click();
  assert.deepEqual(await replies(page), [
    {
      type: 'extension_ui_response',
      id: 'question-1',
      answers: [{ id: 'idea', selectedOptions: [], customInput: 'A quiet place' }],
    },
  ]);
  await page.close();
  const dismissed = await render();
  await dismissed.getByRole('button', { name: 'Dismiss' }).click();
  assert.deepEqual(await replies(dismissed), [
    { type: 'extension_ui_response', id: 'question-1', cancelled: true },
  ]);
  await dismissed.close();
});

test('all model text remains inert even when it looks like HTML', async () => {
  const page = await render({
    title: '<img src=x onerror=alert(1)>',
    questions: [
      {
        id: 'x',
        question: '<script>alert(1)</script>',
        options: [{ label: '<svg onload=alert(1)>', description: '<style>body{display:none}</style>' }],
      },
    ],
  });
  assert.equal(await page.locator('img,svg,style').count(), 0);
  assert.equal(await page.locator('h3').textContent(), '<img src=x onerror=alert(1)>');
  assert.equal(await page.locator('legend').textContent(), '<script>alert(1)</script>');
  await page.close();
});
