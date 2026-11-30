import https from 'node:https'

const PRIVATE_RANGES = [
  /^127\./,
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^::1$/,
  /^::ffff:127\./i,       // IPv4-mapped IPv6 loopback（Node 預設）
  /^::ffff:10\./i,
  /^::ffff:192\.168\./i,
  /^::ffff:172\.(1[6-9]|2\d|3[01])\./i,
  /^0\.0\.0\.0$/,
  /^fd[0-9a-f]{2}:/i,
  /^fe80:/i,
  /^localhost$/i,
]

/** Resolve client IP from request headers / socket */
export function getClientIp(req: { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }): string {
  const forwarded = req.headers['x-forwarded-for']
  if (forwarded) {
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded).split(',')[0].trim()
    if (first) return first
  }
  const real = req.headers['x-real-ip']
  if (real) return Array.isArray(real) ? real[0] : real
  return req.socket?.remoteAddress ?? '0.0.0.0'
}

/** Check if IP is a private/local address */
function isPrivateIp(ip: string): boolean {
  return PRIVATE_RANGES.some((r) => r.test(ip))
}

const COUNTRY_CACHE_TTL_MS = 5 * 60 * 1000
const COUNTRY_CACHE_MAX_ENTRIES = 256
const countryCache = new Map<string, { country: string; expiresAt: number }>()

export function getKnownCountry(ip: string): string {
  if (isPrivateIp(ip)) return 'LOCAL'
  const cached = countryCache.get(ip)
  if (!cached) return ''
  if (cached.expiresAt > Date.now()) return cached.country
  countryCache.delete(ip)
  return ''
}

function rememberCountry(ip: string, country: string): void {
  countryCache.delete(ip)
  if (countryCache.size >= COUNTRY_CACHE_MAX_ENTRIES) {
    const oldest = countryCache.keys().next()
    if (!oldest.done) countryCache.delete(oldest.value)
  }
  countryCache.set(ip, { country, expiresAt: Date.now() + COUNTRY_CACHE_TTL_MS })
}

/** Lookup country code from ipinfo.io. Returns 'LOCAL' for private IPs, '' on error. */
export async function lookupCountry(ip: string): Promise<string> {
  const known = getKnownCountry(ip)
  if (known) return known

  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(''), 3000)
    const url = `https://ipinfo.io/${encodeURIComponent(ip)}/json`

    https
      .get(url, { timeout: 3000 }, (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => { data += chunk.toString() })
        res.on('end', () => {
          clearTimeout(timeout)
          try {
            const json = JSON.parse(data)
            const country = typeof json.country === 'string' && /^[A-Z]{2}$/.test(json.country)
              ? json.country
              : ''
            if (country) rememberCountry(ip, country)
            resolve(country)
          } catch {
            resolve('')
          }
        })
      })
      .on('error', () => {
        clearTimeout(timeout)
        resolve('')
      })
  })
}
