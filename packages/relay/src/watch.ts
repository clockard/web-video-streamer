/**
 * Viewer side of the relay: browsers watch a device's stream over WebSocket.
 *
 * Protocol: connect to /watch?device=<id>[&token=<token>]. The relay
 * sends text frames {"type":"status","connected":boolean} (first on connect,
 * then whenever the device starts or stops streaming) and binary frames with
 * the device's MPEG-TS, one datagram of whole TS packets per frame, exactly
 * as forwarded to its UDP output.
 */
import type { IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { AccessControl, FORBIDDEN_CLOSE_CODE } from './grants.js';
import { clientAddress, StreamError, type StreamRegistry } from './streams.js';

export const WATCH_PATH = '/watch';

/** Close code when the requested device is unknown to the relay. */
export const UNKNOWN_DEVICE_CLOSE_CODE = 4004;

/** Datagrams are dropped for a viewer while more than this many bytes wait to be sent to it. */
export const VIEWER_MAX_BUFFERED = 1024 * 1024;

export interface WatchServerOptions {
  registry: StreamRegistry;
  /** When set, viewers must pass it as ?token= (browsers cannot set headers) or "Authorization: Bearer". */
  adminToken?: string;
  /** Who may watch which device; defaults to the admin token check alone. */
  access?: AccessControl;
  log?: (msg: string) => void;
}

/** A WebSocketServer in noServer mode; hand it upgrade requests for WATCH_PATH. */
export function createWatchServer(options: WatchServerOptions): WebSocketServer {
  const log = options.log ?? (() => {});
  // Viewers only send the upgrade request; anything larger than a small message is abuse.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const access = options.access ?? new AccessControl({ adminToken: options.adminToken });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const peer = clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for']);
    // Protocol errors (e.g. a message over maxPayload) close the socket; unhandled, they would crash the process.
    ws.on('error', (err) => log(`viewer ${peer}: ${err.message}`));
    const params = new URL(req.url ?? '/', 'http://relay').searchParams;
    const deviceId = params.get('device') ?? '';

    const token = params.get('token') ?? req.headers.authorization?.replace(/^Bearer /, '') ?? undefined;
    // Tracked from the moment it is allowed, so revoke() can't miss it.
    const untrack = access.admit({ action: 'watch', deviceId, token, peer }, (code, reason) => ws.close(code, reason));
    if (!untrack) {
      log(`rejecting viewer ${peer} of ${deviceId || '(none)'}: forbidden`);
      ws.close(FORBIDDEN_CLOSE_CODE, 'forbidden');
      return;
    }

    let unsubscribe: () => void;
    let dropping = false;
    try {
      unsubscribe = options.registry.subscribe(deviceId, {
        data(datagram) {
          if (ws.readyState !== ws.OPEN) return;
          // A slow viewer loses data rather than holding up the relay; its demuxer resyncs on the next keyframe.
          if (ws.bufferedAmount > VIEWER_MAX_BUFFERED) {
            if (!dropping) log(`viewer ${peer} of ${deviceId} is falling behind; dropping data`);
            dropping = true;
            return;
          }
          dropping = false;
          ws.send(datagram);
        },
        status(connected) {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'status', connected }));
        },
        end() {
          ws.close(UNKNOWN_DEVICE_CLOSE_CODE, 'device forgotten');
        },
      });
    } catch (err) {
      untrack();
      const message = (err as Error).message;
      log(`rejecting viewer ${peer} of ${deviceId || '(none)'}: ${message}`);
      ws.close(err instanceof StreamError && err.status === 404 ? UNKNOWN_DEVICE_CLOSE_CODE : 1008, message);
      return;
    }

    log(`viewer ${peer} watching ${deviceId}`);
    ws.on('close', () => {
      untrack();
      unsubscribe();
      log(`viewer ${peer} stopped watching ${deviceId}`);
    });
  });

  return wss;
}
