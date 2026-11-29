import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { X509Certificate } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebTransport, quicheLoaded } from '@fails-components/webtransport';
import { generateSelfSignedCertificate, SELF_SIGNED_VALIDITY_DAYS, type ServerCertificate } from '../src/cert';
import { splitTsDatagram, TsDatagramChunker } from '../src/relay';
import { StreamRegistry } from '../src/streams';
import { UNKNOWN_DEVICE_CLOSE_CODE, WATCH_PATH } from '../src/watch';
import { createWebTransportRelay, WEBTRANSPORT_PATH } from '../src/webtransport';

describe('generateSelfSignedCertificate', () => {
  it('creates a short-lived ECDSA certificate whose hash matches its DER', async () => {
    const c = await generateSelfSignedCertificate(['localhost', '127.0.0.1']);
    const x = new X509Certificate(c.cert);
    expect(x.publicKey.asymmetricKeyType).toBe('ec');
    const days = (Date.parse(x.validTo) - Date.parse(x.validFrom)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(14);
    expect(days).toBeCloseTo(SELF_SIGNED_VALIDITY_DAYS, 0);
    expect(x.subjectAltName).toContain('IP Address:127.0.0.1');
    expect(Buffer.from(c.sha256, 'base64').toString('hex')).toBe(x.fingerprint256.replace(/:/g, '').toLowerCase());
  });
});

describe('TsDatagramChunker', () => {
  it('emits whole TS packets only and holds back partial ones', () => {
    const out: number[] = [];
    const chunker = new TsDatagramChunker((d) => out.push(d.length));
    chunker.push(new Uint8Array(1316 + 188 + 100));
    expect(out).toEqual([1316, 188]);
    chunker.push(new Uint8Array(88));
    expect(out).toEqual([1316, 188, 188]);
  });
});

describe('splitTsDatagram', () => {
  it('splits on TS packet boundaries within the size limit', () => {
    expect(splitTsDatagram(new Uint8Array(7 * 188), 1200).map((d) => d.length)).toEqual([6 * 188, 188]);
    expect(splitTsDatagram(new Uint8Array(3 * 188), 1200).map((d) => d.length)).toEqual([3 * 188]);
    expect(splitTsDatagram(new Uint8Array(2 * 188), 100).map((d) => d.length)).toEqual([188, 188]);
  });
});

describe('WebTransport relay', () => {
  let cert: ServerCertificate;
  let relay: Awaited<ReturnType<typeof createWebTransportRelay>>;
  let registry: StreamRegistry;
  let url: string;
  const udp = createSocket('udp4');
  const received: Buffer[] = [];

  beforeAll(async () => {
    await quicheLoaded;
    cert = await generateSelfSignedCertificate(['127.0.0.1']);
    await new Promise<void>((r) => udp.bind(0, '127.0.0.1', r));
    udp.on('message', (m) => received.push(m));
    registry = new StreamRegistry({ allow: ['127.0.0.1:*'] });
    relay = await createWebTransportRelay({ port: 0, host: '127.0.0.1', cert: cert.cert, privateKey: cert.privateKey, registry });
    url = `https://127.0.0.1:${relay.address()!.port}${WEBTRANSPORT_PATH}`;
  });

  afterAll(() => {
    relay?.close();
    registry?.close();
    udp.close();
  });

  async function open(device: unknown, mode: 'datagram' | 'stream', to = url) {
    const wt = new WebTransport(to, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: Buffer.from(cert.sha256, 'base64') }],
    });
    await wt.ready;
    const control = await wt.createBidirectionalStream();
    const writer = control.writable.getWriter();
    await writer.write(new TextEncoder().encode(`${JSON.stringify({ device, mode })}\n`));
    const { value } = await control.readable.getReader().read();
    return { wt, reply: JSON.parse(new TextDecoder().decode(value)) as { ok?: boolean; error?: string } };
  }

  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  };

  it('forwards datagrams as UDP datagrams', async () => {
    received.length = 0;
    registry.setTarget('wt-datagram', `udp://127.0.0.1:${udp.address().port}`);
    const { wt, reply } = await open('wt-datagram', 'datagram');
    expect(reply).toEqual({ ok: true });
    const writer = wt.datagrams.writable.getWriter();
    for (let i = 0; i < 3; i++) await writer.write(new Uint8Array(6 * 188).fill(0x47));
    await waitFor(() => received.length >= 3);
    expect(received.map((d) => d.length)).toEqual([1128, 1128, 1128]);
    expect(registry.info('wt-datagram')).toMatchObject({ connected: true, transport: 'webtransport/datagram', peer: '127.0.0.1' });
    wt.close();
  });

  it('re-chunks stream data into TS-aligned datagrams', async () => {
    received.length = 0;
    registry.setTarget('wt-stream', `udp://127.0.0.1:${udp.address().port}`);
    const { wt, reply } = await open('wt-stream', 'stream');
    expect(reply).toEqual({ ok: true });
    const stream = await wt.createUnidirectionalStream();
    const writer = stream.getWriter();
    await writer.write(new Uint8Array(10 * 188).fill(0x47));
    await waitFor(() => received.reduce((n, d) => n + d.length, 0) >= 10 * 188);
    // Stream reads arrive in arbitrary sizes; whole packets are sent as soon as they arrive.
    expect(received.reduce((n, d) => n + d.length, 0)).toBe(10 * 188);
    for (const d of received) {
      expect(d.length % 188).toBe(0);
      expect(d.length).toBeLessThanOrEqual(1316);
    }
    wt.close();
  });

  it('accepts IPv4 and IPv6 clients on the default dual-stack address', async () => {
    const dual = await createWebTransportRelay({ port: 0, cert: cert.cert, privateKey: cert.privateKey, registry });
    try {
      const port = dual.address()!.port;
      registry.setTarget('dual-v4', `udp://127.0.0.1:${udp.address().port}`);
      registry.setTarget('dual-v6', `udp://127.0.0.1:${udp.address().port}`);
      // The Node client cannot connect to a bracketed IPv6 literal, so use the hosts-file name for ::1.
      const v6 = await lookup('ip6-localhost', { family: 6 }).then(() => 'ip6-localhost', () => undefined);
      for (const [host, device, peer] of [['127.0.0.1', 'dual-v4', '127.0.0.1'], ...(v6 ? [[v6, 'dual-v6', '::1']] : [])]) {
        const { wt, reply } = await open(device, 'datagram', `https://${host}:${port}${WEBTRANSPORT_PATH}`);
        expect(reply).toEqual({ ok: true });
        expect(registry.info(device)?.peer).toBe(peer);
        wt.close();
      }
    } finally {
      dual.close();
    }
  });

  it('rejects sessions without a valid device id', async () => {
    const { wt, reply } = await open('bad id!', 'datagram');
    expect(reply.error).toMatch(/device id/);
    await wt.closed.catch(() => {});
  });
});

describe('WebTransport /watch', () => {
  let cert: ServerCertificate;
  let registry: StreamRegistry;
  const relays: Awaited<ReturnType<typeof createWebTransportRelay>>[] = [];

  beforeAll(async () => {
    await quicheLoaded;
    cert = await generateSelfSignedCertificate(['127.0.0.1']);
    // Device outputs go to the discard port; only the viewers matter here.
    registry = new StreamRegistry({ allow: ['127.0.0.1:*'] });
  });

  afterAll(() => {
    relays.forEach((r) => r.close());
    registry?.close();
  });

  async function relayUrl(adminToken?: string) {
    const relay = await createWebTransportRelay({ port: 0, host: '127.0.0.1', cert: cert.cert, privateKey: cert.privateKey, registry, adminToken });
    relays.push(relay);
    return `https://127.0.0.1:${relay.address()!.port}${WATCH_PATH}`;
  }

  const waitFor = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 150 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    if (!cond()) throw new Error(`timed out waiting for ${what}`);
  };

  /** A device "streaming" straight into the registry. */
  function device(id: string) {
    registry.setTarget(id, 'udp://127.0.0.1:9');
    return registry.attach({ deviceId: id, transport: 'test', close: () => {} });
  }

  /** Opens a viewer session and records control lines, received bytes and the close code. */
  async function watch(url: string, request: object) {
    const wt = new WebTransport(url, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: Buffer.from(cert.sha256, 'base64') }],
    });
    await wt.ready;
    const control = await wt.createBidirectionalStream();
    await control.writable.getWriter().write(new TextEncoder().encode(`${JSON.stringify(request)}\n`));
    const lines: { ok?: boolean; error?: string; type?: string; connected?: boolean }[] = [];
    const data: Uint8Array[] = [];
    let closeCode: number | undefined;
    void (async () => {
      const reader = control.readable.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (true) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        text += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = text.indexOf('\n')) >= 0) {
          lines.push(JSON.parse(text.slice(0, nl)));
          text = text.slice(nl + 1);
        }
      }
    })();
    void wt.closed.then(
      (info) => (closeCode = (info as { closeCode?: number })?.closeCode ?? 0),
      () => (closeCode ??= -1),
    );
    const status = () => lines.filter((l) => l.type === 'status').map((l) => l.connected);
    return { wt, lines, data, status, closeCode: () => closeCode };
  }

  it('sends a device\'s stream as TS-aligned datagrams, with status, across reconnects', async () => {
    const url = await relayUrl();
    registry.setTarget('wt-view-1', 'udp://127.0.0.1:9');
    const viewer = await watch(url, { device: 'wt-view-1' });
    void (async () => {
      const reader = viewer.wt.datagrams.readable.getReader();
      while (true) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        viewer.data.push(new Uint8Array(value as Uint8Array));
      }
    })();
    await waitFor(() => viewer.status().length === 1, 'initial status');
    expect(viewer.lines[0]).toEqual({ ok: true });
    expect(viewer.status()).toEqual([false]);
    expect(registry.info('wt-view-1')?.viewers).toBe(1);

    const session = device('wt-view-1');
    await waitFor(() => viewer.status().length === 2, 'online status');
    const payload = Buffer.alloc(7 * 188 * 3, 0xaa);
    for (let i = 0; i < 3; i++) session.send(payload.subarray(i * 1316, (i + 1) * 1316));
    await waitFor(() => viewer.data.reduce((n, d) => n + d.length, 0) === payload.length, 'video data');
    for (const d of viewer.data) expect(d.length % 188).toBe(0);
    expect(Buffer.concat(viewer.data).equals(payload)).toBe(true);

    session.detach();
    await waitFor(() => viewer.status().length === 3, 'offline status');
    const again = device('wt-view-1');
    await waitFor(() => viewer.status().length === 4, 'online again');
    expect(viewer.status()).toEqual([false, true, false, true]);

    viewer.wt.close();
    await waitFor(() => registry.info('wt-view-1')?.viewers === 0, 'viewer count drop');
    again.detach();
  });

  it('sends the stream on a unidirectional stream in stream mode', async () => {
    const url = await relayUrl();
    const session = device('wt-view-2');
    const viewer = await watch(url, { device: 'wt-view-2', mode: 'stream' });
    await waitFor(() => viewer.status().length === 1, 'status');
    const incoming = await viewer.wt.incomingUnidirectionalStreams.getReader().read();
    const reader = (incoming.value as ReadableStream<Uint8Array>).getReader();
    void (async () => {
      while (true) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        viewer.data.push(new Uint8Array(value as Uint8Array));
      }
    })();
    const payload = Buffer.alloc(1316, 0xbb);
    session.send(payload);
    session.send(payload);
    await waitFor(() => viewer.data.reduce((n, d) => n + d.length, 0) === 2 * 1316, 'stream data');
    viewer.wt.close();
    session.detach();
  });

  it('rejects unknown devices with 4004', async () => {
    const viewer = await watch(await relayUrl(), { device: 'nobody' });
    await waitFor(() => viewer.closeCode() !== undefined, 'close');
    expect(viewer.lines[0]?.error).toMatch(/unknown device/);
    expect(viewer.closeCode()).toBe(UNKNOWN_DEVICE_CLOSE_CODE);
  });

  it('requires the admin token when one is configured', async () => {
    const url = await relayUrl('s3cret');
    registry.setTarget('wt-view-3', 'udp://127.0.0.1:9');
    for (const token of [undefined, 'wrong']) {
      const viewer = await watch(url, { device: 'wt-view-3', token });
      await waitFor(() => viewer.closeCode() !== undefined, 'close');
      expect(viewer.closeCode()).toBe(1008);
    }
    const ok = await watch(url, { device: 'wt-view-3', token: 's3cret' });
    await waitFor(() => ok.status().length === 1, 'status');
    expect(ok.status()).toEqual([false]);
    ok.wt.close();
  });

  it('closes viewers with 4004 when their device is forgotten', async () => {
    registry.setTarget('wt-view-4', 'udp://127.0.0.1:9');
    const viewer = await watch(await relayUrl(), { device: 'wt-view-4' });
    await waitFor(() => viewer.status().length === 1, 'status');
    registry.forget('wt-view-4');
    await waitFor(() => viewer.closeCode() !== undefined, 'close');
    expect(viewer.closeCode()).toBe(UNKNOWN_DEVICE_CLOSE_CODE);
  });
});
