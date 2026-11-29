import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlayer, type PlayerState } from '../src/player';

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  binaryType = '';
  onmessage?: (e: unknown) => void;
  onclose?: (e: { code: number; reason: string }) => void;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {
    this.readyState = 3;
  }
}

/** A WebTransport session the relay refuses: no reply line, then closed with `closeCode`. */
function refusingWebTransport(closeCode: number) {
  return class {
    ready = Promise.resolve();
    closed = Promise.resolve({ closeCode, reason: 'refused' });
    async createBidirectionalStream() {
      return {
        writable: new WritableStream<Uint8Array>(),
        readable: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      };
    }
    close() {}
  };
}

const g = globalThis as unknown as Record<string, unknown>;
const saved: Record<string, unknown> = {};

function player(options: { webTransportUrl?: string } = {}) {
  const p = createPlayer({
    url: 'wss://relay.test/watch?device=cam&token=t',
    canvas: { getContext: () => ({}) } as unknown as HTMLCanvasElement,
    audio: false,
    ...options,
  });
  const states: PlayerState[] = [];
  const errors: Error[] = [];
  p.on('state', (s) => states.push(s));
  p.on('error', (e) => errors.push(e));
  p.on('warning', () => {});
  return { p, states, errors };
}

describe('StreamPlayer close handling', () => {
  beforeEach(() => {
    for (const k of ['WebSocket', 'WebTransport', 'VideoDecoder']) saved[k] = g[k];
    g.WebSocket = FakeWebSocket;
    g.VideoDecoder = class {};
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const [k, v] of Object.entries(saved)) g[k] = v;
  });

  it('stops for good when replaced by a newer session with the same token (4001), instead of fighting it', () => {
    const { p, states, errors } = player();
    p.start();
    FakeWebSocket.instances[0].onclose!({ code: 4001, reason: 'replaced by a newer session' });
    vi.advanceTimersByTime(10_000);
    expect(states.at(-1)).toBe('error');
    expect(errors[0].message).toMatch(/replaced/);
    expect(FakeWebSocket.instances).toHaveLength(1);
    p.stop();
  });

  it('still reconnects after an ordinary disconnect', () => {
    const { p } = player();
    p.start();
    FakeWebSocket.instances[0].onclose!({ code: 1006, reason: '' });
    vi.advanceTimersByTime(2500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    p.stop();
  });

  it('falls back to WebSocket when the WebTransport relay refuses with a non-final code (e.g. 1013, at capacity)', async () => {
    g.WebTransport = refusingWebTransport(1013);
    const { p, states } = player({ webTransportUrl: 'https://relay.test:4433/watch' });
    p.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain('token=t');
    expect(states).not.toContain('error');
    p.stop();
  });

  it('treats a WebTransport refusal with a final code (1008) as final', async () => {
    g.WebTransport = refusingWebTransport(1008);
    const { p, states } = player({ webTransportUrl: 'https://relay.test:4433/watch' });
    p.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(states.at(-1)).toBe('error');
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});
