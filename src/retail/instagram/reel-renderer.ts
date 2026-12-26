import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REEL_SIZE } from './publish-rules';

/**
 * Turns a post's photo into the video of a photo-with-music Reel: 1080×1920,
 * 30 fps, H.264, a slow zoom from 1.00× to 1.12×, the photo over a blurred copy
 * of itself when it isn't 9:16. The audio track is silent; Instagram adds the
 * song (Audio API) when it publishes. Uses the ffmpeg binary that the
 * `ffmpeg-static` package downloads at install, on Mac and in the Linux image.
 */
export interface ReelRenderer {
  render(photo: Buffer, seconds: number): Promise<Buffer>;
}

export const REEL_RENDERER = Symbol('REEL_RENDERER');

/** How far the slow zoom goes by the last frame. */
export const REEL_ZOOM = 0.12;

/** ffmpeg's arguments. Pure; exported for tests. */
export function reelArgs(input: string, output: string, seconds: number): string[] {
  const { width: w, height: h, fps } = REEL_SIZE;
  const frames = seconds * fps;
  // zoompan rounds its crop to whole pixels; working at 1.5× keeps the zoom smooth.
  const big = `${w * 1.5}:${h * 1.5}`;
  const filter = [
    `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=40:4,setsar=1[bg]`,
    `[0:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,setsar=1[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,scale=${big},` +
      `zoompan=z='1+${REEL_ZOOM}*on/${frames - 1}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'` +
      `:d=${frames}:s=${w}x${h}:fps=${fps},format=yuv420p[v]`,
  ].join(';');
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    input,
    '-f',
    'lavfi',
    '-t',
    String(seconds),
    '-i',
    'anullsrc=channel_layout=stereo:sample_rate=44100',
    '-filter_complex',
    filter,
    '-map',
    '[v]',
    '-map',
    '1:a',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-profile:v',
    'high',
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-t',
    String(seconds),
    '-movflags',
    '+faststart',
    output,
  ];
}

/** The bundled binary's path, or null when the package didn't download it. */
export function ffmpegPath(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS package, a path string
    const path = require('ffmpeg-static') as string | null;
    return path || null;
  } catch {
    return null;
  }
}

@Injectable()
export class FfmpegReelRenderer implements ReelRenderer {
  private readonly logger = new Logger(FfmpegReelRenderer.name);

  async render(photo: Buffer, seconds: number): Promise<Buffer> {
    const binary = ffmpegPath();
    if (!binary) throw new Error('ffmpeg is not installed');
    const dir = await mkdtemp(join(tmpdir(), 'reel-'));
    const input = join(dir, 'photo.jpg');
    const output = join(dir, 'reel.mp4');
    const started = Date.now();
    try {
      await writeFile(input, photo);
      await new Promise<void>((resolve, reject) => {
        execFile(
          binary,
          reelArgs(input, output, seconds),
          { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
          (error, _stdout, stderr) =>
            error ? reject(new Error(`${error.message} ${String(stderr).slice(-500)}`)) : resolve(),
        );
      });
      const video = await readFile(output);
      this.logger.log(
        `Rendered a ${seconds}s Reel (${Math.round(video.length / 1024)} KB) in ${Date.now() - started} ms`,
      );
      return video;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
