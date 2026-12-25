import { z } from 'zod';

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const CALL_TIMEOUT_MS = 5_000;

export type FunctionDeclaration = { name: string; description: string; parameters?: object };
export type FunctionCall = { name: string; id?: string | undefined; args: Record<string, unknown> };

const functionCall = z.object({
  name: z.string(),
  id: z.string().optional(),
  args: z.record(z.string(), z.unknown()).default({}),
});
// Loose, because the parts must go back unchanged: they carry signatures.
const content = z.looseObject({
  role: z.string().optional(),
  parts: z.array(z.looseObject({ functionCall: functionCall.optional() })).default([]),
});
const response = z.object({ candidates: z.array(z.object({ content })).min(1) });

export type Content = z.infer<typeof content>;

/** Calls Gemini over plain HTTP and always makes it answer with a tool call. */
export function createGemini(apiKey: string, models: string[]) {
  let order = [...models];

  async function callModel(model: string, body: object, deadline: AbortSignal): Promise<Content> {
    const reply = await fetch(`${BASE_URL}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.any([deadline, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
    });
    if (!reply.ok) throw new Error(`${model} answered ${reply.status}: ${await reply.text()}`);
    const [first] = response.parse(await reply.json()).candidates;
    if (!first) throw new Error(`${model} gave no answer`);
    return first.content;
  }

  return {
    /** Free models are often busy, so the next one is tried when one fails. */
    generate: async (
      system: string,
      contents: Content[],
      tools: FunctionDeclaration[],
      allowed: string[],
      deadline: AbortSignal,
    ): Promise<Content> => {
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: [{ functionDeclarations: tools }],
        toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: allowed } },
        // Looking up an order needs little thought, and thinking takes time.
        generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
      };
      const failures: unknown[] = [];
      for (const model of [...order]) {
        try {
          return await callModel(model, body, deadline);
        } catch (error) {
          failures.push(error);
          // Goes to the back, so the next call does not wait for it again.
          order = [...order.filter((name) => name !== model), model];
        }
      }
      throw new AggregateError(failures, 'Every Gemini model failed');
    },
  };
}

export type Gemini = ReturnType<typeof createGemini>;
