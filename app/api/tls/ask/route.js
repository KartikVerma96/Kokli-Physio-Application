import { queryOne } from '@/lib/db'
import { platform } from '@/config/platform'
import { slugFromHost } from '@/lib/tenant'

/**
 * ============================================================================
 *  MAY CADDY GET A CERTIFICATE FOR THIS NAME?  →  GET /api/tls/ask?domain=…
 * ============================================================================
 *  On Kokli's server (DEPLOYMENT.md §7d) Caddy terminates TLS. kokli.in and
 *  www.kokli.in have ordinary certificates. Every clinic's subdomain gets its
 *  own, ON DEMAND: the first time a browser asks for aarogya.kokli.in, Caddy
 *  holds that handshake, asks this route, and on a 2xx obtains a certificate
 *  for exactly that name. Anything else fails the handshake.
 *
 *  Why not one *.kokli.in certificate? Let's Encrypt issues wildcards only
 *  through a DNS challenge, which would put an API token able to rewrite all of
 *  kokli.in's DNS on the server, and Caddy has no module for Hostinger's DNS.
 *  Per-name certificates need nothing but ports 80 and 443.
 *
 *  Without this gate anybody could point a name at the server and make Caddy
 *  request certificates for it until Let's Encrypt rate-limits kokli.in. So the
 *  answer is yes only for names this app would actually serve:
 *
 *    kokli.in, www.kokli.in       200
 *    <slug>.kokli.in              200 if a clinic has that slug, else 404
 *    anything else                403 (another domain, a.b.kokli.in, an IP)
 *
 *  A clinic that is suspended or cancelled still has its row, so it still gets
 *  a certificate — its site has to be able to say it is closed.
 *
 *  WHO CAN CALL IT
 *  ---------------
 *  Caddy, over the internal Docker network (http://kokli:3000). Caddy answers
 *  /api/tls/* with a 404 for everyone arriving from the internet (deploy/caddy/
 *  Caddyfile), and even if it did not, all this reveals is whether a clinic
 *  website exists at an address — which visiting the address reveals anyway.
 *
 *  FAST, OR NOT AT ALL
 *  -------------------
 *  Caddy's docs ask for an answer "in a few milliseconds": a browser's
 *  handshake is waiting on it. One indexed lookup (clinics.slug is unique),
 *  given two seconds at most. A database that does not answer is a 503 — no
 *  certificate this time, and Caddy asks again on the next handshake.
 * ============================================================================
 */

// Never cached: a clinic created a minute ago must get its certificate now.
export const dynamic = 'force-dynamic'

const DB_TIMEOUT_MS = 2000

const answer = (status) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store' } })

export async function GET(request) {
  const domain = (request.nextUrl.searchParams.get('domain') || '').trim().toLowerCase()
  // 253 is the longest a DNS name can be.
  if (!domain || domain.length > 253) return answer(400)

  const root = platform.domain.toLowerCase()
  if (domain === root || domain === `www.${root}`) return answer(200)

  // The same parsing every request goes through: a.b.kokli.in, other domains,
  // a port or an IP address all come back null.
  const slug = slugFromHost(domain)
  if (!slug || domain !== `${slug}.${root}`) return answer(403)

  try {
    const clinic = await Promise.race([
      queryOne('SELECT 1 AS found FROM clinics WHERE slug = ? LIMIT 1', [slug]),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('database timeout')), DB_TIMEOUT_MS)
      ),
    ])
    return answer(clinic ? 200 : 404)
  } catch (error) {
    console.error('[tls/ask] could not check', domain, '-', error.message)
    return answer(503)
  }
}
