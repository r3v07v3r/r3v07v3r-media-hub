// The daemon's identity, and how a joining device checks it.
//
// Shared by the daemon and the app's main process (both node, neither
// electron), so the two sides cannot drift on the byte layout.
//
// The problem it solves: joining a cache server used to prove nothing about
// the SERVER. Anything on the LAN could answer mDNS, say it was r3-cache,
// "approve" the request on the spot and be handed the device's bearer token
// and TorBox key, all over plain http. Now:
//
//  - the daemon serves HTTPS with its own long-lived self-signed
//    certificate (daemon/tlsIdentity.ts), so nothing secret crosses the LAN
//    in the clear;
//  - the app pins that certificate's SHA-256 fingerprint the first time it
//    joins and never talks to the daemon through any other certificate
//    (src/main/media-hub/lanCacheTrust.ts) — a moved address, an API call,
//    a stream, the rooms hop, the TorBox key: all of it;
//  - and a join is a short commit-and-reveal, so both ends can compute the
//    same short VERIFICATION CODE from what each of them saw:
//      1. the app asks POST /api/pair/commit; the daemon picks a random
//         SERVER nonce and answers only its hash (the commitment);
//      2. the app sends its own random CLIENT nonce with the join request;
//      3. the daemon reveals the server nonce, and the app checks it
//         against the commitment.
//    The code is computed from the certificate fingerprint and the two
//    nonces. The joining device shows its code; the daemon logs its own and
//    shows it to the administrator beside the request. Somebody in the
//    middle presents a different certificate, so the codes differ, and the
//    administrator who compares them before approving sees it.
//
// Why the commitment: if anything the server sends AFTER seeing the app's
// nonce fed the code (the issued token did, once), somebody in the middle
// could forward the app's nonce to the real daemon, read the daemon's code,
// and then search for a value of their own that gives the same six digits
// with their certificate (about a million tries, seconds of work). With the
// server's contribution fixed before the app's nonce is disclosed, and the
// app's nonce chosen before the server's is revealed, neither side of a
// relay can steer its code towards the other's: a match is a one in a
// million accident, not a search.
//
// There is no pairing code any more (approval by the administrator replaced
// it), so there is no shared secret to run a PAKE over. The verification
// code is the out-of-band check that takes its place, exactly as numeric
// comparison does in Bluetooth pairing, which uses the same commit-first
// order for the same reason.

import crypto from 'node:crypto'

/** Bumped when the pairing / transport contract changes incompatibly. The
 *  app refuses daemons that do not report at least this. 2 = HTTPS with a
 *  pinned certificate, hashed expiring tokens, verification codes. */
export const LANCACHE_PROTOCOL_VERSION = 2

/** How long a bearer token is honoured. The app renews well before this
 *  while it is in use, so only an abandoned device ever reaches it. */
export const LANCACHE_TOKEN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000

/** SHA-256 of the certificate's DER, lowercase hex — the pin. */
export function certFingerprint(der: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(der).digest('hex')
}

export const FINGERPRINT_RE = /^[a-f0-9]{64}$/

/** Short, human-comparable form for consoles and settings. */
export function shortFingerprint(fingerprint: string): string {
  return (
    String(fingerprint ?? '')
      .slice(0, 16)
      .toUpperCase()
      .match(/.{1,4}/g)
      ?.join(':') ?? ''
  )
}

export function newNonce(): string {
  return crypto.randomBytes(32).toString('hex')
}

export const NONCE_RE = /^[a-f0-9]{64}$/

/** The commitment to a server nonce: what the daemon answers before it has
 *  seen the app's nonce, and what the app checks the revealed nonce against. */
export function serverNonceCommitment(serverNonce: string): string {
  return crypto.createHash('sha256').update(`r3-cache-join-commit|${serverNonce}`).digest('hex')
}

/** True when `serverNonce` is well formed and is the one `commitment` named. */
export function serverNonceMatchesCommitment(serverNonce: string, commitment: string): boolean {
  if (!NONCE_RE.test(serverNonce) || !FINGERPRINT_RE.test(commitment)) return false
  const expected = Buffer.from(serverNonceCommitment(serverNonce), 'hex')
  return crypto.timingSafeEqual(expected, Buffer.from(commitment, 'hex'))
}

/**
 * The six-digit code both ends of a join show. Computed independently by
 * the app (from the certificate it actually connected to) and the daemon
 * (from its own certificate), so the two only match when nothing sat in
 * between. Nothing either side chooses after seeing the other's nonce goes
 * into it (see the commit-and-reveal above). '' when any input is missing
 * or malformed — a request without nonces simply has no code, and nothing
 * displays one.
 */
export function joinVerificationCode(
  fingerprint: string,
  clientNonce: string,
  serverNonce: string
): string {
  if (
    !FINGERPRINT_RE.test(fingerprint) ||
    !NONCE_RE.test(clientNonce) ||
    !NONCE_RE.test(serverNonce)
  ) {
    return ''
  }
  const digest = crypto
    .createHmac('sha256', Buffer.from(clientNonce, 'hex'))
    .update(`r3-cache-join-v3|${fingerprint}|${serverNonce}`)
    .digest()
  const value = digest.readUInt32BE(0) % 1_000_000
  return String(value).padStart(6, '0')
}

/** For display: 123 456. */
export function formatVerificationCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code
}
