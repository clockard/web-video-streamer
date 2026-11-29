import { afterEach, describe, expect, it } from 'vitest';
import { listMicrophones } from '../src/audio';
import { Streamer } from '../src/index';
import { LevelMeter, rms } from '../src/levels';

describe('rms', () => {
  it('is 0 for silence and ~0.707 for a full-scale sine, over all channels', () => {
    expect(rms([new Float32Array(480)])).toBe(0);
    const sine = Float32Array.from({ length: 4800 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000));
    expect(rms([sine])).toBeCloseTo(Math.SQRT1_2, 2);
    expect(rms([sine, new Float32Array(4800)])).toBeCloseTo(0.5, 2);
    expect(rms([])).toBe(0);
  });
});

describe('LevelMeter', () => {
  it('rises at once, halves every half-life, and reaches 0 when audio stops', () => {
    let now = 0;
    const meter = new LevelMeter(100, () => now);
    expect(meter.level).toBe(0);
    meter.push(0.6);
    expect(meter.level).toBeCloseTo(0.6);
    now = 100;
    expect(meter.level).toBeCloseTo(0.3);
    meter.push(0.1); // quieter than the decayed level: keeps decaying from it
    expect(meter.level).toBeCloseTo(0.3);
    meter.push(0.9); // louder: jumps up
    expect(meter.level).toBeCloseTo(0.9);
    now = 2000;
    expect(meter.level).toBe(0);
  });
});

describe('microphones', () => {
  const nav = globalThis.navigator as Navigator & { mediaDevices?: unknown };
  const original = Object.getOwnPropertyDescriptor(nav, 'mediaDevices');
  afterEach(() => {
    if (original) Object.defineProperty(nav, 'mediaDevices', original);
    else delete (nav as { mediaDevices?: unknown }).mediaDevices;
  });

  const fakeAudioTrack = (deviceId: string) => {
    const track = { kind: 'audio', enabled: true, label: `Mic ${deviceId}`, stopped: false, getSettings: () => ({ deviceId }), stop() {} };
    track.stop = () => void (track.stopped = true);
    return track;
  };

  it('listMicrophones lists audio inputs only', async () => {
    Object.defineProperty(nav, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [
          { kind: 'audioinput', deviceId: 'a', label: 'Headset' },
          { kind: 'videoinput', deviceId: 'v', label: 'Camera' },
          { kind: 'audiooutput', deviceId: 'o', label: 'Speakers' },
          { kind: 'audioinput', deviceId: '', label: '' },
        ],
      },
    });
    expect(await listMicrophones()).toEqual([{ id: 'a', label: 'Headset' }]);
  });

  it('setMicrophone swaps the track live, keeping the encoder and the mute state', async () => {
    const requested: MediaStreamConstraints[] = [];
    const fresh = fakeAudioTrack('usb');
    Object.defineProperty(nav, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async (c: MediaStreamConstraints) => (requested.push(c), { getAudioTracks: () => [fresh] }) },
    });
    const old = fakeAudioTrack('builtin');
    const tracks: unknown[] = [old, { kind: 'video', enabled: true, stop() {} }];
    const stream = {
      getAudioTracks: () => tracks.filter((t) => (t as { kind: string }).kind === 'audio'),
      getVideoTracks: () => tracks.filter((t) => (t as { kind: string }).kind === 'video'),
      getTracks: () => tracks,
      addTrack: (t: unknown) => tracks.push(t),
      removeTrack: (t: unknown) => tracks.splice(tracks.indexOf(t), 1),
    } as unknown as MediaStream;
    const swapped: unknown[] = [];
    const pipeline = { sampleRate: 44100, level: 0.5, setTrack: (t: unknown) => swapped.push(t) };

    const streamer = new Streamer({ deviceId: 'test', audioEnabled: false });
    const internals = streamer as unknown as { stream: MediaStream; audio: unknown };
    internals.stream = stream;
    internals.audio = pipeline;
    const events: unknown[] = [];
    streamer.on('microphone', (m) => events.push(m));

    await streamer.setMicrophone('usb');

    expect(swapped).toEqual([fresh]);
    expect(old.stopped).toBe(true);
    expect(stream.getAudioTracks()).toEqual([fresh]);
    expect(fresh.enabled).toBe(false); // was muted: stays muted
    expect(events).toEqual([{ id: 'usb', label: 'Mic usb' }]);
    expect(streamer.microphone).toEqual({ id: 'usb', label: 'Mic usb' });
    const audio = requested[0].audio as MediaTrackConstraints;
    expect(audio.deviceId).toEqual({ exact: 'usb' });
    expect(audio.sampleRate).toEqual({ ideal: 44100 });
    // Muted: no level reported.
    expect(streamer.audioLevel).toBe(0);
  });

  it('setMicrophone calls run one at a time, so the last call wins even if an earlier microphone opens slower', async () => {
    const delays: Record<string, number> = { slow: 50, fast: 0 };
    Object.defineProperty(nav, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async (c: MediaStreamConstraints) => {
          const id = ((c.audio as MediaTrackConstraints).deviceId as { exact: string }).exact;
          await new Promise((r) => setTimeout(r, delays[id]));
          return { getAudioTracks: () => [fakeAudioTrack(id)] };
        },
      },
    });
    const tracks: unknown[] = [fakeAudioTrack('builtin')];
    const stream = {
      getAudioTracks: () => tracks,
      getVideoTracks: () => [],
      addTrack: (t: unknown) => tracks.push(t),
      removeTrack: (t: unknown) => tracks.splice(tracks.indexOf(t), 1),
    } as unknown as MediaStream;
    const streamer = new Streamer({ deviceId: 'test' });
    const internals = streamer as unknown as { stream: MediaStream; audio: unknown };
    internals.stream = stream;
    internals.audio = { sampleRate: 48000, level: 0, setTrack() {} };

    await Promise.all([streamer.setMicrophone('slow'), streamer.setMicrophone('fast')]);

    expect(streamer.microphone?.id).toBe('fast');
    expect(tracks).toHaveLength(1);
  });

  it('setMicrophone before streaming applies at the next start', async () => {
    const streamer = new Streamer({ deviceId: 'test' });
    await streamer.setMicrophone('later');
    expect((streamer as unknown as { options: { audio: { microphoneId?: string } } }).options.audio.microphoneId).toBe('later');
  });
});

describe('dropAudioWhenMuted', () => {
  function withPipeline(options: { dropAudioWhenMuted?: boolean; audioEnabled?: boolean }) {
    const paused: boolean[] = [];
    const streamer = new Streamer({ deviceId: 'test', ...options });
    (streamer as unknown as { audio: unknown }).audio = { setPaused: (p: boolean) => paused.push(p), level: 0 };
    return { streamer, paused };
  }

  it('pauses the audio pipeline while muted (nothing is sent), and resumes on unmute', () => {
    const { streamer, paused } = withPipeline({ dropAudioWhenMuted: true });
    streamer.setAudioEnabled(false);
    streamer.setAudioEnabled(true);
    expect(paused).toEqual([true, false]);
  });

  it('without the option, muting keeps sending (silence)', () => {
    const { streamer, paused } = withPipeline({});
    streamer.setAudioEnabled(false);
    expect(paused).toEqual([false]);
  });
});
