import { calendarDaysUntil, isMissing, normalize, toDate, toNumber } from './coerce'

export type FieldRef = { field: string; factor?: number }

export type PredicateLike = { key: string; op: string; value?: unknown }

export type Verdict =
  | { outcome: 'pass' }
  | { outcome: 'fail' }
  | { outcome: 'skip'; reason: string }

const PASS: Verdict = { outcome: 'pass' }
const FAIL: Verdict = { outcome: 'fail' }
const verdict = (ok: boolean): Verdict => (ok ? PASS : FAIL)
const skip = (reason: string): Verdict => ({ outcome: 'skip', reason })

export function isFieldRef(v: unknown): v is FieldRef {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)
    && typeof (v as FieldRef).field === 'string'
}

function looseEquals(field: unknown, expected: unknown): boolean {
  if (typeof expected === 'number') {
    const n = toNumber(field)
    return n !== null && n === expected
  }
  if (typeof field === 'number' && typeof expected === 'string') {
    const n = toNumber(expected)
    return n !== null && n === field
  }
  return normalize(field) === normalize(expected)
}

function inList(field: unknown, list: unknown[]): boolean {
  return list.some(item => looseEquals(field, item))
}


function resolveOperand(value: unknown, fields: Record<string, unknown>): { n: number } | { missing: true } | { error: string } {
  if (isFieldRef(value)) {
    const raw = fields[value.field]
    if (isMissing(raw)) return { missing: true }
    const base = toNumber(raw)
    if (base === null) return { error: `${value.field} is not a readable number: ${JSON.stringify(raw)}` }
    const factor = value.factor ?? 1
    if (typeof factor !== 'number' || !Number.isFinite(factor)) return { error: `invalid factor for ${value.field}` }
    return { n: base * factor }
  }
  const n = toNumber(value)
  return n === null ? { error: `operand is not a readable number: ${JSON.stringify(value)}` } : { n }
}

function compareNumbers(op: string, left: number, right: number): boolean {
  switch (op) {
    case 'gt': return left > right
    case 'gte': return left >= right
    case 'lt': return left < right
    default: return left <= right
  }
}

export function evalPredicate(
  p: PredicateLike,
  fields: Record<string, unknown>,
  now: Date = new Date(),
): Verdict {
  const field = fields[p.key]

  switch (p.op) {
    case 'exists': return verdict(!isMissing(field))
    case 'notExists': return verdict(isMissing(field))
    case 'eq': return verdict(looseEquals(field, p.value))
    case 'ne': return verdict(!looseEquals(field, p.value))

    case 'in':
    case 'nin': {
      if (!Array.isArray(p.value)) return skip(`${p.op} requires a list value`)
      const found = !isMissing(field) && inList(field, p.value)
      return verdict(p.op === 'in' ? found : !found)
    }

    case 'gt': case 'gte': case 'lt': case 'lte': {
      if (isMissing(field)) return FAIL
      const left = toNumber(field)
      if (left === null) return skip(`${p.key} is not a readable number: ${JSON.stringify(field)}`)
      const right = resolveOperand(p.value, fields)
      if ('missing' in right) return FAIL
      if ('error' in right) return skip(right.error)
      return verdict(compareNumbers(p.op, left, right.n))
    }

    case 'daysUntilLt':
    case 'daysUntilGte': {
      if (isMissing(field)) return FAIL
      const date = toDate(field)
      if (!date) return skip(`${p.key} is not a readable date: ${JSON.stringify(field)}`)
      const threshold = toNumber(p.value)
      if (threshold === null) return skip(`operand is not a readable number: ${JSON.stringify(p.value)}`)
      const days = calendarDaysUntil(date, now)
      return verdict(p.op === 'daysUntilLt' ? days < threshold : days >= threshold)
    }

    default: return FAIL
  }
}


export function evaluatePredicates(
  predicates: PredicateLike[],
  fields: Record<string, unknown>,
  now: Date = new Date(),
): Verdict {
  let failed = false
  const skips: string[] = []
  for (const p of predicates) {
    const v = evalPredicate(p, fields, now)
    if (v.outcome === 'fail') failed = true
    else if (v.outcome === 'skip') skips.push(v.reason)
  }
  if (failed) return FAIL
  return skips.length ? skip(skips.join('; ')) : PASS
}
