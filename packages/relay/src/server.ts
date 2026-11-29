import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { certificateHash, generateSelfSignedCertificate, type ServerCertificate } from './cert.js';
import { AccessControl, type Authorize } from './grants.js';
import { createRelay } from './relay.js';
import { StreamError, StreamRegistry } from './streams.js';
import { createWatchServer, WATCH_PATH } from './watch.js';
import { createWebTransportRelay, WEBTRANSPORT_PATH } from './webtransport.js';

export interface RelayServerOptions {
  /** WebSocket / HTTP port (0 = any free port). */
  port: number;
  /** Interface for the WebSocket / HTTP port, e.g. "127.0.0.1" when only a local proxy should reach it (default: all). */
  host?: string;
  /** WebTransport UDP port (0 = any free port); undefined disables WebTransport. */
  webTransportPort?: number;
  /** Allowed UDP outputs as "host:port", "host:*" or "*". */
  allow: string[];
  /** Host for outputs auto-assigned to new devices (default 127.0.0.1). */
  autoHost?: string;
  /** Inclusive port range for auto-assigned outputs (default 5000–5099). */
  autoPorts?: [number, number];
  /** JSON file that keeps device → output mappings across restarts; undefined = memory only. */
  mappingsFile?: string;
  /** When set, the /streams API and watching streams (/watch) require this token. */
  adminToken?: string;
  /**
   * When set, every publish and watch must be allowed by it: clients present a token (?token= on
   * WebSocket, "token" in the WebTransport request) and this decides. The admin token still lets
   * viewers in. Use the returned revoke(token) to end a token's sessions.
   */
  authorize?: Authorize;
  /**
   * With `authorize`: at most this many sessions per token for the same action and device; a newer
   * one replaces the oldest (default 2, enough for a reconnect that overlaps the old session).
   */
  maxSessionsPerDevice?: number;
  /** Publishers sending faster than this (bits per second, averaged over 2 s) lose the excess (default: no limit). */
  maxPublishBitrate?: number;
  /** Open WebTransport sessions allowed in total (default 1000) and per client IP (default 100). */
  maxWebTransportSessions?: number;
  maxWebTransportSessionsPerIp?: number;
  /** PEM certificate and key for wss:// and WebTransport; otherwise WebTransport uses a generated self-signed one. */
  tls?: { cert: string; key: string };
  /** Names/IPs for the generated certificate (default: localhost and this host's addresses). */
  hostnames?: string[];
  log?: (msg: string) => void;
}

const MAX_BODY = 4096;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        reject(new StreamError('request body too large', 413));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

/**
 * Start the WebSocket relay, the viewer WebSocket (/watch), the HTTP API (GET /cert-hash, /streams) on one
 * HTTP(S) port and, optionally, the WebTransport relay on a UDP port.
 */
export async function startRelay(options: RelayServerOptions) {
  const log = options.log ?? (() => {});
  const { tls } = options;
  const registry = new StreamRegistry({
    allow: options.allow,
    autoHost: options.autoHost,
    autoPorts: options.autoPorts,
    mappingsFile: options.mappingsFile,
    maxBitrate: options.maxPublishBitrate,
    log,
  });

  let wtCert: ServerCertificate | undefined;
  if (options.webTransportPort !== undefined) {
    wtCert = tls
      ? { cert: tls.cert, privateKey: tls.key, sha256: certificateHash(tls.cert), notAfter: new Date(0) }
      : await generateSelfSignedCertificate(
          options.hostnames ?? ['localhost', ...Object.values(networkInterfaces()).flatMap((l) => (l ?? []).map((i) => i.address))],
        );
  }

  const send = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, {
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };

  // GET /streams lists devices and their UDP outputs; PUT /streams/<id> {"target"} changes one;
  // DELETE /streams/<id> forgets an offline device.
  const streamsApi = async (req: IncomingMessage, res: ServerResponse, deviceId: string | undefined) => {
    if (options.adminToken && req.headers.authorization !== `Bearer ${options.adminToken}`) {
      send(res, 401, { error: 'admin token required' });
      return;
    }
    if (req.method === 'GET' && !deviceId) {
      send(res, 200, { streams: registry.list(), allow: options.allow });
    } else if (req.method === 'GET' && deviceId) {
      const info = registry.info(deviceId);
      send(res, info ? 200 : 404, info ?? { error: 'unknown device' });
    } else if (req.method === 'PUT' && deviceId) {
      let body: { target?: unknown };
      try {
        body = JSON.parse(await readBody(req)) as { target?: unknown };
      } catch (err) {
        throw err instanceof StreamError ? err : new StreamError('body must be JSON like {"target": "udp://host:port"}', 400);
      }
      send(res, 200, registry.setTarget(deviceId, body?.target));
    } else if (req.method === 'DELETE' && deviceId) {
      registry.forget(deviceId);
      send(res, 204);
    } else {
      send(res, 405, { error: 'method not allowed' });
    }
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split('?')[0] ?? '/';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    // Lets pages trust the self-signed WebTransport certificate via serverCertificateHashes.
    if (req.method === 'GET' && path === '/cert-hash' && wtCert) {
      send(res, 200, { sha256: wtCert.sha256 });
      return;
    }
    const match = /^\/streams(?:\/([^/]+))?\/?$/.exec(path);
    if (match) {
      let deviceId: string | undefined;
      try {
        deviceId = match[1] && decodeURIComponent(match[1]);
      } catch {
        send(res, 400, { error: 'invalid device id' });
        return;
      }
      streamsApi(req, res, deviceId).catch((err: Error) => {
        if (!res.headersSent) send(res, err instanceof StreamError ? err.status : 500, { error: err.message });
      });
      return;
    }
    send(res, 404);
  };
  const server = tls ? createHttpsServer({ cert: tls.cert, key: tls.key }, handler) : createHttpServer(handler);
  // WebSocket upgrades: /watch is for viewers; every other path is a device streaming in.
  const access = new AccessControl({
    authorize: options.authorize,
    adminToken: options.adminToken,
    maxSessionsPerDevice: options.authorize ? (options.maxSessionsPerDevice ?? 2) : options.maxSessionsPerDevice,
  });
  const wss = createRelay({ noServer: true, registry, access, log });
  const watch = createWatchServer({ registry, adminToken: options.adminToken, access, log });
  server.on('upgrade', (req, socket, head) => {
    const target = req.url?.split('?')[0] === WATCH_PATH ? watch : wss;
    target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
  });
  await new Promise<void>((resolve) => server.listen(options.port, options.host, resolve));
  const port = (server.address() as { port: number }).port;

  const wt =
    wtCert &&
    (await createWebTransportRelay({
      port: options.webTransportPort!,
      cert: wtCert.cert,
      privateKey: wtCert.privateKey,
      registry,
      adminToken: options.adminToken,
      access,
      maxSessions: options.maxWebTransportSessions,
      maxSessionsPerIp: options.maxWebTransportSessionsPerIp,
      log,
    }));

  return {
    port,
    webTransportPort: wt?.address()?.port,
    webTransportPath: WEBTRANSPORT_PATH,
    webTransportWatchPath: WATCH_PATH,
    certificate: wtCert,
    secure: !!tls,
    registry,
    /** End a device's live publisher now (default close code 1008); false if it isn't connected. */
    disconnect: (deviceId: string, code?: number, reason?: string) => registry.disconnect(deviceId, code, reason),
    /** End every publish and watch session opened with this token (close code 1008); returns how many. */
    revoke: (token: string) => access.revoke(token),
    close() {
      wt?.close();
      for (const client of [...wss.clients, ...watch.clients]) client.terminate();
      wss.close();
      watch.close();
      registry.close();
      server.close();
    },
  };
}
