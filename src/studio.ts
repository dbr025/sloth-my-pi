export type Model = { id: string; quant?: string; context: number; reasoning: boolean; primary: boolean };
export type Studio = { url: string; key: string };
export const fallbackId = 'unsloth/Qwen4-35B-A3B-GGUF';

export function localUrl(raw: string): string {
  const u = new URL(raw);
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/(v1\/?)?$/.test(u.pathname)
  ) {
    throw new Error('Use a local Studio URL such as http://127.0.0.1:8888/v1.');
  }
  return u.origin + '/v1';
}

export async function models({ url, key }: Studio): Promise<Model[]> {
  const base = localUrl(url);
  const signal = AbortSignal.timeout(4500);
  async function get(path: string) {
    try {
      return await fetch(new URL(path, base), {
        signal,
        redirect: 'error',
        headers: key ? { Authorization: 'Bearer ' + key } : {},
      });
    } catch {
      throw new Error('Cannot reach Unsloth. Open Studio and check the local server URL.');
    }
  }
  let r = await get('/api/inference/loaded-models');
  if ([404, 405, 403].includes(r.status)) r = await get('/v1/models');
  if (r.status === 401 || r.status === 403)
    throw new Error('Add a valid Studio API key from Unsloth Settings → API.');
  if (!r.ok) throw new Error('Studio model discovery failed (HTTP ' + r.status + ').');
  const data = (await r.json()).data;
  if (!Array.isArray(data)) throw new Error('Unexpected model list from Studio. Check your server URL.');
  return data
    .filter((m) => m?.loaded !== false && typeof m.id === 'string' && m.id.trim() && !/[\r\n\0]/.test(m.id))
    .map((m) => ({
      id: m.id,
      quant: typeof m.quant === 'string' ? m.quant : undefined,
      context: Number.isSafeInteger(m.context_length) && m.context_length > 0 ? m.context_length : 32768,
      reasoning: m.capabilities?.reasoning ?? /qwen4/i.test(m.id),
      primary: !!m.primary,
    }));
}

export function provider(url: string, model: Model) {
  // An explicit dialect skips OMP's first-run model and reasoning probes.
  const qwen = /qwen4/i.test(model.id);
  return {
    providers: {
      studio: {
        type: 'llama.cpp',
        baseUrl: localUrl(url),
        api: 'openai-completions',
        apiKey: 'SLOTH_MY_PI_STUDIO_KEY',
        models: [
          {
            id: model.id,
            name: model.id,
            contextWindow: model.context,
            maxTokens: Math.min(8192, Math.floor(model.context / 3)),
            reasoning: model.reasoning,
            input: ['text'],
            ...(qwen && model.reasoning
              ? {
                  thinking: {
                    mode: 'effort',
                    efforts: ['low', 'high', 'xhigh'],
                    defaultLevel: 'low',
                    requiresEffort: false,
                  },
                  compat: { thinkingFormat: 'qwen-chat-template', qwenTemplateReasoningEffort: true },
                }
              : {}),
          },
        ],
      },
    },
  };
}
