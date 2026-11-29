import { afterEach, describe, expect, it } from 'vitest';
import { FrameEncoder, fitSize } from '../src/encoder';
import { Streamer } from '../src/index';

describe('fitSize', () => {
  it('scales down to fit, keeping the aspect ratio, and never scales up', () => {
    expect(fitSize(3840, 2160, { width: 1920, height: 1080 })).toEqual({ width: 1920, height: 1080 });
    expect(fitSize(3440, 1440, { width: 1920, height: 1080 })).toEqual({ width: 1920, height: 804 });
    expect(fitSize(1280, 720, { width: 1920, height: 1080 })).toEqual({ width: 1280, height: 720 });
    expect(fitSize(1280, 720)).toEqual({ width: 1280, height: 720 });
  });
});

describe('Streamer with an external mediaStream', () => {
  it('uses the given stream (setting its content hint) instead of opening the camera', async () => {
    const track = { kind: 'video', enabled: true, contentHint: '', stop() {} } as unknown as MediaStreamTrack;
    const stream = { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] } as unknown as MediaStream;
    const streamer = new Streamer({ deviceId: 'screen', mediaStream: stream, contentHint: 'detail', audio: false });
    const opened = await (streamer as unknown as { openMedia(a: undefined): Promise<MediaStream> }).openMedia(undefined);
    expect(opened).toBe(stream);
    expect(track.contentHint).toBe('detail');
  });

  it('setCamera() does nothing with an external stream', async () => {
    const stream = { getVideoTracks: () => [], getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    const streamer = new Streamer({ deviceId: 'screen', mediaStream: stream });
    const warnings: string[] = [];
    streamer.on('warning', (w) => warnings.push(w));
    await streamer.setCamera({ facingMode: 'user' });
    expect(warnings[0]).toMatch(/external mediaStream/);
  });
});

describe('FrameEncoder minFps and maxSize', () => {
  const saved: Record<string, unknown> = {};
  const g = globalThis as unknown as Record<string, unknown>;
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) g[k] = v;
  });

  it('re-encodes the last frame of a still source (so keyframes keep coming) at the capped size', async () => {
    const encodes: { keyFrame: boolean }[] = [];
    const encodedSizes: string[] = [];
    class FakeCanvas {
      draws = 0;
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        return { drawImage: () => this.draws++ };
      }
    }
    const configs: VideoEncoderConfig[] = [];
    class FakeFrame {
      displayWidth: number;
      displayHeight: number;
      constructor(source: { displayWidth?: number; displayHeight?: number; width?: number; height?: number }) {
        this.displayWidth = source.displayWidth ?? source.width!;
        this.displayHeight = source.displayHeight ?? source.height!;
      }
      clone() {
        return new FakeFrame(this);
      }
      close() {}
    }
    class FakeEncoder {
      state = 'unconfigured';
      encodeQueueSize = 0;
      static isConfigSupported = async () => ({ supported: true });
      configure(c: VideoEncoderConfig) {
        configs.push(c);
        this.state = 'configured';
      }
      encode(f: FakeFrame, o: { keyFrame: boolean }) {
        encodes.push(o);
        encodedSizes.push(`${f.displayWidth}x${f.displayHeight}`);
      }
      async flush() {}
      close() {
        this.state = 'closed';
      }
    }
    // One 4K frame from the "screen", then nothing (a still picture).
    class FakeProcessor {
      readable = new ReadableStream({
        start(controller) {
          controller.enqueue(new FakeFrame({ displayWidth: 3840, displayHeight: 2160 }));
        },
      });
    }
    for (const k of ['VideoFrame', 'VideoEncoder', 'MediaStreamTrackProcessor', 'OffscreenCanvas']) saved[k] = g[k];
    g.VideoFrame = FakeFrame;
    g.OffscreenCanvas = FakeCanvas;
    g.VideoEncoder = FakeEncoder;
    g.MediaStreamTrackProcessor = FakeProcessor;

    const encoder = new FrameEncoder(
      {} as MediaStreamTrack,
      { fps: 30, minFps: 20, keyframeIntervalMs: 100, maxSize: { width: 1920, height: 1080 }, contentHint: 'detail' },
      () => {},
      (err) => {
        throw err;
      },
    );
    await encoder.start();
    await new Promise((r) => setTimeout(r, 450));
    await encoder.stop();

    expect(configs[0]).toMatchObject({ width: 1920, height: 1080, contentHint: 'detail' });
    // The 4K frames are scaled to the configured size before encoding, not left to the encoder.
    expect(new Set(encodedSizes)).toEqual(new Set(['1920x1080']));
    // The single source frame plus repeats roughly every 50 ms, with a keyframe at least every 100 ms.
    expect(encodes.length).toBeGreaterThanOrEqual(5);
    expect(encodes.filter((e) => e.keyFrame).length).toBeGreaterThanOrEqual(3);
  });
});
