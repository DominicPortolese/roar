export const apiOrigin = import.meta.env.VITE_API_ORIGIN ?? ''
export const lobbyRequestTimeout = 60_000
export const usageEnabled = Boolean(apiOrigin) && import.meta.env.VITE_USAGE_METRICS === '1'
const usageDayKey = 'roar.usage-day'
let visitSent = false

export type ReferenceAsset = { label: string; animal: string; credit: string; source: string; license: string; licenseUrl: string }

export class RequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function request(path: string, options?: RequestInit) {
  const response = await fetch(`${apiOrigin}/api/rooms${path}`, { ...options, credentials: 'omit' })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new RequestError(response.status, body?.detail ?? 'Could not reach the game server. Try again.')
  }
  return response
}

export async function reportVisit() {
  if (!usageEnabled || visitSent) return
  visitSent = true
  const day = new Date().toISOString().slice(0, 10)
  let firstToday = false
  try { firstToday = localStorage.getItem(usageDayKey) !== day } catch { /* Count the visit without a browser estimate. */ }
  try {
    await request(firstToday ? '/usage/new-browser' : '/usage/visit', {
      method: 'POST', keepalive: true, referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(lobbyRequestTimeout),
    })
    if (firstToday) localStorage.setItem(usageDayKey, day)
  } catch { /* Usage reporting must not interrupt play. */ }
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}