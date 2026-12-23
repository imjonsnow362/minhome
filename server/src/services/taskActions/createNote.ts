import { Note } from '../../models/Note'
import { resolveTemplate, templateVars } from './templating'
import type { ActionContext, ActionResult } from './index'

type Config = { body: string }

export async function createNote(config: Config, ctx: ActionContext): Promise<ActionResult> {
  if (!config?.body) {
    throw new Error('createNote config requires body')
  }
  const fields = await templateVars(ctx)
  await Note.create({
    transactionId: ctx.transaction._id,
    body: resolveTemplate(config.body, fields),
    source: 'task',
    taskDefinitionId: ctx.taskDefinition._id,
  })
  return { type: 'createNote', status: 'ok' }
}
