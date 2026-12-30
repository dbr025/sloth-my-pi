import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const bundle = await build({
  stdin: {
    contents: "export * from './src/rpc';export * from './src/transcript';export * from './src/studio';",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  bundle: true,
  format: 'esm',
  write: false,
});
const { Frames, localUrl, provider, transcript, prompt } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);

test('Studio endpoint is loopback only', () => {
  assert.equal(localUrl('http://127.0.0.1:8888'), 'http://127.0.0.1:8888/v1');
  assert.equal(localUrl('http://localhost:8888/v1/'), 'http://localhost:8888/v1');
  assert.equal(localUrl('http://[::1]:8888/v1'), 'http://[::1]:8888/v1');
  for (const bad of [
    'http://localhost.example.com',
    'https://example.com',
    'http://localhost@remote.example',
    'file:///secret',
    'http://localhost?server=abc',
    'http://localhost/test',
    'http://user:pass@localhost',
  ])
    assert.throws(() => localUrl(bad));
});

test('model config pins llama.cpp and references a variable, with no secrets', () => {
  const cfg = provider('http://localhost:8888/v1', {
    id: 'unsloth/Qwen4-35B-A3B-GGUF',
    context: 32768,
    reasoning: true,
  });
  assert.deepEqual(Object.keys(cfg.providers), ['studio']);
  assert.equal(cfg.providers.studio.type, 'llama.cpp');
  assert.equal(cfg.providers.studio.apiKey, 'SLOTH_MY_PI_STUDIO_KEY');
  assert.equal(cfg.providers.studio.models[0].thinking.defaultLevel, 'low');
});

test('large OMP responses can split inside a UTF-8 character', () => {
  const bytes = Buffer.from('{"text":"π"}');
  const packet = (index, data) =>
    JSON.stringify({
      type: 'rpc_chunk',
      chunkId: 'chunk',
      index,
      count: 2,
      byteLength: bytes.length,
      data: data.toString('base64'),
    });
  const frames = new Frames();
  assert.equal(frames.decode(packet(0, bytes.subarray(0, 10))), undefined);
  assert.deepEqual(frames.decode(packet(1, bytes.subarray(10))), { text: 'π' });
  assert.throws(() => new Frames().decode(packet(1, bytes)));
  const interrupted = new Frames();
  interrupted.decode(packet(0, bytes.subarray(0, 10)));
  assert.throws(() => interrupted.decode('{}'));
});

test('prompts treat commands as prose and restore attachment labels without repeating content', () => {
  const text = '/model remote';
  const body = prompt(text, [{ label: 'test.ts', text: 'quoted code' }]);
  assert.ok(!body.startsWith('/'));
  assert.match(body, /quoted code/);
  assert.deepEqual(transcript([{ role: 'user', content: body }], false), [
    { id: '0', kind: 'user', text, label: 'test.ts' },
  ]);
});

test('tools remain paired with answers, even when results arrive out of order', () => {
  const rows = transcript(
    [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'detail' },
          { type: 'toolCall', name: 'read_file', id: 'a', arguments: { path: 'app.ts' } },
          { type: 'toolCall', name: 'ask_user', id: 'b', arguments: { question: 'Which?' } },
        ],
      },
      { role: 'toolResult', toolCallId: 'b', content: [{ type: 'text', text: 'Option B' }] },
      { role: 'toolResult', toolCallId: 'a', content: 'file text' },
      { role: 'assistant', content: 'answer' },
    ],
    false,
  );
  assert.deepEqual(
    rows.map((r) => r.text),
    ['detail', 'file text', 'Option B', 'answer'],
  );
  assert.equal(rows[1].label, 'Read app.ts');
  assert.equal(rows[2].label, 'Which?');
});
