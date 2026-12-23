import type {
  ActiveTransport,
  LanPeerReport,
  LobbyPlayer,
  TransportPreference,
} from '../shared/types.ts';

export const LAN_HAIRPIN_MAX_RTT_MS = 50;

export function normalizeClientIp(raw?: string | null): string {
  if (!raw) return '';
  let ip = String(raw).split(',')[0]?.trim() ?? '';
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  // Normalize IPv4:port if reverse proxy included port
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }
  if (ip === '::1') return '127.0.0.1';
  return ip;
}

export function areSamePublicNetwork(rawA?: string | null, rawB?: string | null): boolean {
  const a = normalizeClientIp(rawA);
  const b = normalizeClientIp(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  // IPv6 /64 prefix match (same residential/office subnet)
  if (a.includes(':') && b.includes(':')) {
    const segA = a.split(':').slice(0, 4).join(':');
    const segB = b.split(':').slice(0, 4).join(':');
    return segA.length > 0 && segA === segB;
  }
  return false;
}

export interface DirectLinkInput {
  candidateType: string;
  remoteCandidateType?: string;
  samePublicIp: boolean;
  rttMs: number | null;
}

export function evaluateLanDirectLink(input: DirectLinkInput): {
  direct: boolean;
  reason: string;
} {
  const localType = (input.candidateType || '').toLowerCase();
  const remoteType = (input.remoteCandidateType || '').toLowerCase();

  if (localType === 'relay' || remoteType === 'relay') {
    return { direct: false, reason: 'relayed' };
  }

  // Host-to-host ICE pair traverses local LAN directly (including mDNS .local on same subnet).
  if (localType === 'host' && (!remoteType || remoteType === 'host')) {
    return { direct: true, reason: 'host-direct' };
  }

  // On slow WAN signaling, one peer may receive LAN STUN before the host candidate arrives, producing prflx.
  if (
    ((localType === 'host' && remoteType === 'prflx') ||
      (localType === 'prflx' && remoteType === 'host')) &&
    input.rttMs !== null &&
    input.rttMs <= LAN_HAIRPIN_MAX_RTT_MS
  ) {
    return { direct: true, reason: 'host-prflx-low-rtt' };
  }

  // NAT hairpinning or local srflx on same WAN router with genuine LAN RTT
  if (input.samePublicIp && input.rttMs !== null && input.rttMs <= LAN_HAIRPIN_MAX_RTT_MS) {
    return { direct: true, reason: 'same-wan-low-rtt' };
  }

  return { direct: false, reason: 'wan-or-high-rtt' };
}

export function computeRoomLanReady(
  players: readonly Pick<LobbyPlayer, 'id' | 'connected' | 'isBot'>[],
  hostId: string,
  hostCapable: boolean,
  preference: TransportPreference,
  peerStatus: Readonly<Record<string, LanPeerReport>>
): boolean {
  if (preference === 'server') return false;
  if (!hostCapable) return false;

  const remoteHumans = players.filter(
    (p) => !p.isBot && p.connected && p.id !== hostId
  );
  if (remoteHumans.length === 0) {
    return true;
  }

  return remoteHumans.every((p) => peerStatus[p.id]?.direct === true);
}

export function resolveMatchTransport(
  lanReady: boolean,
  preference: TransportPreference
): ActiveTransport {
  if (preference === 'server') return 'server';
  return lanReady ? 'lan' : 'server';
}
