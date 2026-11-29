import { describe, expect, it } from 'vitest';
import { Streamer, type MediaEnabledState } from '../src/index';

const fakeTrack = (kind: 'audio' | 'video') => ({ kind, enabled: true, stop() {} }) as unknown as MediaStreamTrack;

function fakeStream(tracks: MediaStreamTrack[]) {
  return {
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getTracks: () => tracks,
    addTrack: (t: MediaStreamTrack) => tracks.push(t),
    removeTrack: (t: MediaStreamTrack) => tracks.splice(tracks.indexOf(t), 1),
  } as unknown as MediaStream;
}

/** A Streamer with a fake stream attached, as if start() had opened the camera and microphone. */
function streamerWithStream(options: { audioEnabled?: boolean; videoEnabled?: boolean } = {}) {
  const streamer = new Streamer({ deviceId: 'test', ...options });
  const audio = fakeTrack('audio');
  const video = fakeTrack('video');
  streamer.stream = fakeStream([audio, video]);
  (streamer as unknown as { applyEnabled(): void }).applyEnabled();
  return { streamer, audio, video };
}

describe('Streamer audio/video enabled', () => {
  it('defaults to enabled', () => {
    const { streamer, audio, video } = streamerWithStream();
    expect(streamer.audioEnabled).toBe(true);
    expect(streamer.videoEnabled).toBe(true);
    expect(audio.enabled).toBe(true);
    expect(video.enabled).toBe(true);
  });

  it('applies the initial options to the tracks', () => {
    const { audio, video } = streamerWithStream({ audioEnabled: false, videoEnabled: false });
    expect(audio.enabled).toBe(false);
    expect(video.enabled).toBe(false);
  });

  it('toggles track.enabled and emits media events only on change', () => {
    const { streamer, audio, video } = streamerWithStream();
    const events: MediaEnabledState[] = [];
    streamer.on('media', (e) => events.push(e));

    streamer.setAudioEnabled(false);
    expect(audio.enabled).toBe(false);
    expect(video.enabled).toBe(true);
    streamer.setAudioEnabled(false);
    streamer.setVideoEnabled(false);
    expect(video.enabled).toBe(false);
    streamer.setAudioEnabled(true);
    expect(audio.enabled).toBe(true);

    expect(events).toEqual([
      { audio: false, video: true },
      { audio: false, video: false },
      { audio: true, video: false },
    ]);
  });

  it('can be set before start', () => {
    const streamer = new Streamer({ deviceId: 'test' });
    streamer.setVideoEnabled(false);
    expect(streamer.videoEnabled).toBe(false);
  });

  it('keeps the camera off across a track replacement (camera switch)', async () => {
    const { streamer, video } = streamerWithStream();
    streamer.setVideoEnabled(false);
    const next = fakeTrack('video');
    await (streamer as unknown as { useTrack(s: MediaStream, o: MediaStreamTrack, t: MediaStreamTrack): Promise<void> }).useTrack(
      streamer.stream!,
      video,
      next,
    );
    expect(streamer.stream!.getVideoTracks()).toEqual([next]);
    expect(next.enabled).toBe(false);
  });
});
