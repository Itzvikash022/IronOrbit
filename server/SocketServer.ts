import { Server, type Socket } from 'socket.io';
import type {
  BotDifficulty,
  GameMode,
  GameSettings,
  LanPeerReport,
  MapId,
  MatchResult,
  PlayerInputState,
  TransportPreference,
} from '../src/shared/types.ts';
import { PROTOCOL_VERSION } from '../src/shared/config.ts';
import { areSamePublicNetwork, normalizeClientIp } from '../src/network/lanPolicy.ts';
import { RoomManager } from './RoomManager.ts';

function extractSocketIp(socket: Socket): string {
  const xff = socket.handshake.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff[0] : (xff ?? socket.handshake.address ?? '');
  return normalizeClientIp(raw);
}

export function attachSocketServer(io: Server): RoomManager {
  const roomManager = new RoomManager(io);
  const socketIps = new Map<string, string>();

  // Refuse clients built against a different protocol (stale browser tab / stale deploy).
  io.use((socket, next) => {
    const version = Number(socket.handshake.auth?.protocolVersion);
    if (version !== PROTOCOL_VERSION) {
      const err = new Error('version_mismatch') as Error & { data?: unknown };
      err.data = { serverVersion: PROTOCOL_VERSION, clientVersion: version || null };
      next(err);
      return;
    }
    next();
  });

  io.on('connection', (socket: Socket) => {
    socketIps.set(socket.id, extractSocketIp(socket));

    socket.on(
      'room:create',
      (
        payload: {
          playerId: string;
          nickname: string;
          settings?: Partial<GameSettings>;
          lanHostCapable?: boolean;
        },
        ack?: (res: unknown) => void
      ) => {
        const cleanNick = (payload?.nickname ?? '').trim();
        if (!cleanNick) {
          ack?.({ ok: false, error: 'Please enter a nickname.' });
          return;
        }
        const playerId = payload?.playerId || socket.id;
        const room = roomManager.createRoom(
          playerId,
          socket.id,
          cleanNick,
          payload?.settings
        );
        if (payload?.lanHostCapable) {
          room.reportLanHostCapable(playerId, true);
        }
        socket.join(room.code);
        ack?.({ ok: true, room: room.getRoomInfo(), playerId });
      }
    );

    socket.on(
      'room:join',
      (
        payload: { code: string; playerId: string; nickname: string },
        ack?: (res: unknown) => void
      ) => {
        const cleanNick = (payload?.nickname ?? '').trim();
        if (!cleanNick) {
          ack?.({ ok: false, error: 'Please enter a nickname.' });
          return;
        }
        const cleanCode = (payload?.code ?? '').trim().toUpperCase();
        if (!cleanCode) {
          ack?.({ ok: false, error: 'Please enter a room code.' });
          return;
        }
        const playerId = payload?.playerId || socket.id;
        const res = roomManager.joinRoom(cleanCode, playerId, socket.id, cleanNick);
        if (!res.ok) {
          ack?.({ ok: false, error: res.error });
          return;
        }
        socket.join(res.room.code);
        const snapshot = res.room.getCurrentSnapshot();
        ack?.({
          ok: true,
          room: res.room.getRoomInfo(),
          snapshot,
          matchResult: res.room.getLastMatchResult(),
          playerId,
          reconnected: res.reconnected,
        });
        if (snapshot) {
          socket.emit('match:snapshot', snapshot);
        }
      }
    );

    socket.on('room:sync', (ack?: (res: unknown) => void) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) {
        ack?.({ ok: false, error: 'Not currently in an active room.' });
        return;
      }
      socket.join(ctx.room.code);
      const snapshot = ctx.room.getCurrentSnapshot();
      ack?.({
        ok: true,
        room: ctx.room.getRoomInfo(),
        snapshot,
        matchResult: ctx.room.getLastMatchResult(),
      });
    });

    socket.on('room:leave', () => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (ctx) {
        socket.leave(ctx.room.code);
      }
      roomManager.leaveSocket(socket.id);
    });

    socket.on(
      'room:config',
      (payload: {
        mode?: GameMode;
        mapId?: MapId;
        rerollMap?: boolean;
        includeBetaMaps?: boolean;
        transportPreference?: TransportPreference;
        settings?: Partial<GameSettings>;
      }) => {
        const ctx = roomManager.getRoomBySocket(socket.id);
        if (!ctx) return;
        ctx.room.updateLobbyConfig(ctx.playerId, payload);
      }
    );

    socket.on('room:lanHostCapable', (payload: { capable?: boolean }) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) return;
      ctx.room.reportLanHostCapable(ctx.playerId, Boolean(payload?.capable));
    });

    socket.on(
      'room:lanReport',
      (payload: { hostId: string; direct: boolean; candidateType: string; rttMs: number | null }) => {
        const ctx = roomManager.getRoomBySocket(socket.id);
        if (!ctx || !payload?.hostId) return;
        const report: LanPeerReport = {
          direct: Boolean(payload.direct),
          candidateType: String(payload.candidateType || 'unknown'),
          rttMs: typeof payload.rttMs === 'number' ? payload.rttMs : null,
        };
        ctx.room.reportLanPeerStatus(ctx.playerId, payload.hostId, report);
      }
    );

    socket.on(
      'rtc:signal',
      (payload: {
        targetPlayerId: string;
        kind: 'offer' | 'answer' | 'ice' | 'reset';
        sdp?: unknown;
        candidate?: unknown;
      }) => {
        const ctx = roomManager.getRoomBySocket(socket.id);
        if (!ctx || !payload?.targetPlayerId) return;
        const targetSocketId = ctx.room.getSocketIdForPlayer(payload.targetPlayerId);
        if (!targetSocketId) return;
        const samePublicIp = areSamePublicNetwork(
          socketIps.get(socket.id),
          socketIps.get(targetSocketId)
        );
        io.to(targetSocketId).emit('rtc:signal', {
          fromPlayerId: ctx.playerId,
          kind: payload.kind,
          sdp: payload.sdp,
          candidate: payload.candidate,
          samePublicIp,
        });
      }
    );

    socket.on('room:switchTeam', (payload: { team: 'red' | 'blue' }) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) return;
      ctx.room.switchTeam(ctx.playerId, payload.team);
    });

    socket.on(
      'room:bots',
      (
        payload: { count?: number; difficulty?: BotDifficulty },
        ack?: (res: unknown) => void
      ) => {
        const ctx = roomManager.getRoomBySocket(socket.id);
        if (!ctx) {
          ack?.({ ok: false, error: 'Not in a room.' });
          return;
        }
        const res = ctx.room.setBots(ctx.playerId, payload?.count ?? 0, payload?.difficulty);
        ack?.(res);
      }
    );

    socket.on('match:start', (payload?: { randomizeMap?: boolean }) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) return;
      ctx.room.startMatch(ctx.playerId, Boolean(payload?.randomizeMap));
    });

    socket.on('match:lanEnded', (result: MatchResult) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx || !result) return;
      ctx.room.finishLanMatch(ctx.playerId, result);
    });

    socket.on('match:returnToLobby', () => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) return;
      ctx.room.returnToLobby(ctx.playerId);
    });

    socket.on('player:input', (input: PlayerInputState) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) return;
      ctx.room.handleInput(socket.id, input);
    });

    socket.on('player:shoot', (payload: { aimAngle: number }) => {
      const ctx = roomManager.getRoomBySocket(socket.id);
      if (!ctx) return;
      ctx.room.handleShoot(socket.id, payload?.aimAngle ?? 0);
    });

    socket.on('ping:check', (clientTs: number, ack?: (ts: number) => void) => {
      ack?.(clientTs);
    });

    socket.on('disconnect', () => {
      socketIps.delete(socket.id);
      roomManager.disconnectSocket(socket.id);
    });
  });

  return roomManager;
}
