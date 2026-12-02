import { replyDecisionSchema } from '../../../src/agent/reply.schema';
import type { CompletionRequest, CompletionResult } from '../../../src/llm/model.service';
import {
  completeStructured,
  extractJsonObject,
  parseStructured,
  StructuredOutputError,
} from '../../../src/llm/structured';
import { assert, assertEqual } from '../assert';

const VALID = {
  reply: 'Breakfast is from 7:00 am.',
  intent: 'dining',
  confidence: 0.9,
  needsHuman: false,
  handoffReason: null,
  askedQuestion: null,
};

function completion(text: string): CompletionResult {
  return {
    text,
    provider: 'fake',
    model: 'scripted',
    latencyMs: 1,
    fallbacks: 0,
  };
}

export const structuredCase = {
  name: 'structured',
  async run(): Promise<void> {
    // Tolerates fenced JSON and prose around the object.
    assertEqual(
      extractJsonObject('Here you go:\n```json\n{"a":1}\n```\nThanks'),
      '{"a":1}',
      'fenced json extracted',
    );
    assertEqual(extractJsonObject('no object here'), null, 'no json returns null');
    assertEqual(extractJsonObject('{"a":{"b":2}}'), '{"a":{"b":2}}', 'nested object kept');

    const parsed = parseStructured(JSON.stringify(VALID), replyDecisionSchema);
    assertEqual(parsed.intent, 'dining', 'valid reply parsed');

    // Defaults are applied, unknown keys are ignored, bad values rejected.
    const defaults = parseStructured(
      JSON.stringify({ reply: 'Hello', intent: 'smalltalk', confidence: 0.5 }),
      replyDecisionSchema,
    );
    assertEqual(defaults.needsHuman, false, 'needsHuman defaults false');

    let rejected = false;
    try {
      parseStructured(JSON.stringify({ ...VALID, confidence: 1.5 }), replyDecisionSchema);
    } catch (error) {
      rejected = error instanceof StructuredOutputError;
    }
    assert(rejected, 'out-of-range confidence rejected');

    rejected = false;
    try {
      parseStructured('{"reply": ""}', replyDecisionSchema);
    } catch (error) {
      rejected = error instanceof StructuredOutputError;
    }
    assert(rejected, 'empty reply rejected');

    // One repair attempt when the model wraps or mangles JSON.
    const calls: string[] = [];
    const repairing = {
      complete: (request: CompletionRequest): Promise<CompletionResult> => {
        calls.push(request.messages.at(-1)?.content ?? '');
        return Promise.resolve(
          completion(calls.length === 1 ? 'Sorry, I cannot do JSON.' : JSON.stringify(VALID)),
        );
      },
    };

    const repaired = await completeStructured({
      model: repairing,
      system: 'system',
      messages: [{ role: 'user', content: 'breakfast?' }],
      schema: replyDecisionSchema,
    });

    assertEqual(repaired.repaired, true, 'repair attempted');
    assertEqual(repaired.value.reply, VALID.reply, 'repaired value');
    assertEqual(calls.length, 2, 'exactly two model calls');
    assert(calls[1].includes('rejected'), 'repair message explains the problem');

    // A second failure is an error, not a guessed reply.
    let failed = false;
    try {
      await completeStructured({
        model: { complete: () => Promise.resolve(completion('{"reply":')) },
        system: 'system',
        messages: [{ role: 'user', content: 'hello' }],
        schema: replyDecisionSchema,
      });
    } catch (error) {
      failed = error instanceof StructuredOutputError;
    }
    assert(failed, 'invalid output after repair throws');

    // A valid first answer costs exactly one call.
    let single = 0;
    const direct = await completeStructured({
      model: {
        complete: () => {
          single += 1;
          return Promise.resolve(completion(JSON.stringify(VALID)));
        },
      },
      system: 'system',
      messages: [{ role: 'user', content: 'hello' }],
      schema: replyDecisionSchema,
    });
    assertEqual(single, 1, 'valid output does not retry');
    assertEqual(direct.repaired, false, 'not marked repaired');
  },
};
