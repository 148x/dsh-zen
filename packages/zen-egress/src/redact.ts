/** Redaction helpers for diagnostics and logs. */

export function redactUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = '***'
      url.password = '***'
    }
    return url.href
  } catch {
    return value.replace(/\/\/[^/@\s]+@/g, '//***@')
  }
}

export function redactProxyEndpoint<T extends { readonly httpUrl?: string; readonly socksUrl?: string }>(endpoint: T): T {
  const out = { ...endpoint } as T & { httpUrl?: string; socksUrl?: string }
  if (typeof endpoint.httpUrl === 'string') out.httpUrl = redactUrl(endpoint.httpUrl)
  if (typeof endpoint.socksUrl === 'string') out.socksUrl = redactUrl(endpoint.socksUrl)
  return out
}

export function sanitizeErrorText(text: string): string {
  return text
    .replace(/((?:https?|socks5):\/\/)[^/@\s]+@/gi, '$1***@')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, '***')
    .replace(/(api[_-]?key\s*[=:]\s*)[^\s,;]+/gi, '$1***')
}
