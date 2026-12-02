import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { fakeCompletion } from './fake-model';
import { fetchJson, withRetry } from './resilience';

/**
 * Chat model access with provider failover.
 *
 * OpenAI is the primary and Gemini the fallback for the same reason the KB
 * embedder uses OpenAI first: one vendor for the hot path, a second for the
 * outage case. Both calls are temperature 0 and JSON-mode when structured
 * output is requested.
 *
 * A deterministic fake provider exists for development and evals. It is
 * selected only when no key is configured outside production, and it is
 * refused in production outright.
 */

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface CompletionRequest {
  system: string;
  messages: ChatMessage[];
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
}

export type ModelProvider = 'openai' | 'gemini' | 'fake';

export interface CompletionResult {
  text: string;
  provider: ModelProvider;
  model: string;
  latencyMs: number;
  /** How many providers were tried before this one succeeded. */
  fallbacks: number;
  usage?: { input: number; output: number };
}

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const DEFAULT_MODELS: Record<'openai' | 'gemini', string> = {
  openai: 'gpt-4.1-mini',
  gemini: 'gemini-2.5-flash',
};

interface OpenAiResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { message?: string };
}

@Injectable()
export class ModelService {
  private readonly logger = new Logger(ModelService.name);
  private warnedAboutFake = false;

  constructor(private readonly config: ConfigService) {}

  /** Providers that can be tried, in order. Throws when none can serve. */
  providerChain(): ModelProvider[] {
    const configured = this.config.llmProvider;

    if (configured === 'fake') {
      this.assertFakeAllowed();
      return ['fake'];
    }

    const primary: 'openai' | 'gemini' = configured === 'gemini' ? 'gemini' : 'openai';
    const configuredFallback = this.config.llmFallbackProvider;
    const fallback: 'openai' | 'gemini' =
      configuredFallback !== primary
        ? configuredFallback
        : primary === 'openai'
          ? 'gemini'
          : 'openai';

    const usable = [primary, fallback].filter((provider) => Boolean(this.apiKey(provider)));

    if (usable.length) return usable;

    if (this.config.isProduction) {
      throw new Error('No chat provider is configured. Set OPENAI_API_KEY or GEMINI_API_KEY.');
    }

    if (!this.warnedAboutFake) {
      this.warnedAboutFake = true;
      this.logger.warn(
        'No chat provider key is set — using the deterministic dev model (not for guests).',
      );
    }
    return ['fake'];
  }

  get isFake(): boolean {
    return this.providerChain()[0] === 'fake';
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const chain = this.providerChain();
    const started = Date.now();
    let lastError: unknown;

    for (let index = 0; index < chain.length; index += 1) {
      const provider = chain[index];
      try {
        const result = await this.call(provider, request);
        return {
          ...result,
          latencyMs: Date.now() - started,
          fallbacks: index,
        };
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `${provider} completion failed${index + 1 < chain.length ? ', trying fallback' : ''}: ${
            (error as Error).message
          }`,
        );
      }
    }

    throw new Error(
      `All chat providers failed. Last error: ${(lastError as Error | undefined)?.message ?? 'unknown'}`,
    );
  }

  private async call(
    provider: ModelProvider,
    request: CompletionRequest,
  ): Promise<Omit<CompletionResult, 'latencyMs' | 'fallbacks'>> {
    if (provider === 'fake') {
      this.assertFakeAllowed();
      return { text: fakeCompletion(request), provider, model: 'fake-scripted-v1' };
    }

    if (provider === 'openai') return this.callOpenAi(request);
    return this.callGemini(request);
  }

  private async callOpenAi(
    request: CompletionRequest,
  ): Promise<Omit<CompletionResult, 'latencyMs' | 'fallbacks'>> {
    const apiKey = this.apiKey('openai');
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set.');

    const model = this.config.llmModel ?? DEFAULT_MODELS.openai;

    const payload = await withRetry(
      () =>
        fetchJson<OpenAiResponse>(
          OPENAI_URL,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model,
              messages: [
                { role: 'system', content: request.system },
                ...request.messages.map((message) => ({
                  role: message.role,
                  content: message.content,
                })),
              ],
              temperature: request.temperature ?? this.config.llmTemperature,
              max_completion_tokens: request.maxTokens ?? 500,
              ...(request.json ? { response_format: { type: 'json_object' } } : {}),
            }),
          },
          30_000,
        ),
      { attempts: 2, onRetry: (error, attempt) => this.logRetry('openai', error, attempt) },
    );

    if (payload.error?.message) throw new Error(`OpenAI: ${payload.error.message}`);

    const text = payload.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('OpenAI returned an empty completion.');

    return {
      text,
      provider: 'openai',
      model,
      usage: {
        input: payload.usage?.prompt_tokens ?? 0,
        output: payload.usage?.completion_tokens ?? 0,
      },
    };
  }

  private async callGemini(
    request: CompletionRequest,
  ): Promise<Omit<CompletionResult, 'latencyMs' | 'fallbacks'>> {
    const apiKey = this.apiKey('gemini');
    if (!apiKey) throw new Error('GEMINI_API_KEY is not set.');

    const model = this.config.llmModel ?? DEFAULT_MODELS.gemini;

    // Gemini has no system role in older revisions; systemInstruction is the
    // supported form across versions.
    const payload = await withRetry(
      () =>
        fetchJson<GeminiResponse>(
          `${GEMINI_BASE}/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: request.system }] },
              contents: request.messages.map((message) => ({
                role: message.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: message.content }],
              })),
              generationConfig: {
                temperature: request.temperature ?? this.config.llmTemperature,
                maxOutputTokens: request.maxTokens ?? 500,
                // The hot path wants a reply, not a reasoning trace.
                thinkingConfig: { thinkingBudget: 0 },
                ...(request.json ? { responseMimeType: 'application/json' } : {}),
              },
            }),
          },
          30_000,
        ),
      { attempts: 2, onRetry: (error, attempt) => this.logRetry('gemini', error, attempt) },
    );

    if (payload.error?.message) throw new Error(`Gemini: ${payload.error.message}`);

    const text = payload.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? '')
      .join('')
      .trim();
    if (!text) throw new Error('Gemini returned an empty completion.');

    return {
      text,
      provider: 'gemini',
      model,
      usage: {
        input: payload.usageMetadata?.promptTokenCount ?? 0,
        output: payload.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  }

  private apiKey(provider: 'openai' | 'gemini'): string | undefined {
    return provider === 'openai' ? this.config.openAiApiKey : this.config.geminiApiKey;
  }

  private assertFakeAllowed(): void {
    if (this.config.isProduction) {
      throw new Error(
        'The deterministic development model cannot run in production. Set a provider key.',
      );
    }
  }

  private logRetry(provider: string, error: unknown, attempt: number): void {
    this.logger.warn(`${provider} attempt ${attempt} failed: ${(error as Error).message}`);
  }
}
