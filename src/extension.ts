import * as vs from 'vscode';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { Agent, type Frame } from './rpc';
import { Project } from './project';
import { fallbackId, localUrl, models, type Model } from './studio';
import { prompt, transcript, type Attachment, type Row } from './transcript';

type Session = { id: string; title: string; model: Model; at: number };
const viewId = 'slothMyPi.chat';
const config = () => vs.workspace.getConfiguration('slothMyPi');
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const modelName = (id: string) =>
  id
    .split('/')
    .pop()!
    .replace(/-GGUF$/i, '');

export function activate(ctx: vs.ExtensionContext) {
  const panel = new Panel(ctx);
  ctx.subscriptions.push(
    panel,
    vs.window.registerWebviewViewProvider(viewId, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vs.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('slothMyPi')) void panel.action('reconfigure');
    }),
  );
  for (const name of ['new', 'history', 'settings', 'attach', 'key', 'clearKey', 'focus', 'refresh']) {
    ctx.subscriptions.push(
      vs.commands.registerCommand('slothMyPi.' + name, async (uri?: vs.Uri) => {
        if (!['key', 'clearKey', 'settings'].includes(name))
          await vs.commands.executeCommand(viewId + '.focus');
        await panel.action(name, uri);
      }),
    );
  }
}

class Panel implements vs.WebviewViewProvider {
  private view?: vs.WebviewView;
  private agent?: Agent;
  private shutdown = Promise.resolve();
  private project?: Project;
  private sessions: Session[];
  private active?: Session;
  private messages: Frame[] = [];
  private sentRows: Row[] = [];
  private sentSession?: string;
  private live = new Map<string, number>();
  private questions: Frame[] = [];
  private items: Attachment[] = [];
  private model?: Model;
  private effort: string;
  private connection = 'Checking Studio…';
  private error = '';
  private status = '';
  private usage?: Frame;
  private turn = 0;
  private refreshId = 0;
  private timer?: NodeJS.Timeout;
  private stopTimer?: NodeJS.Timeout;
  private root = vs.workspace.workspaceFolders?.[0];
  private workspaceError = '';
  constructor(private ctx: vs.ExtensionContext) {
    this.sessions = ctx.workspaceState.get<Session[]>('chats', []);
    this.active = this.sessions.find((s) => s.id === ctx.workspaceState.get('active'));
    this.effort = ctx.workspaceState.get('effort', 'low');
    if (!this.root || this.root.uri.scheme !== 'file' || !ctx.storageUri || vs.env.remoteName)
      this.workspaceError = 'Open a local project folder to use Sloth My Pi.';
    else
      this.project = new Project(this.root.uri.fsPath, (path) =>
        vs.workspace.textDocuments.find((d) => d.uri.fsPath === path && d.isDirty)?.getText(),
      );
  }

  resolveWebviewView(view: vs.WebviewView) {
    this.view = view;
    const w = view.webview;
    const resource = (path: string) => vs.Uri.joinPath(this.ctx.extensionUri, path);
    w.options = { enableScripts: true, localResourceRoots: [resource('media'), resource('dist')] };
    const sub = w.onDidReceiveMessage((msg) => void this.handle(msg));
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.sentRows = [];
        this.render();
      }
    });
    view.onDidDispose(() => {
      visibility.dispose();
      sub.dispose();
      if (this.view === view) this.view = undefined;
    });
    w.html = readFileSync(resource('media/view.html').fsPath, 'utf8')
      .replaceAll('{{source}}', w.cspSource)
      .replaceAll('{{nonce}}', randomUUID())
      .replaceAll('{{media}}', w.asWebviewUri(resource('media')).toString())
      .replaceAll('{{dist}}', w.asWebviewUri(resource('dist')).toString());
  }

  private post(data: Frame) {
    void this.view?.webview.postMessage(data);
  }
  private render() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.view?.visible) return;
    // Streaming should not repeatedly send all the old source files to the webview.
    const rows = transcript(this.messages, !!this.status);
    let start = 0;
    if (this.sentSession === this.active?.id) {
      while (start < rows.length) {
        const prev = this.sentRows[start],
          row = rows[start];
        if (
          !prev ||
          prev.id !== row.id ||
          prev.kind !== row.kind ||
          prev.label !== row.label ||
          prev.pending !== row.pending ||
          prev.text !== row.text
        )
          break;
        start++;
      }
    }
    this.sentSession = this.active?.id;
    this.sentRows = rows;
    this.post({
      type: 'state',
      id: this.active?.id,
      title: this.active?.title,
      status: this.status,
      workspace: this.root?.name,
      workspaceError: this.workspaceError,
      connection: this.connection,
      model: this.model,
      modelName: modelName(this.model?.id || this.active?.model.id || fallbackId),
      usage: this.usage,
      effort: this.effort,
      error: this.error,
      items: this.items.map((i) => i.label),
      question: this.questions[0],
      start,
      rows: rows.slice(start),
    });
  }
  private later() {
    this.timer ??= setTimeout(() => this.render(), 60);
  }
  private async handle(m: Frame) {
    switch (m.type) {
      case 'ready':
        this.sentRows = [];
        this.render();
        if (!this.workspaceError && !this.status) {
          if (this.active && !this.agent) await this.restore(this.active);
          void this.refresh();
        }
        return;
      case 'send':
        if (typeof m.text === 'string' && m.text.trim() && !this.status) await this.send(m.text.trim());
        return;
      case 'stop':
        this.stop();
        return;
      case 'answer':
        if (this.questions[0]?.id === m.id && this.agent) {
          this.questions.shift();
          this.agent.answer(m.id, typeof m.value === 'string' ? m.value.slice(0, 16000) : undefined);
          this.status = 'Working…';
          this.render();
        }
        return;
      case 'remove':
        if (Number.isInteger(m.index)) this.items.splice(m.index, 1);
        this.render();
        return;
      case 'dismiss':
        this.error = '';
        this.render();
        return;
      case 'copy':
        if (typeof m.text === 'string') await vs.env.clipboard.writeText(m.text);
        return;
      case 'action':
        await this.action(m.name);
        return;
    }
  }
  async action(name: string, uri?: vs.Uri) {
    try {
      if (name === 'settings') {
        await vs.commands.executeCommand('workbench.action.openSettings', '@ext:dbr025.sloth-my-pi');
        return;
      }
      if (name === 'focus') {
        this.post({ type: 'focus' });
        return;
      }
      if (name === 'reconfigure') {
        this.reset();
        this.model = undefined;
        if (this.view) await this.refresh();
        return;
      }
      if (this.status && name !== 'attach' && name !== 'selection') {
        void vs.window.showInformationMessage('Finish or stop the current turn first.');
        return;
      }
      if (name === 'key' || name === 'clearKey') {
        const secret = this.secretId();
        if (name === 'key') {
          const value = await vs.window.showInputBox({
            title: 'Unsloth Studio API key',
            prompt:
              'Paste the key from Unsloth Settings → API. Stored in VS Code SecretStorage for this local URL.',
            password: true,
            ignoreFocusOut: true,
          });
          if (!value?.trim()) return;
          await this.ctx.secrets.store(secret, value.trim());
        } else await this.ctx.secrets.delete(secret);
        this.reset();
        this.error = '';
        await this.refresh();
        return;
      }
      if (this.workspaceError) return;
      if (name === 'new') {
        this.reset();
        this.active = undefined;
        this.items = [];
        this.messages = [];
        this.error = '';
        this.usage = undefined;
        await this.ctx.workspaceState.update('active', undefined);
        this.render();
        this.post({ type: 'focus' });
        if (!this.model) void this.refresh();
      } else if (name === 'history') {
        if (!this.sessions.length) {
          void vs.window.showInformationMessage('No chats yet in this project.');
          return;
        }
        const pick = await vs.window.showQuickPick(
          this.sessions.map((s) => ({
            label: s.title,
            description: new Date(s.at).toLocaleString(),
            detail: modelName(s.model.id),
            session: s,
          })),
          { title: 'Sloth My Pi · ' + this.root!.name, placeHolder: 'Find a conversation' },
        );
        if (pick && !this.status) {
          await this.restore(pick.session);
          await this.refresh();
        }
      } else if (name === 'model' || name === 'refresh') await this.refresh(name === 'model');
      else if (name === 'effort') {
        const pick = await vs.window.showQuickPick(
          ['off', 'low', 'high', 'xhigh'].map((level) => ({
            label: level,
            description: level === this.effort ? 'Current' : undefined,
          })),
          { title: 'Qwen4 reasoning effort' },
        );
        if (pick && !this.status) {
          this.effort = pick.label;
          await this.ctx.workspaceState.update('effort', this.effort);
          this.reset();
          this.render();
        }
      } else if (name === 'attach' || name === 'selection') await this.attach(uri, name === 'selection');
    } catch (err) {
      this.error = message(err);
      this.render();
    }
  }
  private url() {
    return localUrl(config().get<string>('server')!);
  }
  private secretId() {
    return 'studio:' + this.url();
  }
  private async studio() {
    return {
      url: this.url(),
      key: (await this.ctx.secrets.get(this.secretId())) || process.env.UNSLOTH_API_KEY || '',
    };
  }
  private async refresh(pick = false) {
    const previous = this.connection;
    if (pick && previous === 'Checking Studio…') return;
    const check = ++this.refreshId;
    this.connection = 'Checking Studio…';
    this.render();
    try {
      const available = await models(await this.studio());
      if (check !== this.refreshId) return;
      if (!available.length) throw new Error('Load Qwen4 35B A3B in Unsloth Studio, then refresh.');
      const current = this.model?.id || this.active?.model.id || this.ctx.workspaceState.get<string>('model');
      let chosen =
        available.find((m) => m.id === current) ||
        available.find((m) => /qwen4-35b-a3b/i.test(m.id)) ||
        available.find((m) => m.primary) ||
        available[0];
      if (pick) {
        const result = await vs.window.showQuickPick(
          available.map((model) => ({
            label: modelName(model.id),
            description: model.quant,
            detail: model.id,
            model,
          })),
          { title: 'Models loaded in Unsloth Studio' },
        );
        if (check !== this.refreshId) return;
        if (!result) {
          this.connection = previous;
          this.render();
          return;
        }
        chosen = result.model;
      }
      if (this.active && this.active.model.id !== chosen.id && !pick && chosen.id !== this.model?.id)
        throw new Error('The previous model is unloaded. Choose a loaded model to continue.');
      if (this.agent && JSON.stringify(chosen) !== JSON.stringify(this.model || this.active?.model))
        this.reset();
      this.model = chosen;
      this.connection = '';
      await this.ctx.workspaceState.update('model', chosen.id);
    } catch (e) {
      if (check !== this.refreshId) return;
      this.model = undefined;
      this.connection = message(e);
    }
    this.render();
  }
  private async attach(uri?: vs.Uri, selection = false) {
    const editor = vs.window.activeTextEditor;
    const selected = editor && !editor.selection.isEmpty;
    let choice =
      selection || (uri && selected && uri.fsPath === editor.document.uri.fsPath)
        ? 'Selection'
        : uri
          ? 'Explorer'
          : '';
    if (!choice)
      choice =
        (await vs.window.showQuickPick(
          [
            ...(selected ? ['Selection'] : []),
            ...(editor ? ['Active file'] : []),
            'Files…',
            'Folder listing…',
          ],
          { title: 'Add context' },
        )) || '';
    if (!choice) return;
    const folder = choice === 'Folder listing…';
    const uris =
      choice === 'Explorer'
        ? [uri!]
        : ['Selection', 'Active file'].includes(choice)
          ? editor
            ? [editor.document.uri]
            : []
          : (await vs.window.showOpenDialog({
              defaultUri: this.root!.uri,
              canSelectFiles: !folder,
              canSelectFolders: folder,
              canSelectMany: !folder,
              openLabel: 'Attach',
            })) || [];
    for (const u of uris) {
      if (u.scheme !== 'file') throw new Error('Choose a file saved in the project.');
      const path = relative(this.root!.uri.fsPath, u.fsPath) || '.';
      await this.project!.resolve(path);
      const range = choice === 'Selection' && selected ? editor.selection : undefined;
      const text = range ? editor!.document.getText(range) : await this.project!.attachment(path);
      const label = range ? path + '#L' + (range.start.line + 1) + '–' + (range.end.line + 1) : path;
      const others = this.items.filter((i) => i.label !== label);
      if (text.length + others.reduce((n, i) => n + i.text.length, 0) > 36000)
        throw new Error('Context limit reached. Attach a smaller selection.');
      this.items = [...others, { label, text }];
    }
    this.render();
    this.post({ type: 'focus' });
  }

  private reset() {
    this.turn++;
    clearTimeout(this.stopTimer);
    if (this.agent) this.shutdown = this.agent.dispose();
    this.agent = undefined;
    this.status = '';
    this.questions = [];
    this.live.clear();
  }
  dispose() {
    this.reset();
    clearTimeout(this.timer);
    this.refreshId++;
  }
  private async connect(chat: Session, token: number) {
    if (this.agent) return this.agent;
    await this.shutdown;
    const studio = await this.studio();
    if (token !== this.turn) throw new Error('Cancelled.');
    const local = join(homedir(), '.local', 'bin', 'omp');
    const configured = config().get<string>('ompPath')?.trim();
    if (configured && !isAbsolute(configured)) throw new Error('Set an absolute path to the OMP executable.');
    const agent: Agent = new Agent(
      {
        ...studio,
        executable: configured || (existsSync(local) ? local : 'omp'),
        home: this.ctx.storageUri!.fsPath,
        project: this.project!,
        model: chat.model,
        session: chat.id,
        effort: this.effort,
      },
      (f) => {
        if (agent === this.agent) this.event(f);
      },
    );
    this.agent = agent;
    const state = await agent.start();
    if (token !== this.turn) throw new Error('Cancelled.');
    this.usage = state.contextUsage;
    return agent;
  }
  private async restore(chat: Session) {
    this.reset();
    const token = this.turn;
    this.error = '';
    this.items = [];
    this.active = chat;
    this.model = chat.model;
    this.connection = 'Checking Studio…';
    this.messages = [];
    this.usage = undefined;
    this.status = 'Opening chat…';
    this.render();
    try {
      const agent = await this.connect(chat, token);
      const { messages } = await agent.command('get_messages');
      if (token !== this.turn) return;
      this.messages = messages.map((m: Frame) =>
        m.errorMessage ? { ...m, errorMessage: agent.clean(m.errorMessage) } : m,
      );
      this.status = '';
      await this.ctx.workspaceState.update('active', chat.id);
    } catch (e) {
      if (token === this.turn) {
        this.reset();
        this.error = message(e);
      }
    }
    this.render();
  }
  private async send(text: string) {
    if (!this.project || !this.model || this.connection) {
      this.post({ type: 'rejected' });
      return;
    }
    if (text.length > 64000) {
      this.error = 'Please send a shorter message.';
      this.render();
      this.post({ type: 'rejected' });
      return;
    }
    const token = ++this.turn;
    const chat: Session = {
      id: this.active?.id || randomUUID(),
      model: this.model,
      at: Date.now(),
      title: this.active?.title || text.replace(/\s+/g, ' ').slice(0, 80),
    };
    const sent = this.items;
    const body = prompt(text, sent);
    this.error = '';
    this.status = this.agent ? 'Waiting for model…' : 'Starting Oh My Pi…';
    this.render();
    try {
      const agent = await this.connect(chat, token);
      if (token !== this.turn) return;
      this.status = 'Waiting for model…';
      this.render();
      const result = await agent.command('prompt', { message: body });
      if (token !== this.turn) return;
      this.active = chat;
      this.items = this.items.filter((i) => !sent.includes(i));
      this.post({ type: 'accepted' });
      this.sessions = [chat, ...this.sessions.filter((s) => s.id !== chat.id)];
      void this.ctx.workspaceState.update('chats', this.sessions);
      void this.ctx.workspaceState.update('active', chat.id);
      if (result.agentInvoked === false) this.status = '';
    } catch (e) {
      if (token === this.turn) {
        this.reset();
        this.error = message(e);
      }
      this.post({ type: 'rejected' });
    }
    this.render();
  }
  private event(f: Frame) {
    if (['message_start', 'message_update', 'message_end'].includes(f.type) && f.message) {
      const idx = this.live.get(f.messageId) ?? this.messages.length;
      this.live.set(f.messageId, idx);
      if (f.message.errorMessage) f.message.errorMessage = this.agent!.clean(f.message.errorMessage);
      this.messages[idx] = f.message;
      if (f.type === 'message_update')
        this.status = f.assistantMessageEvent?.type?.startsWith('thinking') ? 'Reasoning…' : 'Responding…';
      if (f.type === 'message_end') this.live.delete(f.messageId);
      this.later();
      return;
    }
    if (f.type === 'question') this.questions.push(f);
    else if (f.type === 'cancel_question') this.questions = this.questions.filter((q) => q.id !== f.id);
    else if (f.type === 'tool_execution_start') this.status = 'Working…';
    else if (f.type === 'failure') {
      this.reset();
      this.error = f.error;
      this.post({ type: 'rejected' });
    } else if (f.type === 'prompt_result') {
      this.status = '';
      this.questions = [];
      clearTimeout(this.stopTimer);
      if (f.error) this.error = this.agent!.clean(String(f.error));
      const agent = this.agent;
      void agent
        ?.command('get_state')
        .then((s) => {
          if (agent === this.agent) {
            this.usage = s.contextUsage;
            this.render();
          }
        })
        .catch(() => {});
    } else return;
    this.render();
  }
  private stop() {
    if (!this.status) return;
    if (!this.agent || ['Starting Oh My Pi…', 'Opening chat…'].includes(this.status)) {
      this.reset();
      this.post({ type: 'rejected' });
      this.render();
      return;
    }
    this.status = 'Stopping…';
    this.questions = [];
    this.render();
    const token = this.turn;
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => {
      if (token === this.turn && this.status) {
        this.reset();
        this.render();
      }
    }, 2500);
    void this.agent.command('abort').catch(() => {});
  }
}
