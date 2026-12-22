import request from 'supertest'
import { buildApp } from '../app'
import { Customer } from '../models/Customer'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import { TaskDefinition } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { LIMITS } from '../validations/taskDefinition'

const app = buildApp()

let a: any // customer A
let b: any // customer B

beforeEach(async () => {
  ;[a, b] = await Customer.create([{ name: 'Customer A' }, { name: 'Customer B' }])
})

const validRule = (over: Record<string, unknown> = {}) => ({
  name: 'FHA note',
  watchedKeys: ['financingType'],
  predicates: [{ key: 'financingType', op: 'eq', value: 'fha' }],
  actions: [{ type: 'createNote', config: { body: 'Check FHA timelines for {{propertyAddress}}' } }],
  ...over,
})

const as = (c: any) => ({
  post: (url: string, body?: unknown) => request(app).post(url).set('x-customer-id', String(c._id)).send(body as any),
  get: (url: string) => request(app).get(url).set('x-customer-id', String(c._id)),
  patch: (url: string, body?: unknown) => request(app).patch(url).set('x-customer-id', String(c._id)).send(body as any),
  delete: (url: string) => request(app).delete(url).set('x-customer-id', String(c._id)),
})

const messages = (res: request.Response) => (res.body.issues ?? []).map((i: any) => `${i.path.join('.')}: ${i.message}`).join(' | ')

describe('creating rules', () => {
  it('accepts a valid rule and normalises values', async () => {
    const res = await as(a).post('/api/task-definitions', validRule({
      predicates: [
        { key: 'financingType', op: 'in', value: ['FHA', ' va '] },
        { key: 'purchasePrice', op: 'gte', value: '750,000' },
        { key: 'earnestMoneyAmount', op: 'lt', value: { field: 'purchasePrice', factor: 0.05 } },
        { key: 'agentEmail', op: 'exists', value: 'ignored' },
      ],
    }))
    expect(res.status).toBe(201)
    expect(String(res.body.customerId)).toBe(String(a._id))
    expect(res.body.predicates).toEqual([
      { key: 'financingType', op: 'in', value: ['fha', 'va'] },
      { key: 'purchasePrice', op: 'gte', value: 750000 },
      { key: 'earnestMoneyAmount', op: 'lt', value: { field: 'purchasePrice', factor: 0.05 } },
      { key: 'agentEmail', op: 'exists' },
    ])
  })

  it('unscoped (MinHome staff) callers can still create with customerId in the body', async () => {
    const res = await request(app).post('/api/task-definitions').send({ ...validRule(), customerId: String(a._id) })
    expect(res.status).toBe(201)
  })

  it('without a scope header, customerId is required and must exist', async () => {
    expect((await request(app).post('/api/task-definitions').send(validRule())).status).toBe(400)
    const ghost = await request(app).post('/api/task-definitions').send({ ...validRule(), customerId: 'f'.repeat(24) })
    expect(ghost.status).toBe(400)
    expect(ghost.body.error).toMatch(/unknown customer/i)
  })

  describe('rejects rules that could never work', () => {
    const reject = async (over: Record<string, unknown>, expected: RegExp) => {
      const res = await as(a).post('/api/task-definitions', validRule(over))
      expect({ status: res.status, issues: messages(res) }).toEqual({ status: 400, issues: expect.stringMatching(expected) })
      expect(await TaskDefinition.countDocuments()).toBe(0)
    }

    it('a misspelled watched field (the inspectonStatus bug)', () => reject({ watchedKeys: ['inspectonStatus'] }, /unknown SOT field "inspectonStatus"/))
    it('a misspelled predicate field', () => reject({ predicates: [{ key: 'inspectonStatus', op: 'eq', value: 'failed' }] }, /unknown SOT field/))
    it('no watched fields (it would never fire)', () => reject({ watchedKeys: [] }, /at least one/))
    it('no actions', () => reject({ actions: [] }, /at least one action/))
    it('an operator that does not suit the field type', async () => {
      await reject({ predicates: [{ key: 'financingType', op: 'gt', value: 5 }] }, /cannot be used on enum field/)
      await reject({ predicates: [{ key: 'purchasePrice', op: 'daysUntilLt', value: 7 }] }, /cannot be used on number field/)
      await reject({ predicates: [{ key: 'closingDate', op: 'eq', value: '2030-01-01' }] }, /cannot be used on date field/)
    })
    it('an enum value that does not exist', () => reject({ predicates: [{ key: 'financingType', op: 'eq', value: 'fhaa' }] }, /must be one of cash, conventional, fha, va/))
    it('a non-numeric comparison value', () => reject({ predicates: [{ key: 'purchasePrice', op: 'gte', value: 'lots' }] }, /expected a number/))
    it('an empty list for in', () => reject({ predicates: [{ key: 'financingType', op: 'in', value: [] }] }, /non-empty list/))
    it('a field comparison against a non-numeric field', () =>
      reject({ predicates: [{ key: 'earnestMoneyAmount', op: 'lt', value: { field: 'buyerName', factor: 2 } }] }, /not a numeric SOT field/))
    it('an invalid email recipient', () =>
      reject({ actions: [{ type: 'sendEmail', config: { to: 'not-an-email', subject: 's', body: 'b' } }] }, /not a valid email/))
    it('an unknown template field', () =>
      reject({ actions: [{ type: 'createNote', config: { body: 'Hi {{buyerNmae}}' } }] }, /unknown field in template: \{\{buyerNmae\}\}/))
    it('a malformed placeholder', () =>
      reject({ actions: [{ type: 'createNote', config: { body: 'Hi {{buyerName' } }] }, /malformed/))
    it('a flag name that is not a plain identifier', async () => {
      for (const flagName of ['a.b', '$set', 'x y', '']) {
        const res = await as(a).post('/api/task-definitions', validRule({ actions: [{ type: 'setFlag', config: { flagName, value: true } }] }))
        expect(res.status).toBe(400)
      }
    })
    it('an unknown action type or extra config', async () => {
      await reject({ actions: [{ type: 'teleport', config: {} }] }, /type/)
      await reject({ actions: [{ type: 'createNote', config: { body: 'x', cc: 'y' } }] }, /unrecognized/i)
    })
    it('setField with a value the field cannot hold', () =>
      reject({ actions: [{ type: 'setField', config: { key: 'financingType', value: 'barter' } }] }, /must be one of/))
    it('setField on a field the rule also watches', () =>
      reject({ watchedKeys: ['titleCompany'], actions: [{ type: 'setField', config: { key: 'titleCompany', value: 'X' } }] }, /retrigger itself/))
    it('too many actions', () =>
      reject({ actions: Array.from({ length: 11 }, () => ({ type: 'createNote', config: { body: 'x' } })) }, /at most 10/i))
  })

  it('rejects a second setField rule that would loop with an existing one', async () => {
    const first = await as(a).post('/api/task-definitions', validRule({
      name: 'A',
      watchedKeys: ['financingType'],
      predicates: [],
      actions: [{ type: 'setField', config: { key: 'titleCompany', value: 'X' } }],
    }))
    expect(first.status).toBe(201)

    const second = await as(a).post('/api/task-definitions', validRule({
      name: 'B',
      watchedKeys: ['titleCompany'],
      predicates: [],
      actions: [{ type: 'setField', config: { key: 'financingType', value: 'cash' } }],
    }))
    expect(second.status).toBe(400)
    expect(second.body.error).toMatch(/loop: B → A → B/)
    expect(await TaskDefinition.countDocuments()).toBe(1)
  })

  it('a rule created through the API actually fires', async () => {
    await as(a).post('/api/task-definitions', validRule()).expect(201)
    const txn = await Transaction.create({ customerId: a._id, address: '1 Main' })
    await SourceOfTruth.create({ transactionId: txn._id, fields: {} })

    await request(app).patch(`/api/transactions/${txn._id}/sot`).send({ changes: [{ key: 'financingType', value: 'FHA' }] }).expect(200)
    const execs = await TaskExecution.find({ transactionId: txn._id })
    expect(execs).toHaveLength(1)
    expect(execs[0].actionResults?.[0]?.status).toBe('ok')
  })
})

describe('rule count cap', () => {
  it('rejects rules past the per-customer limit, without affecting other customers', async () => {
    await TaskDefinition.insertMany(
      Array.from({ length: LIMITS.rulesPerCustomer }, (_, i) => ({ ...validRule({ name: `r${i}` }), customerId: a._id })),
    )
    const over = await as(a).post('/api/task-definitions', validRule({ name: 'one too many' }))
    expect(over.status).toBe(400)
    expect(over.body.error).toMatch(/at most/i)
    expect((await as(b).post('/api/task-definitions', validRule())).status).toBe(201)
    const del = await as(a).delete(`/api/task-definitions/${(await TaskDefinition.findOne({ customerId: a._id }))!._id}`)
    expect(del.status).toBe(204)
    expect((await as(a).post('/api/task-definitions', validRule({ name: 'fits now' }))).status).toBe(201)
  })
})

describe('tenant isolation', () => {
  let ruleA: any
  let ruleB: any
  beforeEach(async () => {
    ruleA = (await as(a).post('/api/task-definitions', validRule({ name: 'A rule' }))).body
    ruleB = (await as(b).post('/api/task-definitions', validRule({ name: 'B rule' }))).body
  })

  it('list shows only the caller\'s rules, whatever the query says', async () => {
    const res = await as(a).get('/api/task-definitions')
    expect(res.body.map((r: any) => r.name)).toEqual(['A rule'])
    expect((await as(a).get(`/api/task-definitions?customerId=${a._id}`)).status).toBe(200)
    expect((await as(a).get(`/api/task-definitions?customerId=${b._id}`)).status).toBe(403)
  })

  it('another customer\'s rule looks like it does not exist (get, patch, delete)', async () => {
    expect((await as(a).get(`/api/task-definitions/${ruleB._id}`)).status).toBe(404)
    expect((await as(a).patch(`/api/task-definitions/${ruleB._id}`, { name: 'hijack' })).status).toBe(404)
    expect((await as(a).delete(`/api/task-definitions/${ruleB._id}`)).status).toBe(404)
    const stillThere = await TaskDefinition.findById(ruleB._id)
    expect(stillThere?.name).toBe('B rule')
  })

  it('cannot create a rule for another customer', async () => {
    const res = await as(a).post('/api/task-definitions', { ...validRule(), customerId: String(b._id) })
    expect(res.status).toBe(403)
    expect(await TaskDefinition.countDocuments({ customerId: b._id })).toBe(1)
  })

  it('a rule cannot be moved to another customer, scoped or not', async () => {
    expect((await as(a).patch(`/api/task-definitions/${ruleA._id}`, { customerId: String(b._id) })).status).toBe(403)
    expect((await request(app).patch(`/api/task-definitions/${ruleA._id}`).send({ customerId: String(b._id) })).status).toBe(403)
    expect(String((await TaskDefinition.findById(ruleA._id))?.customerId)).toBe(String(a._id))
  })

  it('sending the rule\'s own customerId back on update is fine (full-form round trip)', async () => {
    const res = await as(a).patch(`/api/task-definitions/${ruleA._id}`, { customerId: String(a._id), name: 'renamed' })
    expect(res.status).toBe(200)
    expect(res.body.name).toBe('renamed')
  })

  it('a bad or unknown x-customer-id is refused', async () => {
    expect((await request(app).get('/api/task-definitions').set('x-customer-id', 'nope')).status).toBe(400)
    expect((await request(app).get('/api/task-definitions').set('x-customer-id', 'e'.repeat(24))).status).toBe(404)
  })

  it('the customer list is scoped too', async () => {
    expect((await as(a).get('/api/customers')).body).toHaveLength(1)
    expect((await request(app).get('/api/customers')).body).toHaveLength(2)
  })

  it('dry run cannot read another customer\'s transaction', async () => {
    const txn = await Transaction.create({ customerId: b._id, address: 'B St' })
    await SourceOfTruth.create({ transactionId: txn._id, fields: { financingType: 'fha' } })
    const res = await as(a).post('/api/task-definitions/dry-run', { transactionId: String(txn._id), predicates: [] })
    expect(res.status).toBe(404)
  })
})

describe('updating rules', () => {
  const insertLegacyBroken = (customerId: any) =>
    TaskDefinition.collection.insertOne({
      customerId, name: 'legacy', description: '', enabled: true, createdAt: new Date(), updatedAt: new Date(),
      watchedKeys: ['inspectonStatus'],
      predicates: [{ key: 'inspectonStatus', op: 'eq', value: 'failed' }],
      actions: [{ type: 'createNote', config: { body: 'x' } }],
    })

  it('an admin can switch a broken legacy rule off or rename it, but not switch it on as is', async () => {
    const { insertedId } = await insertLegacyBroken(a._id)
    expect((await as(a).patch(`/api/task-definitions/${insertedId}`, { enabled: false })).status).toBe(200)
    expect((await as(a).patch(`/api/task-definitions/${insertedId}`, { description: 'old' })).status).toBe(200)
    const on = await as(a).patch(`/api/task-definitions/${insertedId}`, { enabled: true })
    expect(on.status).toBe(400)
    expect(messages(on)).toMatch(/inspectonStatus/)
  })

  it('an admin can repair a broken legacy rule in one patch', async () => {
    const { insertedId } = await insertLegacyBroken(a._id)
    const res = await as(a).patch(`/api/task-definitions/${insertedId}`, {
      watchedKeys: ['inspectionStatus'],
      predicates: [{ key: 'inspectionStatus', op: 'eq', value: 'failed' }],
    })
    expect(res.status).toBe(200)
    expect(res.body.watchedKeys).toEqual(['inspectionStatus'])
  })

  it('a patch is validated against the whole rule, not just the changed part', async () => {
    const rule = (await as(a).post('/api/task-definitions', validRule({ watchedKeys: ['titleCompany'], predicates: [] }))).body
    // actions alone look fine, but combined with the stored watchedKeys the rule would retrigger itself
    const res = await as(a).patch(`/api/task-definitions/${rule._id}`, {
      actions: [{ type: 'setField', config: { key: 'titleCompany', value: 'X' } }],
    })
    expect(res.status).toBe(400)
    expect(messages(res)).toMatch(/retrigger itself/)
    expect((await TaskDefinition.findById(rule._id))?.actions?.[0]?.type).toBe('createNote')
  })

  it('a rejected patch changes nothing', async () => {
    const rule = (await as(a).post('/api/task-definitions', validRule())).body
    const res = await as(a).patch(`/api/task-definitions/${rule._id}`, { name: 'new name', predicates: [{ key: 'nope', op: 'eq', value: 1 }] })
    expect(res.status).toBe(400)
    expect((await TaskDefinition.findById(rule._id))?.name).toBe('FHA note')
  })

  it('a valid logic change is saved normalised', async () => {
    const rule = (await as(a).post('/api/task-definitions', validRule())).body
    const res = await as(a).patch(`/api/task-definitions/${rule._id}`, {
      predicates: [{ key: 'financingType', op: 'eq', value: ' VA ' }],
    })
    expect(res.status).toBe(200)
    expect(res.body.predicates).toEqual([{ key: 'financingType', op: 'eq', value: 'va' }])
  })
})

describe('meta and dry run', () => {
  it('meta lists fields with the operators each accepts', async () => {
    const res = await request(app).get('/api/task-definitions/meta')
    expect(res.status).toBe(200)
    const closing = res.body.fields.find((f: any) => f.key === 'closingDate')
    expect(closing.operators).toContain('daysUntilLt')
    expect(closing.operators).not.toContain('gt')
    expect(Object.keys(res.body.actions)).toEqual(['sendEmail', 'setFlag', 'createNote', 'setField'])
  })

  async function dealWith(fields: Record<string, unknown>) {
    const txn = await Transaction.create({ customerId: a._id, address: '1 Main' })
    await SourceOfTruth.create({ transactionId: txn._id, fields })
    return String(txn._id)
  }

  it('reports would_fire / would_not_fire / would_skip without side effects', async () => {
    const id = await dealWith({ financingType: 'FHA', purchasePrice: 'TBD', inspectionStatus: 'failed' })
    const dry = (predicates: unknown[]) => as(a).post('/api/task-definitions/dry-run', { transactionId: id, predicates })

    const fire = await dry([{ key: 'financingType', op: 'in', value: ['fha', 'va'] }, { key: 'inspectionStatus', op: 'eq', value: 'failed' }])
    expect(fire.body.outcome).toBe('would_fire')

    const notFire = await dry([{ key: 'financingType', op: 'eq', value: 'cash' }])
    expect(notFire.body.outcome).toBe('would_not_fire')

    const skip = await dry([{ key: 'purchasePrice', op: 'gte', value: 1 }])
    expect(skip.body.outcome).toBe('would_skip')
    expect(skip.body.predicates[0].reason).toMatch(/purchasePrice/)

    expect(await TaskExecution.countDocuments()).toBe(0)
  })

  it('uses the supplied clock for date conditions', async () => {
    const id = await dealWith({ closingDate: '2030-05-05' })
    const res = await as(a).post('/api/task-definitions/dry-run', {
      transactionId: id, now: '2030-05-01T10:00:00Z',
      predicates: [{ key: 'closingDate', op: 'daysUntilLt', value: 7 }],
    })
    expect(res.body.outcome).toBe('would_fire')
  })

  it('validates the predicates it is given', async () => {
    const id = await dealWith({})
    const res = await as(a).post('/api/task-definitions/dry-run', { transactionId: id, predicates: [{ key: 'bogus', op: 'eq', value: 1 }] })
    expect(res.status).toBe(400)
  })
})
