/** Programmatic API; the `web-video-streamer-relay` command (cli.ts) wraps startRelay(). */
export { startRelay, type RelayServerOptions } from './server.js';
export { createRelay, isAllowed, parseTarget, splitTsDatagram, DATAGRAM_SIZE, MAX_PUBLISH_MESSAGE, type RelayOptions, type RelayTarget } from './relay.js';
export {
  StreamRegistry,
  StreamError,
  REPLACED_CLOSE_CODE,
  clientAddress,
  parsePortRange,
  type StreamInfo,
  type StreamMapping,
  type StreamRegistryOptions,
  type StreamSession,
  type StreamViewer,
} from './streams.js';
export { createWatchServer, WATCH_PATH, UNKNOWN_DEVICE_CLOSE_CODE, VIEWER_MAX_BUFFERED, type WatchServerOptions } from './watch.js';
export { AccessControl, FORBIDDEN_CLOSE_CODE, type AccessAction, type AccessControlOptions, type AccessRequest, type Authorize, type CloseSession } from './grants.js';
export {
  createWebTransportRelay,
  WEBTRANSPORT_PATH,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_SESSIONS_PER_IP,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type WebTransportRelayOptions,
} from './webtransport.js';
export { certificateHash, generateSelfSignedCertificate, SELF_SIGNED_VALIDITY_DAYS, type ServerCertificate } from './cert.js';
