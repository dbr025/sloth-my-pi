import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';

const bundle = await mkdtemp(path.join(os.tmpdir(), 'sloth-my-pi-project-test-'));
await build({
  entryPoints: ['src/project.ts'],
  outfile: path.join(bundle, 'project.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
});
const { Project, tools } = await import(pathToFileURL(path.join(bundle, 'project.mjs')).href);

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'sloth-my-pi-fixture-'));
  const root = path.join(base, 'project');
  await mkdir(root);
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, root, project: new Project(root) };
}

test('project tools expose only read, list and literal search', () => {
  assert.deepEqual(
    tools.map((t) => t.name),
    ['read_file', 'list_files', 'search_files'],
  );
});

test('reads lines and includes current unsaved editor content', async (t) => {
  const { root } = await fixture(t);
  await writeFile(path.join(root, 'code.py'), 'saved\n');
  const project = new Project(root, (file) =>
    file.endsWith('code.py') ? 'unsaved\nanswer = 42\n' : undefined,
  );
  assert.match(
    await project.call('read_file', { path: 'code.py', startLine: 2, endLine: 2 }),
    /2: answer = 42/,
  );
  assert.doesNotMatch(
    await project.call('read_file', { path: 'code.py', startLine: 2, endLine: 2 }),
    /unsaved/,
  );
  assert.match(await project.attachment('code.py'), /unsaved/);
});

test('rejects traversals and external symlinks, including blocked aliases', async (t) => {
  const { base, root, project } = await fixture(t);
  await writeFile(path.join(base, 'outside.txt'), 'private');
  await writeFile(path.join(root, '.env'), 'KEY=hidden');
  await symlink(path.join(base, 'outside.txt'), path.join(root, 'linked.txt'));
  await symlink(path.join(root, '.env'), path.join(root, 'config.txt'));
  await symlink(base, path.join(root, 'external-folder'));
  for (const file of [
    '../outside.txt',
    path.join(base, 'outside.txt'),
    'linked.txt',
    'config.txt',
    'external-folder/outside.txt',
    '.env',
  ]) {
    await assert.rejects(project.call('read_file', { path: file }), /inside|outside|sensitive/);
  }
  const listing = await project.call('list_files', {});
  assert.doesNotMatch(listing, /linked|external|env|config/);
});

test('list and search exclude sensitive and generated files', async (t) => {
  const { root, project } = await fixture(t);
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, 'node_modules'));
  await mkdir(path.join(root, '.git'));
  await writeFile(path.join(root, 'src', 'app.ts'), 'Hello needle\nregex (a+)+$\n');
  for (const file of ['.env.local', 'server.key', 'credentials.json', 'node_modules/pkg.js', '.git/config']) {
    await writeFile(path.join(root, file), 'needle secret');
  }
  const files = await project.call('list_files', {});
  assert.equal(files, 'src/app.ts');
  assert.match(await project.call('search_files', { query: 'NEEDLE' }), /src\/app.ts:1: Hello needle/);
  assert.equal(
    await project.call('search_files', { query: 'NEEDLE', caseSensitive: true }),
    '(No matches found.)',
  );
  assert.match(await project.call('search_files', { query: '(a+)+$' }), /regex \(a\+\)\+\$/);
  assert.doesNotMatch(await project.call('search_files', { query: 'needle' }), /secret/);
});

test('rejects nontext, oversized and special files', async (t) => {
  const { root, project } = await fixture(t);
  await writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2]));
  await writeFile(path.join(root, 'invalid.txt'), Buffer.from([0xff, 0xfe]));
  await writeFile(path.join(root, 'large.txt'), 'a'.repeat(512 * 1024 + 1));
  await assert.rejects(project.attachment('binary.bin'), /Binary/);
  await assert.rejects(project.attachment('invalid.txt'), /UTF-8/);
  await assert.rejects(project.attachment('large.txt'), /512 KiB/);
  await assert.rejects(project.call('read_file', { path: '.' }), /regular/);
});

test('limits response sizes and continues file pages', async (t) => {
  const { root, project } = await fixture(t);
  await writeFile(
    path.join(root, 'long.txt'),
    Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'),
  );
  const text = await project.call('read_file', { path: 'long.txt' });
  assert.match(text, /200: line 200/);
  assert.doesNotMatch(text, /201: line 201/);
  assert.match(text, /startLine 201/);
  assert.match(await project.call('read_file', { path: 'long.txt', startLine: 201 }), /201: line 201/);
  await writeFile(path.join(root, 'huge-line.txt'), 'x'.repeat(40_000));
  assert.ok((await project.attachment('huge-line.txt')).length < 12_100);
  await assert.rejects(project.call('read_file', { path: 'long.txt', startLine: -1 }), /positive/);
});

test('limits search matches and honours cancellation', async (t) => {
  const { root, project } = await fixture(t);
  await writeFile(path.join(root, 'many.txt'), 'match\n'.repeat(100));
  const result = await project.call('search_files', { query: 'match' });
  assert.equal(result.split('\n').filter((l) => l.startsWith('many.txt:')).length, 40);
  assert.match(result, /Matches limited/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(project.call('search_files', { query: 'match' }, controller.signal), /abort/i);
  await assert.rejects(project.call('search_files', { query: '' }), /1 to 200/);
});

test('removes bundled test module', async () => {
  await rm(bundle, { recursive: true, force: true });
});
