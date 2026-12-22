const NUMBER_RE = /^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/

export function isMissing(v: unknown): boolean {
  if (v === undefined || v === null) return true
  if (typeof v === 'string') return v.trim() === ''
  return false
}


export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const cleaned = v.replace(/[$\s]/g, '')
  if (!NUMBER_RE.test(cleaned)) return null
  const n = Number(cleaned.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}


export function normalize(v: unknown): unknown {
  return typeof v === 'string' ? v.trim().toLowerCase() : v
}


export function toDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v
  if (typeof v !== 'string' || v.trim() === '') return null
  const d = new Date(v.trim())
  return Number.isNaN(d.getTime()) ? null : d
}

const DAY_MS = 24 * 60 * 60 * 1000
const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())


export function calendarDaysUntil(target: Date, now: Date): number {
  return Math.round((utcDay(target) - utcDay(now)) / DAY_MS)
}
