import { SOT_FIELD_BY_KEY } from '../../config/sotSchema'
import { sourceOfTruthService } from '../sourceOfTruthService'
import { auditLogService } from '../auditLogService'
import { taskService, MAX_CASCADE_DEPTH } from '../taskService'
import { toDate, toNumber, normalize } from '../ruleEval/coerce'
import type { ActionContext, ActionResult } from './index'

type Config = { key: string; value: unknown }


function readValue(key: string, value: unknown): unknown {
  const def = SOT_FIELD_BY_KEY[key]
  if (value === null) return null
  switch (def.type) {
    case 'number': {
      const n = toNumber(value)
      if (n === null) throw new Error(`setField: ${key} needs a number, got ${JSON.stringify(value)}`)
      return n
    }
    case 'date': {
      const d = toDate(value)
      if (!d) throw new Error(`setField: ${key} needs a date, got ${JSON.stringify(value)}`)
      return d
    }
    case 'enum': {
      const match = def.enumValues?.find(v => v === normalize(value))
      if (!match) throw new Error(`setField: ${key} must be one of ${def.enumValues?.join(', ')}`)
      return match
    }
    default:
      if (typeof value !== 'string') throw new Error(`setField: ${key} needs a string`)
      return value
  }
}

export async function setField(config: Config, ctx: ActionContext): Promise<ActionResult> {
  if (!config?.key || !SOT_FIELD_BY_KEY[config.key] || config.value === undefined) {
    throw new Error('setField config requires a known SOT key and a value')
  }
  const depth = ctx.depth ?? 0
  if (depth + 1 > MAX_CASCADE_DEPTH) {
    throw new Error(`cascade depth limit (${MAX_CASCADE_DEPTH}) reached; not setting ${config.key}`)
  }

  const value = readValue(config.key, config.value)
  const transactionId = ctx.transaction._id.toString()
  const diff = await sourceOfTruthService.applyChanges(transactionId, [{ key: config.key, value }])
  if (diff.length === 0) return { type: 'setField', status: 'ok', detail: `${config.key} unchanged` }

  ctx.sot.set(`fields.${config.key}`, value)

  await auditLogService.record(transactionId, diff, `rule:${ctx.taskDefinition.name}`)
  await taskService.evaluate(transactionId, diff, {
    now: ctx.now,
    depth: depth + 1,
    chain: ctx.chain,
  })
  return { type: 'setField', status: 'ok' }
}
