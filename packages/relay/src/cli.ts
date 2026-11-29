#!/usr/bin/env node
/**
 * Environment:
 *   PORT            WebSocket / HTTP listen port (default 8090)
 *   WT_PORT         WebTransport (HTTP/3, UDP) port (default 4433; "off" disables)
 *   ALLOW           comma-separated allowed UDP outputs, e.g. "10.0.0.5:5000,127.0.0.1:*" (default "*", any address)
 *   AUTO_HOST       host for outputs auto-assigned to new devices (default 127.0.0.1)
 *   AUTO_PORTS      port range for auto-assigned outputs (default 5000-5099)
 *   MAPPINGS_FILE   JSON file keeping device -> output mappings (default ./relay-mappings.json; "off" = memory only)
 *   ADMIN_TOKEN     if set, the /streams API requires "Authorization: Bearer <token>" and
 *                   watching a stream (/watch?device=<id>) requires &token=<token>
 *   TLS_CERT/TLS_KEY  certificate and key (PEM). Used for wss:// and WebTransport;
 *                     without them WebTransport uses a generated 13-day self-signed
 *                     certificate whose hash is served at GET /cert-hash.
 *   WT_HOSTNAMES    comma-separated names/IPs for the generated certificate (default: localhost + this host's IPs)
 *   LISTEN_HOST     interface for PORT, e.g. 127.0.0.1 behind a local proxy (default: all)
 *   MAX_PUBLISH_BITRATE      bits per second a publisher may send (averaged over 2 s); the excess is dropped (default: no limit)
 *   MAX_WT_SESSIONS          open WebTransport sessions allowed in total (default 1000)
 *   MAX_WT_SESSIONS_PER_IP   open WebTransport sessions allowed per client IP (default 100)
 */
import { readFileSync } from 'node:fs';
import { startRelay } from './server.js';
import { parsePortRange } from './streams.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const allow = (process.env.ALLOW ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
const mappingsFile = process.env.MAPPINGS_FILE ?? 'relay-mappings.json';
/** A positive number from the environment, or undefined when unset; exits on anything else. */
function positive(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name} must be a positive number, got "${value}"`);
    process.exit(1);
  }
  return n;
}
const host = process.env.LISTEN_HOST || undefined;
const listenHost = host ?? '0.0.0.0';

const relay = await startRelay({
  port: Number(process.env.PORT ?? 8090),
  host,
  webTransportPort: process.env.WT_PORT === 'off' ? undefined : Number(process.env.WT_PORT ?? 4433),
  allow,
  autoHost: process.env.AUTO_HOST,
  autoPorts: process.env.AUTO_PORTS ? parsePortRange(process.env.AUTO_PORTS) : undefined,
  mappingsFile: mappingsFile === 'off' ? undefined : mappingsFile,
  adminToken: process.env.ADMIN_TOKEN || undefined,
  tls:
    process.env.TLS_CERT && process.env.TLS_KEY
      ? { cert: readFileSync(process.env.TLS_CERT, 'utf8'), key: readFileSync(process.env.TLS_KEY, 'utf8') }
      : undefined,
  hostnames: process.env.WT_HOSTNAMES?.split(','),
  maxPublishBitrate: positive('MAX_PUBLISH_BITRATE'),
  maxWebTransportSessions: positive('MAX_WT_SESSIONS'),
  maxWebTransportSessionsPerIp: positive('MAX_WT_SESSIONS_PER_IP'),
  log,
});

log(`websocket relay listening on ${relay.secure ? 'wss' : 'ws'}://${listenHost}:${relay.port}, allowed outputs: ${allow.join(', ')}`);
log(`viewers watch at ${relay.secure ? 'wss' : 'ws'}://${listenHost}:${relay.port}/watch?device=<id>`);
log(`stream API at http${relay.secure ? 's' : ''}://${listenHost}:${relay.port}/streams${process.env.ADMIN_TOKEN ? ' (admin token required)' : ''}`);
if (relay.webTransportPort) {
  const expiry = relay.secure ? '' : `; self-signed certificate valid until ${relay.certificate!.notAfter.toISOString()} (restart before then)`;
  log(`webtransport relay listening on https://0.0.0.0:${relay.webTransportPort}${relay.webTransportPath} (UDP)${expiry}`);
}
