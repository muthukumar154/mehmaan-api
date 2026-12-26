import { Logger } from '@nestjs/common';
import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { VOICE_TOOLS } from './voice-tools';

export interface LiveHandlers {
  /** 24 kHz PCM to play. */
  audio: (pcm24: Buffer) => void;
  /** The caller talked over the reply. */
  interrupted: () => void;
  tool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Transcript lines, for the call log. */
  heard: (text: string) => void;
  said: (text: string) => void;
  closed: (reason: string) => void;
}

/** One Gemini Live conversation: it hears the caller, calls tools, and talks back. */
export class LiveSession {
  private readonly logger = new Logger(LiveSession.name);
  private session: Session | null = null;
  private open = false;

  constructor(
    private readonly callId: string,
    private readonly handlers: LiveHandlers,
  ) {}

  async connect(input: { apiKey: string; model: string; instructions: string }): Promise<void> {
    const ai = new GoogleGenAI({
      apiKey: input.apiKey,
      // The SDK's default version has no Live endpoint for API keys (404).
      httpOptions: { apiVersion: 'v1beta' },
    });
    this.session = await ai.live.connect({
      model: input.model,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction: input.instructions,
        tools: [{ functionDeclarations: VOICE_TOOLS }],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
      callbacks: {
        onopen: () => {
          this.open = true;
        },
        onmessage: (message) => void this.receive(message),
        onerror: (event: unknown) =>
          this.logger.warn(
            `Call ${this.callId}: Gemini error ${(event as { message?: string }).message ?? 'unknown'}`,
          ),
        onclose: (event) => {
          this.open = false;
          this.handlers.closed(event.reason || `closed (${event.code})`);
        },
      },
    });
    this.open = true;
  }

  /** 16 kHz PCM from the caller. */
  hear(pcm16: Buffer): void {
    if (!this.open || !this.session) return;
    this.session.sendRealtimeInput({
      audio: { data: pcm16.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
    });
  }

  /** Makes the agent speak first: the greeting. */
  prompt(text: string): void {
    this.session?.sendClientContent({
      turns: [{ role: 'user', parts: [{ text }] }],
      turnComplete: true,
    });
  }

  close(): void {
    this.open = false;
    try {
      this.session?.close();
    } catch {
      // Already closed.
    }
  }

  private async receive(message: LiveServerMessage): Promise<void> {
    const content = message.serverContent;
    if (content?.interrupted) this.handlers.interrupted();
    for (const part of content?.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) this.handlers.audio(Buffer.from(part.inlineData.data, 'base64'));
    }
    if (content?.inputTranscription?.text) this.handlers.heard(content.inputTranscription.text);
    if (content?.outputTranscription?.text) this.handlers.said(content.outputTranscription.text);

    const calls = message.toolCall?.functionCalls ?? [];
    if (!calls.length) return;
    const responses = await Promise.all(
      calls.map(async (call) => {
        const name = call.name ?? '';
        let response: Record<string, unknown>;
        try {
          response = await this.handlers.tool(name, call.args ?? {});
        } catch (error) {
          this.logger.warn(`Call ${this.callId}: tool ${name} failed: ${(error as Error).message}`);
          response = { error: 'This could not be checked right now.' };
        }
        return { id: call.id, name, response };
      }),
    );
    if (this.open) this.session?.sendToolResponse({ functionResponses: responses });
  }
}
