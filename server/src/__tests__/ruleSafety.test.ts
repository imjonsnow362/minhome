import request from 'supertest'
import { buildApp } from '../app'
import { Customer } from '../models/Customer'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import { TaskDefinition } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { AuditLogEntry } from '../models/AuditLogEntry'
import { EmailLog } from '../models/EmailLog'
import { taskService } from '../services/taskService'

const app = buildApp()

async function setup(fields: Record<string, unknown> = {}) {
  const customer = await Customer.create({ name: 'Test Realty' })
  const txn = await Transaction.create({ customerId: customer._id, address: '1 Main' })
  await SourceOfTruth.create({ transactionId: txn._id, fields })
  return { customer, txn }
}

const flag = (name: string) => ({ type: 'setFlag', config: { flagName: name, value: true } })
const base = (customerId: any) => ({ customerId, enabled: true, description: '', watchedKeys: ['purchasePrice'], predicates: [] as any[], actions: [] as any[] })

// Insert straight into Mongo, bypassing mongoose/zod validation: this is how
// bad data (old rows, hand edits, a validation gap) reaches the engine.
const insertRaw = (doc: Record<string, unknown>) => TaskDefinition.collection.insertOne({ createdAt: new Date(), updatedAt: new Date(), ...doc })

const change = [{ key: 'purchasePrice', oldValue: undefined, newValue: 900000 }]

describe('a bad rule never takes the others down', () => {
  it('unknown action type fails that action only; sibling actions and rules still run', async () => {
    const { customer, txn } = await setup({ purchasePrice: 900000 })
    await insertRaw({ ...base(customer._id), name: 'a-bad', actions: [{ type: 'teleport', config: {} }, flag('afterBad')] })
    await insertRaw({ ...base(customer._id), name: 'b-good', actions: [flag('good')] })

    await expect(taskService.evaluate(txn._id.toString(), change)).resolves.toBeUndefined()

    const t = await Transaction.findById(txn._id)
    expect(t?.flags?.get('afterBad')).toBe(true)
    expect(t?.flags?.get('good')).toBe(true)
    const results = (await TaskExecution.find({})).flatMap(e => e.actionResults ?? [])
    expect(results.filter(r => r.status === 'failed')).toEqual([
      expect.objectContaining({ type: 'teleport', detail: expect.stringMatching(/unknown action type/i) }),
    ])
  })

  it('a rule that blows up in evaluation is recorded as failed and the next rule still runs', async () => {
    const { customer, txn } = await setup({ purchasePrice: 900000 })
    await insertRaw({ ...base(customer._id), name: 'a-broken', predicates: [null], actions: [flag('never')] })
    await insertRaw({ ...base(customer._id), name: 'b-good', actions: [flag('good')] })

    await taskService.evaluate(txn._id.toString(), change)

    const t = await Transaction.findById(txn._id)
    expect(t?.flags?.get('never')).toBeUndefined()
    expect(t?.flags?.get('good')).toBe(true)
    const failed = (await TaskExecution.find({})).flatMap(e => e.actionResults ?? []).filter(r => r.status === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].type).toBe('rule')
  })

  it('an action that throws (empty recipient) fails alone; later actions run', async () => {
    const { customer, txn } = await setup({ purchasePrice: 900000 }) // no agentEmail
    await TaskDefinition.create({
      ...base(customer._id), name: 'mail-then-flag',
      actions: [
        { type: 'sendEmail', config: { to: '{{agentEmail}}', subject: 's', body: 'b' } },
        flag('afterMail'),
      ],
    })
    await taskService.evaluate(txn._id.toString(), change)

    expect(await EmailLog.countDocuments()).toBe(0)
    expect((await Transaction.findById(txn._id))?.flags?.get('afterMail')).toBe(true)
    const results = (await TaskExecution.findOne({}))?.actionResults ?? []
    expect(results.map(r => r.status)).toEqual(['failed', 'ok'])
    expect(results[0].detail).toMatch(/recipient is empty/i)
  })

  it('a failure to record the execution log does not fail evaluation', async () => {
    const { customer, txn } = await setup({ purchasePrice: 900000 })
    await TaskDefinition.create({ ...base(customer._id), name: 'ok', actions: [flag('done')] })
    const spy = jest.spyOn(TaskExecution, 'create').mockRejectedValue(new Error('db hiccup') as never)
    const errLog = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(taskService.evaluate(txn._id.toString(), change)).resolves.toBeUndefined()
      expect((await Transaction.findById(txn._id))?.flags?.get('done')).toBe(true)
    } finally {
      spy.mockRestore()
      errLog.mockRestore()
    }
  })

  it('a malformed action config fails that action with a bounded message', async () => {
    const { customer, txn } = await setup({ purchasePrice: 900000 })
    await insertRaw({ ...base(customer._id), name: 'x', actions: [{ type: 'createNote', config: { body: 12345 } }] })
    await taskService.evaluate(txn._id.toString(), change)
    const r = (await TaskExecution.findOne({}))?.actionResults?.[0]
    expect(r?.status).toBe('failed')
    expect((r?.detail ?? '').length).toBeLessThanOrEqual(501)
  })
})

describe('PATCH /sot survives rule failures', () => {
  it('saves and audits the edit even if rule evaluation throws unexpectedly', async () => {
    const { txn } = await setup({})
    const spy = jest.spyOn(taskService, 'evaluate').mockRejectedValue(new Error('boom'))
    const errLog = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const res = await request(app)
        .patch(`/api/transactions/${txn._id}/sot`)
        .send({ changes: [{ key: 'purchasePrice', value: 900000 }] })

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ ok: true, changed: ['purchasePrice'], rulesFailed: true })
      expect(((await SourceOfTruth.findOne({ transactionId: txn._id }))?.fields as any).purchasePrice).toBe(900000)
      expect(await AuditLogEntry.countDocuments({ transactionId: txn._id })).toBe(1)
    } finally {
      spy.mockRestore()
      errLog.mockRestore()
    }
  })

  it('a broken rule on one customer does not affect an edit on another', async () => {
    const a = await setup({})
    const b = await setup({})
    await insertRaw({ ...base(a.customer._id), name: 'broken', predicates: [null], actions: [flag('x')] })
    await TaskDefinition.create({ ...base(b.customer._id), name: 'fine', actions: [flag('ok')] })

    const resA = await request(app).patch(`/api/transactions/${a.txn._id}/sot`).send({ changes: [{ key: 'purchasePrice', value: 1 }] })
    const resB = await request(app).patch(`/api/transactions/${b.txn._id}/sot`).send({ changes: [{ key: 'purchasePrice', value: 1 }] })

    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect((await Transaction.findById(b.txn._id))?.flags?.get('ok')).toBe(true)
  })
})
