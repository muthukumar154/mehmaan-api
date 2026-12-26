import type { ZodType } from 'zod';
import type { ChatMessage, CompletionRequest, CompletionResult } from './model.service';

/**
 * Structured output without an SDK.
 *
 * Models occasionally wrap JSON in a fenced block or add a sentence before it.
 * We extract the object, validate it against the Zod contract, and give the
 * model exactly one chance to repair a malformed answer. Anything still invalid
 * after that is a failure, not a guess.
 */

export class StructuredOutputError extends Error {
  constructor(
    message: string,
    readonly raw: string,
    readonly issues: string[],
  ) {
    super(message);
    this.name = 'StructuredOutputError';
  }
}

/** Returns the first balanced-looking JSON object, tolerating fences and prose. */
export function extractJsonObject(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return candidate.slice(start, end + 1);
}

export function parseStructured<T>(text: string, schema: ZodType<T>): T {
  const json = extractJsonObject(text);
  if (!json) {
    throw new StructuredOutputError('Model did not return a JSON object.', text, [
      'no JSON object found',
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new StructuredOutputError(
      `Model returned invalid JSON: ${(error as Error).message}`,
      text,
      ['invalid JSON'],
    );
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new StructuredOutputError(
      'Model JSON did not match the reply contract.',
      text,
      result.error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`),
    );
  }

  return result.data;
}

export interface ModelRunner {
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

export interface StructuredResult<T> {
  value: T;
  completion: CompletionResult;
  repaired: boolean;
}

export async function completeStructured<T>(options: {
  model: ModelRunner;
  system: string;
  messages: ChatMessage[];
  schema: ZodType<T>;
  maxTokens?: number;
  temperature?: number;
  cacheKey?: string;
  imageDetail?: CompletionRequest['imageDetail'];
}): Promise<StructuredResult<T>> {
  const request: CompletionRequest = {
    system: options.system,
    messages: options.messages,
    json: true,
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    ...(options.cacheKey ? { cacheKey: options.cacheKey } : {}),
    ...(options.imageDetail ? { imageDetail: options.imageDetail } : {}),
  };

  const first = await options.model.complete(request);

  try {
    return {
      value: parseStructured(first.text, options.schema),
      completion: first,
      repaired: false,
    };
  } catch (error) {
    if (!(error instanceof StructuredOutputError)) throw error;

    const repair: ChatMessage[] = [
      ...options.messages,
      { role: 'assistant', content: first.text.slice(0, 4_000) },
      {
        role: 'user',
        content:
          `Your previous reply was rejected: ${error.issues.join('; ')}. ` +
          'Reply again with exactly one JSON object matching the contract. No markdown, no commentary.',
      },
    ];

    const second = await options.model.complete({ ...request, messages: repair });
    return {
      value: parseStructured(second.text, options.schema),
      completion: second,
      repaired: true,
    };
  }
}
