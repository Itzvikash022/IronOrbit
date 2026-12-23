import { io, Socket } from 'socket.io-client';
import {
  ActiveTransport,
  BotDifficulty,
  FlagBannerEvent,
  GameMode,
  GameSettings,
  KillFeedEvent,
  MapId,
  MatchResult,
  MatchSnapshot,
  PlayerInputState,
  ProjectileEntity,
  RoomInfo,
  SupplyCrateEntity,
  TransportPreference,
} from '../shared/types';
import { PROTOCOL_VERSION } from '../shared/config';
import { isWebRtcSupported, LanMesh } from './LanMesh';

function getOrCreatePlayerId(): string {
  if (typeof window === 'undefined') return 'server';
  const existing = window.sessionStorage.getItem('iron_orbit_player_id');
  if (existing) return existing;
  const fresh =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `p_${Math.random().toString(36).slice(2, 11)}`;
  window.sessionStorage.setItem('iron_orbit_player_id', fresh);
  return fresh;
}

export interface RoomSyncPayload {
  room: RoomInfo;
  snapshot: MatchSnapshot | null;
  matchResult: MatchResult | null;
}

export interface NetworkListeners {
  onConnectChange?: (connected: boolean) => void;
  onRoomUpdated?: (room: RoomInfo) => void;
  onRejoinedRoom?: (payload: RoomSyncPayload) => void;
  onSessionExpired?: (reason: string) => void;
  /** Server runs a different protocol version: the page must be refreshed. */
  onVersionMismatch?: () => void;
  onMatchStarted?: (payload: { room: RoomInfo; snapshot: MatchSnapshot }) => void;
  onMatchSnapshot?: (snapshot: MatchSnapshot) => void;
  onShotFired?: (payload: {
    projectile: ProjectileEntity;
    shooterId: string;
    aimAngle: number;
  }) => void;
  onProjectileImpact?: (payload: {
    x: number;
    y: number;
    hitTankId: string | null;
    damage: number;
    blocked: boolean;
  }) => void;
  onTankKilled?: (payload: {
    killFeed: KillFeedEvent;
    x: number;
    y: number;
  }) => void;
  onTankRespawned?: (payload: { tankId: string; x: number; y: number }) => void;
  onCrateSpawned?: (crate: SupplyCrateEntity) => void;
  onCrateCollected?: (payload: {
    crateId: string;
    powerUp: string;
    collectorId: string;
    collectorName: string;
    x: number;
    y: number;
  }) => void;
  onFlagEvent?: (ev: FlagBannerEvent) => void;
  onAmmoRefilled?: (payload: { ammo: number }) => void;
  onMatchEnded?: (result: MatchResult) => void;
  onReturnedToLobby?: (room: RoomInfo) => void;
  onLanHostDropped?: () => void;
  onPlayerDisconnected?: (payload: {
    playerId: string;
    nickname: string;
    temporary: boolean;
    reason?: string;
  }) => void;
  onPlayerReconnected?: (payload: { playerId: string; nickname: string }) => void;
}

export class NetworkClient {
  private socket: Socket | null = null;
  readonly playerId: string;
  private listeners: NetworkListeners = {};
  private lastPingMs = 0;
  private activeRoomCode: string | null = null;
  private activeNickname: string | null = null;
  private currentRoom: RoomInfo | null = null;
  private activeTransport: ActiveTransport = 'server';
  private matchEndedDispatched = false;
  private rejoinInFlight = false;
  private lanMesh: LanMesh;

  constructor() {
    this.playerId = getOrCreatePlayerId();
    this.lanMesh = new LanMesh(this.playerId, {
      onLanEvent: (event, payload) => this.dispatchEvent(event, payload),
      onLanHostMatchEnded: (result) => {
        this.socket?.emit('match:lanEnded', result);
      },
    });
  }

  setListeners(listeners: NetworkListeners): void {
    this.listeners = listeners;
  }

  hasActiveRoom(): boolean {
    return Boolean(this.activeRoomCode && this.activeNickname);
  }

  getActiveTransport(): ActiveTransport {
    return this.activeTransport;
  }

  clearActiveRoom(): void {
    this.activeRoomCode = null;
    this.activeNickname = null;
    this.currentRoom = null;
    this.activeTransport = 'server';
    this.matchEndedDispatched = false;
    this.lanMesh.teardownAll();
  }

  private dispatchEvent(event: string, payload: unknown): void {
    switch (event) {
      case 'match:started': {
        const started = payload as { room: RoomInfo; snapshot: MatchSnapshot };
        this.matchEndedDispatched = false;
        this.currentRoom = started.room;
        this.activeTransport = started.room.lan?.activeTransport ?? 'server';
        this.listeners.onMatchStarted?.(started);
        break;
      }
      case 'match:snapshot':
        this.listeners.onMatchSnapshot?.(payload as MatchSnapshot);
        break;
      case 'shot:fired':
        this.listeners.onShotFired?.(
          payload as { projectile: ProjectileEntity; shooterId: string; aimAngle: number }
        );
        break;
      case 'projectile:impact':
        this.listeners.onProjectileImpact?.(
          payload as {
            x: number;
            y: number;
            hitTankId: string | null;
            damage: number;
            blocked: boolean;
          }
        );
        break;
      case 'tank:killed':
        this.listeners.onTankKilled?.(
          payload as { killFeed: KillFeedEvent; x: number; y: number }
        );
        break;
      case 'tank:respawned':
        this.listeners.onTankRespawned?.(
          payload as { tankId: string; x: number; y: number }
        );
        break;
      case 'crate:spawned':
        this.listeners.onCrateSpawned?.(payload as SupplyCrateEntity);
        break;
      case 'crate:collected':
        this.listeners.onCrateCollected?.(
          payload as {
            crateId: string;
            powerUp: string;
            collectorId: string;
            collectorName: string;
            x: number;
            y: number;
          }
        );
        break;
      case 'flag:event':
        this.listeners.onFlagEvent?.(payload as FlagBannerEvent);
        break;
      case 'ammo:refilled':
        this.listeners.onAmmoRefilled?.(payload as { ammo: number });
        break;
      case 'match:ended':
        if (this.matchEndedDispatched) return;
        this.matchEndedDispatched = true;
        this.listeners.onMatchEnded?.(payload as MatchResult);
        break;
      case 'room:returnedToLobby': {
        const lobbyRoom = payload as RoomInfo;
        this.currentRoom = lobbyRoom;
        this.activeTransport = lobbyRoom.lan?.activeTransport ?? 'server';
        this.matchEndedDispatched = false;
        this.lanMesh.stopLocalHostMatch();
        this.lanMesh.syncRoom(lobbyRoom);
        this.listeners.onReturnedToLobby?.(lobbyRoom);
        break;
      }
      default:
        break;
    }
  }

  connect(): Socket {
    if (this.socket) {
      if (this.socket.disconnected) {
        this.socket.connect();
      }
      return this.socket;
    }

    const serverUrl = (import.meta.env.VITE_SERVER_URL as string | undefined)?.trim();
    const opts = {
      transports: ['websocket', 'polling'],
      upgrade: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 3000,
      timeout: 20000,
      auth: { protocolVersion: PROTOCOL_VERSION },
    };

    this.socket = serverUrl ? io(serverUrl, opts) : io(opts);
    this.lanMesh.attachSocket(this.socket);

    this.socket.on('connect', () => {
      this.listeners.onConnectChange?.(true);
      if (this.activeRoomCode && this.activeNickname) {
        void this.rejoinActiveRoom();
      }
    });
    this.socket.on('connect_error', (err: Error) => {
      if (err?.message === 'version_mismatch') {
        this.socket?.io.reconnection(false);
        this.socket?.disconnect();
        this.listeners.onVersionMismatch?.();
      }
    });
    this.socket.on('disconnect', () => {
      this.listeners.onConnectChange?.(false);
    });

    this.socket.on('room:updated', (room: RoomInfo) => {
      this.currentRoom = room;
      this.activeTransport = room.lan?.activeTransport ?? 'server';
      this.lanMesh.syncRoom(room);
      this.listeners.onRoomUpdated?.(room);
    });

    this.socket.on('match:lanStart', ({ room }: { room: RoomInfo }) => {
      this.currentRoom = room;
      this.activeTransport = 'lan';
      this.matchEndedDispatched = false;
      this.lanMesh.syncRoom(room);
      if (room.hostId === this.playerId) {
        this.lanMesh.startLocalHostMatch(room, this.activeNickname ?? 'Host');
      }
    });

    this.socket.on('lan:hostDropped', () => {
      this.lanMesh.stopLocalHostMatch();
      this.activeTransport = 'server';
      this.listeners.onLanHostDropped?.();
    });

    this.socket.on(
      'match:started',
      (payload: { room: RoomInfo; snapshot: MatchSnapshot }) => {
        this.dispatchEvent('match:started', payload);
      }
    );
    this.socket.on('match:snapshot', (snapshot: MatchSnapshot) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('match:snapshot', snapshot);
    });
    this.socket.on('shot:fired', (payload) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('shot:fired', payload);
    });
    this.socket.on('projectile:impact', (payload) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('projectile:impact', payload);
    });
    this.socket.on('tank:killed', (payload) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('tank:killed', payload);
    });
    this.socket.on('tank:respawned', (payload) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('tank:respawned', payload);
    });
    this.socket.on('crate:spawned', (crate) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('crate:spawned', crate);
    });
    this.socket.on('crate:collected', (payload) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('crate:collected', payload);
    });
    this.socket.on('flag:event', (ev) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('flag:event', ev);
    });
    this.socket.on('ammo:refilled', (payload) => {
      if (this.activeTransport === 'lan') return;
      this.dispatchEvent('ammo:refilled', payload);
    });
    this.socket.on('match:ended', (result) => {
      this.dispatchEvent('match:ended', result);
    });
    this.socket.on('room:returnedToLobby', (room) => {
      this.dispatchEvent('room:returnedToLobby', room);
    });
    this.socket.on('player:disconnected', (payload) => {
      this.listeners.onPlayerDisconnected?.(payload);
    });
    this.socket.on('player:reconnected', (payload) => {
      this.listeners.onPlayerReconnected?.(payload);
    });

    return this.socket;
  }

  private async rejoinActiveRoom(): Promise<void> {
    if (
      this.rejoinInFlight ||
      !this.activeRoomCode ||
      !this.activeNickname ||
      !this.socket?.connected
    ) {
      return;
    }
    this.rejoinInFlight = true;
    const code = this.activeRoomCode;
    const nickname = this.activeNickname;
    try {
      const res = await new Promise<
        ({ ok: true } & RoomSyncPayload) | { ok: false; error: string }
      >((resolve) => {
        this.socket!.timeout(10000).emit(
          'room:join',
          { code, playerId: this.playerId, nickname },
          (
            err: Error | null,
            ack?: ({ ok: true } & RoomSyncPayload) | { ok: false; error: string }
          ) => {
            if (err || !ack) {
              resolve({ ok: false, error: '__timeout__' });
              return;
            }
            resolve(ack);
          }
        );
      });

      if (this.activeRoomCode !== code) return;

      if (res.ok) {
        this.currentRoom = res.room;
        this.activeTransport = res.room.lan?.activeTransport ?? 'server';
        this.lanMesh.syncRoom(res.room);
        this.listeners.onRejoinedRoom?.({
          room: res.room,
          snapshot: res.snapshot,
          matchResult: res.matchResult ?? null,
        });
      } else if (res.error !== '__timeout__') {
        this.clearActiveRoom();
        this.listeners.onSessionExpired?.(res.error);
      }
    } finally {
      this.rejoinInFlight = false;
    }
  }

  async syncCurrentRoom(): Promise<void> {
    if (!this.activeRoomCode || !this.activeNickname) return;
    const socket = this.connect();
    if (!socket.connected) {
      socket.connect();
      return;
    }

    const res = await new Promise<
      ({ ok: true } & RoomSyncPayload) | { ok: false; error: string }
    >((resolve) => {
      socket.timeout(8000).emit(
        'room:sync',
        (
          err: Error | null,
          ack?: ({ ok: true } & RoomSyncPayload) | { ok: false; error: string }
        ) => {
          if (err || !ack) {
            resolve({ ok: false, error: '__timeout__' });
            return;
          }
          resolve(ack);
        }
      );
    });

    if (res.ok) {
      this.currentRoom = res.room;
      this.activeTransport = res.room.lan?.activeTransport ?? 'server';
      this.lanMesh.syncRoom(res.room);
      this.listeners.onRejoinedRoom?.({
        room: res.room,
        snapshot: res.snapshot,
        matchResult: res.matchResult ?? null,
      });
    } else if (res.error !== '__timeout__') {
      await this.rejoinActiveRoom();
    }
  }

  async createRoom(
    nickname: string,
    settings?: Partial<GameSettings>
  ): Promise<{ ok: true; room: RoomInfo } | { ok: false; error: string }> {
    const socket = this.connect();
    this.lanMesh.setNickname(nickname);
    return new Promise((resolve) => {
      socket.timeout(10000).emit(
        'room:create',
        {
          playerId: this.playerId,
          nickname,
          settings,
          lanHostCapable: isWebRtcSupported(),
        },
        (
          err: Error | null,
          res?: { ok: true; room: RoomInfo } | { ok: false; error: string }
        ) => {
          if (err || !res) {
            resolve({
              ok: false,
              error: 'Server did not respond. Please check your connection and try again.',
            });
            return;
          }
          if (res.ok) {
            this.activeRoomCode = res.room.code;
            this.activeNickname = nickname;
            this.currentRoom = res.room;
            this.activeTransport = res.room.lan?.activeTransport ?? 'server';
            this.lanMesh.syncRoom(res.room);
          }
          resolve(res);
        }
      );
    });
  }

  async joinRoom(
    code: string,
    nickname: string
  ): Promise<
    ({ ok: true } & RoomSyncPayload) | { ok: false; error: string }
  > {
    const socket = this.connect();
    this.lanMesh.setNickname(nickname);
    return new Promise((resolve) => {
      socket.timeout(10000).emit(
        'room:join',
        { code, playerId: this.playerId, nickname },
        (
          err: Error | null,
          res?:
            | ({ ok: true } & RoomSyncPayload)
            | { ok: false; error: string }
        ) => {
          if (err || !res) {
            resolve({
              ok: false,
              error: 'Server did not respond. Please check your connection and try again.',
            });
            return;
          }
          if (res.ok) {
            this.activeRoomCode = res.room.code;
            this.activeNickname = nickname;
            this.currentRoom = res.room;
            this.activeTransport = res.room.lan?.activeTransport ?? 'server';
            this.lanMesh.syncRoom(res.room);
            resolve({
              ok: true,
              room: res.room,
              snapshot: res.snapshot ?? null,
              matchResult: res.matchResult ?? null,
            });
            return;
          }
          resolve(res);
        }
      );
    });
  }

  leaveRoom(): void {
    this.clearActiveRoom();
    this.socket?.emit('room:leave');
  }

  updateRoomConfig(payload: {
    mode?: GameMode;
    mapId?: MapId;
    rerollMap?: boolean;
    includeBetaMaps?: boolean;
    transportPreference?: TransportPreference;
    settings?: Partial<GameSettings>;
  }): void {
    this.socket?.emit('room:config', payload);
  }

  setBots(
    count: number,
    difficulty?: BotDifficulty
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    return new Promise((resolve) => {
      if (!this.socket?.connected) {
        resolve({ ok: false, error: 'Not connected.' });
        return;
      }
      const timer = window.setTimeout(() => {
        resolve({ ok: false, error: 'Server did not respond.' });
      }, 5000);
      this.socket.emit('room:bots', { count, difficulty }, (res: unknown) => {
        window.clearTimeout(timer);
        resolve(
          (res as { ok: true } | { ok: false; error: string }) ?? {
            ok: false,
            error: 'No response.',
          }
        );
      });
    });
  }

  switchTeam(team: 'red' | 'blue'): void {
    this.socket?.emit('room:switchTeam', { team });
  }

  startMatch(randomizeMap = false): void {
    this.socket?.emit('match:start', { randomizeMap });
  }

  returnToLobby(): void {
    this.lanMesh.stopLocalHostMatch();
    this.activeTransport = 'server';
    this.socket?.emit('match:returnToLobby');
  }

  sendInput(input: PlayerInputState): void {
    if (this.activeTransport === 'lan') {
      if (this.lanMesh.isLocalHostActive()) {
        this.lanMesh.sendLocalHostInput(input);
        return;
      }
      if (this.lanMesh.sendGuestInput(input)) {
        return;
      }
    }
    if (!this.socket?.connected) return;
    this.socket.emit('player:input', input);
  }

  sendShoot(aimAngle: number): void {
    if (this.activeTransport === 'lan') {
      if (this.lanMesh.isLocalHostActive()) {
        this.lanMesh.sendLocalHostShoot(aimAngle);
        return;
      }
      if (this.lanMesh.sendGuestShoot(aimAngle)) {
        return;
      }
    }
    if (!this.socket?.connected) return;
    this.socket.emit('player:shoot', { aimAngle });
  }

  measurePing(cb: (ms: number) => void): void {
    const lanActive =
      this.currentRoom?.lan?.activeTransport === 'lan' ||
      this.activeTransport === 'lan';

    if (lanActive && this.currentRoom) {
      if (this.currentRoom.hostId === this.playerId) {
        this.lastPingMs = 0;
        cb(0);
        return;
      }
      const probed = this.lanMesh.measureGuestPing((ms) => {
        this.lastPingMs = ms;
        cb(ms);
      });
      if (probed) return;
    }

    if (!this.socket || !this.socket.connected) return;
    const t0 = performance.now();
    this.socket.emit('ping:check', t0, () => {
      this.lastPingMs = Math.round(performance.now() - t0);
      cb(this.lastPingMs);
    });
  }
}

export const networkClient = new NetworkClient();
