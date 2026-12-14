import * as crypto from 'node:crypto';
import * as os from 'node:os';

export interface PairingSession {
  token: string;
  createdAt: number;
  expiresAt: number;
  lanIp: string;
  port: number;
  pairingUrl: string;
  qrSvg: string;
}

// In-memory active pairing tokens
const activeSessions = new Map<string, { token: string; expiresAt: number }>();

export function getLocalLanIp(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

/**
 * QR rendering is intentionally not faked here: neither
 * packages/orchestrator nor apps/web depends on a real QR encoder, and
 * the previous hash-pattern SVG was not decodable by any scanner.
 * Returns '' (interface-compatible) until a real QR dependency is
 * added; callers should present `pairingUrl` as a text link instead.
 */
export function generateQrSvg(_data: string, _size = 220): string {
  return '';
}

function pruneExpiredSessions(now = Date.now()): void {
  for (const [token, session] of activeSessions) {
    if (now > session.expiresAt) activeSessions.delete(token);
  }
}

export function createPairingSession(port = 3000): PairingSession {
  const token = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  const expiresAt = now + 60 * 60 * 1000; // 1 hour validity
  const lanIp = getLocalLanIp();
  const pairingUrl = `http://${lanIp}:${port}/remote?token=${token}`;

  pruneExpiredSessions(now);
  activeSessions.set(token, { token, expiresAt });

  return {
    token,
    createdAt: now,
    expiresAt,
    lanIp,
    port,
    pairingUrl,
    qrSvg: '', // no real QR encoder dependency; page shows pairingUrl as text
  };
}

export function validatePairingToken(token: string): boolean {
  if (!token) return false;
  pruneExpiredSessions();
  const session = activeSessions.get(token);
  if (!session) return false;
  // Single-use: a redeemed pairing token must never validate twice.
  activeSessions.delete(token);
  return Date.now() <= session.expiresAt;
}
