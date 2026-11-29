/**
 * Optional access control for publishing and watching. An application that embeds the relay passes
 * an `authorize` callback; clients present a token (?token= on WebSocket, "token" in the
 * WebTransport request), and the callback decides whether that token may publish or watch a device.
 * Sessions are remembered by token, so revoke(token) ends them straight away.
 */
import { REPLACED_CLOSE_CODE } from './streams.js';

export type AccessAction = 'publish' | 'watch';

export interface AccessRequest {
  action: AccessAction;
  deviceId: string;
  /** What the client presented, if anything. */
  token?: string;
  /** Client address, for logging. */
  peer?: string;
}

/** Return true to allow. Throwing counts as a refusal. */
export type Authorize = (request: AccessRequest) => boolean;

/** Close code for a refused or revoked publisher or viewer (the clients treat it as final). */
export const FORBIDDEN_CLOSE_CODE = 1008;

/** Ends a session with a close code and reason. */
export type CloseSession = (code: number, reason: string) => void;

export interface AccessControlOptions {
  authorize?: Authorize;
  /** Lets viewers in without `authorize` (the relay's admin token). */
  adminToken?: string;
  /**
   * At most this many open sessions per token for the same action and device: a newer one closes
   * the oldest (REPLACED_CLOSE_CODE). Bounds what one token can open (e.g. watching the same
   * stream many times over to multiply the relay's upload) while leaving room for a reconnect
   * that overlaps the old session. Undefined = no limit. Not applied to the admin token.
   */
  maxSessionsPerDevice?: number;
}

interface Tracked {
  key: string;
  close: CloseSession;
}

export class AccessControl {
  private readonly sessions = new Map<string, Tracked[]>();
  private readonly authorize?: Authorize;
  private readonly adminToken?: string;
  private readonly maxSessionsPerDevice?: number;

  constructor(options: AccessControlOptions = {}) {
    this.authorize = options.authorize;
    this.adminToken = options.adminToken;
    this.maxSessionsPerDevice = options.maxSessionsPerDevice;
  }

  /**
   * Publishing: allowed unless an `authorize` callback says no. Watching: the admin token always
   * works; otherwise `authorize` decides, and without one, watching is open unless an admin token
   * is configured.
   */
  allows(request: AccessRequest): boolean {
    if (request.action === 'watch' && this.isAdmin(request.token)) return true;
    if (this.authorize) {
      try {
        return this.authorize(request) === true;
      } catch {
        return false;
      }
    }
    return request.action === 'publish' || !this.adminToken;
  }

  /**
   * Check `request` and, when allowed, start tracking the session at once, before any setup, so a
   * revoke() that comes while it is still being set up closes it too. Returns the function to call
   * when the session ends, or undefined when the request is refused.
   */
  admit(request: AccessRequest, close: CloseSession): (() => void) | undefined {
    if (!this.allows(request)) return undefined;
    const { token } = request;
    if (!token) return () => {};
    const key = `${request.action}:${request.deviceId}`;
    let list = this.sessions.get(token);
    if (!list) this.sessions.set(token, (list = []));
    if (this.maxSessionsPerDevice !== undefined && !this.isAdmin(token)) {
      const same = list.filter((t) => t.key === key);
      for (const old of same.slice(0, Math.max(0, same.length - this.maxSessionsPerDevice + 1))) {
        list.splice(list.indexOf(old), 1);
        try {
          old.close(REPLACED_CLOSE_CODE, 'replaced by a newer session');
        } catch {
          // Already closed.
        }
      }
    }
    const entry: Tracked = { key, close };
    list.push(entry);
    return () => {
      const current = this.sessions.get(token);
      const i = current?.indexOf(entry) ?? -1;
      if (!current || i < 0) return;
      current.splice(i, 1);
      if (!current.length) this.sessions.delete(token);
    };
  }

  /** Close every publish and watch session opened with `token`; returns how many there were. */
  revoke(token: string): number {
    const list = this.sessions.get(token);
    this.sessions.delete(token);
    if (!list) return 0;
    for (const { close } of list) {
      try {
        close(FORBIDDEN_CLOSE_CODE, 'access revoked');
      } catch {
        // Already closed.
      }
    }
    return list.length;
  }

  private isAdmin(token: string | undefined): boolean {
    return !!this.adminToken && token === this.adminToken;
  }
}
