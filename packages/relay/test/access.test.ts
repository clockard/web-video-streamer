import { quicheLoaded, WebTransport } from '@fails-components/webtransport';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { AccessRequest } from '../src/grants';
import { startRelay } from '../src/server';

/**
 * startRelay({ authorize }): tokens decide who may publish and watch, over WebSocket and
 * WebTransport, and revoke(token) ends a token's sessions.
 */
describe('authorize and revoke', () => {
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let ws: string;
  let wtBase: string;
  const requests: AccessRequest[] = [];
  // token → [device it may publish, devices it may watch]
  const grants: Record<string, { publish: string; watch: string[] }> = {
    alice: { publish: 'room.alice', watch: ['room.bob'] },
    bob: { publish: 'room.bob', watch: ['room.alice'] },
  };
  const open: { close(): void }[] = [];

  beforeAll(async () => {
    await quicheLoaded;
    relay = await startRelay({
      port: 0,
      host: '127.0.0.1',
      webTransportPort: 0,
      hostnames: ['127.0.0.1'],
      allow: ['127.0.0.1:*'],
      adminToken: 'admin',
      authorize(req) {
        requests.push(req);
        const grant = req.token ? grants[req.token] : undefined;
        if (!grant) return false;
        return req.action === 'publish' ? grant.publish === req.deviceId : grant.watch.includes(req.deviceId);
      },
    });
    ws = `ws://127.0.0.1:${relay.port}`;
    wtBase = `https://127.0.0.1:${relay.webTransportPort}`;
    relay.registry.setTarget('room.alice', '127.0.0.1:9');
    relay.registry.setTarget('room.bob', '127.0.0.1:9');
  });

  afterAll(() => {
    open.forEach((c) => c.close());
    relay?.close();
  });

  const waitFor = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    if (!cond()) throw new Error(`timed out waiting for ${what}`);
  };

  /** A WebSocket client that records its close code and whether it opened. */
  function socket(url: string) {
    const sock = new WebSocket(url);
    const state = { opened: false, code: undefined as number | undefined, messages: 0 };
    sock.on('open', () => (state.opened = true));
    sock.on('message', () => state.messages++);
    sock.on('close', (code) => (state.code = code));
    sock.on('error', () => {});
    open.push({ close: () => sock.terminate() });
    return { sock, state };
  }

  /** A WebTransport session that sends one JSON request and records the reply and close code. */
  async function session(path: string, request: object) {
    const wt = new WebTransport(`${wtBase}${path}`, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: Buffer.from(relay.certificate!.sha256, 'base64') }],
    });
    open.push({ close: () => wt.close() });
    await wt.ready;
    const state = { reply: undefined as { ok?: boolean; error?: string } | undefined, code: undefined as number | undefined };
    void wt.closed.then(
      (info) => (state.code = (info as { closeCode?: number })?.closeCode ?? 0),
      () => (state.code ??= -1),
    );
    const control = await wt.createBidirectionalStream();
    await control.writable.getWriter().write(new TextEncoder().encode(`${JSON.stringify(request)}\n`));
    const { value } = await control.readable.getReader().read();
    if (value) state.reply = JSON.parse(new TextDecoder().decode(value).split('\n')[0]) as { ok?: boolean; error?: string };
    return { wt, state };
  }

  it('refuses WebSocket publishing without a token, with a wrong token, or for another device', async () => {
    for (const query of ['device=room.alice', 'device=room.alice&token=nope', 'device=room.alice&token=bob', 'device=unknown&token=alice']) {
      const { state } = socket(`${ws}/?${query}`);
      await waitFor(() => state.code !== undefined, `close for ${query}`);
      expect(state.code).toBe(1008);
    }
    expect(relay.registry.info('unknown')).toBeUndefined();
  });

  it('refuses WebSocket watching without the right token; the admin token still works', async () => {
    for (const query of ['device=room.alice', 'device=room.alice&token=alice']) {
      const { state } = socket(`${ws}/watch?${query}`);
      await waitFor(() => state.code !== undefined, `close for ${query}`);
      expect(state.code).toBe(1008);
    }
    const admin = socket(`${ws}/watch?device=room.alice&token=admin`);
    await waitFor(() => admin.state.messages > 0, 'admin status');
    admin.sock.close();
  });

  it('refuses WebTransport publishing and watching without the right token', async () => {
    const publish = await session('/stream', { device: 'room.alice', mode: 'datagram', token: 'bob' });
    await waitFor(() => publish.state.code !== undefined, 'publish close');
    expect(publish.state.reply).toEqual({ error: 'forbidden' });
    expect(publish.state.code).toBe(1008);

    const watch = await session('/watch', { device: 'room.alice' });
    await waitFor(() => watch.state.code !== undefined, 'watch close');
    expect(watch.state.reply?.error).toBe('forbidden');
    expect(watch.state.code).toBe(1008);
  });

  it('lets allowed tokens in, and revoke() ends all of a token\'s sessions', async () => {
    const alicePublish = socket(`${ws}/?device=room.alice&token=alice`);
    const bobPublish = await session('/stream', { device: 'room.bob', mode: 'datagram', token: 'bob' });
    const aliceWatchesWs = socket(`${ws}/watch?device=room.bob&token=alice`);
    const aliceWatchesWt = await session('/watch', { device: 'room.bob', token: 'alice' });
    const bobWatches = socket(`${ws}/watch?device=room.alice&token=bob`);
    await waitFor(() => alicePublish.state.opened && aliceWatchesWs.state.messages > 0 && bobWatches.state.messages > 0, 'sessions open');
    expect(bobPublish.state.reply).toEqual({ ok: true });
    expect(aliceWatchesWt.state.reply).toEqual({ ok: true });
    expect(relay.registry.info('room.alice')?.connected).toBe(true);
    expect(requests.some((r) => r.action === 'publish' && r.deviceId === 'room.alice' && r.token === 'alice')).toBe(true);

    expect(relay.revoke('alice')).toBe(3);
    await waitFor(
      () => alicePublish.state.code !== undefined && aliceWatchesWs.state.code !== undefined && aliceWatchesWt.state.code !== undefined,
      'alice revoked',
    );
    expect([alicePublish.state.code, aliceWatchesWs.state.code, aliceWatchesWt.state.code]).toEqual([1008, 1008, 1008]);
    await waitFor(() => relay.registry.info('room.alice')?.connected === false, 'alice offline');

    // Bob's sessions are untouched.
    expect(bobWatches.state.code).toBeUndefined();
    expect(bobPublish.state.code).toBeUndefined();
    expect(relay.revoke('alice')).toBe(0);
  });
});
