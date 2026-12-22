import { TaskDefinition, TaskDefinitionDoc } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { Transaction, TransactionDoc } from '../models/Transaction'
import { SourceOfTruth, SotChange } from '../models/SourceOfTruth'
import { dispatch, describeError, ActionContext, ActionResult } from './taskActions'
import { evaluatePredicates, Verdict } from './ruleEval/predicates'
import { NotFoundError } from '../errors'

function judge(def: TaskDefinitionDoc, fields: Record<string, unknown>, now: Date): Verdict {
  const predicates = (def.predicates ?? []).map(p => ({ key: p.key, op: p.op as string, value: p.value }))
  return evaluatePredicates(predicates, fields, now)
}

type RunOpts = { now: Date; depth: number; chain: string[] }


async function runRule(
  def: TaskDefinitionDoc,
  transaction: TransactionDoc,
  changes: SotChange[],
  { now, depth, chain }: RunOpts,
): Promise<void> {
  const actionResults: ActionResult[] = []
  let skipReason: string | undefined
  let record = true
  try {
    const sot = await SourceOfTruth.findOne({ transactionId: transaction._id })
    if (!sot) return
    const ruleId = def._id.toString()

    const verdict = judge(def, (sot.fields ?? {}) as Record<string, unknown>, now)
    if (verdict.outcome === 'fail') {
      record = false
    } else if (verdict.outcome === 'skip') {
      skipReason = verdict.reason
    } else if (chain.includes(ruleId)) {
      actionResults.push({ type: 'cascade', status: 'failed', detail: 'rule already ran earlier in this chain; not re-run' })
    } else {
      const ctx: ActionContext = {
        transaction, sot, taskDefinition: def, triggeringChanges: changes,
        depth, chain: [...chain, ruleId], now,
      }
      for (const action of def.actions ?? []) {
        actionResults.push(await dispatch(action as any, ctx))
      }
    }
  } catch (err) {
    actionResults.push({ type: 'rule', status: 'failed', detail: describeError(err) })
  }
  if (!record) return

  try {
    await TaskExecution.create({
      taskDefinitionId: def._id,
      transactionId: transaction._id,
      executedAt: new Date(),
      triggeringChanges: changes,
      actionResults,
      ...(skipReason ? { skipReason } : {}),
    })
  } catch (err) {
    console.error(`taskService: could not record execution for rule ${def._id}:`, err)
  }
}

export const MAX_CASCADE_DEPTH = 3

export type EvaluateOptions = {
  now?: Date
  depth?: number
  chain?: string[]
}

export const taskService = {
  async evaluate(transactionId: string, changes: SotChange[], opts: EvaluateOptions = {}): Promise<void> {
    const now = opts.now ?? new Date()
    const depth = opts.depth ?? 0
    const chain = opts.chain ?? []
    if (changes.length === 0) return

    const transaction = await Transaction.findById(transactionId)
    if (!transaction) throw new NotFoundError('Transaction', transactionId)

    const changedKeys = changes.map(c => c.key)
    let candidates: TaskDefinitionDoc[]
    try {
      candidates = await TaskDefinition.find({
        customerId: transaction.customerId,
        enabled: true,
        watchedKeys: { $in: changedKeys },
      }).sort({ _id: 1 })
    } catch (err) {
      console.error(`taskService: could not load rules for transaction ${transactionId}:`, err)
      return
    }

    for (const def of candidates) {
      await runRule(def, transaction, changes, { now, depth, chain })
    }
  },
}
