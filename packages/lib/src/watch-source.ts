/**
 * Where a StreamPlayer gets a device's MPEG-TS from: the relay's /watch endpoint over WebSocket
 * or WebTransport. Both deliver the same things: TS bytes (whole packets per message or
 * datagram), {"type":"status","connected"} control messages, and a close code (4004 unknown
 * device, 1008 token required, both fatal).
 */
import { base64ToBytes, RejectedError, withTimeout, type WebTransportMode } from './webtransport';

export interface WatchSourceEvents {
  /** TS data from the device. */
  onData(bytes: Uint8Array): void;
  /** The device started (true) or stopped (false) streaming. */
  onStatus(connected: boolean): void;
  /** The connection ended (after open, or instead of opening). */
  onClose(code: number | undefined, reason: string): void;
}

export interface WatchSource {
  /** e.g. "websocket", "webtransport/datagram". */
  readonly kind: string;
  close(): void;
}

/** The `connected` flag of a {"type":"status"} control message, or undefined for anything else. */
export function parseStatusMessage(text: string): boolean | undefined {
  try {
    const msg = JSON.parse(text) as { type?: string; connected?: boolean };
    return msg.type === 'status' ? !!msg.connected : undefined;
  } catch {
    return undefined;
  }
}

export class WebSocketWatchSource implements WatchSource {
  readonly kind = 'websocket';
  private readonly ws: WebSocket;
  private closed = false;

  constructor(url: string, events: WatchSourceEvents) {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onmessage = (e: MessageEvent<ArrayBuffer | string>) => {
      if (typeof e.data === 'string') {
        const connected = parseStatusMessage(e.data);
        if (connected !== undefined) events.onStatus(connected);
        return;
      }
      events.onData(new Uint8Array(e.data));
    };
    ws.onclose = (e) => {
      if (this.closed) return;
      this.closed = true;
      events.onClose(e.code, e.reason);
    };
  }

  close(): void {
    this.closed = true;
    if (this.ws.readyState <= WebSocket.OPEN) this.ws.close();
  }
}

export interface WebTransportWatchOptions {
  /** Relay WebTransport watch URL, e.g. "https://relay:4433/watch". */
  url: string;
  deviceId: string;
  mode: WebTransportMode;
  token?: string;
  serverCertificateHash?: string;
  connectTimeoutMs?: number;
}

/**
 * Watch over WebTransport. Use WebTransportWatchSource.open(): it resolves once the relay has
 * accepted the request, and rejects if the session cannot be set up (RejectedError when the relay
 * refused it, with `code` set to its close code).
 */
export class WebTransportWatchSource implements WatchSource {
  readonly kind: string;
  private closed = false;

  private constructor(
    private readonly wt: WebTransport,
    mode: WebTransportMode,
  ) {
    this.kind = `webtransport/${mode}`;
  }

  static async open(options: WebTransportWatchOptions, events: WatchSourceEvents): Promise<WebTransportWatchSource> {
    const timeout = options.connectTimeoutMs ?? 3000;
    const hash = options.serverCertificateHash;
    const wt = new WebTransport(options.url, {
      ...(hash ? { serverCertificateHashes: [{ algorithm: 'sha-256', value: base64ToBytes(hash) }] } : {}),
    });
    const source = new WebTransportWatchSource(wt, options.mode);
    try {
      await withTimeout(wt.ready, timeout, 'WebTransport connection');
      const control = await wt.createBidirectionalStream();
      const writer = control.writable.getWriter();
      const { deviceId: device, mode, token } = options;
      await writer.write(new TextEncoder().encode(`${JSON.stringify({ device, mode, ...(token ? { token } : {}) })}\n`));
      const lines = readLines(control.readable.getReader());
      const first = await withTimeout(lines.next(), timeout, 'relay reply');
      const reply = first.done ? {} : (JSON.parse(first.value) as { ok?: boolean; error?: string });
      if (!reply.ok) {
        const info = (await withTimeout(wt.closed, 1000, 'close').catch(() => undefined)) as WebTransportCloseInfo | undefined;
        const err = new RejectedError(reply.error ?? 'rejected by relay') as RejectedError & { code?: number };
        err.code = info?.closeCode;
        throw err;
      }
      source.pump(lines, options.mode, events);
    } catch (err) {
      source.closed = true;
      try {
        wt.close();
      } catch {
        // Not open.
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
    return source;
  }

  close(): void {
    this.closed = true;
    try {
      this.wt.close({ closeCode: 0, reason: 'stopped' });
    } catch {
      // Already closed.
    }
  }

  private pump(lines: AsyncGenerator<string>, mode: WebTransportMode, events: WatchSourceEvents) {
    const wt = this.wt;
    // Control stream: status lines.
    void (async () => {
      for await (const line of lines) {
        const connected = parseStatusMessage(line);
        if (connected !== undefined && !this.closed) events.onStatus(connected);
      }
    })().catch(() => {});

    // Media: datagrams, or the first unidirectional stream the relay opens.
    void (async () => {
      const readable =
        mode === 'datagram'
          ? (wt.datagrams.readable as ReadableStream<Uint8Array>)
          : ((await wt.incomingUnidirectionalStreams.getReader().read()).value as ReadableStream<Uint8Array> | undefined);
      if (!readable) return;
      const reader = readable.getReader();
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) return;
        events.onData(value);
      }
    })().catch(() => {});

    wt.closed
      .then(
        (info) => info as WebTransportCloseInfo | undefined,
        () => undefined,
      )
      .then((info) => {
        if (this.closed) return;
        this.closed = true;
        events.onClose(info?.closeCode, info?.reason || 'connection lost');
      });
  }
}

/** Newline-delimited text lines from a stream. */
async function* readLines(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    let nl: number;
    while ((nl = text.indexOf('\n')) >= 0) {
      yield text.slice(0, nl);
      text = text.slice(nl + 1);
    }
    const { value, done } = await reader.read();
    if (done) return;
    text += decoder.decode(value, { stream: true });
    if (text.length > 65536) throw new Error('control message too long');
  }
}
