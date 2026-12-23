import request from 'supertest'
import { buildApp } from '../app'
import { Customer } from '../models/Customer'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import { TaskDefinition } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { EmailLog } from '../models/EmailLog'
import { buildTaskDefinitions, CUSTOMER_EMAILS } from '../scripts/seedRules'
import { createTaskDefinitionBody } from '../validations/taskDefinition'
import { taskService } from '../services/taskService'

const app = buildApp()
let harbor: any
let pacific: any

beforeEach(async () => {
  const [redline, pc, hm] = await Customer.create([
    { name: 'Redline Realty', notificationEmail: CUSTOMER_EMAILS.redline },
    { name: 'Pacific Crest Homes', notificationEmail: CUSTOMER_EMAILS.pacificCrest },
    { name: 'Harbor & Main', notificationEmail: CUSTOMER_EMAILS.harborMain },
  ])
  harbor = hm
  pacific = pc
  await TaskDefinition.create(buildTaskDefinitions({ redline: redline._id, pacificCrest: pc._id, harborMain: hm._id }))
})

const day = (n: number, base = new Date()) =>
  new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + n, 12))

async function deal(customer: any, fields: Record<string, unknown>, status = 'active') {
  const txn = await Transaction.create({ customerId: customer._id, address: '1 Test St', status })
  await SourceOfTruth.create({ transactionId: txn._id, fields })
  return txn
}
async function patch(txn: any, changes: { key: string; value: unknown }[], user?: string) {
  const r = request(app).patch(`/api/transactions/${txn._id}/sot`)
  if (user) r.set('x-current-user', user)
  expect((await r.send({ changes })).status).toBe(200)
}
const flags = async (t: any) => Object.fromEntries((await Transaction.findById(t._id))!.flags ?? [])
const mail = (t: any) => EmailLog.find({ transactionId: t._id })

describe('fires when the condition becomes true, not on every edit', () => {
  it('unrelated edits while still true do not re-send; false then true again does', async () => {
    const d = await deal(harbor, { inspectionStatus: 'pending' })
    await patch(d, [{ key: 'closingDate', value: day(3).toISOString() }])
    expect(await mail(d)).toHaveLength(1)

    await patch(d, [{ key: 'closingDate', value: day(4).toISOString() }])
    await patch(d, [{ key: 'inspectionStatus', value: 'scheduled' }])
    expect(await mail(d)).toHaveLength(1)

    await patch(d, [{ key: 'inspectionStatus', value: 'complete' }])
    expect(await flags(d)).toEqual({})
    await patch(d, [{ key: 'inspectionStatus', value: 'pending' }])
    expect(await mail(d)).toHaveLength(2)
  })
})

describe('flags clear when the condition stops being true', () => {
  it('high-value flag follows the price up and down', async () => {
    const d = await deal(pacific, {})
    await patch(d, [{ key: 'purchasePrice', value: 800000 }])
    expect((await flags(d)).highValue).toBe(true)
    await patch(d, [{ key: 'purchasePrice', value: 700000 }])
    expect(await flags(d)).toEqual({})
    expect(await TaskExecution.countDocuments({ transactionId: d._id, 'actionResults.type': 'clearFlag' })).toBe(1)
    await patch(d, [{ key: 'purchasePrice', value: 750000 }])
    expect((await flags(d)).highValue).toBe(true)
  })
})

describe('closing-soon is checked as time passes (sweep)', () => {
  const now = new Date()
  const fields = (closing: Date, inspectionStatus = 'pending') => ({ closingDate: closing.toISOString(), inspectionStatus })

  it('fires when a deal drifts into the window with no edit, once', async () => {
    const d = await deal(harbor, fields(day(10)))
    await taskService.sweep(now)
    expect(await mail(d)).toHaveLength(0)

    await taskService.sweep(day(4, now)) // 6 days out
    expect(await mail(d)).toHaveLength(1)
    expect((await flags(d)).closingSoonInspectionPending).toBe(true)
    expect((await mail(d))[0].to).toBe(CUSTOMER_EMAILS.harborMain)

    await taskService.sweep(day(5, now))
    expect(await mail(d)).toHaveLength(1)
  })

  it('past closing date with an unfinished inspection still counts', async () => {
    const d = await deal(harbor, fields(day(-3, now)))
    await taskService.sweep(now)
    expect(await mail(d)).toHaveLength(1)
  })

  it('closed and cancelled deals are skipped, by sweep and by edits', async () => {
    const closed = await deal(harbor, fields(day(2, now)), 'closed')
    const cancelled = await deal(harbor, fields(day(2, now)), 'cancelled')
    await taskService.sweep(now)
    await patch(closed, [{ key: 'inspectionStatus', value: 'failed' }])
    for (const t of [closed, cancelled]) {
      expect(await mail(t)).toHaveLength(0)
      expect(await flags(t)).toEqual({})
    }
  })

  it('flag clears on the next sweep-free edit once the inspection completes', async () => {
    const d = await deal(harbor, fields(day(2, now)))
    await taskService.sweep(now)
    expect((await flags(d)).closingSoonInspectionPending).toBe(true)
    await patch(d, [{ key: 'inspectionStatus', value: 'complete' }])
    expect(await flags(d)).toEqual({})
  })
})

describe('recipients', () => {
  it('"email the coordinator" goes to whoever made the edit', async () => {
    const redline = (await Customer.findOne({ name: 'Redline Realty' }))!
    const d = await deal(redline, { purchasePrice: 500000, financingType: 'fha' })
    await patch(d, [{ key: 'earnestMoneyAmount', value: 10000 }], 'sam.lee@redline.test')
    expect((await mail(d)).map(m => m.to)).toEqual(['sam.lee@redline.test'])
  })

  it('"email us" goes to the customer notification address', async () => {
    const d = await deal(pacific, { financingType: 'va' })
    await patch(d, [{ key: 'inspectionStatus', value: 'failed' }])
    expect((await mail(d)).map(m => m.to)).toEqual([CUSTOMER_EMAILS.pacificCrest])
  })
})

describe('title company changes', () => {
  it('first selection and a later change read differently', async () => {
    const d = await deal(harbor, { agentEmail: 'a@x.test' })
    await patch(d, [{ key: 'titleCompany', value: 'A Title' }])
    await patch(d, [{ key: 'titleCompany', value: 'B Title' }])
    const sent = await mail(d)
    expect(sent).toHaveLength(2)
    expect(sent[0].subject).toBe('Title company for : A Title')
    expect(sent[1].subject).toMatch(/CHANGED.*A Title -> B Title/)
  })
})

describe('rule validation', () => {
  const base = {
    customerId: 'a'.repeat(24), name: 'x', watchedKeys: ['titleCompany'],
    actions: [{ type: 'sendEmail', config: { to: '{{editor}}', subject: 's {{prev_titleCompany}}', body: 'b {{customerEmail}}' } }],
  }
  it('accepts editor / customerEmail / prev_ vars, previous.* predicates and a trigger', () => {
    const r = createTaskDefinitionBody.safeParse({ ...base, trigger: 'onEdit', predicates: [{ key: 'previous.titleCompany', op: 'exists' }] })
    expect(r.success).toBe(true)
  })
  it('rejects unknown vars and previous.* with comparison operators', () => {
    expect(createTaskDefinitionBody.safeParse({ ...base, actions: [{ type: 'sendEmail', config: { to: '{{nobody}}', subject: 's', body: 'b' } }] }).success).toBe(false)
    expect(createTaskDefinitionBody.safeParse({ ...base, predicates: [{ key: 'previous.purchasePrice', op: 'gt', value: 1 }] }).success).toBe(false)
  })
})
