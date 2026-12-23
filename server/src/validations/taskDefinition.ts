import { z } from 'zod'
import { objectId } from './common'
import { SOT_FIELD_BY_KEY, SOT_FIELD_KEYS, SotFieldType } from '../config/sotSchema'
import { readFieldValue } from '../services/ruleEval/fieldValue'
import { toNumber } from '../services/ruleEval/coerce'
import { TEMPLATE_VARS, PREV_PREFIX } from '../services/taskActions/templating'
import { TRIGGERS } from '../models/TaskDefinition'

export const LIMITS = {
  watchedKeys: 20,
  predicates: 20,
  actions: 10,
  listValues: 50,
  subject: 200,
  body: 5000,
  rulesPerCustomer: 100,
} as const

export const OPS_BY_FIELD_TYPE: Record<SotFieldType, readonly string[]> = {
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'exists', 'notExists'],
  date: ['daysUntilLt', 'daysUntilGte', 'exists', 'notExists'],
  enum: ['eq', 'ne', 'in', 'nin', 'exists', 'notExists'],
  string: ['eq', 'ne', 'in', 'nin', 'exists', 'notExists'],
}

const COMPARE_OPS = ['gt', 'gte', 'lt', 'lte']
const LIST_OPS = ['in', 'nin']
const EQUALITY_OPS = ['eq', 'ne']
const PRESENCE_OPS = ['exists', 'notExists']

const sotKey = z.string().refine(k => !!SOT_FIELD_BY_KEY[k], k => ({ message: `unknown SOT field "${k}"` }))

const fieldRef = z.object({ field: z.string().min(1), factor: z.number().finite().optional() }).strict()

export const predicateSchema = z
  .object({
    key: z.string().min(1),
    op: z.string().min(1),
    value: z.any().optional(),
  })
  .transform((p, ctx) => {
    const fail = (message: string, path: (string | number)[] = ['value']) => {
      ctx.addIssue({ code: 'custom', path, message })
      return z.NEVER
    }
    if (p.key.startsWith('previous.')) {
      if (!SOT_FIELD_BY_KEY[p.key.slice('previous.'.length)]) return fail(`unknown SOT field "${p.key}"`, ['key'])
      if (!PRESENCE_OPS.includes(p.op)) return fail('previous.<field> supports only exists / notExists', ['op'])
      return { key: p.key, op: p.op }
    }
    const field = SOT_FIELD_BY_KEY[p.key]
    if (!field) return fail(`unknown SOT field "${p.key}"`, ['key'])
    if (!OPS_BY_FIELD_TYPE[field.type].includes(p.op)) {
      return fail(`"${p.op}" cannot be used on ${field.type} field ${p.key} (allowed: ${OPS_BY_FIELD_TYPE[field.type].join(', ')})`, ['op'])
    }

    const read = (v: unknown, path: (string | number)[]) => {
      if (v === undefined || v === null) return fail('a value is required', path)
      try {
        return readFieldValue(p.key, v)
      } catch (e) {
        return fail((e as Error).message, path)
      }
    }

    if (PRESENCE_OPS.includes(p.op)) return { key: p.key, op: p.op }

    if (EQUALITY_OPS.includes(p.op)) return { key: p.key, op: p.op, value: read(p.value, ['value']) }

    if (LIST_OPS.includes(p.op)) {
      if (!Array.isArray(p.value) || p.value.length === 0) return fail(`${p.op} requires a non-empty list`)
      if (p.value.length > LIMITS.listValues) return fail(`${p.op} list is limited to ${LIMITS.listValues} values`)
      return { key: p.key, op: p.op, value: p.value.map((v, i) => read(v, ['value', i])) }
    }

    if (COMPARE_OPS.includes(p.op)) {
      if (p.value !== null && typeof p.value === 'object') {
        const ref = fieldRef.safeParse(p.value)
        if (!ref.success) return fail('expected a number or { field, factor }')
        if (SOT_FIELD_BY_KEY[ref.data.field]?.type !== 'number') {
          return fail(`${ref.data.field} is not a numeric SOT field`, ['value', 'field'])
        }
        return { key: p.key, op: p.op, value: ref.data }
      }
      const n = toNumber(p.value)
      return n === null ? fail(`expected a number, got ${JSON.stringify(p.value)}`) : { key: p.key, op: p.op, value: n }
    }

    if (typeof p.value !== 'number' || !Number.isFinite(p.value)) return fail(`${p.op} requires a number of days`)
    return { key: p.key, op: p.op, value: p.value }
  })

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g
const EMAIL = /^[^\s@{}]+@[^\s@{}]+\.[^\s@{}]+$/


const templateText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .superRefine((text, ctx) => {
      if (text.trim() === '') ctx.addIssue({ code: 'custom', message: 'must not be blank' })
      for (const m of text.matchAll(PLACEHOLDER)) {
        const name = m[1]
        const known = SOT_FIELD_BY_KEY[name] || (TEMPLATE_VARS as readonly string[]).includes(name) ||
          (name.startsWith(PREV_PREFIX) && !!SOT_FIELD_BY_KEY[name.slice(PREV_PREFIX.length)])
        if (!known) ctx.addIssue({ code: 'custom', message: `unknown field in template: {{${m[1]}}}` })
      }
      if (/\{\{|\}\}/.test(text.replace(PLACEHOLDER, ''))) {
        ctx.addIssue({ code: 'custom', message: 'malformed {{placeholder}}' })
      }
    })

const emailTo = templateText(LIMITS.subject).superRefine((to, ctx) => {
  if (!to.includes('{{') && !EMAIL.test(to.trim())) {
    ctx.addIssue({ code: 'custom', message: `"${to}" is not a valid email address` })
  }
})

const sendEmailConfig = z.object({ to: emailTo, subject: templateText(LIMITS.subject), body: templateText(LIMITS.body) }).strict()


const setFlagConfig = z
  .object({ flagName: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'letters, digits and _ only; must start with a letter'), value: z.boolean() })
  .strict()

const createNoteConfig = z.object({ body: templateText(LIMITS.body) }).strict()

const setFieldConfig = z
  .object({ key: sotKey, value: z.any() })
  .strict()
  .transform((c, ctx) => {
    if (c.value === undefined) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'a value is required (use null to clear the field)' })
      return z.NEVER
    }
    try {
      const v = readFieldValue(c.key, c.value)
      return { key: c.key, value: v instanceof Date ? v.toISOString() : v }
    } catch (e) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: (e as Error).message })
      return z.NEVER
    }
  })

export const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('sendEmail'), config: sendEmailConfig }),
  z.object({ type: z.literal('setFlag'), config: setFlagConfig }),
  z.object({ type: z.literal('createNote'), config: createNoteConfig }),
  z.object({ type: z.literal('setField'), config: setFieldConfig }),
])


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

const watchedKeys = z
  .array(z.string().refine(k => SOT_FIELD_KEYS.includes(k), k => ({ message: `unknown SOT field "${k}"` })))
  .min(1, 'watch at least one field, otherwise the rule can never fire')
  .max(LIMITS.watchedKeys)
  .refine(keys => new Set(keys).size === keys.length, 'duplicate watched fields')

const taskDefinitionShape = z.object({
  customerId: objectId,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).default(''),
  watchedKeys,
  predicates: z.array(predicateSchema).max(LIMITS.predicates).default([]),
  actions: z.array(actionSchema).min(1, 'a rule needs at least one action').max(LIMITS.actions),
  trigger: z.enum(TRIGGERS).default('onTrue'),
  enabled: z.boolean().default(true),
})

export const createTaskDefinitionBody = taskDefinitionShape.superRefine(rejectSelfTrigger)

export const updateTaskDefinitionBody = taskDefinitionShape.partial().superRefine(rejectSelfTrigger)

export const listTaskDefinitionsQuery = z.object({
  customerId: objectId.optional(),
})

export const dryRunBody = z.object({
  transactionId: objectId,
  predicates: z.array(predicateSchema).max(LIMITS.predicates),
  now: z.coerce.date().optional(),
})
