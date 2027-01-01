import { describe, it, expect, vi } from "vitest";
import {
  disconnectRevokedSockets,
  SESSION_REVOKED_EVENT,
  SESSIONS_REVOKED_EVENT,
  type RevocableServer,
  type RevocableSocket,
} from "@/modules/realtime/revocation.js";
import { authenticateHandshakeSession, type SessionResolver } from "@/modules/realtime/handshake.js";
import { userRoom } from "@/modules/realtime/projection.js";
import { SESSION_COOKIE_NAME } from "@/modules/auth/session.js";

const sock = (sessionId: string | null) => {
  return { data: { sessionId }, disconnect: vi.fn() } satisfies RevocableSocket;
};

/** Fake io: rooms keyed by userRoom(userId). */
const fakeIo = (rooms: Record<string, RevocableSocket[]>): RevocableServer => {
  return { in: (room: string) => ({ fetchSockets: async () => rooms[room] ?? [] }) };
};

describe("disconnectRevokedSockets", () => {
  it("revokeAll disconnects the user's sockets but keeps the excepted session's", async () => {
    const a1 = sock("s1");
    const a2 = sock("s2");
    const keep = sock("s3");
    const io = fakeIo({ [userRoom("alice")]: [a1, a2, keep] });
    const n = await disconnectRevokedSockets(io, {
      name: SESSIONS_REVOKED_EVENT, actorId: "alice", entityType: "user", entityId: "alice",
      payload: { userId: "alice", exceptSessionId: "s3" },
    });
    expect(n).toBe(2);
    expect(a1.disconnect).toHaveBeenCalledWith(true);
    expect(a2.disconnect).toHaveBeenCalledWith(true);
    expect(keep.disconnect).not.toHaveBeenCalled();
  });

  it("revokeAll without an exception disconnects every socket of the user", async () => {
    const a1 = sock("s1");
    const a2 = sock("s2");
    const io = fakeIo({ [userRoom("alice")]: [a1, a2] });
    await disconnectRevokedSockets(io, {
      name: SESSIONS_REVOKED_EVENT, actorId: null, entityType: "user", entityId: "alice", payload: { userId: "alice" },
    });
    expect(a1.disconnect).toHaveBeenCalled();
    expect(a2.disconnect).toHaveBeenCalled();
  });

  it("logout disconnects only that session's socket", async () => {
    const a1 = sock("s1");
    const a2 = sock("s2");
    const io = fakeIo({ [userRoom("alice")]: [a1, a2] });
    const n = await disconnectRevokedSockets(io, {
      name: SESSION_REVOKED_EVENT, actorId: "alice", entityType: "session", entityId: "s1", payload: { userId: "alice" },
    });
    expect(n).toBe(1);
    expect(a1.disconnect).toHaveBeenCalled();
    expect(a2.disconnect).not.toHaveBeenCalled();
  });

  it("other users' sockets are never touched", async () => {
    const alice = sock("s1");
    const bob = sock("s1"); // same session id string, different user room
    const io = fakeIo({ [userRoom("alice")]: [alice], [userRoom("bob")]: [bob] });
    await disconnectRevokedSockets(io, {
      name: SESSION_REVOKED_EVENT, actorId: "alice", entityType: "session", entityId: "s1", payload: { userId: "alice" },
    });
    expect(alice.disconnect).toHaveBeenCalled();
    expect(bob.disconnect).not.toHaveBeenCalled();
  });

  it("ignores unrelated events and events without a userId", async () => {
    const a1 = sock("s1");
    const io = fakeIo({ [userRoom("alice")]: [a1] });
    expect(await disconnectRevokedSockets(io, { name: "auth.login", actorId: null, entityType: "session", entityId: "s1", payload: { userId: "alice" } })).toBe(0);
    expect(await disconnectRevokedSockets(io, { name: SESSIONS_REVOKED_EVENT, actorId: null, entityType: "user", entityId: "alice" })).toBe(0);
    expect(a1.disconnect).not.toHaveBeenCalled();
  });
});

describe("authenticateHandshakeSession", () => {
  const resolver: SessionResolver = {
    resolve: async (t) =>
      t === "tok" ? { authContext: { userId: "alice" } as never, session: { id: "sess-1" } } : null,
  };
  it("returns the session id the socket authenticated with", async () => {
    const r = await authenticateHandshakeSession(`${SESSION_COOKIE_NAME}=tok`, resolver);
    expect(r?.sessionId).toBe("sess-1");
    expect(r?.authContext.userId).toBe("alice");
  });
  it("null for an unknown token", async () => {
    expect(await authenticateHandshakeSession(`${SESSION_COOKIE_NAME}=bad`, resolver)).toBeNull();
  });
});
