/** Environment isolation for tunnel children. */
const PROXY_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])

/** Copy env without any HTTP(S)/ALL/NO proxy spelling, case-insensitively. */
export function withoutProxyEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || PROXY_KEYS.has(key.toUpperCase())) continue
    if (key.toUpperCase().startsWith('DSH_ZEN_')) continue
    result[key] = value
  }
  return result
}

/**
 * Registration-only environment: explicit upstream proxy may be used, while
 * NO_PROXY is cleared so it cannot bypass it. All other tunnel children use
 * withoutProxyEnv instead.
 */
export function registrationEnv(
  upstreamProxy?: string,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const result = withoutProxyEnv(env)
  if (upstreamProxy && upstreamProxy.trim()) {
    const proxy = upstreamProxy.trim()
    result.HTTPS_PROXY = proxy
    result.https_proxy = proxy
    result.HTTP_PROXY = proxy
    result.http_proxy = proxy
  }
  return result
}

/** Environment for Tor child with its bundled library directory on Linux. */
export function torChildEnv(binaryDir: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const result = withoutProxyEnv(env)
  if (process.platform === 'linux') {
    result.LD_LIBRARY_PATH = [binaryDir, env.LD_LIBRARY_PATH].filter(Boolean).join(':')
  }
  return result
}
