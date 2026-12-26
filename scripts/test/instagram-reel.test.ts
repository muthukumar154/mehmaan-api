import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { FfmpegReelRenderer, ffmpegPath, reelArgs } from '../../src/retail/instagram/reel-renderer';

void test('reel ffmpeg args: 9:16 1080×1920, slow zoom, a silent audio track, fast start', () => {
  const args = reelArgs('in.jpg', 'out.mp4', 15);
  const filter = args[args.indexOf('-filter_complex') + 1];
  assert.match(filter, /zoompan=z='1\+0\.12\*on\/449'/);
  assert.match(filter, /s=1080x1920:fps=30/);
  assert.match(filter, /boxblur/);
  assert.ok(args.includes('anullsrc=channel_layout=stereo:sample_rate=44100'));
  assert.equal(args[args.indexOf('-t', args.indexOf('-map')) + 1], '15');
  assert.ok(args.includes('+faststart'));
  assert.equal(args.at(-1), 'out.mp4');
});

const binary = ffmpegPath();

void test(
  'a real 7 s render is 1080×1920 with one video and one audio stream',
  { skip: !binary },
  async () => {
    // A 4:5 test photo, made by ffmpeg itself.
    const photo = execFileSync(binary as string, [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=1080x1350:rate=1',
      '-frames:v',
      '1',
      '-f',
      'mjpeg',
      'pipe:1',
    ]);
    const video = await new FfmpegReelRenderer().render(photo, 7);
    assert.ok(video.length > 10_000);
    let info = '';
    try {
      execFileSync(binary as string, ['-hide_banner', '-i', 'pipe:0'], {
        input: video,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      // `ffmpeg -i` with no output exits 1 after printing the streams.
      info = String((error as { stderr?: Buffer }).stderr ?? '');
    }
    assert.match(info, /Duration: 00:00:07\.0/);
    assert.match(info, /Video: h264.*1080x1920/);
    assert.equal((info.match(/Stream #0:\d.*Audio: aac/g) ?? []).length, 1);
  },
);
