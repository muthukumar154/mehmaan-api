import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { ModelService } from '../llm/model.service';
import { completeStructured } from '../llm/structured';
import { score, startTrace } from '../observability/tracing';
import { buildJudgePrompt, judgeSchema } from './judge';

export interface LiveReply {
  /** The trace of the turn being graded; null when it was not traced. */
  traceId: string | null;
  /** The Langfuse session of the graded turn; the grading joins it. */
  sessionId: string;
  message: string;
  reply: string;
  context: string;
  names: Array<string | null | undefined>;
}

/** Grades waiting for the model at once; above this a reply is not graded. */
const MAX_IN_FLIGHT = 2;

/**
 * Grades a sample of live knowledge answers after they are sent, with the same
 * criteria as the replay tool, and attaches the grades to the turn's trace.
 *
 * The grading call is its own trace, so a turn's cost and latency stay what
 * the guest's reply really took.
 */
@Injectable()
export class ReplyJudgeService {
  private readonly logger = new Logger(ReplyJudgeService.name);
  private inFlight = 0;

  constructor(
    private readonly models: ModelService,
    private readonly config: ConfigService,
  ) {}

  /** Never throws. Callers do not wait for it. */
  async grade(reply: LiveReply, random: () => number = Math.random): Promise<void> {
    const { traceId, names } = reply;
    if (!traceId || random() >= this.config.langfuseJudgeSampleRate) return;
    if (this.inFlight >= MAX_IN_FLIGHT) return;
    this.inFlight += 1;
    try {
      const prompt = buildJudgePrompt({ ...reply, staffReply: null });
      const verdict = await startTrace(
        {
          name: 'judge-reply',
          type: 'evaluator',
          input: { message: reply.message, reply: reply.reply },
          metadata: { gradedTraceId: traceId },
          sessionId: reply.sessionId,
          names,
        },
        async (trace) => {
          const result = await completeStructured({
            model: this.models,
            system: prompt.system,
            messages: prompt.messages,
            schema: judgeSchema,
            maxTokens: 200,
            temperature: 0,
          });
          trace.update({ output: result.value });
          return result.value;
        },
      );
      const comment = verdict.note;
      score({ traceId, name: 'judge_helpful', value: verdict.helpful, comment, names });
      score({ traceId, name: 'judge_grounded', value: verdict.grounded === 1, comment, names });
    } catch (error) {
      this.logger.warn(`Reply not graded: ${(error as Error).message}`);
    } finally {
      this.inFlight -= 1;
    }
  }
}
