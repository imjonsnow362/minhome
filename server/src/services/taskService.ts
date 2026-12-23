import { TaskDefinition, TaskDefinitionDoc } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { RuleState } from '../models/RuleState'
import { Transaction, TransactionDoc } from '../models/Transaction'
import { SourceOfTruth, SotChange } from '../models/SourceOfTruth'
import { dispatch, describeError, ActionContext, ActionResult } from './taskActions'
import { evaluatePredicates, Verdict } from './ruleEval/predicates'
import { NotFoundError } from '../errors'
import { snapshotFields } from './taskActions/templating'
import { wakeKeys, isTimeBased } from './ruleKeys'

function judge(def: TaskDefinitionDoc, fields: Record<string, unknown>, now: Date): Verdict {
  const predicates = (def.predicates ?? []).map(p => ({ key: p.key, op: p.op as string, value: p.value }))
  return evaluatePredicates(predicates, fields, now)
}

type RunOpts = { now: Date; depth: number; chain: string[]; editor?: string }


async function runRule(
  def: TaskDefinitionDoc,
  transaction: TransactionDoc,
  changes: SotChange[],
  { now, depth, chain, editor }: RunOpts,
): Promise<void> {
  const actionResults: ActionResult[] = []
  let skipReason: string | undefined
  let record = true
  try {
    const sot = await SourceOfTruth.findOne({ transactionId: transaction._id })
    if (!sot) return
    const ruleId = def._id.toString()

    const fields = snapshotFields(sot.fields)
    for (const c of changes) fields[`previous.${c.key}`] = c.oldValue

    const verdict = judge(def, fields, now)
    const stateKey = { taskDefinitionId: def._id, transactionId: transaction._id }
    if (verdict.outcome === 'fail') {
      const prev = await RuleState.findOneAndUpdate(stateKey, { $set: { met: false } }, { upsert: true, new: false })
      if (prev?.met !== false) actionResults.push(...(await clearFlags(def, transaction)))
      record = actionResults.length > 0
    } else if (verdict.outcome === 'skip') {
      skipReason = verdict.reason
    } else {
      const prev = await RuleState.findOneAndUpdate(stateKey, { $set: { met: true } }, { upsert: true, new: false })
      const fire = def.trigger === 'onEdit' ? changes.length > 0 : prev?.met !== true
      if (!fire) {
        record = false
      } else if (chain.includes(ruleId)) {
        actionResults.push({ type: 'cascade', status: 'failed', detail: 'rule already ran earlier in this chain; not re-run' })
      } else {
        const ctx: ActionContext = {
          transaction, sot, taskDefinition: def, triggeringChanges: changes,
          depth, chain: [...chain, ruleId], now, editor,
        }
        for (const action of def.actions ?? []) {
          actionResults.push(await dispatch(action as any, ctx))
        }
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


async function clearFlags(def: TaskDefinitionDoc, transaction: TransactionDoc): Promise<ActionResult[]> {
  const names = (def.actions ?? [])
    .filter((a: any) => a.type === 'setFlag' && a.config?.value === true && typeof a.config?.flagName === 'string')
    .map((a: any) => a.config.flagName as string)
  if (names.length === 0) return []
  const fresh = await Transaction.findById(transaction._id)
  const results: ActionResult[] = []
  for (const name of names) {
    if (!fresh?.flags?.get(name)) continue
    const others = await TaskDefinition.find({
      customerId: def.customerId, enabled: true, _id: { $ne: def._id },
      actions: { $elemMatch: { type: 'setFlag', 'config.flagName': name, 'config.value': true } },
    }).select('_id')
    if (others.length && (await RuleState.exists({ transactionId: transaction._id, met: true, taskDefinitionId: { $in: others.map(o => o._id) } }))) continue
    await Transaction.updateOne({ _id: transaction._id }, { $unset: { [`flags.${name}`]: 1 } })
    results.push({ type: 'clearFlag', status: 'ok', detail: name })
  }
  return results
}

export const MAX_CASCADE_DEPTH = 3

export type EvaluateOptions = {
  now?: Date
  depth?: number
  chain?: string[]
  editor?: string
}

export const taskService = {
  async evaluate(transactionId: string, changes: SotChange[], opts: EvaluateOptions = {}): Promise<void> {
    const now = opts.now ?? new Date()
    const depth = opts.depth ?? 0
    const chain = opts.chain ?? []
    if (changes.length === 0) return

    const transaction = await Transaction.findById(transactionId)
    if (!transaction) throw new NotFoundError('Transaction', transactionId)

    if (transaction.status !== 'active') return

    const changedKeys = changes.map(c => c.key)
    let candidates: TaskDefinitionDoc[]
    try {
      const rules = await TaskDefinition.find({ customerId: transaction.customerId, enabled: true }).sort({ _id: 1 })
      candidates = rules.filter(r => changedKeys.some(k => wakeKeys(r).has(k)))
    } catch (err) {
      console.error(`taskService: could not load rules for transaction ${transactionId}:`, err)
      return
    }

    for (const def of candidates) {
      await runRule(def, transaction, changes, { now, depth, chain, editor: opts.editor })
    }
  },


  async sweep(now: Date = new Date()): Promise<number> {
    const rules = (await TaskDefinition.find({ enabled: true }).sort({ _id: 1 })).filter(isTimeBased)
    let evaluated = 0
    for (const def of rules) {
      const transactions = await Transaction.find({ customerId: def.customerId, status: 'active' })
      for (const txn of transactions) {
        await runRule(def, txn, [], { now, depth: 0, chain: [] })
        evaluated++
      }
    }
    return evaluated
  },
}
