import { toNumber, toDate, calendarDaysUntil } from '../services/ruleEval/coerce'
import { evalPredicate, evaluatePredicates } from '../services/ruleEval/predicates'
import { taskService } from '../services/taskService'
import { TaskDefinition } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import { makeTxn, makeSot } from './helpers'

const outcome = (op: string, key: string, fields: Record<string, unknown>, value?: unknown, now?: Date) =>
  evalPredicate({ key, op, value }, fields, now).outcome

describe('coerce', () => {
  it('reads messy numbers', () => {
    expect(toNumber(875000)).toBe(875000)
    expect(toNumber('875,000')).toBe(875000)
    expect(toNumber('$15,000')).toBe(15000)
    expect(toNumber(' $ 15,000.50 ')).toBe(15000.5)
    expect(toNumber('0')).toBe(0)
  })

  it('rejects things that are not numbers', () => {
    for (const bad of ['', 'abc', '1,2,3', '12,34', NaN, Infinity, null, undefined, true, {}, new Date()]) {
      expect(toNumber(bad)).toBeNull()
    }
  })

  it('reads Date and ISO-string dates, rejects junk', () => {
    expect(toDate(new Date('2026-05-01'))).toBeInstanceOf(Date)
    expect(toDate('2026-05-01')?.toISOString()).toBe('2026-05-01T00:00:00.000Z')
    expect(toDate('not a date')).toBeNull()
    expect(toDate(new Date('nope'))).toBeNull()
    expect(toDate(20260501)).toBeNull()
  })

  it('counts calendar days in UTC regardless of time of day', () => {
    const now = new Date('2026-05-01T23:59:00Z')
    expect(calendarDaysUntil(new Date('2026-05-01T00:00:00Z'), now)).toBe(0)
    expect(calendarDaysUntil(new Date('2026-05-08T00:01:00Z'), now)).toBe(7)
    expect(calendarDaysUntil(new Date('2026-04-30T12:00:00Z'), now)).toBe(-1)
  })
})

describe('eq / ne tolerance', () => {
  it('compares enums case- and whitespace-insensitively', () => {
    expect(outcome('eq', 'financingType', { financingType: 'FHA' }, 'fha')).toBe('pass')
    expect(outcome('eq', 'financingType', { financingType: ' fha ' }, 'FHA')).toBe('pass')
    expect(outcome('eq', 'financingType', { financingType: 'va' }, 'fha')).toBe('fail')
  })

  it('treats a missing field as not-equal (ne passes), like before', () => {
    expect(outcome('ne', 'inspectionStatus', {}, 'complete')).toBe('pass')
    expect(outcome('eq', 'inspectionStatus', {}, 'complete')).toBe('fail')
  })

  it('compares numbers against numeric strings on either side', () => {
    expect(outcome('eq', 'purchasePrice', { purchasePrice: '875,000' }, 875000)).toBe('pass')
    expect(outcome('eq', 'purchasePrice', { purchasePrice: 875000 }, '875000')).toBe('pass')
  })
})

describe('in / nin', () => {
  it('matches case-insensitively', () => {
    expect(outcome('in', 'financingType', { financingType: 'FHA' }, ['fha', 'va'])).toBe('pass')
    expect(outcome('in', 'financingType', { financingType: 'cash' }, ['fha', 'va'])).toBe('fail')
    expect(outcome('nin', 'financingType', { financingType: 'cash' }, ['fha', 'va'])).toBe('pass')
    expect(outcome('nin', 'financingType', { financingType: 'VA' }, ['fha', 'va'])).toBe('fail')
  })

  it('missing field: not in the list, so in fails and nin passes', () => {
    expect(outcome('in', 'financingType', {}, ['fha'])).toBe('fail')
    expect(outcome('nin', 'financingType', { financingType: '' }, ['fha'])).toBe('pass')
  })

  it('skips on a malformed list instead of throwing', () => {
    expect(outcome('in', 'financingType', { financingType: 'fha' }, 'fha')).toBe('skip')
  })
})

describe('numeric comparisons on messy data', () => {
  it('reads strings as numbers', () => {
    expect(outcome('gte', 'purchasePrice', { purchasePrice: '875,000' }, 750000)).toBe('pass')
    expect(outcome('gte', 'purchasePrice', { purchasePrice: 1000000 }, '1000000')).toBe('pass')
  })

  it('boundaries are exact', () => {
    expect(outcome('gte', 'purchasePrice', { purchasePrice: 750000 }, 750000)).toBe('pass')
    expect(outcome('gt', 'purchasePrice', { purchasePrice: 750000 }, 750000)).toBe('fail')
    expect(outcome('lt', 'purchasePrice', { purchasePrice: 0 }, 1)).toBe('pass')
  })

  it('missing value fails quietly; unreadable value skips with a reason', () => {
    expect(outcome('gte', 'purchasePrice', {}, 1)).toBe('fail')
    expect(outcome('gte', 'purchasePrice', { purchasePrice: null }, 1)).toBe('fail')
    const v = evalPredicate({ key: 'purchasePrice', op: 'gte', value: 1 }, { purchasePrice: 'TBD' })
    expect(v).toMatchObject({ outcome: 'skip' })
    expect((v as any).reason).toMatch(/purchasePrice/)
  })
})

describe('field-to-field comparison ({ field, factor })', () => {
  const lowEarnest = { key: 'earnestMoneyAmount', op: 'lt', value: { field: 'purchasePrice', factor: 0.05 } }
  const run = (fields: Record<string, unknown>) => evalPredicate(lowEarnest, fields).outcome

  it('earnest < 5% of price', () => {
    expect(run({ earnestMoneyAmount: 25000, purchasePrice: 875000 })).toBe('pass') // 2.9%
    expect(run({ earnestMoneyAmount: 200000, purchasePrice: 2400000 })).toBe('fail') // 8.3%
  })

  it('exactly 5% is not less than 5%', () => {
    expect(run({ earnestMoneyAmount: 30000, purchasePrice: 600000 })).toBe('fail')
  })

  it('reads messy strings on both sides', () => {
    expect(run({ earnestMoneyAmount: '$15,000', purchasePrice: '875,000' })).toBe('pass')
  })

  it('price 0: nothing is below 0, so no flag and no crash', () => {
    expect(run({ earnestMoneyAmount: 5000, purchasePrice: 0 })).toBe('fail')
  })

  it('missing either side fails quietly; unreadable skips', () => {
    expect(run({ earnestMoneyAmount: 5000 })).toBe('fail')
    expect(run({ purchasePrice: 500000 })).toBe('fail')
    expect(run({ earnestMoneyAmount: 5000, purchasePrice: 'TBD' })).toBe('skip')
  })
})

describe('daysUntil ops', () => {
  const now = new Date('2026-05-01T15:00:00Z')
  const lt7 = (closingDate: unknown) => outcome('daysUntilLt', 'closingDate', { closingDate }, 7, now)
  const gte0 = (closingDate: unknown) => outcome('daysUntilGte', 'closingDate', { closingDate }, 0, now)

  it('6 days is inside the window, 7 is not', () => {
    expect(lt7(new Date('2026-05-07T00:00:00Z'))).toBe('pass')
    expect(lt7(new Date('2026-05-08T00:00:00Z'))).toBe('fail')
  })

  it('today counts as 0 days; yesterday is -1', () => {
    expect(gte0(new Date('2026-05-01T00:00:00Z'))).toBe('pass')
    expect(gte0(new Date('2026-04-30T23:00:00Z'))).toBe('fail')
  })

  it('accepts ISO strings and skips on garbage', () => {
    expect(lt7('2026-05-05')).toBe('pass')
    expect(lt7('soonish')).toBe('skip')
    expect(lt7(undefined)).toBe('fail')
  })
})

describe('evaluatePredicates', () => {
  const p = (key: string, op: string, value?: unknown) => ({ key, op, value })

  it('a definite fail wins over an unreadable value', () => {
    const v = evaluatePredicates(
      [p('financingType', 'eq', 'fha'), p('purchasePrice', 'gte', 1)],
      { financingType: 'cash', purchasePrice: 'TBD' },
    )
    expect(v.outcome).toBe('fail')
  })

  it('skips when nothing failed but something was unreadable', () => {
    const v = evaluatePredicates(
      [p('financingType', 'eq', 'fha'), p('purchasePrice', 'gte', 1)],
      { financingType: 'fha', purchasePrice: 'TBD' },
    )
    expect(v.outcome).toBe('skip')
  })

  it('no predicates passes', () => {
    expect(evaluatePredicates([], {}).outcome).toBe('pass')
  })
})

describe('taskService with the new capabilities', () => {
  it('fires a rule on messy data and records a skip when a value is unreadable', async () => {
    const txn = await makeTxn()
    await makeSot(txn._id, { financingType: 'FHA', earnestMoneyAmount: '$15,000', purchasePrice: '875,000' })
    await TaskDefinition.create({
      customerId: txn.customerId,
      name: 'low earnest',
      watchedKeys: ['earnestMoneyAmount', 'purchasePrice'],
      predicates: [
        { key: 'financingType', op: 'nin', value: ['fha'] },
        { key: 'earnestMoneyAmount', op: 'lt', value: { field: 'purchasePrice', factor: 0.05 } },
      ],
      actions: [{ type: 'setFlag', config: { flagName: 'lowEarnest', value: true } }],
    })
    const changes = [{ key: 'earnestMoneyAmount', oldValue: undefined, newValue: '$15,000' }]

    await taskService.evaluate(txn._id.toString(), changes)
    expect((await Transaction.findById(txn._id))?.flags?.get('lowEarnest')).toBeUndefined() // FHA excluded
    expect(await TaskExecution.countDocuments()).toBe(0)

    await SourceOfTruth.updateOne(
      { transactionId: txn._id },
      { $set: { 'fields.financingType': 'conventional', 'fields.purchasePrice': 'TBD' } },
    )
    await taskService.evaluate(txn._id.toString(), changes)
    const exec = await TaskExecution.findOne({})
    expect(exec?.skipReason).toMatch(/purchasePrice/)
    expect(exec?.actionResults).toHaveLength(0)
    expect((await Transaction.findById(txn._id))?.flags?.get('lowEarnest')).toBeUndefined()
  })

  it('uses the injected clock for date rules', async () => {
    const txn = await makeTxn()
    await makeSot(txn._id, { closingDate: new Date('2026-05-05T00:00:00Z'), inspectionStatus: 'pending' })
    await TaskDefinition.create({
      customerId: txn.customerId,
      name: 'closing soon',
      watchedKeys: ['closingDate'],
      predicates: [
        { key: 'closingDate', op: 'daysUntilGte', value: 0 },
        { key: 'closingDate', op: 'daysUntilLt', value: 7 },
        { key: 'inspectionStatus', op: 'eq', value: 'pending' },
      ],
      actions: [{ type: 'setFlag', config: { flagName: 'closingSoon', value: true } }],
    })
    const changes = [{ key: 'closingDate', oldValue: undefined, newValue: new Date('2026-05-05T00:00:00Z') }]

    await taskService.evaluate(txn._id.toString(), changes, { now: new Date('2026-05-20T00:00:00Z') })
    expect((await Transaction.findById(txn._id))?.flags?.get('closingSoon')).toBeUndefined()

    await taskService.evaluate(txn._id.toString(), changes, { now: new Date('2026-05-01T10:00:00Z') })
    expect((await Transaction.findById(txn._id))?.flags?.get('closingSoon')).toBe(true)
  })
})
