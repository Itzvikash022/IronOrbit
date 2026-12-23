import test from 'node:test';
import assert from 'node:assert/strict';
import {
  areSamePublicNetwork,
  computeRoomLanReady,
  evaluateLanDirectLink,
  normalizeClientIp,
  resolveMatchTransport,
} from './lanPolicy';

test('normalizeClientIp and areSamePublicNetwork handle v4, v6, ports, and loopback', () => {
  assert.equal(normalizeClientIp('::ffff:192.168.1.10'), '192.168.1.10');
  assert.equal(normalizeClientIp('203.0.113.5:54321, 10.0.0.1'), '203.0.113.5');
  assert.equal(normalizeClientIp('::1'), '127.0.0.1');

  assert.equal(areSamePublicNetwork('::1', '127.0.0.1'), true);
  assert.equal(areSamePublicNetwork('203.0.113.5', '::ffff:203.0.113.5'), true);
  assert.equal(areSamePublicNetwork('203.0.113.5', '203.0.113.6'), false);
  assert.equal(
    areSamePublicNetwork('2001:db8:85a3:1234:1::1', '2001:db8:85a3:1234:9::2'),
    true
  );
  assert.equal(areSamePublicNetwork('', '127.0.0.1'), false);
});

test('evaluateLanDirectLink accepts host LAN and same-WAN low-RTT hairpin, rejects relay or remote WAN', () => {
  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'host',
      remoteCandidateType: 'host',
      samePublicIp: false,
      rttMs: 4,
    }).direct,
    true
  );

  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'srflx',
      remoteCandidateType: 'srflx',
      samePublicIp: true,
      rttMs: 8,
    }).direct,
    true
  );

  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'srflx',
      remoteCandidateType: 'srflx',
      samePublicIp: false,
      rttMs: 110,
    }).direct,
    false
  );

  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'relay',
      remoteCandidateType: 'host',
      samePublicIp: true,
      rttMs: 2,
    }).direct,
    false
  );

  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'srflx',
      remoteCandidateType: 'srflx',
      samePublicIp: true,
      rttMs: 95,
    }).direct,
    false
  );

  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'host',
      remoteCandidateType: 'prflx',
      samePublicIp: false,
      rttMs: 4,
    }).direct,
    true
  );

  assert.equal(
    evaluateLanDirectLink({
      candidateType: 'host',
      remoteCandidateType: 'prflx',
      samePublicIp: false,
      rttMs: 120,
    }).direct,
    false
  );
});

test('computeRoomLanReady respects host capability, preference, bots, and remote human status', () => {
  const players = [
    { id: 'host', connected: true },
    { id: 'bot_1', connected: true, isBot: true },
    { id: 'g1', connected: true },
    { id: 'g2', connected: true },
  ];

  // Solo (only host + bot): ready only when host announces WebRTC/local capability
  assert.equal(
    computeRoomLanReady([players[0], players[1]], 'host', false, 'auto', {}),
    false
  );
  assert.equal(
    computeRoomLanReady([players[0], players[1]], 'host', true, 'auto', {}),
    true
  );

  // Two remote humans: both must pass LAN check
  assert.equal(
    computeRoomLanReady(players, 'host', true, 'auto', {
      g1: { direct: true, candidateType: 'host', rttMs: 2 },
    }),
    false
  );
  assert.equal(
    computeRoomLanReady(players, 'host', true, 'auto', {
      g1: { direct: true, candidateType: 'host', rttMs: 2 },
      g2: { direct: false, candidateType: 'srflx', rttMs: 120 },
    }),
    false
  );
  assert.equal(
    computeRoomLanReady(players, 'host', true, 'auto', {
      g1: { direct: true, candidateType: 'host', rttMs: 2 },
      g2: { direct: true, candidateType: 'srflx', rttMs: 6 },
    }),
    true
  );

  // Forced server preference always disables LAN
  assert.equal(
    computeRoomLanReady(players, 'host', true, 'server', {
      g1: { direct: true, candidateType: 'host', rttMs: 2 },
      g2: { direct: true, candidateType: 'host', rttMs: 3 },
    }),
    false
  );
  assert.equal(resolveMatchTransport(true, 'server'), 'server');
  assert.equal(resolveMatchTransport(true, 'auto'), 'lan');
});
