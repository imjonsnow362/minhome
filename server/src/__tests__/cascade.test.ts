import request from 'supertest'
import { buildApp } from '../app'
import { Customer } from '../models/Customer'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import { TaskDefinition } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { AuditLogEntry } from '../models/AuditLogEntry'
import { EmailLog } from '../models/EmailLog'
import { createTaskDefinitionBody, updateTaskDefinitionBody } from '../validations/taskDefinition'
import { taskService } from '../services/taskService'

const app = buildApp()

async function setup(fields: Record<string, unknown> = {}) {
  const customer = await Customer.create({ name: 'Harbor & Main' })
  const txn = await Transaction.create({ customerId: customer._id, address: '1 Main' })
  await SourceOfTruth.create({ transactionId: txn._id, fields })
  return { customer, txn }
}

const rule = (customerId: any, partial: Record<string, unknown>) =>
  TaskDefinition.create({ customerId, name: 'r', enabled: true, watchedKeys: [], predicates: [], actions: [], ...partial })

const setFieldAction = (key: string, value: unknown) => ({ type: 'setField', config: { key, value } })
const sotOf = async (txnId: any) => ((await SourceOfTruth.findOne({ transactionId: txnId }))?.fields ?? {}) as any

describe('setField + cascade', () => {
  async function harborRules(customerId: any) {
    await rule(customerId, {
      name: 'cash -> Harbor Title',
      watchedKeys: ['financingType'],
      predicates: [{ key: 'financingType', op: 'eq', value: 'cash' }],
      actions: [setFieldAction('titleCompany', 'Harbor Title')],
    })
    await rule(customerId, {
      name: 'title changed -> email agent',
      watchedKeys: ['titleCompany'],
      predicates: [{ key: 'titleCompany', op: 'exists' }, { key: 'agentEmail', op: 'exists' }],
      actions: [{
        type: 'sendEmail',
        config: { to: '{{agentEmail}}', subject: 'Title: {{titleCompany}}', body: 'Earnest money goes to {{titleCompany}}.' },
      }],
    })
  }

  it('cash sets the title company, which triggers the agent email (via the API)', async () => {
    const { customer, txn } = await setup({ agentEmail: 'agent@x.test', titleCompany: 'Old Title' })
    await harborRules(customer._id)

    const res = await request(app)
      .patch(`/api/transactions/${txn._id}/sot`)
      .send({ changes: [{ key: 'financingType', value: 'cash' }] })
    expect(res.status).toBe(200)

    expect((await sotOf(txn._id)).titleCompany).toBe('Harbor Title')
    const mail = await EmailLog.find({})
    expect(mail).toHaveLength(1)
    expect(mail[0].to).toBe('agent@x.test')
    expect(mail[0].subject).toBe('Title: Harbor Title')

    // user's edit is logged first, then the rule's write under its own actor
    const audit = await AuditLogEntry.find({ transactionId: txn._id }).sort({ occurredAt: 1, _id: 1 })
    expect(audit.map(a => a.actor)).toEqual(['jane.coordinator@minhome.test', 'rule:cash -> Harbor Title'])
    expect(audit[1].changes[0]).toMatchObject({ key: 'titleCompany', oldValue: 'Old Title', newValue: 'Harbor Title' })
  })

  it('does nothing further when the title company is already Harbor Title', async () => {
    const { customer, txn } = await setup({ agentEmail: 'agent@x.test', titleCompany: 'Harbor Title' })
    await harborRules(customer._id)

    await request(app)
      .patch(`/api/transactions/${txn._id}/sot`)
      .send({ changes: [{ key: 'financingType', value: 'cash' }] })

    expect(await EmailLog.countDocuments()).toBe(0)
    expect(await AuditLogEntry.countDocuments({ transactionId: txn._id })).toBe(1)
  })

  it('later rules in the same pass see what an earlier rule wrote', async () => {
    const { customer, txn } = await setup({ financingType: 'cash' })
    await rule(customer._id, {
      name: 'a-sets-title', watchedKeys: ['financingType'],
      actions: [setFieldAction('titleCompany', 'Harbor Title')],
    })
    await rule(customer._id, {
      name: 'b-needs-title', watchedKeys: ['financingType'],
      predicates: [{ key: 'titleCompany', op: 'eq', value: 'harbor title' }],
      actions: [{ type: 'setFlag', config: { flagName: 'sawTitle', value: true } }],
    })
    await taskService.evaluate(txn._id.toString(), [{ key: 'financingType', oldValue: undefined, newValue: 'cash' }])
    expect((await Transaction.findById(txn._id))?.flags?.get('sawTitle')).toBe(true)
  })

  it('normalises the value to the field type and rejects bad ones without writing', async () => {
    const { customer, txn } = await setup({})
    await rule(customer._id, {
      name: 'enum', watchedKeys: ['agentName'],
      actions: [setFieldAction('financingType', ' FHA '), setFieldAction('inspectionStatus', 'maybe'), setFieldAction('purchasePrice', '$500,000')],
    })
    await taskService.evaluate(txn._id.toString(), [{ key: 'agentName', oldValue: undefined, newValue: 'x' }])

    const fields = await sotOf(txn._id)
    expect(fields.financingType).toBe('fha')
    expect(fields.inspectionStatus).toBeUndefined()
    expect(fields.purchasePrice).toBe(500000)
    const exec = await TaskExecution.findOne({})
    expect(exec?.actionResults?.map(r => r.status)).toEqual(['ok', 'failed', 'ok'])
  })
})

describe('cascade guard', () => {
  it('stops a two-rule cycle instead of looping, and records why', async () => {
    const { customer, txn } = await setup({})
    await rule(customer._id, { name: 'A', watchedKeys: ['titleCompany'], actions: [setFieldAction('notes', 'from A')] })
    await rule(customer._id, { name: 'B', watchedKeys: ['notes'], actions: [setFieldAction('titleCompany', 'from B')] })

    await taskService.evaluate(txn._id.toString(), [{ key: 'titleCompany', oldValue: undefined, newValue: 'start' }])

    const execs = await TaskExecution.find({})
    const blocked = execs.flatMap(e => e.actionResults ?? []).filter(r => r.type === 'cascade')
    expect(blocked).toHaveLength(1)
    expect(blocked[0].status).toBe('failed')
    expect(execs.length).toBeLessThan(5)
  })

  it('refuses to cascade deeper than the limit', async () => {
    const { customer, txn } = await setup({})
    // r1..r4 form a chain of 4 hops; the 4th write exceeds depth 3.
    await rule(customer._id, { name: 'r1', watchedKeys: ['financingType'], actions: [setFieldAction('titleCompany', 't')] })
    await rule(customer._id, { name: 'r2', watchedKeys: ['titleCompany'], actions: [setFieldAction('notes', 'n')] })
    await rule(customer._id, { name: 'r3', watchedKeys: ['notes'], actions: [setFieldAction('agentName', 'a')] })
    await rule(customer._id, { name: 'r4', watchedKeys: ['agentName'], actions: [setFieldAction('buyerName', 'b')] })

    await taskService.evaluate(txn._id.toString(), [{ key: 'financingType', oldValue: undefined, newValue: 'cash' }])

    const fields = await sotOf(txn._id)
    expect(fields.titleCompany).toBe('t')
    expect(fields.notes).toBe('n')
    expect(fields.agentName).toBe('a')
    expect(fields.buyerName).toBeUndefined()
    const failed = (await TaskExecution.find({})).flatMap(e => e.actionResults ?? []).filter(r => r.status === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].detail).toMatch(/depth limit/i)
  })
})

describe('setField validation on rule definitions', () => {
  const base = { customerId: '507f1f77bcf86cd799439011', name: 'x' }

  it('rejects an unknown key or a missing value', () => {
    expect(createTaskDefinitionBody.safeParse({ ...base, actions: [setFieldAction('bogus', 1)] }).success).toBe(false)
    expect(createTaskDefinitionBody.safeParse({ ...base, actions: [{ type: 'setField', config: { key: 'titleCompany' } }] }).success).toBe(false)
  })

  it('rejects a rule that writes a field it watches', () => {
    const body = { ...base, watchedKeys: ['titleCompany'], actions: [setFieldAction('titleCompany', 'X')] }
    expect(createTaskDefinitionBody.safeParse(body).success).toBe(false)
    expect(updateTaskDefinitionBody.safeParse({ watchedKeys: ['titleCompany'], actions: body.actions }).success).toBe(false)
  })

  it('accepts a well-formed rule', () => {
    const body = { ...base, watchedKeys: ['financingType'], actions: [setFieldAction('titleCompany', 'Harbor Title')] }
    expect(createTaskDefinitionBody.safeParse(body).success).toBe(true)
  })
})
