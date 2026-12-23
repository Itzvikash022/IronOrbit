import type { Socket } from 'socket.io-client';
import { GameRoom } from '../../server/GameRoom.ts';
import type {
  LanPeerReport,
  MatchResult,
  PlayerInputState,
  RoomInfo,
} from '../shared/types.ts';
import { evaluateLanDirectLink } from './lanPolicy.ts';

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  iceCandidatePoolSize: 2,
};

interface RtcSignalPayload {
  fromPlayerId: string;
  kind: 'offer' | 'answer' | 'ice' | 'reset';
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  samePublicIp?: boolean;
}

interface HostPeerSlot {
  peerId: string;
  pc: RTCPeerConnection;
  ctrl: RTCDataChannel | null;
  fast: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
}

interface GuestPeerSlot {
  hostId: string;
  pc: RTCPeerConnection;
  ctrl: RTCDataChannel;
  fast: RTCDataChannel;
  pendingIce: RTCIceCandidateInit[];
  samePublicIp: boolean;
  reported: boolean;
  reportTimer: number | null;
  pendingPings: Map<number, { sentAt: number; resolve: (ms: number) => void }>;
}

export interface LanEventSink {
  onLanEvent: (event: string, payload: unknown) => void;
  onLanHostMatchEnded: (result: MatchResult) => void;
}

export function isWebRtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof RTCPeerConnection !== 'undefined';
}

export class LanMesh {
  private socket: Socket | null = null;
  private localPlayerId: string;
  private sink: LanEventSink;

  private currentRoom: RoomInfo | null = null;
  private localNickname = 'Pilot';
  private hostPeers = new Map<string, HostPeerSlot>();
  private guestPeer: GuestPeerSlot | null = null;
  private localHostRoom: GameRoom | null = null;
  private pingSeq = 0;

  constructor(localPlayerId: string, sink: LanEventSink) {
    this.localPlayerId = localPlayerId;
    this.sink = sink;
  }

  setNickname(nickname: string): void {
    if (nickname.trim()) {
      this.localNickname = nickname.trim().slice(0, 18);
    }
  }

  attachSocket(socket: Socket): void {
    if (this.socket === socket) return;
    this.socket = socket;
    socket.on('rtc:signal', (payload: RtcSignalPayload) => {
      void this.handleSignal(payload);
    });
  }

  isLocalHostActive(): boolean {
    return Boolean(this.localHostRoom && this.localHostRoom.status === 'playing');
  }

  getGuestRttMs(): number | null {
    if (!this.currentRoom) return null;
    return this.currentRoom.lan?.peerStatus?.[this.localPlayerId]?.rttMs ?? null;
  }

  syncRoom(room: RoomInfo | null): void {
    this.currentRoom = room;
    if (!room || !isWebRtcSupported()) {
      this.teardownAll();
      return;
    }

    const isHost = room.hostId === this.localPlayerId;
    if (isHost) {
      this.closeGuestPeer();
      if (room.lan && !room.lan.hostCapable) {
        this.socket?.emit('room:lanHostCapable', { capable: true });
      }
      const activeGuestIds = new Set(
        room.players
          .filter((p) => !p.isBot && p.connected && p.id !== this.localPlayerId)
          .map((p) => p.id)
      );
      for (const peerId of Array.from(this.hostPeers.keys())) {
        if (!activeGuestIds.has(peerId)) {
          this.closeHostPeer(peerId);
        }
      }
    } else {
      this.stopLocalHostMatch();
      this.closeAllHostPeers();
      if (!this.guestPeer || this.guestPeer.hostId !== room.hostId) {
        this.startGuestProbe(room.hostId);
      }
    }
  }

  startLocalHostMatch(room: RoomInfo, hostNickname: string): void {
    if (room.hostId !== this.localPlayerId) return;
    this.stopLocalHostMatch();

    const broadcaster = {
      emitAll: (event: string, payload: unknown) => {
        if (event === 'room:updated') {
          // Server owns lobby room state; skip rebroadcasting during active LAN play
          return;
        }
        if (event === 'match:ended') {
          this.stopLocalHostMatch();
          this.sink.onLanHostMatchEnded(payload as MatchResult);
        }
        this.sink.onLanEvent(event, payload);

        const packet = JSON.stringify({ t: 'event', ev: event, payload });
        const useFast = event === 'match:snapshot';
        for (const slot of this.hostPeers.values()) {
          const dc = useFast && slot.fast?.readyState === 'open' ? slot.fast : slot.ctrl;
          if (dc && dc.readyState === 'open') {
            try {
              dc.send(packet);
            } catch {
              /* ignore closed or congested channel */
            }
          }
        }
      },
      emitTo: (targetSocketId: string, event: string, payload: unknown) => {
        if (targetSocketId === 'local-host') {
          this.sink.onLanEvent(event, payload);
          return;
        }
        if (targetSocketId.startsWith('rtc:')) {
          const peerId = targetSocketId.slice(4);
          const slot = this.hostPeers.get(peerId);
          if (slot?.ctrl && slot.ctrl.readyState === 'open') {
            try {
              slot.ctrl.send(JSON.stringify({ t: 'event', ev: event, payload }));
            } catch {
              /* ignore */
            }
          }
        }
      },
    };

    const hostRoom = new GameRoom(
      room.code,
      this.localPlayerId,
      'local-host',
      hostNickname || 'Host',
      broadcaster,
      () => {},
      room.settings
    );
    hostRoom.hydrateFromRoomInfo(room, 'local-host');
    this.localHostRoom = hostRoom;
    hostRoom.startMatch(this.localPlayerId, false);
  }

  stopLocalHostMatch(): void {
    if (this.localHostRoom) {
      this.localHostRoom.stopLoop();
      this.localHostRoom = null;
    }
  }

  sendLocalHostInput(input: PlayerInputState): void {
    this.localHostRoom?.handleInput('local-host', input);
  }

  sendLocalHostShoot(aimAngle: number): void {
    this.localHostRoom?.handleShoot('local-host', aimAngle);
  }

  sendGuestInput(input: PlayerInputState): boolean {
    const dc =
      this.guestPeer?.fast.readyState === 'open'
        ? this.guestPeer.fast
        : this.guestPeer?.ctrl;
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify({ t: 'input', input }));
      return true;
    } catch {
      return false;
    }
  }

  sendGuestShoot(aimAngle: number): boolean {
    const dc = this.guestPeer?.ctrl;
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify({ t: 'shoot', aimAngle }));
      return true;
    } catch {
      return false;
    }
  }

  measureGuestPing(cb: (ms: number) => void): boolean {
    if (!this.guestPeer || this.guestPeer.ctrl.readyState !== 'open') return false;
    void this.pingOverChannel(this.guestPeer, 1500).then((ms) => {
      if (ms !== null) cb(ms);
    });
    return true;
  }

  notifyGuestJoinedLiveMatch(nickname: string): void {
    const dc = this.guestPeer?.ctrl;
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(JSON.stringify({ t: 'joinLive', nickname }));
    } catch {
      /* ignore */
    }
  }

  teardownAll(): void {
    this.stopLocalHostMatch();
    this.closeAllHostPeers();
    this.closeGuestPeer();
  }

  // ---------------------------------------------------------------------------
  // Guest (Offerer) side
  // ---------------------------------------------------------------------------

  private startGuestProbe(hostId: string): void {
    this.closeGuestPeer();
    if (!this.socket || !isWebRtcSupported()) return;

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const ctrl = pc.createDataChannel('iron-ctrl', { ordered: true });
    const fast = pc.createDataChannel('iron-fast', {
      ordered: false,
      maxRetransmits: 0,
    });

    const slot: GuestPeerSlot = {
      hostId,
      pc,
      ctrl,
      fast,
      pendingIce: [],
      samePublicIp: false,
      reported: false,
      reportTimer: null,
      pendingPings: new Map(),
    };
    this.guestPeer = slot;

    const sendReport = (report: LanPeerReport) => {
      if (this.guestPeer !== slot) return;
      slot.reported = true;
      if (slot.reportTimer !== null) {
        window.clearTimeout(slot.reportTimer);
        slot.reportTimer = null;
      }
      this.socket?.emit('room:lanReport', {
        hostId,
        direct: report.direct,
        candidateType: report.candidateType,
        rttMs: report.rttMs,
      });
    };

    // Fallback timeout: if P2P cannot open within 3.5s, fall back cleanly to Server
    slot.reportTimer = window.setTimeout(() => {
      if (!slot.reported) {
        sendReport({ direct: false, candidateType: 'timeout', rttMs: null });
      }
    }, 3500);

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.guestPeer === slot) {
        this.socket?.emit('rtc:signal', {
          targetPlayerId: hostId,
          kind: 'ice',
          candidate: ev.candidate.toJSON(),
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.guestPeer !== slot) return;
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
        sendReport({ direct: false, candidateType: 'failed', rttMs: null });
      }
    };

    const onDataMessage = (raw: string) => {
      let msg: {
        t?: string;
        id?: number;
        ev?: string;
        payload?: unknown;
      };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.t === 'pong' && typeof msg.id === 'number') {
        const entry = slot.pendingPings.get(msg.id);
        if (entry) {
          slot.pendingPings.delete(msg.id);
          entry.resolve(Math.max(0, Math.round(performance.now() - entry.sentAt)));
        }
        return;
      }
      if (msg.t === 'event' && msg.ev) {
        this.sink.onLanEvent(msg.ev, msg.payload);
      }
    };

    ctrl.onmessage = (ev) => {
      if (typeof ev.data === 'string') onDataMessage(ev.data);
    };
    fast.onmessage = (ev) => {
      if (typeof ev.data === 'string') onDataMessage(ev.data);
    };

    ctrl.onopen = async () => {
      if (this.guestPeer !== slot) return;
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const ms = await this.pingOverChannel(slot, 1000);
        if (this.guestPeer !== slot) return;
        if (ms !== null) samples.push(ms);
      }
      samples.sort((a, b) => a - b);
      const medianRtt =
        samples.length > 0 ? samples[Math.floor(samples.length / 2)] : null;

      const pairTypes = await this.inspectActivePairTypes(pc);
      if (this.guestPeer !== slot) return;

      const verdict = evaluateLanDirectLink({
        candidateType: pairTypes.localType,
        remoteCandidateType: pairTypes.remoteType,
        samePublicIp: slot.samePublicIp,
        rttMs: medianRtt,
      });

      sendReport({
        direct: verdict.direct,
        candidateType: pairTypes.localType || 'unknown',
        rttMs: medianRtt,
      });

      if (
        verdict.direct &&
        this.currentRoom?.status === 'playing' &&
        this.currentRoom?.lan?.activeTransport === 'lan'
      ) {
        this.notifyGuestJoinedLiveMatch(this.localNickname);
      }
    };

    void pc
      .createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => {
        if (this.guestPeer !== slot || !pc.localDescription) return;
        this.socket?.emit('rtc:signal', {
          targetPlayerId: hostId,
          kind: 'offer',
          sdp: pc.localDescription,
        });
      })
      .catch(() => {
        sendReport({ direct: false, candidateType: 'offer_error', rttMs: null });
      });
  }

  private pingOverChannel(slot: GuestPeerSlot, timeoutMs: number): Promise<number | null> {
    if (slot.ctrl.readyState !== 'open') return Promise.resolve(null);
    const id = ++this.pingSeq;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        slot.pendingPings.delete(id);
        resolve(null);
      }, timeoutMs);
      slot.pendingPings.set(id, {
        sentAt: performance.now(),
        resolve: (ms) => {
          window.clearTimeout(timer);
          resolve(ms);
        },
      });
      try {
        slot.ctrl.send(JSON.stringify({ t: 'ping', id }));
      } catch {
        window.clearTimeout(timer);
        slot.pendingPings.delete(id);
        resolve(null);
      }
    });
  }

  private async inspectActivePairTypes(
    pc: RTCPeerConnection
  ): Promise<{ localType: string; remoteType: string }> {
    const readOnce = async (): Promise<{ localType: string; remoteType: string }> => {
      const stats = await pc.getStats();
      let selectedPairId = '';
      let selectedPair: Record<string, unknown> | null = null;
      const pairs = new Map<string, Record<string, unknown>>();
      const candidates = new Map<string, Record<string, unknown>>();

      stats.forEach((report) => {
        const rec = report as unknown as Record<string, unknown>;
        if (rec.type === 'transport' && rec.selectedCandidatePairId) {
          selectedPairId = String(rec.selectedCandidatePairId);
        } else if (rec.type === 'local-candidate' || rec.type === 'remote-candidate') {
          candidates.set(String(rec.id), rec);
        } else if (rec.type === 'candidate-pair') {
          pairs.set(String(rec.id), rec);
          if (rec.nominated || (rec.state === 'succeeded' && !selectedPair)) {
            selectedPair = rec;
          }
        }
      });

      const activePair = (selectedPairId ? pairs.get(selectedPairId) : null) ?? selectedPair;
      if (!activePair) return { localType: '', remoteType: '' };
      const localCand = candidates.get(String(activePair.localCandidateId));
      const remoteCand = candidates.get(String(activePair.remoteCandidateId));
      return {
        localType: String(localCand?.candidateType ?? ''),
        remoteType: String(remoteCand?.candidateType ?? ''),
      };
    };

    try {
      const first = await readOnce();
      if (first.localType) return first;
      await new Promise((r) => window.setTimeout(r, 60));
      return await readOnce();
    } catch {
      return { localType: '', remoteType: '' };
    }
  }

  // ---------------------------------------------------------------------------
  // Signaling Dispatcher & Host (Answerer) side
  // ---------------------------------------------------------------------------

  private async handleSignal(payload: RtcSignalPayload): Promise<void> {
    if (!this.currentRoom || !payload?.fromPlayerId) return;
    const isHost = this.currentRoom.hostId === this.localPlayerId;

    if (!isHost) {
      const slot = this.guestPeer;
      if (!slot || payload.fromPlayerId !== slot.hostId) return;
      if (typeof payload.samePublicIp === 'boolean') {
        slot.samePublicIp = payload.samePublicIp;
      }
      if (payload.kind === 'answer' && payload.sdp) {
        if (slot.pc.signalingState === 'have-local-offer') {
          await slot.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          for (const cand of slot.pendingIce.splice(0)) {
            await slot.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
          }
        }
      } else if (payload.kind === 'ice' && payload.candidate) {
        if (slot.pc.remoteDescription) {
          await slot.pc.addIceCandidate(new RTCIceCandidate(payload.candidate)).catch(() => {});
        } else {
          slot.pendingIce.push(payload.candidate);
        }
      }
      return;
    }

    // Host handling Guest offers & ICE
    const peerId = payload.fromPlayerId;
    if (payload.kind === 'offer' && payload.sdp) {
      this.closeHostPeer(peerId);
      const pc = new RTCPeerConnection(RTC_CONFIG);
      const slot: HostPeerSlot = {
        peerId,
        pc,
        ctrl: null,
        fast: null,
        pendingIce: [],
      };
      this.hostPeers.set(peerId, slot);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && this.hostPeers.get(peerId) === slot) {
          this.socket?.emit('rtc:signal', {
            targetPlayerId: peerId,
            kind: 'ice',
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      const wireChannel = (dc: RTCDataChannel) => {
        if (dc.label === 'iron-ctrl') slot.ctrl = dc;
        else if (dc.label === 'iron-fast') slot.fast = dc;

        dc.onmessage = (ev) => {
          if (typeof ev.data !== 'string') return;
          let msg: {
            t?: string;
            id?: number;
            input?: PlayerInputState;
            aimAngle?: number;
            nickname?: string;
          };
          try {
            msg = JSON.parse(ev.data);
          } catch {
            return;
          }
          if (msg.t === 'ping' && typeof msg.id === 'number') {
            if (dc.readyState === 'open') {
              try {
                dc.send(JSON.stringify({ t: 'pong', id: msg.id }));
              } catch {
                /* ignore */
              }
            }
            return;
          }
          if (msg.t === 'input' && msg.input) {
            this.localHostRoom?.handleInput(`rtc:${peerId}`, msg.input);
          } else if (msg.t === 'shoot') {
            this.localHostRoom?.handleShoot(`rtc:${peerId}`, msg.aimAngle);
          } else if (msg.t === 'joinLive' && this.localHostRoom?.status === 'playing') {
            this.localHostRoom.joinPlayer(
              peerId,
              `rtc:${peerId}`,
              msg.nickname || 'Pilot'
            );
            const snap = this.localHostRoom.getCurrentSnapshot();
            if (snap && slot.ctrl?.readyState === 'open') {
              try {
                slot.ctrl.send(
                  JSON.stringify({
                    t: 'event',
                    ev: 'match:started',
                    payload: {
                      room: this.localHostRoom.getRoomInfo(),
                      snapshot: snap,
                    },
                  })
                );
              } catch {
                /* ignore */
              }
            }
          }
        };
      };

      pc.ondatachannel = (ev) => {
        wireChannel(ev.channel);
      };

      await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
      for (const cand of slot.pendingIce.splice(0)) {
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.socket?.emit('rtc:signal', {
        targetPlayerId: peerId,
        kind: 'answer',
        sdp: pc.localDescription,
      });
    } else if (payload.kind === 'ice' && payload.candidate) {
      const slot = this.hostPeers.get(peerId);
      if (!slot) return;
      if (slot.pc.remoteDescription) {
        await slot.pc.addIceCandidate(new RTCIceCandidate(payload.candidate)).catch(() => {});
      } else {
        slot.pendingIce.push(payload.candidate);
      }
    }
  }

  private closeHostPeer(peerId: string): void {
    const slot = this.hostPeers.get(peerId);
    if (!slot) return;
    this.hostPeers.delete(peerId);
    try {
      slot.ctrl?.close();
      slot.fast?.close();
      slot.pc.close();
    } catch {
      /* ignore */
    }
  }

  private closeAllHostPeers(): void {
    for (const peerId of Array.from(this.hostPeers.keys())) {
      this.closeHostPeer(peerId);
    }
  }

  private closeGuestPeer(): void {
    const slot = this.guestPeer;
    if (!slot) return;
    this.guestPeer = null;
    if (slot.reportTimer !== null) {
      window.clearTimeout(slot.reportTimer);
    }
    slot.pendingPings.clear();
    try {
      slot.ctrl.close();
      slot.fast.close();
      slot.pc.close();
    } catch {
      /* ignore */
    }
  }
}
