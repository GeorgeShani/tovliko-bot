import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

/** One model response: plain text, or tool calls (the SDK then calls the model again). */
export type Step =
  | {
      text: string;
      usage?: { input: number; output: number; cached?: number };
      /** Web pages the model "found" (becomes `sources` on the result). */
      sources?: string[];
    }
  | { tools: { name: string; input: unknown }[]; usage?: { input: number; output: number } };

const usageOf = (
  u: { input: number; output: number; cached?: number } = { input: 100, output: 50 },
) => ({
  inputTokens: {
    total: u.input,
    noCache: u.input - (u.cached ?? 0),
    cacheRead: u.cached,
    cacheWrite: undefined,
  },
  outputTokens: { total: u.output, text: u.output, reasoning: undefined },
});

function contentOf(step: Step) {
  return 'tools' in step
    ? step.tools.map((t, i) => ({
        type: 'tool-call' as const,
        toolCallId: `call-${i}`,
        toolName: t.name,
        input: JSON.stringify(t.input),
      }))
    : [
        { type: 'text' as const, text: step.text },
        ...(step.sources ?? []).map((url, i) => ({
          type: 'source' as const,
          sourceType: 'url' as const,
          id: `src-${i}`,
          url,
        })),
      ];
}

export interface ScriptedModel {
  model: MockLanguageModelV4;
  /** Every prompt the model was called with (system + messages), for assertions. */
  prompts: string[];
  /** Tool names offered on each call. */
  toolNames: string[][];
  /** How many times the model was invoked. */
  calls: () => number;
}

/**
 * A language model that replays `steps` in order (the last one repeats). Used
 * for generate and stream alike, so tests never touch a real provider.
 */
export function scriptedModel(
  steps: Step[] | ((n: number) => Step),
  hooks: {
    /** Runs before each response: delay it, wait for an abort, or throw a provider error. */
    before?: (signal: AbortSignal | undefined) => Promise<void>;
  } = {},
): ScriptedModel {
  const prompts: string[] = [];
  const toolNames: string[][] = [];
  let n = 0;
  const next = (): Step =>
    typeof steps === 'function' ? steps(n++) : steps[Math.min(n++, steps.length - 1)]!;
  const record = (prompt: unknown, tools?: readonly { name: string }[]) => {
    prompts.push(JSON.stringify(prompt));
    toolNames.push((tools ?? []).map((t) => t.name));
  };

  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      record(options.prompt, options.tools);
      await hooks.before?.(options.abortSignal);
      const step = next();
      return {
        content: contentOf(step),
        finishReason: { unified: 'tools' in step ? 'tool-calls' : 'stop', raw: undefined },
        usage: usageOf(step.usage),
        warnings: [],
      } as never;
    },
    doStream: async (options) => {
      record(options.prompt, options.tools);
      await hooks.before?.(options.abortSignal);
      const step = next();
      const chunks =
        'tools' in step
          ? [
              { type: 'stream-start', warnings: [] },
              ...step.tools.map((t, i) => ({
                type: 'tool-call',
                toolCallId: `call-${i}`,
                toolName: t.name,
                input: JSON.stringify(t.input),
              })),
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: usageOf(step.usage),
              },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't1' },
              // Split into a few deltas like a real stream.
              ...(step.text.match(/.{1,12}/gs) ?? ['']).map((delta) => ({
                type: 'text-delta',
                id: 't1',
                delta,
              })),
              { type: 'text-end', id: 't1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage: usageOf(step.usage),
              },
            ];
      return { stream: simulateReadableStream({ chunks: chunks as never[] }) } as never;
    },
  });
  return { model, prompts, toolNames, calls: () => n };
}

/** Convenience for structured output: the model "answers" with this JSON. */
export const json = (value: unknown, usage?: { input: number; output: number }): Step => ({
  text: JSON.stringify(value),
  ...(usage ? { usage } : {}),
});
