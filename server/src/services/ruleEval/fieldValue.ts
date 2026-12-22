import { SOT_FIELD_BY_KEY } from '../../config/sotSchema'
import { toDate, toNumber, normalize } from './coerce'

/**
 * Coerce `value` to what the SOT field `key` stores (number, Date, canonical enum
 * value, string). `null` is allowed and means "clear the field". Throws a
 * descriptive Error when the value can't be read as that type.
 * Used by setField at run time and by rule validation at save time, so a rule
 * that would fail every time is rejected up front.
 */
export function readFieldValue(key: string, value: unknown): unknown {
  const def = SOT_FIELD_BY_KEY[key]
  if (!def) throw new Error(`unknown SOT key: ${key}`)
  if (value === null) return null
  switch (def.type) {
    case 'number': {
      const n = toNumber(value)
      if (n === null) throw new Error(`${key} needs a number, got ${JSON.stringify(value)}`)
      return n
    }
    case 'date': {
      const d = toDate(value)
      if (!d) throw new Error(`${key} needs a date, got ${JSON.stringify(value)}`)
      return d
    }
    case 'enum': {
      const match = def.enumValues?.find(v => v === normalize(value))
      if (!match) throw new Error(`${key} must be one of ${def.enumValues?.join(', ')}`)
      return match
    }
    default:
      if (typeof value !== 'string') throw new Error(`${key} needs a string`)
      return value
  }
}
