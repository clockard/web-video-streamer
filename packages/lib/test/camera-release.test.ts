import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Streamer } from '../src/index';

interface FakeTrack {
  kind: string;
  enabled: boolean;
  label: string;
  stopped: boolean;
  stop(): void;
  getSettings(): MediaTrackSettings;
}

const track = (kind: string, label: string, settings: MediaTrackSettings = {}): FakeTrack => {
  const t: FakeTrack = { kind, enabled: true, label, stopped: false, stop: () => void (t.stopped = true), getSettings: () => settings };
  return t;
};

function fakeStream(tracks: FakeTrack[]) {
  return {
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getTracks: () => tracks,
    addTrack: (t: FakeTrack) => tracks.push(t),
    removeTrack: (t: FakeTrack) => tracks.splice(tracks.indexOf(t), 1),
  } as unknown as MediaStream;
}

describe('releaseCameraWhenOff', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const nav = globalThis.navigator as Navigator & { mediaDevices?: unknown };
  const standIns: FakeTrack[] = [];
  let opened: FakeTrack[] = [];
  let failOpen = false;
  let savedDocument: unknown;

  beforeEach(() => {
    standIns.length = 0;
    opened = [];
    failOpen = false;
    savedDocument = g.document;
    // A canvas whose captureStream gives a fake "black" track.
    g.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ fillRect() {} }),
        captureStream: () => {
          const t = track('video', 'black');
          standIns.push(t);
          return { getVideoTracks: () => [t] };
        },
      }),
    };
    Object.defineProperty(nav, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          if (failOpen) throw Object.assign(new Error('busy'), { name: 'NotReadableError' });
          const cam = track('video', 'Camera', { width: 640, height: 360, deviceId: 'cam' });
          opened.push(cam);
          return { getVideoTracks: () => [cam] };
        },
      },
    });
  });

  afterEach(() => {
    g.document = savedDocument;
    delete (nav as { mediaDevices?: unknown }).mediaDevices;
  });

  function streaming() {
    const camera = track('video', 'Camera', { width: 640, height: 360, deviceId: 'cam' });
    const mic = track('audio', 'Mic');
    const stream = fakeStream([mic, camera]);
    const encoderTracks: unknown[] = [];
    const keyframeIntervals: number[] = [];
    const streamer = new Streamer({ deviceId: 'test', releaseCameraWhenOff: true });
    const s = streamer as unknown as { stream: MediaStream; encoder: unknown; frameSize: { width: number; height: number } };
    s.stream = stream;
    s.encoder = { detach: async () => {}, setTrack: (t: unknown) => encoderTracks.push(t), setKeyframeInterval: (ms: number) => keyframeIntervals.push(ms) };
    s.frameSize = { width: 640, height: 360 };
    return { streamer, stream, camera, encoderTracks, keyframeIntervals };
  }

  it('turning the camera off stops it and streams black frames; turning it on reopens it', async () => {
    const { streamer, stream, camera, encoderTracks, keyframeIntervals } = streaming();

    await streamer.setVideoEnabled(false);
    expect(camera.stopped).toBe(true); // the camera (and its light) is off
    expect(streamer.cameraReleased).toBe(true);
    expect(stream.getVideoTracks()).toEqual([standIns[0]]);
    expect(encoderTracks).toEqual([standIns[0]]);
    // As cheap as possible while off: rare keyframes (and tiny, 1 fps frames).
    expect(keyframeIntervals).toEqual([2000]);

    await streamer.setVideoEnabled(true);
    expect(opened).toHaveLength(1);
    expect(stream.getVideoTracks()).toEqual([opened[0]]);
    expect(encoderTracks.at(-1)).toBe(opened[0]);
    expect(standIns[0].stopped).toBe(true);
    expect(keyframeIntervals).toEqual([2000, 1000]); // back to normal
    expect(streamer.cameraReleased).toBe(false);
    expect(streamer.videoEnabled).toBe(true);
  });

  it('if the camera can’t be reopened, it stays released and reports the camera as off', async () => {
    const { streamer } = streaming();
    await streamer.setVideoEnabled(false);
    failOpen = true;
    const media: { video: boolean }[] = [];
    streamer.on('media', (m) => media.push(m));
    await expect(streamer.setVideoEnabled(true)).rejects.toThrow('busy');
    expect(streamer.videoEnabled).toBe(false);
    expect(streamer.cameraReleased).toBe(true);
    expect(media.map((m) => m.video)).toEqual([true, false]);
  });

  it('without the option, turning the camera off only disables the track', async () => {
    const camera = track('video', 'Camera');
    const streamer = new Streamer({ deviceId: 'test' });
    (streamer as unknown as { stream: MediaStream }).stream = fakeStream([camera]);
    await streamer.setVideoEnabled(false);
    expect(camera.enabled).toBe(false);
    expect(camera.stopped).toBe(false);
  });
});
