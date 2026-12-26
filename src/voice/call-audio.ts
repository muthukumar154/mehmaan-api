import OpusScript from 'opusscript';
import { RtpHeader, RtpPacket } from 'werift';
import { FRAME_48K, down48to16, toBytes, toMono, toSamples, up24to48 } from './audio';

const FRAME_MS = 20;

/**
 * Turns the caller's Opus into 16 kHz PCM for Gemini, and Gemini's 24 kHz
 * PCM into Opus packets for the caller, one every 20 ms (silence between
 * replies, so the stream stays steady).
 */
export class CallAudio {
  private readonly decoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  private readonly encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP);
  private queue: Int16Array[] = [];
  private queued = 0;
  private timer: NodeJS.Timeout | null = null;
  private sequence = Math.floor(Math.random() * 65535);
  private timestamp = Math.floor(Math.random() * 2 ** 31);
  private readonly ssrc = Math.floor(Math.random() * 2 ** 31);
  private payloadType = 111;

  constructor(private readonly play: (packet: RtpPacket) => void) {}

  /** One RTP packet from the caller → 16 kHz PCM, or null if it can't be read. */
  hear(packet: RtpPacket): Buffer | null {
    this.payloadType = packet.header.payloadType;
    if (!packet.payload.length) return null;
    try {
      const stereo = toSamples(this.decoder.decode(packet.payload));
      return toBytes(down48to16(toMono(stereo)));
    } catch {
      return null;
    }
  }

  /** Queues Gemini's 24 kHz PCM to be played. */
  speak(pcm24: Buffer): void {
    const samples = up24to48(toSamples(pcm24));
    this.queue.push(samples);
    this.queued += samples.length;
  }

  /** The caller started talking over the reply: drop what is still queued. */
  interrupt(): void {
    this.queue = [];
    this.queued = 0;
  }

  /** Whether a reply is still being played. */
  get speaking(): boolean {
    return this.queued > 0;
  }

  start(): void {
    this.timer ??= setInterval(() => this.tick(), FRAME_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.decoder.delete();
    this.encoder.delete();
  }

  private tick(): void {
    const frame = this.take();
    const payload = this.encoder.encode(toBytes(frame), FRAME_48K);
    this.sequence = (this.sequence + 1) % 65536;
    this.timestamp = (this.timestamp + FRAME_48K) % 2 ** 32;
    this.play(
      new RtpPacket(
        new RtpHeader({
          payloadType: this.payloadType,
          sequenceNumber: this.sequence,
          timestamp: this.timestamp,
          ssrc: this.ssrc,
          marker: false,
        }),
        payload,
      ),
    );
  }

  /** The next 20 ms to play: queued speech, padded with silence. */
  private take(): Int16Array {
    const frame = new Int16Array(FRAME_48K);
    let filled = 0;
    while (filled < FRAME_48K && this.queue.length) {
      const head = this.queue[0];
      const count = Math.min(head.length, FRAME_48K - filled);
      frame.set(head.subarray(0, count), filled);
      filled += count;
      if (count === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(count);
    }
    this.queued = Math.max(0, this.queued - filled);
    return frame;
  }
}
