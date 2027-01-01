/**
 * dsh-zen native settings client, host half. The empty apply exists so the
 * plugin appears in the host cordis.yml / Loader; the browser half owns the
 * settings section through exports["./client"], discovered from the
 * package.json dsh.client declaration.
 */

export const name = 'zen-client'

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}
