import { isIP } from 'node:net'

/**
 * ============================================================================
 *  THE CLIENT'S ADDRESS — for rate limits, never for anything that grants access
 * ============================================================================
 *  On Kokli's server (DEPLOYMENT.md §7) the app sits behind Caddy, which sets
 *  two headers on every request it forwards:
 *
 *    X-Real-IP        the TCP peer's address, written over whatever the client
 *                     sent — by the Caddyfile's `header_up X-Real-IP
 *                     {remote_host}`. Keep that line: without it Caddy passes
 *                     a client's X-Real-IP through untouched.
 *
 *    X-Forwarded-For  Caddy's own, ignoring the client's: it trusts no proxy
 *                     in front of it.
 *
 *  Many proxies — Nginx as usually configured among them — APPEND the peer to
 *  the client's X-Forwarded-For instead, so its first entry is whatever the
 *  client felt like typing. This used to take that first entry. Behind such a
 *  proxy that handed an attacker a fresh throttle bucket for every request —
 *  one invented header per password guess, and the sign-in throttle never
 *  engaged.
 *
 *  So, in order of trust:
 *    1. X-Real-IP, when it is a real IP address
 *    2. the LAST X-Forwarded-For entry — the one the nearest proxy added
 *    3. null: no proxy and no socket address. (Next fills X-Forwarded-For from the
 *       socket, so in development this is usually ::1 or ::ffff:127.0.0.1.) The
 *       caller decides what null means; the per-email and per-number limits apply
 *       either way.
 *
 *  Never the first X-Forwarded-For entry.
 * ============================================================================
 */
export function clientIp(headers) {
  const real = headers?.get?.('x-real-ip')?.trim()
  // isIP() accepts an IPv6 zone ID ("fe80::1%eth0") of any length; no proxy ever
  // sends one, and the columns this lands in are VARCHAR(45).
  if (real && isIP(real) && !real.includes('%')) return real.slice(0, 45)

  const hops = (headers?.get?.('x-forwarded-for') || '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean)
  const nearest = hops[hops.length - 1]
  // 45 characters is the longest textual IPv6 address, mapped IPv4 included.
  return nearest ? nearest.slice(0, 45) : null
}
