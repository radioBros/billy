import type { DomainEvent } from "@/platform/service.js";
import { userRoom } from "@/modules/realtime/projection.js";

/** Domain events the auth layer emits when sessions are revoked (realtime only observes them). */
export const SESSION_REVOKED_EVENT = "auth.session_revoked";
export const SESSIONS_REVOKED_EVENT = "auth.sessions_revoked";

/** The slice of a socket / socket.io server the revocation handler needs. */
export interface RevocableSocket {
  data: { sessionId?: string | null };
  disconnect(close?: boolean): unknown;
}
export interface RevocableServer {
  in(room: string): { fetchSockets(): Promise<RevocableSocket[]> };
}

/**
 * Disconnect the sockets whose session was just revoked.
 *  - `auth.session_revoked` (payload.userId, entityId = session id): that session's sockets.
 *  - `auth.sessions_revoked` (payload.userId, optional payload.exceptSessionId): all the user's
 *    sockets except the kept session's. A socket with an unknown session id is disconnected
 *    (fail-closed). Returns the number of sockets disconnected.
 */
export const disconnectRevokedSockets = async (io: RevocableServer, event: DomainEvent): Promise<number> => {
  const single = event.name === SESSION_REVOKED_EVENT;
  if (!single && event.name !== SESSIONS_REVOKED_EVENT) return 0;
  const userId = event.payload?.userId;
  if (typeof userId !== "string" || !userId) return 0;
  const except = typeof event.payload?.exceptSessionId === "string" ? event.payload.exceptSessionId : null;
  const sockets = await io.in(userRoom(userId)).fetchSockets();
  let n = 0;
  for (const s of sockets) {
    const sid = s.data.sessionId ?? null;
    const hit = single ? sid === null || sid === event.entityId : sid === null || sid !== except;
    if (!hit) continue;
    s.disconnect(true);
    n++;
  }
  return n;
};
