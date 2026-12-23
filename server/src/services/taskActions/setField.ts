import { SOT_FIELD_BY_KEY } from '../../config/sotSchema'
import { sourceOfTruthService } from '../sourceOfTruthService'
import { auditLogService } from '../auditLogService'
import { taskService, MAX_CASCADE_DEPTH } from '../taskService'
import { readFieldValue } from '../ruleEval/fieldValue'
import type { ActionContext, ActionResult } from './index'

type Config = { key: string; value: unknown }


export async function setField(config: Config, ctx: ActionContext): Promise<ActionResult> {
  if (!config?.key || !SOT_FIELD_BY_KEY[config.key] || config.value === undefined) {
    throw new Error('setField config requires a known SOT key and a value')
  }
  const depth = ctx.depth ?? 0
  if (depth + 1 > MAX_CASCADE_DEPTH) {
    throw new Error(`cascade depth limit (${MAX_CASCADE_DEPTH}) reached; not setting ${config.key}`)
  }

  let value: unknown
  try {
    value = readFieldValue(config.key, config.value)
  } catch (err) {
    throw new Error(`setField: ${(err as Error).message}`)
  }
  const transactionId = ctx.transaction._id.toString()
  const diff = await sourceOfTruthService.applyChanges(transactionId, [{ key: config.key, value }])
  if (diff.length === 0) return { type: 'setField', status: 'ok', detail: `${config.key} unchanged` }

  ctx.sot.set(`fields.${config.key}`, value)

  await auditLogService.record(transactionId, diff, `rule:${ctx.taskDefinition.name}`)
  await taskService.evaluate(transactionId, diff, {
    now: ctx.now,
    depth: depth + 1,
    chain: ctx.chain,
    editor: ctx.editor,
  })
  return { type: 'setField', status: 'ok' }
}
