/**
 * WebTransport (HTTP/3) side of the relay.
 *
 * Protocol, per session:
 *  1. The client opens a bidirectional control stream and writes one JSON
 *     line: {"device": "<id>", "name"?: "<label>", "mode": "datagram" | "stream", "token"?: "<token>"}.
 *  2. The relay answers {"ok": true} or {"error": "..."} (then closes; 1008 when forbidden). The
 *     device's UDP output comes from the stream registry, not the client.
 *  3. Video arrives either as datagrams (each a whole number of TS packets,
 *     forwarded as one UDP datagram) or on one unidirectional stream
 *     (re-chunked into 1316-byte datagrams).
 *
 * Viewers use the same port and certificate, on WATCH_PATH ("/watch"):
 *  1. Control stream request: {"device": "<id>", "mode"?: "datagram" | "stream", "token"?: "<token>"}.
 *  2. The relay answers {"ok": true}, then writes {"type":"status","connected":bool} lines on the
 *     control stream (first straight away, then when the device starts or stops streaming), or
 *     {"error"} and closes the session with code 4004 (unknown or forgotten device) or 1008
 *     (forbidden / bad request): the WebSocket /watch close codes. revoke(token) closes with 1008.
 *  3. The device's MPEG-TS follows as datagrams of whole TS packets (sized to fit the session's
 *     maximum datagram size) or on one unidirectional stream.
 */
import { Http3Server } from '@fails-components/webtransport';
import { randomBytes } from 'node:crypto';
import { AccessControl, FORBIDDEN_CLOSE_CODE } from './grants.js';
import { splitTsDatagram, TsDatagramChunker, type RelayOptions } from './relay.js';
import type { StreamSession } from './streams.js';
import { UNKNOWN_DEVICE_CLOSE_CODE, VIEWER_MAX_BUFFERED, WATCH_PATH } from './watch.js';

export const WEBTRANSPORT_PATH = '/stream';

export interface WebTransportRelayOptions extends Pick<RelayOptions, 'registry' | 'log' | 'access'> {
  port: number;
  /** Listen address (default "::", which accepts IPv4 and IPv6; Windows resolves localhost to ::1 first). */
  host?: string;
  cert: string;
  privateKey: string;
  /** When set, viewers (WATCH_PATH) must send it as "token" in their request (unless `access` allows them). */
  adminToken?: string;
  /** Open sessions allowed at once, in total (default 1000) and per client IP (default 100). */
  maxSessions?: number;
  maxSessionsPerIp?: number;
  /** A session that hasn't sent its request within this time is closed (default 10 s). */
  requestTimeoutMs?: number;
}

export const DEFAULT_MAX_SESSIONS = 1000;
export const DEFAULT_MAX_SESSIONS_PER_IP = 100;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const tokenOf = (request: ControlRequest) => (typeof request.token === 'string' ? request.token : undefined);

interface Session {
  ready: Promise<void>;
  closed: Promise<unknown>;
  close(info?: { closeCode?: number; reason?: string }): void;
  incomingBidirectionalStreams: ReadableStream<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>;
  incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
  datagrams: {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    createWritable?: () => WritableStream<Uint8Array>;
    maxDatagramSize?: number;
  };
  createUnidirectionalStream(): Promise<WritableStream<Uint8Array>>;
  peerAddress?: string;
}

interface ControlRequest {
  device?: unknown;
  name?: unknown;
  mode?: 'datagram' | 'stream';
  token?: unknown;
}

/** Datagram size used when the session doesn't report one: 6 TS packets fits any QUIC path. */
const DEFAULT_DATAGRAM_SIZE = 6 * 188;

/** "1.2.3.4:5678" or "[::1]:5678" → the host part. */
function peerHost(address: string | undefined): string | undefined {
  const host = address?.match(/^\[(.*)\]:\d+$/)?.[1] ?? address?.match(/^([^:]*):\d+$/)?.[1] ?? address;
  return host?.replace(/^::ffff:/, '');
}

/** Read one newline-terminated JSON message from a stream. */
async function readJsonLine(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ControlRequest> {
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('\n')) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > 4096) throw new Error('control message too long');
  }
  return JSON.parse(text.split('\n')[0]) as ControlRequest;
}

export async function createWebTransportRelay(options: WebTransportRelayOptions) {
  const log = options.log ?? (() => {});
  options = { ...options, access: options.access ?? new AccessControl({ adminToken: options.adminToken }) };
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxPerIp = options.maxSessionsPerIp ?? DEFAULT_MAX_SESSIONS_PER_IP;
  const perIp = new Map<string, number>();
  let total = 0;
  const server = new Http3Server({
    port: options.port,
    host: options.host ?? '::',
    secret: randomBytes(16).toString('hex'),
    cert: options.cert,
    privKey: options.privateKey,
    // The typings require defaultDatagramsReadableMode, but it is optional at
    // runtime; the default (non-byte) mode yields one Uint8Array per datagram.
  } as unknown as ConstructorParameters<typeof Http3Server>[0]);
  server.startServer();
  await server.ready;

  const accept = async (path: string, handle: typeof handleSession) => {
    const sessions = (await server.sessionStream(path)).getReader() as ReadableStreamDefaultReader<Session>;
    while (true) {
      const { value: session, done } = await sessions.read();
      if (done) break;
      // The UDP port is public and sessions cost memory before any token is checked: cap them.
      const ip = peerHost(session.peerAddress) ?? 'unknown';
      const count = perIp.get(ip) ?? 0;
      if (total >= maxSessions || count >= maxPerIp) {
        log(`rejecting webtransport session from ${ip}: too many sessions${total >= maxSessions ? '' : ' from this address'}`);
        closeQuietly(session, 1013, 'too many sessions');
        continue;
      }
      total++;
      perIp.set(ip, count + 1);
      const release = () => {
        total--;
        const left = (perIp.get(ip) ?? 1) - 1;
        if (left > 0) perIp.set(ip, left);
        else perIp.delete(ip);
      };
      void session.closed.catch(() => {}).then(release);
      handle(session, options, log).catch((err) => {
        log(`webtransport session error: ${(err as Error).message}`);
        closeQuietly(session, 1, 'error');
      });
    }
  };
  void accept(WEBTRANSPORT_PATH, handleSession);
  void accept(WATCH_PATH, handleWatchSession);

  return {
    address: () => server.address() as { host: string; port: number } | null,
    close: () => server.stopServer(),
  };
}

function closeQuietly(session: Session, closeCode: number, reason: string) {
  try {
    session.close({ closeCode, reason });
  } catch {
    // Not open yet, or already closed.
  }
}

/**
 * Wait for the session and read its control stream's request, closing the session if that takes
 * longer than the request timeout. Returns undefined if the session went away first.
 */
async function readRequest(session: Session, options: WebTransportRelayOptions) {
  const timer = setTimeout(() => {
    options.log?.(`closing webtransport session from ${peerHost(session.peerAddress) ?? 'unknown'}: no request in time`);
    closeQuietly(session, 1008, 'request timeout');
  }, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    let bidi: { done?: boolean; value?: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } };
    try {
      await session.ready;
      bidi = await session.incomingBidirectionalStreams.getReader().read();
    } catch {
      return undefined; // closed (or timed out) before sending a request
    }
    if (bidi.done || !bidi.value) return undefined;
    const control = bidi.value;
    const writer = control.writable.getWriter();
    const send = (msg: object) => writer.write(new TextEncoder().encode(`${JSON.stringify(msg)}\n`));
    let request: ControlRequest | Error;
    try {
      const parsed = await readJsonLine(control.readable.getReader());
      request = parsed && typeof parsed === 'object' ? parsed : new Error('request must be a JSON object');
    } catch (err) {
      request = err as Error;
    }
    return { request, send };
  } finally {
    clearTimeout(timer);
  }
}

async function handleSession(session: Session, options: WebTransportRelayOptions, log: (msg: string) => void) {
  const peer = peerHost(session.peerAddress);
  const received = await readRequest(session, options);
  if (!received) return;
  const { request, send: reply } = received;

  let device: StreamSession;
  let mode: 'datagram' | 'stream';
  let untrack: (() => void) | undefined;
  try {
    if (request instanceof Error) throw request;
    mode = request.mode === 'stream' ? 'stream' : 'datagram';
    const token = tokenOf(request);
    const deviceId = typeof request.device === 'string' ? request.device : '';
    // Tracked from the moment it is allowed, so revoke() can't miss it while it is being set up.
    untrack = options.access!.admit({ action: 'publish', deviceId, token, peer }, (closeCode, reason) => closeQuietly(session, closeCode, reason));
    if (!untrack) {
      log(`rejecting webtransport publisher ${peer ?? 'unknown'} of ${deviceId || '(none)'}: forbidden`);
      await reply({ error: 'forbidden' }).catch(() => {});
      closeQuietly(session, FORBIDDEN_CLOSE_CODE, 'forbidden');
      return;
    }
    device = options.registry.attach({
      deviceId: request.device,
      name: request.name,
      transport: `webtransport/${mode}`,
      peer,
      close: (code, reason) => closeQuietly(session, code, reason),
    });
  } catch (err) {
    untrack?.();
    log(`rejecting webtransport session: ${(err as Error).message}`);
    await reply({ error: (err as Error).message }).catch(() => {});
    closeQuietly(session, 1, (err as Error).message);
    return;
  }
  const send = (datagram: Uint8Array) => device.send(datagram);
  // If revoked meanwhile, the session is already closed: this fails and the pump below ends at once.
  await reply({ ok: true }).catch(() => {});

  const pump = async () => {
    if (mode === 'datagram') {
      const reader = session.datagrams.readable.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        send(value);
      }
    } else {
      const chunker = new TsDatagramChunker(send);
      const streams = session.incomingUnidirectionalStreams.getReader();
      while (true) {
        const { value: stream, done } = await streams.read();
        if (done) return;
        const reader = stream.getReader();
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          chunker.push(chunk.value);
        }
      }
    }
  };

  try {
    await Promise.race([pump(), session.closed]).catch(() => {});
    await session.closed.catch(() => {});
  } finally {
    untrack();
    device.detach();
  }
}

/** A viewer: sends one device's stream to the session, across the device's reconnects. */
async function handleWatchSession(session: Session, options: WebTransportRelayOptions, log: (msg: string) => void) {
  const peer = peerHost(session.peerAddress) ?? 'unknown';
  const received = await readRequest(session, options);
  if (!received) return;
  const { request, send: line } = received;

  const reject = async (closeCode: number, message: string, deviceId?: string) => {
    log(`rejecting webtransport viewer ${peer} of ${deviceId || '(none)'}: ${message}`);
    await line({ error: message }).catch(() => {});
    closeQuietly(session, closeCode, message);
  };

  if (request instanceof Error) return reject(1008, `bad request: ${request.message}`);
  const deviceId = typeof request.device === 'string' ? request.device : '';
  const token = tokenOf(request);
  // Tracked from the moment it is allowed, so revoke() can't miss it while it is being set up.
  let revoked = false;
  const untrack = options.access!.admit({ action: 'watch', deviceId, token, peer }, (closeCode, reason) => {
    revoked = true;
    closeQuietly(session, closeCode, reason);
  });
  if (!untrack) return reject(FORBIDDEN_CLOSE_CODE, 'forbidden', deviceId);
  try {
    await watch();
  } finally {
    untrack();
  }

  async function watch() {
    if (!options.registry.info(deviceId)) return reject(UNKNOWN_DEVICE_CLOSE_CODE, 'unknown device', deviceId);
    const mode = request instanceof Error || request.mode !== 'stream' ? 'datagram' : 'stream';

    let out: WritableStreamDefaultWriter<Uint8Array>;
    let maxSize = DEFAULT_DATAGRAM_SIZE;
    try {
      if (mode === 'datagram') {
        const datagrams = session.datagrams;
        maxSize = datagrams.maxDatagramSize || DEFAULT_DATAGRAM_SIZE;
        out = (datagrams.createWritable?.() ?? datagrams.writable).getWriter();
      } else {
        out = (await session.createUnidirectionalStream()).getWriter();
      }
      await line({ ok: true });
    } catch (err) {
      log(`webtransport viewer ${peer} of ${deviceId}: ${(err as Error).message}`);
      closeQuietly(session, 1, 'setup failed');
      return;
    }
    if (revoked) return;

    let closed = false;
    let pending = 0;
    let dropping = false;
    const send = (data: Uint8Array) => {
      if (closed) return;
      // A slow viewer loses data rather than holding up the relay; its demuxer resyncs on the next keyframe.
      if (pending > VIEWER_MAX_BUFFERED) {
        if (!dropping) log(`webtransport viewer ${peer} of ${deviceId} is falling behind; dropping data`);
        dropping = true;
        return;
      }
      dropping = false;
      for (const part of mode === 'datagram' ? splitTsDatagram(data, maxSize) : [data]) {
        pending += part.byteLength;
        const done = () => (pending -= part.byteLength);
        out.write(part).then(done, done);
      }
    };

    let unsubscribe: () => void;
    try {
      unsubscribe = options.registry.subscribe(deviceId, {
        data: send,
        status: (connected) => void line({ type: 'status', connected }).catch(() => {}),
        end: () => closeQuietly(session, UNKNOWN_DEVICE_CLOSE_CODE, 'device forgotten'),
      });
    } catch (err) {
      // Forgotten between the check above and now.
      closeQuietly(session, UNKNOWN_DEVICE_CLOSE_CODE, (err as Error).message);
      return;
    }

    log(`viewer ${peer} watching ${deviceId} via webtransport/${mode}`);
    await session.closed.catch(() => {});
    closed = true;
    unsubscribe();
    log(`viewer ${peer} stopped watching ${deviceId} (webtransport)`);
  }
}
