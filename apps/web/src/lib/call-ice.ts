import 'server-only';
import type { CallIceServer } from './webrtc';

/**
 * ICE servers for browser calls. WhatsApp calling needs none (Meta accepts host and
 * peer-reflexive candidates), but agents behind strict firewalls may need a TURN relay:
 * set CALL_TURN_URL (e.g. turns:turn.example.com:443?transport=tcp) and optionally
 * CALL_TURN_USERNAME / CALL_TURN_CREDENTIAL.
 */
export function callIceServers(): CallIceServer[] {
  const urls = process.env.CALL_TURN_URL?.trim();
  if (!urls) return [];
  const username = process.env.CALL_TURN_USERNAME?.trim();
  const credential = process.env.CALL_TURN_CREDENTIAL?.trim();
  return [{ urls, ...(username ? { username } : {}), ...(credential ? { credential } : {}) }];
}
