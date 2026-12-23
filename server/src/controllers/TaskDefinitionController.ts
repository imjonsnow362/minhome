import { Request, Response, NextFunction } from 'express'
import { TaskDefinition } from '../models/TaskDefinition'
import { Customer } from '../models/Customer'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import {
  createTaskDefinitionBody,
  updateTaskDefinitionBody,
  listTaskDefinitionsQuery,
  dryRunBody,
  OPS_BY_FIELD_TYPE,
  LIMITS,
} from '../validations/taskDefinition'
import { objectIdParam } from '../validations/common'
import { SOT_FIELD_SCHEMA } from '../config/sotSchema'
import { evalPredicate } from '../services/ruleEval/predicates'
import { findLoopThrough, RuleNode } from '../services/ruleGraph'
import { BadRequestError, ForbiddenError, NotFoundError } from '../errors'

const sameId = (a: unknown, b: unknown) => String(a) === String(b)

async function assertNoLoop(customerId: string, candidate: RuleNode & { id?: string; enabled: boolean }) {
  if (!candidate.enabled) return
  const others = (await TaskDefinition.find({ customerId, enabled: true })).filter(r => !candidate.id || !sameId(r._id, candidate.id))
  const loop = findLoopThrough(candidate, others.map(r => ({ name: r.name, watchedKeys: r.watchedKeys, actions: r.actions as any })))
  if (loop) throw new BadRequestError(`These rules would trigger each other in a loop: ${loop.join(' → ')}`)
}

async function findScoped(req: Request, id: string) {
  const def = await TaskDefinition.findOne({ _id: id, ...(req.customerScope ? { customerId: req.customerScope } : {}) })
  if (!def) throw new NotFoundError('TaskDefinition', id)
  return def
}

export const TaskDefinitionController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const { customerId } = listTaskDefinitionsQuery.parse(req.query)
      if (req.customerScope && customerId && !sameId(customerId, req.customerScope)) {
        throw new ForbiddenError('Cannot list another customer\'s rules')
      }
      const scope = req.customerScope ?? customerId
      res.json(await TaskDefinition.find(scope ? { customerId: scope } : {}).sort({ name: 1 }))
    } catch (e) { next(e) }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const raw = (req.body ?? {}) as Record<string, unknown>
      if (req.customerScope && raw.customerId !== undefined && !sameId(raw.customerId, req.customerScope)) {
        throw new ForbiddenError('Cannot create rules for another customer')
      }
      const body = createTaskDefinitionBody.parse({ ...raw, customerId: req.customerScope ?? raw.customerId })
      if (!(await Customer.exists({ _id: body.customerId }))) throw new BadRequestError('Unknown customer')
      if ((await TaskDefinition.countDocuments({ customerId: body.customerId })) >= LIMITS.rulesPerCustomer) {
        throw new BadRequestError(`A customer can have at most ${LIMITS.rulesPerCustomer} rules; delete one first`)
      }
      await assertNoLoop(body.customerId, { ...body, enabled: body.enabled })
      const created = await TaskDefinition.create(body)
      res.status(201).json(created)
    } catch (e) { next(e) }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = objectIdParam.parse(req.params)
      res.json(await findScoped(req, id))
    } catch (e) { next(e) }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = objectIdParam.parse(req.params)
      const existing = await findScoped(req, id)
      const { customerId, ...patch } = updateTaskDefinitionBody.parse(req.body)
      if (customerId !== undefined && !sameId(customerId, existing.customerId)) {
        throw new ForbiddenError('A rule cannot be moved to another customer')
      }

      const touchesLogic = 'watchedKeys' in patch || 'trigger' in patch || 'predicates' in patch || 'actions' in patch || patch.enabled === true
      let toSave: Record<string, unknown> = patch
      if (touchesLogic) {
        const current = existing.toObject()
        const { customerId: _omit, ...merged } = createTaskDefinitionBody.parse({
          customerId: String(existing.customerId),
          name: current.name,
          description: current.description,
          watchedKeys: current.watchedKeys,
          predicates: current.predicates,
          actions: current.actions,
          trigger: current.trigger,
          enabled: current.enabled,
          ...patch,
        })
        await assertNoLoop(String(existing.customerId), { ...merged, id, enabled: merged.enabled })
        toSave = merged
      }

      const updated = await TaskDefinition.findByIdAndUpdate(id, { $set: toSave }, { new: true })
      if (!updated) throw new NotFoundError('TaskDefinition', id)
      res.json(updated)
    } catch (e) { next(e) }
  },

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = objectIdParam.parse(req.params)
      await findScoped(req, id)
      await TaskDefinition.findByIdAndDelete(id)
      res.status(204).end()
    } catch (e) { next(e) }
  },

  meta(_req: Request, res: Response) {
    res.json({
      fields: SOT_FIELD_SCHEMA.map(f => ({ ...f, operators: OPS_BY_FIELD_TYPE[f.type] })),
      actions: {
        sendEmail: { config: { to: 'email or {{field}}', subject: 'text with {{field}}', body: 'text with {{field}}' } },
        setFlag: { config: { flagName: 'identifier', value: 'boolean' } },
        createNote: { config: { body: 'text with {{field}}' } },
        setField: { config: { key: 'field', value: 'value for that field (null clears it)' } },
      },
      predicateValues: {
        compare: 'number, or { field, factor } to compare with another numeric field (e.g. 5% of price)',
        daysUntil: 'whole calendar days (UTC) from today to the date',
      },
      templateVars: {
        field: 'any source-of-truth field, e.g. {{agentEmail}}',
        editor: 'email of whoever made the edit (the coordinator); falls back to customerEmail on scheduled runs',
        customerEmail: "the customer's notification address",
        prev_field: 'value a field had before the triggering edit, e.g. {{prev_titleCompany}}',
      },
      trigger: {
        onTrue: 'default: act when the condition becomes true; flags set by the rule clear when it stops being true',
        onEdit: 'act on every edit of a watched field while the condition is true (event-style rules)',
      },
      predicateKeys: 'previous.<field> (exists / notExists) tests the value before the triggering edit',
      limits: LIMITS,
    })
  },

  async dryRun(req: Request, res: Response, next: NextFunction) {
    try {
      const { transactionId, predicates, now } = dryRunBody.parse(req.body)
      const txn = await Transaction.findById(transactionId)
      if (!txn || (req.customerScope && !sameId(txn.customerId, req.customerScope))) {
        throw new NotFoundError('Transaction', transactionId)
      }
      const sot = await SourceOfTruth.findOne({ transactionId })
      const fields = (sot?.fields ?? {}) as Record<string, unknown>
      const results = predicates.map(p => ({ ...p, result: evalPredicate(p, fields, now ?? new Date()) }))
      const failed = results.some(r => r.result.outcome === 'fail')
      const skipped = results.some(r => r.result.outcome === 'skip')
      res.json({
        outcome: failed ? 'would_not_fire' : skipped ? 'would_skip' : 'would_fire',
        predicates: results.map(r => ({ key: r.key, op: r.op, ...r.result })),
      })
    } catch (e) { next(e) }
  },
}
