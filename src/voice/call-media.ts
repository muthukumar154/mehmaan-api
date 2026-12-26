import { Logger } from '@nestjs/common';
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, type RtpPacket } from 'werift';

/** Public STUN only: free, and enough when the far side has public addresses. */
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const GATHER_TIMEOUT_MS = 5_000;

/**
 * One call's WebRTC side: answers WhatsApp's SDP offer and carries Opus
 * audio both ways. `onAudio` gets each RTP packet from the caller; `send`
 * plays one to them.
 */
export class CallMedia {
  private readonly logger = new Logger(CallMedia.name);
  private readonly pc = new RTCPeerConnection({
    iceServers: ICE_SERVERS,
    codecs: {
      audio: [new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2 })],
    },
  });
  private readonly outgoing = new MediaStreamTrack({ kind: 'audio' });
  private packetsIn = 0;

  constructor(
    private readonly callId: string,
    private readonly onAudio: (packet: RtpPacket) => void,
  ) {
    this.pc.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((packet) => {
        this.packetsIn += 1;
        if (this.packetsIn === 1) this.logger.log(`Call ${callId}: caller audio arriving`);
        this.onAudio(packet);
      });
    });
    this.pc.connectionStateChange.subscribe((state) =>
      this.logger.log(`Call ${callId}: connection ${state}`),
    );
  }

  /** Our SDP answer to WhatsApp's offer, with every ICE candidate in it. */
  async answer(offer: string): Promise<string> {
    this.pc.addTransceiver(this.outgoing, { direction: 'sendrecv' });
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offer });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    if (this.pc.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, GATHER_TIMEOUT_MS);
        this.pc.iceGatheringStateChange.subscribe((state) => {
          if (state === 'complete') {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    }
    const sdp = this.pc.localDescription?.sdp;
    if (!sdp) throw new Error('No local SDP');
    return sdp;
  }

  /** Plays one Opus RTP packet to the caller. */
  send(packet: RtpPacket): void {
    this.outgoing.writeRtp(packet);
  }

  get received(): number {
    return this.packetsIn;
  }

  async close(): Promise<void> {
    await this.pc.close().catch(() => undefined);
  }
}
