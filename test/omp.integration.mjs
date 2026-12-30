import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';

// Deliberately opt-in: npm test stays independent of a machine's OMP install.
// This runs the real harness against synthetic SSE and temporary project data.
test(
  'installed OMP uses only the local read-only tools, questions and saved history',
  { timeout: 45_000 },
  async (t) => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'sloth-my-pi-omp-integration-'));
    const sockets = new Set();
    const agents = [];
    let server;
    t.after(async () => {
      for (const agent of agents) agent.dispose();
      for (const socket of sockets) socket.destroy();
      if (server) await new Promise((resolve) => server.close(resolve));
      await delay(1400); // Agent.dispose gives the child a grace period before terminating it.
      await rm(temporary, { recursive: true, force: true });
    });
    const bundle = path.join(temporary, 'integration.mjs');
    await build({
      stdin: {
        contents:
          "export { Agent } from './src/rpc'; export { models } from './src/studio'; export { Project } from './src/project';",
        resolveDir: process.cwd(),
      },
      outfile: bundle,
      bundle: true,
      platform: 'node',
      format: 'esm',
    });
    const { Agent, models, Project } = await import(pathToFileURL(bundle).href);
    const root = path.join(temporary, 'project');
    const home = path.join(temporary, 'harness');
    await mkdir(root);
    await mkdir(home);
    await writeFile(path.join(root, 'example.py'), 'answer = 42\n');
    const modelId = 'unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS';
    const key = 'synthetic-sloth-my-pi-integration-key';
    const requests = [];
    const completions = [];
    const errors = [];
    let streamStarted;
    const streamReady = new Promise((resolve) => {
      streamStarted = resolve;
    });
    let cancelledConnection;
    const connectionCancelled = new Promise((resolve) => {
      cancelledConnection = resolve;
    });
    server = createServer(async (req, res) => {
      try {
        let text = '';
        for await (const chunk of req) text += chunk;
        requests.push({ url: req.url, method: req.method, host: req.headers.host });
        assert.equal(req.headers.authorization, 'Bearer ' + key);
        if (req.url === '/api/inference/loaded-models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: [
                {
                  id: modelId,
                  context_length: 32768,
                  primary: true,
                  loaded: true,
                  capabilities: { reasoning: true },
                },
              ],
            }),
          );
          return;
        }
        assert.equal(req.url, '/v1/chat/completions', 'unexpected discovery or auxiliary model request');
        assert.equal(req.method, 'POST');
        const data = JSON.parse(text);
        completions.push(data);
        assert.equal(data.model, modelId);
        assert.equal(data.stream, true);
        assert.deepEqual(data.tools.map((x) => x.function.name).sort(), [
          'ask_user',
          'list_files',
          'read_file',
          'search_files',
        ]);
        assert.ok(JSON.stringify(data).length < 20_000, 'test prompt unexpectedly grew');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.flushHeaders();
        const packet = (delta, finishReason = null) =>
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'chatcmpl-integration-' + completions.length,
                object: 'chat.completion.chunk',
                created: 0,
                model: modelId,
                choices: [{ index: 0, delta, finish_reason: finishReason }],
              }) +
              '\n\n',
          );
        packet({ role: 'assistant' });
        const tool = (id, name, args) => {
          packet({
            tool_calls: [
              { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
            ],
          });
          packet({}, 'tool_calls');
        };
        switch (completions.length) {
          case 1:
            assert.equal(data.messages.filter((m) => m.role === 'user').length, 1);
            assert.ok(
              JSON.stringify(data.messages).includes(root),
              'OMP must describe the open project, not a temporary directory',
            );
            tool('read-example', 'read_file', { path: 'example.py' });
            break;
          case 2: {
            const result = data.messages.find((m) => m.role === 'tool');
            assert.ok(result, 'read_file host result was absent');
            assert.match(JSON.stringify(result.content), /answer = 42/);
            tool('ask-choice', 'ask_user', {
              question: 'Which explanation would you like?',
              options: ['Short', 'Detailed'],
            });
            break;
          }
          case 3:
            assert.ok(
              data.messages
                .filter((m) => m.role === 'tool')
                .some((m) => JSON.stringify(m.content).includes('Short')),
            );
            packet({ content: 'example.py defines answer as 42.' });
            packet({}, 'stop');
            break;
          case 4:
            res.once('close', cancelledConnection);
            streamStarted();
            return; // Leave this turn pending until abort cancels the HTTP stream.
          default:
            throw new Error('Unexpected extra inference request.');
        }
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'usage',
              object: 'chat.completion.chunk',
              model: modelId,
              choices: [],
              usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
            }) +
            '\n\n',
        );
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(error);
        res.destroy(error);
      }
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/v1';
    const [model] = await models({ url, key });
    assert.equal(model.id, modelId);
    const session = randomUUID();
    const options = {
      executable: process.env.SLOTH_MY_PI_TEST_OMP || path.join(os.homedir(), '.local', 'bin', 'omp'),
      home,
      session,
      model,
      project: new Project(root),
      effort: 'low',
      url,
      key,
    };
    function harness() {
      const events = [];
      const waiters = new Set();
      const agent = new Agent(options, (frame) => {
        events.push(frame);
        for (const waiter of waiters) waiter();
      });
      agents.push(agent);
      function waitFor(predicate) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiters.delete(check);
            reject(
              new Error(
                'Timed out waiting for OMP event. Last events: ' +
                  events
                    .slice(-5)
                    .map((f) => f.type)
                    .join(', '),
              ),
            );
          }, 12_000);
          function check() {
            const failure = events.find((f) => f.type === 'failure');
            const found = events.find(predicate);
            if (!found && !failure) return;
            clearTimeout(timer);
            waiters.delete(check);
            if (failure) reject(new Error(failure.error));
            else resolve(found);
          }
          waiters.add(check);
          check();
        });
      }
      return { agent, events, waitFor };
    }
    const first = harness();
    const initial = await first.agent.start();
    assert.equal(completions.length, 0, 'starting OMP must not warm or probe the model');
    assert.equal(initial.model.baseUrl, url);
    const prompt = first.agent.command('prompt', {
      message: 'Read example.py, ask me which explanation I want, then explain.',
    });
    const q = await first.waitFor((f) => f.type === 'question');
    assert.equal(q.questions[0].question, 'Which explanation would you like?');
    assert.deepEqual(
      q.questions[0].options.map((o) => o.label),
      ['Short', 'Detailed'],
    );
    first.agent.answer(q.id, 'Short');
    await prompt;
    const result = await first.waitFor((f) => f.type === 'prompt_result');
    assert.equal(result.status, 'completed');
    const state = await first.agent.command('get_state');
    assert.equal(state.sessionId, session);
    assert.equal(state.contextUsage.contextWindow, 32768);
    assert.ok(state.contextUsage.tokens > 0);
    assert.ok(state.contextUsage.percent > 0);
    const history = await first.agent.command('get_messages');
    assert.match(JSON.stringify(history), /example.py defines answer as 42/);
    assert.match(JSON.stringify(history), /Short/);
    assert.ok(first.events.some((f) => f.type === 'message_update'));
    assert.equal(completions.length, 3, 'one initial completion plus one per tool result');
    await first.agent.dispose();
    const resumed = harness();
    await resumed.agent.start();
    const reloaded = await resumed.agent.command('get_messages');
    assert.match(JSON.stringify(reloaded), /example.py defines answer as 42/);
    assert.equal(completions.length, 3, 'history reload must not call the model');
    await resumed.agent.command('prompt', { message: 'Wait for cancellation.' });
    // The user message can appear before OMP opens the HTTP connection.
    await Promise.race([
      streamReady,
      delay(5000, undefined, { ref: false }).then(() => {
        throw errors[0] || new Error('No HTTP stream to abort.');
      }),
    ]);
    await resumed.agent.command('abort');
    const aborted = await resumed.waitFor((f) => f.type === 'prompt_result');
    assert.equal(aborted.status, 'aborted');
    await Promise.race([
      connectionCancelled,
      delay(2000).then(() => {
        throw new Error('HTTP inference stream did not close after abort.');
      }),
    ]);
    assert.equal(completions.length, 4);
    assert.deepEqual(errors, []);
    assert.equal(requests.length, 5, 'only one discovery and four intentional completions');
    for (const request of requests) assert.equal(request.host, '127.0.0.1:' + server.address().port);
  },
);
