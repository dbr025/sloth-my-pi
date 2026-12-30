import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_OUTPUT = 12_000;
const MAX_ENTRIES = 2500;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_SCAN_FILES = 400;
const SKIP = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  '.work',
]);
function blocked(name: string): boolean {
  return (
    SKIP.has(name.toLowerCase()) ||
    /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.ssh|\.aws|\.gnupg|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|credentials(?:\.json)?|secrets?(?:\..*)?)$/i.test(
      name,
    ) ||
    /\.(?:pem|p12|pfx|key|keystore)$/i.test(name)
  );
}
function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}
function textArg(args: Record<string, unknown>, key: string, fallback?: string): string {
  const value = args[key] ?? fallback;
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(`${key} must be text.`);
  return value;
}
function lineArg(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error('Line numbers must be positive integers.');
  return value as number;
}
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const tools = [
  {
    name: 'read_file',
    label: 'Read file',
    description: 'Read project text, at most 200 lines. Use startLine for later pages.',
    parameters: schema(
      {
        path: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      ['path'],
    ),
  },
  {
    name: 'list_files',
    label: 'List files',
    description: 'List up to 150 project files beneath a folder. Generated and sensitive files are excluded.',
    parameters: schema({ path: { type: 'string', description: 'Project-relative folder, defaults to .' } }),
  },
  {
    name: 'search_files',
    label: 'Search files',
    description: 'Find literal text in project files, up to 40 matching lines. No regular expressions.',
    parameters: schema(
      { query: { type: 'string' }, path: { type: 'string' }, caseSensitive: { type: 'boolean' } },
      ['query'],
    ),
  },
];

/** Read-only project tools. No subprocesses, writes, network, or regex from the model. */
export class Project {
  private canonicalRoot: Promise<string>;
  constructor(
    readonly root: string,
    private getOpenText?: (absolutePath: string) => string | undefined,
  ) {
    this.root = path.resolve(root);
    this.canonicalRoot = realpath(this.root);
  }
  async resolve(relative: string): Promise<string> {
    if (typeof relative !== 'string' || relative.includes('\0')) throw new Error('Invalid project path.');
    const absolute = path.resolve(this.root, relative);
    if (!inside(this.root, absolute)) throw new Error('Path must stay inside the open project.');
    const segments = path.relative(this.root, absolute).split(path.sep).filter(Boolean);
    if (segments.some(blocked)) throw new Error('Generated or sensitive paths are excluded.');
    const canonical = await realpath(absolute);
    const root = await this.canonicalRoot;
    if (!inside(root, canonical)) throw new Error('Symlink points outside the open project.');
    if (path.relative(root, canonical).split(path.sep).some(blocked))
      throw new Error('Generated or sensitive paths are excluded.');
    return canonical;
  }
  private async read(absolute: string): Promise<string> {
    // Open the verified canonical filename without following a final symlink.
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('Choose a regular text file.');
      if (info.size > MAX_FILE_BYTES) throw new Error('File exceeds the 512 KiB reading limit.');
      const openText = this.getOpenText?.(absolute);
      if (openText !== undefined) {
        if (Buffer.byteLength(openText) > MAX_FILE_BYTES)
          throw new Error('Open document exceeds the 512 KiB reading limit.');
        if (openText.includes('\0')) throw new Error('Binary files are excluded.');
        return openText;
      }
      // A fixed buffer also bounds reads if a file grows after the stat.
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_FILE_BYTES) throw new Error('File exceeds the 512 KiB reading limit.');
      const bytes = buffer.subarray(0, length);
      if (bytes.includes(0)) throw new Error('Binary files are excluded.');
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new Error('File is not UTF-8 text.');
      }
    } finally {
      await handle.close();
    }
  }
  private async *files(folder: string, signal?: AbortSignal): AsyncGenerator<string> {
    const pending = [folder];
    let visited = 0;
    const deadline = Date.now() + 5000;
    while (pending.length) {
      signal?.throwIfAborted();
      if (Date.now() > deadline || visited >= MAX_ENTRIES)
        throw new Error('Project scan reached its limit. Narrow the folder and try again.');
      // opendir bounds memory for exceptionally wide directories.
      const directory = await opendir(pending.pop()!);
      for await (const entry of directory) {
        signal?.throwIfAborted();
        if (++visited > MAX_ENTRIES || Date.now() > deadline)
          throw new Error('Project scan reached its limit. Narrow the folder and try again.');
        if (blocked(entry.name) || entry.isSymbolicLink()) continue;
        const candidate = path.join(directory.path, entry.name);
        // Verify again on use, including when a directory was changed during a scan.
        const safe = await this.resolve(path.relative(await this.canonicalRoot, candidate));
        if (entry.isDirectory()) pending.push(safe);
        else if (entry.isFile()) yield safe;
      }
    }
  }
  private async filePage(absolute: string, args: Record<string, unknown>): Promise<string> {
    const start = lineArg(args.startLine, 1);
    const end = Math.min(lineArg(args.endLine, start + 199), start + 199);
    if (end < start) throw new Error('endLine must be at least startLine.');
    const lines = (await this.read(absolute)).split(/\r?\n/);
    if (start > lines.length) return `File has ${lines.length} lines. Requested startLine is beyond the end.`;
    let output = `${path.relative(await this.canonicalRoot, absolute)} (${lines.length} lines)\n`;
    let last = start - 1;
    for (let n = start; n <= Math.min(end, lines.length); n++) {
      const line = `${n}: ${lines[n - 1]}\n`;
      if (output.length + line.length > MAX_OUTPUT) {
        if (last < start)
          output += line.slice(0, MAX_OUTPUT - output.length - 100) + '\n[Long line truncated.]\n';
        break;
      }
      output += line;
      last = n;
    }
    if (last < lines.length)
      output += `\n[Output limited. Continue with startLine ${Math.max(start + 1, last + 1)}.]`;
    return output;
  }
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const target = await this.resolve(textArg(args, 'path', name === 'read_file' ? undefined : '.'));
    if (name === 'read_file') return this.filePage(target, args);
    if (name !== 'list_files' && name !== 'search_files') throw new Error('Unknown project tool.');
    if (!(await stat(target)).isDirectory()) throw new Error('Choose a project folder.');
    const root = await this.canonicalRoot;
    if (name === 'list_files') {
      const entries: string[] = [];
      let length = 0;
      try {
        for await (const file of this.files(target, signal)) {
          const item = path.relative(root, file);
          if (entries.length >= 150 || length + item.length > MAX_OUTPUT - 100) {
            entries.push('[Listing limited. Narrow the folder for more.]');
            break;
          }
          entries.push(item);
          length += item.length + 1;
        }
      } catch (error) {
        signal?.throwIfAborted();
        entries.push(`[${(error as Error).message}]`);
      }
      return entries.sort().join('\n') || '(No files found.)';
    }
    const query = textArg(args, 'query');
    if (!query.trim() || query.length > 200)
      throw new Error('Search query must contain 1 to 200 characters.');
    const sensitive = args.caseSensitive === true;
    const needle = sensitive ? query : query.toLowerCase();
    const matches: string[] = [];
    let outputLength = 0,
      scanned = 0,
      bytes = 0;
    try {
      for await (const file of this.files(target, signal)) {
        if (++scanned > MAX_SCAN_FILES || bytes > MAX_SCAN_BYTES) {
          matches.push('[Scan limited. Narrow the folder for more.]');
          break;
        }
        let text: string;
        try {
          text = await this.read(file);
        } catch {
          continue;
        }
        bytes += Buffer.byteLength(text);
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const haystack = sensitive ? lines[i] : lines[i].toLowerCase();
          const index = haystack.indexOf(needle);
          if (index < 0) continue;
          const from = Math.max(0, index - 100);
          const excerpt = `${from ? '…' : ''}${lines[i].slice(from, from + 260)}${lines[i].length > from + 260 ? '…' : ''}`;
          const match = `${path.relative(root, file)}:${i + 1}: ${excerpt}`;
          matches.push(match);
          outputLength += match.length;
          if (matches.length >= 40 || outputLength > MAX_OUTPUT - 500)
            return matches.join('\n') + '\n[Matches limited. Narrow the query or folder.]';
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      matches.push(`[${(error as Error).message}]`);
    }
    return matches.join('\n') || '(No matches found.)';
  }
  async attachment(relative: string): Promise<string> {
    const target = await this.resolve(relative);
    if ((await lstat(target)).isDirectory()) return this.call('list_files', { path: relative });
    return this.filePage(target, {});
  }
}
