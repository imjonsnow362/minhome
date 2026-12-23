import { Customer } from '../../models/Customer'
import { SOT_FIELD_KEYS } from '../../config/sotSchema'
import type { ActionContext } from './index'

export function resolveTemplate(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    const v = vars[key]
    if (v === undefined || v === null) return ''
    if (v instanceof Date) return v.toISOString()
    return String(v)
  })
}


export const TEMPLATE_VARS = ['editor', 'customerEmail'] as const
export const PREV_PREFIX = 'prev_'


export function snapshotFields(fields: unknown): Record<string, unknown> {
  const src = (fields ?? {}) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of SOT_FIELD_KEYS) if (src[k] !== undefined) out[k] = src[k]
  return out
}

export async function templateVars(ctx: ActionContext): Promise<Record<string, unknown>> {
  const vars = snapshotFields(ctx.sot.fields)
  for (const c of ctx.triggeringChanges ?? []) vars[`${PREV_PREFIX}${c.key}`] = c.oldValue
  const customer = await Customer.findById(ctx.transaction.customerId).lean()
  vars.customerEmail = customer?.notificationEmail ?? ''
  vars.editor = ctx.editor || vars.customerEmail
  return vars
}
