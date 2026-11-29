import { quicheLoaded, WebTransport } from '@fails-components/webtransport';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generateSelfSignedCertificate, type ServerCertificate } from '../src/cert';
import { AccessControl } from '../src/grants';
import { startRelay } from '../src/server';
import { REPLACED_CLOSE_CODE, StreamRegistry } from '../src/streams';
import { WATCH_PATH } from '../src/watch';
import { createWebTransportRelay } from '../src/webtransport';

const waitFor = async (cond: () => boolean, what: string, ms = 3000) => {
  for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

describe('AccessControl.admit', () => {
  const allowAll = new AccessControl({ authorize: (r) => r.token !== 'nope', adminToken: 'admin', maxSessionsPerDevice: 2 });

  it('refuses what authorize refuses', () => {
    expect(allowAll.admit({ action: 'watch', deviceId: 'd', token: 'nope' }, () => {})).toBeUndefined();
  });

  it('tracks a session as soon as it is admitted, so revoke() reaches one still being set up', () => {
    const closes: number[] = [];
    const release = allowAll.admit({ action: 'watch', deviceId: 'd', token: 't1' }, (code) => closes.push(code));
    expect(release).toBeTypeOf('function');
    expect(allowAll.revoke('t1')).toBe(1);
    expect(closes).toEqual([1008]);
  });

  it('keeps at most maxSessionsPerDevice per token, action and device, closing the oldest', () => {
    const closed: string[] = [];
    const open = (name: string, deviceId = 'd', action: 'watch' | 'publish' = 'watch') =>
      allowAll.admit({ action, deviceId, token: 't2' }, (code) => closed.push(`${name}:${code}`));
    open('a');
    open('b');
    open('other-device', 'e');
    open('publish', 'd', 'publish');
    expect(closed).toEqual([]);
    open('c');
    expect(closed).toEqual([`a:${REPLACED_CLOSE_CODE}`]);
    // a, b-replaced... the rest are still tracked: b, c, other-device, publish.
    expect(allowAll.revoke('t2')).toBe(4);
  });

  it('does not limit the admin token', () => {
    const closed: number[] = [];
    for (let i = 0; i < 5; i++) allowAll.admit({ action: 'watch', deviceId: 'd', token: 'admin' }, (code) => closed.push(code));
    expect(closed).toEqual([]);
  });
});

describe('publish bitrate limit', () => {
  it('drops what a publisher sends beyond maxBitrate (2 s burst)', () => {
    const registry = new StreamRegistry({ allow: ['127.0.0.1:*'], maxBitrate: 8000 }); // 1000 bytes/s → 2000 byte burst
    registry.setTarget('dev', '127.0.0.1:9');
    let received = 0;
    registry.subscribe('dev', { data: (d) => (received += d.byteLength), status() {}, end() {} });
    const session = registry.attach({ deviceId: 'dev', transport: 'test', close() {} });
    for (let i = 0; i < 10; i++) session.send(new Uint8Array(500));
    expect(received).toBe(2000);
    session.detach();
    registry.close();
  });

  it('logs the overrun at most every BITRATE_LOG_INTERVAL_MS, even for a publisher hovering at the limit', () => {
    vi.useFakeTimers();
    try {
      const logs: string[] = [];
      const registry = new StreamRegistry({ allow: ['127.0.0.1:*'], maxBitrate: 8000, log: (m) => logs.push(m) });
      registry.setTarget('dev', '127.0.0.1:9');
      const session = registry.attach({ deviceId: 'dev', transport: 'test', close() {} });
      session.send(new Uint8Array(2000)); // use up the burst
      // 30 s just over the limit: every 100 ms, one datagram that fits and one that doesn't.
      for (let t = 0; t < 300; t++) {
        vi.advanceTimersByTime(100);
        session.send(new Uint8Array(100));
        session.send(new Uint8Array(100));
      }
      const overruns = logs.filter((m) => m.includes('faster than'));
      expect(overruns.length).toBeGreaterThanOrEqual(3);
      expect(overruns.length).toBeLessThanOrEqual(4);
      expect(overruns[1]).toMatch(/dropped [\d.]+ kB in the last 10 s/);
      session.detach();
      registry.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WebSocket limits', () => {
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let base: string;

  beforeAll(async () => {
    relay = await startRelay({
      port: 0,
      host: '127.0.0.1',
      allow: ['127.0.0.1:*'],
      authorize: (r) => r.token === 'ok',
    });
    base = `ws://127.0.0.1:${relay.port}`;
    relay.registry.setTarget('room.a', '127.0.0.1:9');
  });

  afterAll(() => relay?.close());

  function socket(url: string) {
    const ws = new WebSocket(url);
    const state = { opened: false, code: undefined as number | undefined, messages: 0 };
    ws.on('open', () => (state.opened = true));
    ws.on('message', () => state.messages++);
    ws.on('close', (code) => (state.code = code));
    ws.on('error', () => {});
    return { ws, state };
  }

  it('closes a publisher that sends an oversized message', async () => {
    const pub = socket(`${base}/?device=room.a&token=ok`);
    await waitFor(() => pub.state.opened, 'publisher open');
    pub.ws.send(Buffer.alloc(2 * 1024 * 1024));
    await waitFor(() => pub.state.code !== undefined, 'publisher closed');
    expect(pub.state.code).toBe(1009);
  });

  it('lets one token watch a device at most twice at once (by default), replacing the oldest', async () => {
    const watches: ReturnType<typeof socket>[] = [];
    // One at a time, so the server sees them in this order (each gets its status message once set up).
    for (let i = 0; i < 3; i++) {
      const w = socket(`${base}${WATCH_PATH}?device=room.a&token=ok`);
      watches.push(w);
      await waitFor(() => w.state.messages > 0, `watch ${i} set up`);
    }
    await waitFor(() => watches[0].state.code !== undefined, 'oldest replaced');
    expect(watches[0].state.code).toBe(REPLACED_CLOSE_CODE);
    expect(watches[1].state.code).toBeUndefined();
    expect(watches[2].state.code).toBeUndefined();
    watches.forEach((w) => w.ws.terminate());
  });
});

describe('WebTransport session limits', () => {
  let cert: ServerCertificate;
  let relay: Awaited<ReturnType<typeof createWebTransportRelay>>;
  let url: string;
  const open: WebTransport[] = [];

  beforeAll(async () => {
    await quicheLoaded;
    cert = await generateSelfSignedCertificate(['127.0.0.1']);
    relay = await createWebTransportRelay({
      port: 0,
      host: '127.0.0.1',
      cert: cert.cert,
      privateKey: cert.privateKey,
      registry: new StreamRegistry({ allow: ['127.0.0.1:*'] }),
      maxSessionsPerIp: 2,
      requestTimeoutMs: 400,
    });
    url = `https://127.0.0.1:${relay.address()!.port}${WATCH_PATH}`;
  });

  afterAll(() => {
    open.forEach((wt) => wt.close());
    relay?.close();
  });

  function connect() {
    const wt = new WebTransport(url, { serverCertificateHashes: [{ algorithm: 'sha-256', value: Buffer.from(cert.sha256, 'base64') }] });
    open.push(wt);
    const state = { code: undefined as number | undefined };
    void wt.closed.then(
      (info) => (state.code = (info as { closeCode?: number })?.closeCode ?? 0),
      () => (state.code ??= -1),
    );
    void wt.ready.catch(() => {});
    return { wt, state };
  }

  it('closes a session that never sends its request, and caps sessions per IP', async () => {
    const idle = [connect(), connect()];
    await Promise.all(idle.map((s) => s.wt.ready));
    const third = connect();
    await waitFor(() => third.state.code !== undefined, 'third session refused');
    expect(third.state.code).toBe(1013);
    expect(idle.every((s) => s.state.code === undefined)).toBe(true);

    await waitFor(() => idle.every((s) => s.state.code !== undefined), 'idle sessions timed out');
    expect(idle.map((s) => s.state.code)).toEqual([1008, 1008]);

    // Their slots are free again.
    const later = connect();
    await later.wt.ready;
    expect(later.state.code).toBeUndefined();
  });
});
