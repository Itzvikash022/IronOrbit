import {
  DEFAULT_GAME_SETTINGS,
  RECONNECT_GRACE_MS,
  sanitizeGameSettings,
  TANK_SKINS,
  TERRAIN_ULT,
} from '../src/shared/config.ts';
import { newMatchSeed } from '../src/shared/hazards.ts';
import { ARENA_MAPS, getRandomMapId } from '../src/shared/maps.ts';
import {
  computeRoomLanReady,
  resolveMatchTransport,
} from '../src/network/lanPolicy.ts';
import {
  hasPowerUp,
  registerFireClick,
  type RotationFlipState,
  selectSafeSpawn,
  stepRotationFlip,
  stepTankMotion,
} from '../src/shared/physics.ts';
import {
  buildLeaderboard,
  checkMilestoneReached,
  tickAmmoRegen,
} from '../src/shared/rules.ts';
import type {
  ActiveTransport,
  BotDifficulty,
  FlagBannerEvent,
  FlagEntity,
  GameMode,
  GameSettings,
  KillFeedEvent,
  LanPeerReport,
  LobbyPlayer,
  MapId,
  MatchResult,
  MatchSnapshot,
  PlayerInputState,
  ProjectileEntity,
  RoomBroadcaster,
  RoomInfo,
  SupplyCrateEntity,
  TankEntity,
  TeamId,
  TerrainUltState,
  TransportPreference,
} from '../src/shared/types.ts';
import { isTeamMode } from '../src/shared/types.ts';
import { decideBotAction } from './BotAI.ts';
import type { CombatEventCallbacks } from './CombatSystem.ts';
import { CombatSystem } from './CombatSystem.ts';
import { createGameModeHandler } from './GameModeManager.ts';
import { HazardSystem } from './HazardSystem.ts';
import type { GameModeHandler } from './GameModeManager.ts';
import { PowerUpManager } from './PowerUpManager.ts';

export const MAX_BOTS = 3;
export const CTF_BOTS_JOIN_BLOCK =
  'This Capture the Flag room has bots. Ask the host to switch to FFA/Team DM or remove the bots before you can join.';

interface PlayerSession {
  playerId: string; // persistent client token
  socketId: string;
  nickname: string;
  team: TeamId;
  skinIndex: number;
  connected: boolean;
  disconnectedAt: number;
  input: PlayerInputState;
  pendingShots: number;
  flipState: RotationFlipState;
  isBot: boolean;
}

export class GameRoom {
  readonly code: string;
  private broadcaster: RoomBroadcaster;
  hostId: string;
  mode: GameMode = 'deathmatch';
  mapId: MapId;
  status: 'lobby' | 'playing' | 'ended' = 'lobby';
  settings: GameSettings;

  private sessions = new Map<string, PlayerSession>(); // keyed by playerId
  private socketToPlayer = new Map<string, string>();

  private modeHandler: GameModeHandler;
  private combat = new CombatSystem();
  private powerUps = new PowerUpManager();
  private hazards = new HazardSystem();
  private matchSeed = 1;
  includeBetaMaps = false;
  private terrainUlt: TerrainUltState | null = null;
  private terrainBurnAcc = 0;

  private transportPreference: TransportPreference = 'auto';
  private lanHostCapable = false;
  private lanPeerStatus = new Map<string, LanPeerReport>();
  activeTransport: ActiveTransport = 'server';
  /** When true, startMatch always executes locally in this GameRoom instance (used by browser LAN host). */
  private localAuthoritativeOnly = false;

  private tanks: TankEntity[] = [];
  private projectiles: ProjectileEntity[] = [];
  private crates: SupplyCrateEntity[] = [];
  private flags!: { red: FlagEntity; blue: FlagEntity };
  private teamScores = { red: 0, blue: 0 };

  private matchStartTime = 0;
  private lastTickTime = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private killCounter = 0;
  private lastMatchResult: MatchResult | null = null;
  private onEmptyCallback: (code: string) => void;
  private botDifficulty: BotDifficulty = 'player';
  private botSeq = 0;

  constructor(
    code: string,
    hostPlayerId: string,
    hostSocketId: string,
    hostNickname: string,
    broadcaster: RoomBroadcaster,
    onEmpty: (code: string) => void,
    initialSettings?: Partial<GameSettings>
  ) {
    this.code = code;
    this.broadcaster = broadcaster;
    this.hostId = hostPlayerId;
    this.mapId = getRandomMapId();
    this.settings = sanitizeGameSettings(initialSettings, DEFAULT_GAME_SETTINGS);
    this.modeHandler = createGameModeHandler(this.mode);
    this.onEmptyCallback = onEmpty;

    this.addSession(hostPlayerId, hostSocketId, hostNickname);
  }

  get playerCount(): number {
    return this.sessions.size;
  }

  humanCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (!s.isBot) n += 1;
    }
    return n;
  }

  botCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.isBot) n += 1;
    }
    return n;
  }

  /** Bots allowed in FFA/TDM always; CTF only while the room is solo (1 human). */
  botsAllowedInCurrentMode(humanOverride?: number): boolean {
    if (this.mode !== 'ctf') return true;
    return (humanOverride ?? this.humanCount()) <= 1;
  }

  hasNickname(nickname: string, excludePlayerId?: string): boolean {
    const normalized = nickname.trim().toLowerCase();
    for (const session of this.sessions.values()) {
      if (excludePlayerId && session.playerId === excludePlayerId) continue;
      if (session.nickname.toLowerCase() === normalized) return true;
    }
    return false;
  }

  hasPlayer(playerId: string): boolean {
    return this.sessions.has(playerId);
  }

  joinPlayer(
    playerId: string,
    socketId: string,
    nickname: string
  ):
    | { ok: true; reconnected: boolean; previousSocketId?: string }
    | { ok: false; error: string } {
    const existing = this.sessions.get(playerId);
    if (existing) {
      if (existing.isBot) {
        return { ok: false, error: 'That player id belongs to a bot.' };
      }
      const previousSocketId = existing.socketId;
      const wasDisconnected = !existing.connected;
      if (previousSocketId && previousSocketId !== socketId) {
        this.socketToPlayer.delete(previousSocketId);
      }
      existing.socketId = socketId;
      existing.connected = true;
      existing.disconnectedAt = 0;
      existing.input.thrust = false;
      existing.pendingShots = 0;
      existing.flipState = { pendingClicks: 0, lastClickAt: 0 };
      if (nickname.trim()) {
        const clean = nickname.trim().slice(0, 18);
        if (!this.hasNickname(clean, playerId)) {
          existing.nickname = clean;
        }
      }
      this.socketToPlayer.set(socketId, playerId);

      if (this.status === 'playing') {
        let tank = this.tanks.find((t) => t.id === playerId);
        if (!tank) {
          tank = this.createTankForSession(existing, Date.now());
          this.tanks.push(tank);
        } else {
          tank.connected = true;
          tank.nickname = existing.nickname;
        }
      }

      if (wasDisconnected) {
        this.broadcaster.emitAll('player:reconnected', {
          playerId,
          nickname: existing.nickname,
        });
      }

      this.broadcastRoomInfo();
      return { ok: true, reconnected: true, previousSocketId };
    }

    if (this.sessions.size >= this.settings.maxPlayersPerRoom) {
      return { ok: false, error: 'Room is full.' };
    }

    // CTF + bots is solo-only: joining would make 2+ humans
    if (this.mode === 'ctf' && this.botCount() > 0 && this.humanCount() >= 1) {
      return { ok: false, error: CTF_BOTS_JOIN_BLOCK };
    }

    const cleanNick = nickname.trim().slice(0, 18);
    if (!cleanNick) {
      return { ok: false, error: 'Nickname is required.' };
    }
    if (this.hasNickname(cleanNick)) {
      return { ok: false, error: 'That nickname is already active in this room.' };
    }

    const session = this.addSession(playerId, socketId, cleanNick);

    // Clear stale LAN report for new player until they complete WebRTC probe to host
    if (playerId !== this.hostId) {
      this.lanPeerStatus.delete(playerId);
    }

    // If match is already in progress, spawn tank into the live arena
    if (this.status === 'playing' && (this.activeTransport === 'server' || this.localAuthoritativeOnly)) {
      const tank = this.createTankForSession(session, Date.now());
      this.tanks.push(tank);
    }

    this.broadcastRoomInfo();
    return { ok: true, reconnected: false };
  }

  private addSession(
    playerId: string,
    socketId: string,
    nickname: string,
    isBot = false
  ): PlayerSession {
    const usedSkins = new Set(Array.from(this.sessions.values()).map((s) => s.skinIndex));
    let skinIndex = this.sessions.size % TANK_SKINS.length;
    for (let i = 0; i < TANK_SKINS.length; i++) {
      if (!usedSkins.has(i)) {
        skinIndex = i;
        break;
      }
    }

    const team: TeamId = isTeamMode(this.mode)
      ? this.modeHandler.assignTeam(
          Array.from(this.sessions.values()).map((s) => ({ team: s.team }) as TankEntity)
        )
      : 'none';

    const session: PlayerSession = {
      playerId,
      socketId,
      nickname: nickname.trim().slice(0, 18),
      team,
      skinIndex,
      connected: true,
      disconnectedAt: 0,
      input: { seq: 0, thrust: false, aimAngle: 0 },
      pendingShots: 0,
      flipState: { pendingClicks: 0, lastClickAt: 0 },
      isBot,
    };
    this.sessions.set(playerId, session);
    this.socketToPlayer.set(socketId, playerId);
    return session;
  }

  setBots(
    requesterId: string,
    count: number,
    difficulty?: BotDifficulty
  ): { ok: true } | { ok: false; error: string } {
    if (requesterId !== this.hostId) {
      return { ok: false, error: 'Only the host can manage bots.' };
    }
    if (this.status !== 'lobby') {
      return { ok: false, error: 'Bots can only be changed in the lobby.' };
    }

    const target = Math.max(0, Math.min(MAX_BOTS, Math.round(Number(count) || 0)));
    if (difficulty === 'noob' || difficulty === 'player' || difficulty === 'pro') {
      this.botDifficulty = difficulty;
    }

    if (target > 0 && !this.botsAllowedInCurrentMode()) {
      return {
        ok: false,
        error:
          'Bots in Capture the Flag are only allowed in solo rooms. Switch to FFA/Team DM, or play CTF alone with bots.',
      };
    }

    const current = this.botCount();
    if (target > current) {
      for (let i = current; i < target; i++) {
        if (this.sessions.size >= this.settings.maxPlayersPerRoom) break;
        this.botSeq += 1;
        const id = `bot_${this.code}_${this.botSeq}`;
        const nick = `Bot ${this.botSeq}`;
        this.addSession(id, `bot-socket:${id}`, nick, true);
      }
    } else if (target < current) {
      const bots = Array.from(this.sessions.values()).filter((s) => s.isBot);
      const removeN = current - target;
      for (let i = 0; i < removeN; i++) {
        const bot = bots[bots.length - 1 - i];
        if (bot) this.removePlayer(bot.playerId, 'left');
      }
    }

    this.broadcastRoomInfo();
    return { ok: true };
  }

  handleDisconnect(socketId: string): void {
    const playerId = this.socketToPlayer.get(socketId);
    if (!playerId) return;
    this.socketToPlayer.delete(socketId);
    const session = this.sessions.get(playerId);
    if (!session || session.socketId !== socketId) return;

    session.connected = false;
    session.disconnectedAt = Date.now();
    session.input.thrust = false;
    session.pendingShots = 0;
    session.flipState = { pendingClicks: 0, lastClickAt: 0 };

    const tank = this.tanks.find((t) => t.id === playerId);
    if (tank) {
      tank.connected = false;
      tank.vx = 0;
      tank.vy = 0;
      // Drop flag immediately if carrier disconnects
      if (
        this.status === 'playing' &&
        (tank.carryingFlag === 'red' || tank.carryingFlag === 'blue')
      ) {
        const carriedTeam: 'red' | 'blue' = tank.carryingFlag;
        const flag = this.flags[carriedTeam];
        flag.state = 'dropped';
        flag.x = tank.x;
        flag.y = tank.y;
        flag.carrierId = null;
        tank.carryingFlag = 'none';
      }
    }

    this.broadcaster.emitAll('player:disconnected', {
      playerId,
      nickname: session.nickname,
      temporary: true,
    });
    this.broadcastRoomInfo();
  }

  removePlayer(playerId: string, reason: 'left' | 'timeout'): void {
    const session = this.sessions.get(playerId);
    if (!session) return;

    this.socketToPlayer.delete(session.socketId);
    this.sessions.delete(playerId);
    this.lanPeerStatus.delete(playerId);

    const tank = this.tanks.find((t) => t.id === playerId);
    if (
      tank &&
      this.status === 'playing' &&
      (tank.carryingFlag === 'red' || tank.carryingFlag === 'blue')
    ) {
      const carriedTeam: 'red' | 'blue' = tank.carryingFlag;
      const flag = this.flags[carriedTeam];
      flag.state = 'dropped';
      flag.x = tank.x;
      flag.y = tank.y;
      flag.carrierId = null;
    }
    this.tanks = this.tanks.filter((t) => t.id !== playerId);

    // Drop leftover bots when the last human leaves
    if (this.humanCount() === 0) {
      const botIds = Array.from(this.sessions.values())
        .filter((s) => s.isBot)
        .map((s) => s.playerId);
      for (const id of botIds) {
        this.socketToPlayer.delete(this.sessions.get(id)?.socketId ?? '');
        this.sessions.delete(id);
        this.tanks = this.tanks.filter((t) => t.id !== id);
      }
      this.stopLoop();
      this.onEmptyCallback(this.code);
      return;
    }

    // Reassign host if needed (humans only)
    let lanHostDropped = false;
    if (this.hostId === playerId) {
      const nextHost =
        Array.from(this.sessions.values()).find((s) => s.connected && !s.isBot) ??
        Array.from(this.sessions.values()).find((s) => !s.isBot);
      if (nextHost) {
        this.hostId = nextHost.playerId;
        this.lanHostCapable = false;
        this.lanPeerStatus.clear();
        if (this.status === 'playing' && this.activeTransport === 'lan' && !this.localAuthoritativeOnly) {
          lanHostDropped = true;
          this.status = 'lobby';
          this.activeTransport = 'server';
          this.lastMatchResult = null;
        }
      }
    }

    this.broadcaster.emitAll('player:disconnected', {
      playerId,
      nickname: session.nickname,
      temporary: false,
      reason,
    });
    this.broadcastRoomInfo();
    if (lanHostDropped) {
      this.broadcaster.emitAll('lan:hostDropped', {
        newHostId: this.hostId,
      });
      this.broadcaster.emitAll('room:returnedToLobby', this.getRoomInfo());
    }
  }

  getSocketIdForPlayer(playerId: string): string | null {
    const session = this.sessions.get(playerId);
    if (!session || session.isBot || !session.connected) return null;
    return session.socketId;
  }

  reportLanHostCapable(playerId: string, capable: boolean): void {
    if (playerId !== this.hostId) return;
    if (this.lanHostCapable === capable) return;
    this.lanHostCapable = Boolean(capable);
    this.broadcastRoomInfo();
  }

  reportLanPeerStatus(
    playerId: string,
    hostId: string,
    report: LanPeerReport
  ): void {
    if (hostId !== this.hostId || playerId === this.hostId) return;
    const session = this.sessions.get(playerId);
    if (!session || session.isBot) return;
    this.lanPeerStatus.set(playerId, {
      direct: Boolean(report.direct),
      candidateType: String(report.candidateType || 'unknown').slice(0, 24),
      rttMs:
        typeof report.rttMs === 'number' && Number.isFinite(report.rttMs)
          ? Math.max(0, Math.round(report.rttMs))
          : null,
    });
    this.broadcastRoomInfo();
  }

  isLanReady(): boolean {
    const players: LobbyPlayer[] = Array.from(this.sessions.values()).map((s) => ({
      id: s.playerId,
      nickname: s.nickname,
      team: s.team,
      skinIndex: s.skinIndex,
      isHost: s.playerId === this.hostId,
      connected: s.connected,
      isBot: s.isBot || undefined,
    }));
    const peerRecord: Record<string, LanPeerReport> = {};
    for (const [k, v] of this.lanPeerStatus.entries()) {
      peerRecord[k] = v;
    }
    return computeRoomLanReady(
      players,
      this.hostId,
      this.lanHostCapable,
      this.transportPreference,
      peerRecord
    );
  }

  /** Populates sessions & settings from a server RoomInfo so the browser host runs the exact same simulation. */
  hydrateFromRoomInfo(roomInfo: RoomInfo, hostSocketId: string): void {
    this.localAuthoritativeOnly = true;
    this.activeTransport = 'lan';
    this.stopLoop();
    this.sessions.clear();
    this.socketToPlayer.clear();
    this.hostId = roomInfo.hostId;
    this.mode = roomInfo.mode;
    this.modeHandler = createGameModeHandler(this.mode);
    this.mapId = roomInfo.mapId;
    this.settings = sanitizeGameSettings(roomInfo.settings, DEFAULT_GAME_SETTINGS);
    this.botDifficulty = roomInfo.botDifficulty;
    this.includeBetaMaps = Boolean(roomInfo.includeBetaMaps);
    this.status = 'lobby';

    for (const p of roomInfo.players) {
      const sock =
        p.id === roomInfo.hostId
          ? hostSocketId
          : p.isBot
            ? `bot-socket:${p.id}`
            : `rtc:${p.id}`;
      const session: PlayerSession = {
        playerId: p.id,
        socketId: sock,
        nickname: p.nickname,
        team: p.team,
        skinIndex: p.skinIndex,
        connected: p.connected,
        disconnectedAt: 0,
        input: { seq: 0, thrust: false, aimAngle: 0 },
        pendingShots: 0,
        flipState: { pendingClicks: 0, lastClickAt: 0 },
        isBot: Boolean(p.isBot),
      };
      this.sessions.set(p.id, session);
      this.socketToPlayer.set(sock, p.id);
    }
  }

  updateLobbyConfig(
    requesterId: string,
    payload: {
      mode?: GameMode;
      mapId?: MapId;
      rerollMap?: boolean;
      includeBetaMaps?: boolean;
      transportPreference?: TransportPreference;
      settings?: Partial<GameSettings>;
    }
  ): void {
    if (requesterId !== this.hostId) return;

    if (
      payload.transportPreference === 'auto' ||
      payload.transportPreference === 'server'
    ) {
      this.transportPreference = payload.transportPreference;
    }

    if (typeof payload.includeBetaMaps === 'boolean') {
      this.includeBetaMaps = payload.includeBetaMaps;
    }

    if (payload.mode && payload.mode !== this.mode) {
      const nextMode = payload.mode;
      // CTF with bots requires solo — strip bots when 2+ humans switch into CTF
      if (nextMode === 'ctf' && this.botCount() > 0 && this.humanCount() >= 2) {
        const bots = Array.from(this.sessions.values()).filter((s) => s.isBot);
        for (const bot of bots) {
          this.removePlayer(bot.playerId, 'left');
        }
      }

      this.mode = nextMode;
      this.modeHandler = createGameModeHandler(this.mode);

      // Mode-specific kill-target defaults (host can still edit afterward)
      if (nextMode === 'tdm') {
        this.settings = sanitizeGameSettings({ killTarget: 40 }, this.settings);
      } else if (nextMode === 'deathmatch') {
        this.settings = sanitizeGameSettings({ killTarget: 10 }, this.settings);
      }

      if (!isTeamMode(this.mode)) {
        for (const s of this.sessions.values()) s.team = 'none';
      } else {
        const list = Array.from(this.sessions.values());
        list.forEach((s, idx) => {
          s.team = idx % 2 === 0 ? 'red' : 'blue';
        });
      }
    }

    if (payload.rerollMap) {
      this.mapId = getRandomMapId(this.mapId, this.includeBetaMaps);
    } else if (payload.mapId && ARENA_MAPS[payload.mapId]) {
      this.mapId = payload.mapId;
    }

    if (payload.settings) {
      this.settings = sanitizeGameSettings(payload.settings, this.settings);
    }

    this.broadcastRoomInfo();
  }

  switchTeam(playerId: string, team: 'red' | 'blue'): void {
    if (!isTeamMode(this.mode) || this.status !== 'lobby') return;
    const session = this.sessions.get(playerId);
    if (!session) return;
    session.team = team;
    this.broadcastRoomInfo();
  }

  startMatch(requesterId: string, randomizeMap = false): void {
    if (requesterId !== this.hostId) return;
    if (randomizeMap) {
      this.mapId = getRandomMapId(undefined, this.includeBetaMaps);
    }

    // In server mode, delegate match simulation to the LAN Host when every human is directly on LAN.
    if (!this.localAuthoritativeOnly) {
      const transport = resolveMatchTransport(this.isLanReady(), this.transportPreference);
      if (transport === 'lan') {
        this.stopLoop();
        this.activeTransport = 'lan';
        this.status = 'playing';
        this.lastMatchResult = null;
        this.broadcastRoomInfo();
        this.broadcaster.emitAll('match:lanStart', {
          room: this.getRoomInfo(),
        });
        return;
      }
      this.activeTransport = 'server';
    }

    const nowMs = Date.now();
    const map = ARENA_MAPS[this.mapId];
    this.matchSeed = newMatchSeed();
    this.hazards.reset(map, this.matchSeed, nowMs);
    this.status = 'playing';
    this.lastMatchResult = null;
    this.matchStartTime = nowMs;
    this.lastTickTime = nowMs;
    this.projectiles = [];
    this.crates = [];
    this.teamScores = { red: 0, blue: 0 };
    this.combat.reset();
    this.powerUps.reset(nowMs);
    this.terrainUlt = null;
    this.terrainBurnAcc = 0;

    this.flags = {
      red: {
        team: 'red',
        x: map.redBase.x,
        y: map.redBase.y,
        homeX: map.redBase.x,
        homeY: map.redBase.y,
        state: 'at_base',
        carrierId: null,
      },
      blue: {
        team: 'blue',
        x: map.blueBase.x,
        y: map.blueBase.y,
        homeX: map.blueBase.x,
        homeY: map.blueBase.y,
        state: 'at_base',
        carrierId: null,
      },
    };

    // Ensure balanced teams in CTF / Team Deathmatch
    if (isTeamMode(this.mode)) {
      const list = Array.from(this.sessions.values());
      const needsAssign = list.some((s) => s.team !== 'red' && s.team !== 'blue');
      if (needsAssign) {
        list.forEach((s, idx) => {
          s.team = idx % 2 === 0 ? 'red' : 'blue';
        });
      }
    } else {
      for (const s of this.sessions.values()) {
        s.team = 'none';
      }
    }

    this.tanks = [];
    for (const session of this.sessions.values()) {
      session.pendingShots = 0;
      session.flipState = { pendingClicks: 0, lastClickAt: 0 };
      this.tanks.push(this.createTankForSession(session, nowMs));
    }

    this.broadcastRoomInfo();
    this.broadcaster.emitAll('match:started', {
      room: this.getRoomInfo(),
      snapshot: this.buildSnapshot(nowMs),
    });

    this.startLoop();
  }

  finishLanMatch(requesterId: string, result: MatchResult): void {
    if (requesterId !== this.hostId) return;
    if (this.activeTransport !== 'lan' || this.status !== 'playing') return;
    this.stopLoop();
    this.status = 'ended';
    this.lastMatchResult = result;
    this.broadcastRoomInfo();
    this.broadcaster.emitAll('match:ended', result);
  }

  returnToLobby(requesterId: string): void {
    if (requesterId !== this.hostId) return;
    this.stopLoop();
    this.status = 'lobby';
    this.activeTransport = 'server';
    this.lastMatchResult = null;
    this.projectiles = [];
    this.crates = [];
    this.tanks = [];
    this.mapId = getRandomMapId(undefined, this.includeBetaMaps);
    this.broadcastRoomInfo();
    this.broadcaster.emitAll('room:returnedToLobby', this.getRoomInfo());
  }

  handleInput(socketId: string, input: PlayerInputState): void {
    if (this.status !== 'playing') return;
    const playerId = this.socketToPlayer.get(socketId);
    if (!playerId) return;
    const session = this.sessions.get(playerId);
    if (!session) return;

    session.input = {
      seq: input.seq,
      thrust: Boolean(input.thrust),
      aimAngle: Number.isFinite(input.aimAngle) ? input.aimAngle : session.input.aimAngle,
    };
  }

  handleShoot(socketId: string, _aimAngle?: number): void {
    if (this.status !== 'playing') return;
    const playerId = this.socketToPlayer.get(socketId);
    if (!playerId) return;
    const session = this.sessions.get(playerId);
    if (!session) return;
    const tank = this.tanks.find((t) => t.id === playerId);
    if (tank?.alive) {
      registerFireClick(session.flipState, Date.now());
    }
    if (session.pendingShots < 3) {
      session.pendingShots += 1;
    }
  }

  getRoomInfo(): RoomInfo {
    const players: LobbyPlayer[] = Array.from(this.sessions.values()).map((s) => ({
      id: s.playerId,
      nickname: s.nickname,
      team: s.team,
      skinIndex: s.skinIndex,
      isHost: s.playerId === this.hostId,
      connected: s.connected,
      isBot: s.isBot || undefined,
    }));

    const peerStatus: Record<string, LanPeerReport> = {};
    for (const [k, v] of this.lanPeerStatus.entries()) {
      peerStatus[k] = v;
    }
    const lanReady = computeRoomLanReady(
      players,
      this.hostId,
      this.lanHostCapable,
      this.transportPreference,
      peerStatus
    );
    const activeTransport: ActiveTransport =
      this.status === 'playing'
        ? this.activeTransport
        : resolveMatchTransport(lanReady, this.transportPreference);

    return {
      code: this.code,
      hostId: this.hostId,
      mode: this.mode,
      mapId: this.mapId,
      status: this.status,
      players,
      settings: this.settings,
      botDifficulty: this.botDifficulty,
      includeBetaMaps: this.includeBetaMaps,
      lan: {
        preference: this.transportPreference,
        hostCapable: this.lanHostCapable,
        lanReady,
        activeTransport,
        peerStatus,
      },
    };
  }

  getCurrentSnapshot(): MatchSnapshot | null {
    if (this.status !== 'playing') return null;
    if (this.activeTransport === 'lan' && !this.localAuthoritativeOnly) {
      return null;
    }
    return this.buildSnapshot(Date.now());
  }

  getLastMatchResult(): MatchResult | null {
    return this.status === 'ended' ? this.lastMatchResult : null;
  }

  private broadcastRoomInfo(): void {
    this.broadcaster.emitAll('room:updated', this.getRoomInfo());
  }

  private createTankForSession(session: PlayerSession, nowMs: number): TankEntity {
    const map = ARENA_MAPS[this.mapId];
    const spawns = isTeamMode(this.mode)
      ? session.team === 'red'
        ? map.redSpawns
        : map.blueSpawns
      : map.ffaSpawns;

    const enemies = this.tanks.filter((t) => {
      if (isTeamMode(this.mode) && t.team === session.team) return false;
      return true;
    });
    const pos = selectSafeSpawn(spawns, enemies, map.obstacles);

    const spawnAngle = Math.random() * Math.PI * 2 - Math.PI;

    return {
      id: session.playerId,
      nickname: session.nickname,
      team: session.team,
      skinIndex: session.skinIndex,
      x: pos.x,
      y: pos.y,
      vx: 0,
      vy: 0,
      angle: spawnAngle,
      aimAngle: spawnAngle,
      rotationDir: 1,
      hp: 100,
      maxHp: 100,
      ammo: this.settings.maxAmmo,
      maxAmmo: this.settings.maxAmmo,
      ammoRegenProgress: 0,
      lastShotAt: 0,
      alive: true,
      respawnAt: 0,
      invincibleUntil: nowMs + this.settings.invincibilityDurationMs,
      activePowerUps: [],
      kills: 0,
      deaths: 0,
      assists: 0,
      captures: 0,
      score: 0,
      carryingFlag: 'none',
      connected: session.connected,
      lastProcessedSeq: 0,
      isBot: session.isBot || undefined,
      terrainCharges: 0,
      slowedUntil: 0,
      gustShieldUntil: 0,
      stunnedUntil: 0,
    };
  }

  private isTerrainUltOpponent(owner: TankEntity, other: TankEntity): boolean {
    if (other.id === owner.id || !other.alive) return false;
    if (isTeamMode(this.mode) && owner.team !== 'none') return other.team !== owner.team;
    return true;
  }

  private isTerrainUltAlly(owner: TankEntity, other: TankEntity): boolean {
    if (!other.alive) return false;
    if (other.id === owner.id) return true;
    if (isTeamMode(this.mode) && owner.team !== 'none') return other.team === owner.team;
    return false;
  }

  private activateTerrainUlt(collector: TankEntity, nowMs: number): void {
    const kind = ARENA_MAPS[this.mapId].hazardSpec?.terrainUlt;
    if (!kind) return;
    const expiresAt = nowMs + TERRAIN_ULT.durationMs;
    this.terrainUlt = {
      kind,
      ownerId: collector.id,
      ownerTeam: collector.team,
      expiresAt,
    };
    this.terrainBurnAcc = 0;

    if (kind === 'freeze') {
      for (const t of this.tanks) {
        if (this.isTerrainUltOpponent(collector, t)) t.stunnedUntil = expiresAt;
      }
    } else if (kind === 'slow') {
      for (const t of this.tanks) {
        if (this.isTerrainUltOpponent(collector, t)) t.slowedUntil = expiresAt;
      }
    } else if (kind === 'gust_shield') {
      for (const t of this.tanks) {
        if (this.isTerrainUltAlly(collector, t)) t.gustShieldUntil = expiresAt;
      }
    }

    this.broadcaster.emitAll('terrain:ult', {
      kind,
      ownerId: collector.id,
      ownerName: collector.nickname,
      ownerTeam: collector.team,
      expiresAt,
    });
  }

  private tickTerrainUlt(
    nowMs: number,
    dt: number,
    combatCallbacks: CombatEventCallbacks
  ): void {
    if (!this.terrainUlt) return;
    if (nowMs >= this.terrainUlt.expiresAt) {
      this.terrainUlt = null;
      this.terrainBurnAcc = 0;
      return;
    }
    if (this.terrainUlt.kind !== 'burn') return;
    const owner = this.tanks.find((t) => t.id === this.terrainUlt!.ownerId);
    if (!owner) return;
    this.terrainBurnAcc += TERRAIN_ULT.burnDps * dt;
    const whole = Math.floor(this.terrainBurnAcc);
    if (whole < 1) return;
    this.terrainBurnAcc -= whole;
    for (const t of this.tanks) {
      if (!this.isTerrainUltOpponent(owner, t)) continue;
      this.combat.applyEnvironmentHit(t, whole, this.tanks, this.settings, nowMs, combatCallbacks);
    }
  }

  private startLoop(): void {
    this.stopLoop();
    const tickMs = Math.max(25, Math.round(1000 / this.settings.serverTickRate));
    this.tickTimer = setInterval(() => this.stepTick(), tickMs);
  }

  stopLoop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  cleanupDisconnected(nowMs: number): void {
    const toRemove: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.isBot) continue;
      if (!session.connected && nowMs - session.disconnectedAt >= RECONNECT_GRACE_MS) {
        toRemove.push(session.playerId);
      }
    }
    for (const id of toRemove) {
      this.removePlayer(id, 'timeout');
    }
  }

  private runBotControllers(nowMs: number): void {
    for (const session of this.sessions.values()) {
      if (!session.isBot || !session.connected) continue;
      const tank = this.tanks.find((t) => t.id === session.playerId);
      if (!tank || !tank.alive) {
        session.input.thrust = false;
        continue;
      }

      const decision = decideBotAction(
        tank,
        this.tanks,
        this.mode,
        this.botDifficulty,
        Math.random,
        { isLava: (x, y) => this.hazards.surfaceAt(x, y) === 'lava' }
      );
      session.input = {
        seq: session.input.seq + 1,
        thrust: decision.thrust,
        aimAngle: tank.angle,
      };
      if (decision.wantFlip) {
        registerFireClick(session.flipState, nowMs);
      }
      if (decision.wantShoot && session.pendingShots < 1) {
        session.pendingShots += 1;
      }
    }
  }

  private stepTick(): void {
    const nowMs = Date.now();
    const rawDt = (nowMs - this.lastTickTime) / 1000;
    this.lastTickTime = nowMs;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.1);

    this.cleanupDisconnected(nowMs);
    if (this.status !== 'playing') return;

    this.runBotControllers(nowMs);

    const map = ARENA_MAPS[this.mapId];
    const combatCallbacks: CombatEventCallbacks = {
      onShotFired: (proj, shooter) => {
        this.broadcaster.emitAll('shot:fired', {
          projectile: proj,
          shooterId: shooter.id,
          aimAngle: shooter.aimAngle,
        });
      },
      onProjectileImpact: (x, y, hitTankId, damage, blocked) => {
        this.broadcaster.emitAll('projectile:impact', {
          x,
          y,
          hitTankId,
          damage,
          blocked,
        });
      },
      onTankKilled: (victim, killer, assisters) => {
        this.modeHandler.onTankKilled(
          victim,
          killer,
          assisters,
          this.flags,
          (ev) => this.emitFlagEvent(ev),
          nowMs
        );
        const killFeed: KillFeedEvent = {
          id: `k_${++this.killCounter}`,
          killerId: killer ? killer.id : '',
          killerName: killer ? killer.nickname : 'Environment',
          victimId: victim.id,
          victimName: victim.nickname,
          killerTeam: killer ? killer.team : 'none',
          victimTeam: victim.team,
          timestamp: nowMs,
        };
        this.broadcaster.emitAll('tank:killed', {
          killFeed,
          x: victim.x,
          y: victim.y,
        });
      },
      onTankRespawned: (tank) => {
        this.broadcaster.emitAll('tank:respawned', {
          tankId: tank.id,
          x: tank.x,
          y: tank.y,
        });
      },
    };

    // 1. Update tank movement, ammo regen, and fire queued shots
    for (const tank of this.tanks) {
      const session = this.sessions.get(tank.id);
      if (!session || !session.connected) continue;

      tank.lastProcessedSeq = session.input.seq;
      stepRotationFlip(tank, session.flipState, nowMs, this.settings);
      stepTankMotion(tank, session.input.thrust, dt, map, this.settings, nowMs, {
        surface: this.hazards.surfaceAt(tank.x, tank.y),
        slowed: (tank.slowedUntil ?? 0) > nowMs,
      });
      tank.aimAngle = tank.angle;

      const refilled = tickAmmoRegen(tank, dt, this.settings);
      if (refilled) {
        this.broadcaster.emitTo(session.socketId, 'ammo:refilled', { ammo: tank.ammo });
      }

      if (session.pendingShots > 0) {
        const fired = this.combat.tryFire(
          tank,
          this.settings,
          nowMs,
          this.projectiles,
          combatCallbacks
        );
        if (fired) {
          session.pendingShots -= 1;
        } else if (
          !tank.alive ||
          (tank.ammo <= 0 && !hasPowerUp(tank, 'infinite_ammo', nowMs))
        ) {
          // Drop queued shots that can never fire; keep them while cooling down
          session.pendingShots = 0;
        }
      }
    }

    // 1b. Environment hazards: lava burns, stun bombs, wall turrets
    this.hazards.tick(nowMs, dt, this.tanks, this.projectiles, this.mode, this.settings, {
      onTurretShot: (proj, turret) => {
        this.broadcaster.emitAll('shot:fired', {
          projectile: proj,
          shooterId: turret.id,
          aimAngle: turret.angle,
        });
      },
      onEnvironmentDamage: (victim, amount, at) => {
        this.combat.applyEnvironmentHit(victim, amount, this.tanks, this.settings, at, combatCallbacks);
      },
      onBombDetonated: () => {},
    });

    // 2. Step projectiles and resolve hits (wind bends every shell)
    this.combat.stepProjectiles(
      dt,
      this.projectiles,
      this.tanks,
      map,
      this.mode,
      this.settings,
      nowMs,
      combatCallbacks,
      this.hazards.windAccelAt(nowMs)
    );

    // 3. Step respawns
    this.combat.stepRespawns(
      this.tanks,
      map,
      this.mode,
      this.settings,
      nowMs,
      combatCallbacks
    );

    // 4. Step supply crates and power-ups
    this.powerUps.tick(this.crates, this.tanks, map, this.settings, nowMs, {
      onCrateSpawned: (crate) => {
        this.broadcaster.emitAll('crate:spawned', crate);
      },
      onCrateCollected: (crate, collector) => {
        this.broadcaster.emitAll('crate:collected', {
          crateId: crate.id,
          powerUp: crate.powerUp,
          collectorId: collector.id,
          collectorName: collector.nickname,
          x: crate.x,
          y: crate.y,
          terrainCharges: collector.terrainCharges ?? 0,
        });
      },
      onTerrainUltReady: (collector) => this.activateTerrainUlt(collector, nowMs),
    });

    this.tickTerrainUlt(nowMs, dt, combatCallbacks);

    // 5. Mode-specific tick (e.g. CTF flag interactions)
    this.modeHandler.tick(
      this.tanks,
      this.flags,
      map,
      this.teamScores,
      (ev) => this.emitFlagEvent(ev),
      nowMs
    );

    // 6. Check milestone instant-win condition and match timer expiry
    const elapsedSec = (nowMs - this.matchStartTime) / 1000;
    if (checkMilestoneReached(this.mode, this.settings, this.tanks, this.teamScores)) {
      this.broadcaster.emitAll('match:snapshot', this.buildSnapshot(nowMs));
      this.endMatch(Math.max(1, Math.round(elapsedSec)), 'milestone');
      return;
    }

    const remainingSec = Math.max(0, Math.ceil(this.settings.matchDurationSec - elapsedSec));
    if (remainingSec <= 0) {
      this.endMatch(Math.round(elapsedSec), 'timer');
      return;
    }

    // 7. Broadcast snapshot
    this.broadcaster.emitAll('match:snapshot', this.buildSnapshot(nowMs));
  }

  private emitFlagEvent(ev: FlagBannerEvent): void {
    this.broadcaster.emitAll('flag:event', ev);
  }

  private buildSnapshot(nowMs: number): MatchSnapshot {
    const elapsedSec = (nowMs - this.matchStartTime) / 1000;
    const timeRemainingSec = Math.max(
      0,
      Math.ceil(this.settings.matchDurationSec - elapsedSec)
    );
    return {
      serverTime: nowMs,
      timeRemainingSec,
      matchSeed: this.matchSeed,
      matchStartTime: this.matchStartTime,
      turrets: this.hazards.getTurretEntities(),
      terrainUlt: this.terrainUlt,
      mode: this.mode,
      mapId: this.mapId,
      tanks: this.tanks,
      projectiles: this.projectiles,
      crates: this.crates,
      flags: this.flags,
      teamScores: { ...this.teamScores },
      dmWinMode: this.settings.dmWinMode,
      killTarget: this.settings.killTarget,
      ctfWinMode: this.settings.ctfWinMode,
      flagTarget: this.settings.flagTarget,
      leaderboard: buildLeaderboard(this.tanks),
    };
  }

  private endMatch(durationSec: number, endReason: 'milestone' | 'timer'): void {
    this.stopLoop();
    this.status = 'ended';
    const map = ARENA_MAPS[this.mapId];
    const result = this.modeHandler.buildMatchResult(
      map,
      durationSec,
      endReason,
      this.tanks,
      this.teamScores
    );
    this.lastMatchResult = result;
    this.broadcastRoomInfo();
    this.broadcaster.emitAll('match:ended', result);
  }
}
