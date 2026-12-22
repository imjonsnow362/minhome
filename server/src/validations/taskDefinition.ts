import { z } from 'zod'
import { PREDICATE_OPS, ACTION_TYPES } from '../models/TaskDefinition'
import { objectId } from './common'
import { SOT_FIELD_BY_KEY } from '../config/sotSchema'

const fieldRef = z.object({ field: z.string().min(1), factor: z.number().finite().optional() })

const predicate = z
  .object({
    key: z.string().min(1),
    op: z.enum(PREDICATE_OPS as unknown as [string, ...string[]]),
    value: z.any().optional(),
  })
  .superRefine((p, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: 'custom', path: ['value'], message })
    if (p.op === 'in' || p.op === 'nin') {
      if (!Array.isArray(p.value) || p.value.length === 0) bad(`${p.op} requires a non-empty list`)
    } else if (['gt', 'gte', 'lt', 'lte'].includes(p.op) && p.value !== null && typeof p.value === 'object') {
      if (!fieldRef.safeParse(p.value).success) bad('expected a number or { field, factor }')
    } else if (p.op === 'daysUntilLt' || p.op === 'daysUntilGte') {
      if (typeof p.value !== 'number' || !Number.isFinite(p.value)) bad(`${p.op} requires a numeric value`)
    }
  })

const action = z
  .object({
    type: z.enum(ACTION_TYPES as unknown as [string, ...string[]]),
    config: z.any().default({}),
  })
  .superRefine((a, ctx) => {
    if (a.type !== 'setField') return
    const key = a.config?.key
    if (typeof key !== 'string' || !SOT_FIELD_BY_KEY[key]) {
      ctx.addIssue({ code: 'custom', path: ['config', 'key'], message: 'setField needs a known SOT key' })
    }
    if (a.config?.value === undefined) {
      ctx.addIssue({ code: 'custom', path: ['config', 'value'], message: 'setField needs a value' })
    }
  })


function rejectSelfTrigger(
  body: { watchedKeys?: string[]; actions?: { type: string; config?: any }[] },
  ctx: z.RefinementCtx,
) {
  const watched = body.watchedKeys ?? []
  ;(body.actions ?? []).forEach((a, i) => {
    if (a.type === 'setField' && watched.includes(a.config?.key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['actions', i, 'config', 'key'],
        message: `setField ${a.config.key} is also in watchedKeys; the rule would retrigger itself`,
      })
    }
  })
}

const taskDefinitionShape = z.object({
  customerId: objectId,
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
  watchedKeys: z.array(z.string()).default([]),
  predicates: z.array(predicate).default([]),
  actions: z.array(action).default([]),
  enabled: z.boolean().default(true),
})

export const createTaskDefinitionBody = taskDefinitionShape.superRefine(rejectSelfTrigger)

export const updateTaskDefinitionBody = taskDefinitionShape.partial().superRefine(rejectSelfTrigger)

export const listTaskDefinitionsQuery = z.object({
  customerId: objectId.optional(),
})
