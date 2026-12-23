import type { TransactionDoc } from '../../models/Transaction'
import type { SourceOfTruthDoc, SotChange } from '../../models/SourceOfTruth'
import type { TaskDefinitionDoc } from '../../models/TaskDefinition'
import { sendEmail } from './sendEmail'
import { setFlag } from './setFlag'
import { createNote } from './createNote'
import { setField } from './setField'

export type ActionContext = {
  transaction: TransactionDoc
  sot: SourceOfTruthDoc
  taskDefinition: TaskDefinitionDoc
  triggeringChanges: SotChange[]
  depth?: number
  chain?: string[]
  now?: Date
  editor?: string
}

export type ActionResult = {
  type: string
  status: 'ok' | 'failed'
  detail?: string
}

export type Action = { type: string; config: any }

const handlers: Record<string, (config: any, ctx: ActionContext) => Promise<ActionResult>> = {
  sendEmail,
  setFlag,
  createNote,
  setField,
}

const MAX_DETAIL = 500


export function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.length > MAX_DETAIL ? `${msg.slice(0, MAX_DETAIL)}…` : msg
}


export async function dispatch(action: Action, ctx: ActionContext): Promise<ActionResult> {
  const type = typeof action?.type === 'string' ? action.type : 'unknown'
  const handler = Object.prototype.hasOwnProperty.call(handlers, type) ? handlers[type] : undefined
  if (!handler) return { type, status: 'failed', detail: `Unknown action type: ${type}` }
  try {
    return await handler(action.config, ctx)
  } catch (err) {
    return { type, status: 'failed', detail: describeError(err) }
  }
}
