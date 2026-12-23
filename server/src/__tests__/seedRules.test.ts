import request from 'supertest'
import { buildApp } from '../app'
import { Customer } from '../models/Customer'
import { Transaction } from '../models/Transaction'
import { SourceOfTruth } from '../models/SourceOfTruth'
import { TaskDefinition } from '../models/TaskDefinition'
import { TaskExecution } from '../models/TaskExecution'
import { AuditLogEntry } from '../models/AuditLogEntry'
import { EmailLog } from '../models/EmailLog'
import { Note } from '../models/Note'
import { buildTaskDefinitions, CUSTOMER_EMAILS } from '../scripts/seedRules'
import { createTaskDefinitionBody } from '../validations/taskDefinition'

const app = buildApp()

type Who = 'redline' | 'pacificCrest' | 'harborMain'
let customers: Record<Who, any>

beforeEach(async () => {
  const [redline, pacificCrest, harborMain] = await Customer.create([
    { name: 'Redline Realty', notificationEmail: CUSTOMER_EMAILS.redline },
    { name: 'Pacific Crest Homes', notificationEmail: CUSTOMER_EMAILS.pacificCrest },
    { name: 'Harbor & Main', notificationEmail: CUSTOMER_EMAILS.harborMain },
  ])
  customers = { redline, pacificCrest, harborMain }
  await TaskDefinition.create(
    buildTaskDefinitions({ redline: redline._id, pacificCrest: pacificCrest._id, harborMain: harborMain._id }),
  )
})

async function deal(who: Who, fields: Record<string, unknown>) {
  const txn = await Transaction.create({ customerId: customers[who]._id, address: '1 Test St' })
  await SourceOfTruth.create({ transactionId: txn._id, fields })
  return txn
}

async function patch(txn: any, changes: { key: string; value: unknown }[]) {
  const res = await request(app).patch(`/api/transactions/${txn._id}/sot`).send({ changes })
  expect(res.status).toBe(200)
  return res
}

const flags = async (txn: any) => Object.fromEntries((await Transaction.findById(txn._id))!.flags ?? [])
const emails = (txn: any) => EmailLog.find({ transactionId: txn._id })
const notes = (txn: any) => Note.find({ transactionId: txn._id })
const fieldsOf = async (txn: any) => ((await SourceOfTruth.findOne({ transactionId: txn._id }))!.fields ?? {}) as any

const utcDay = (offsetDays: number) => {
  const n = new Date()
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + offsetDays, 15, 30))
}

describe('seed rule definitions', () => {
  it('every seeded rule passes the same validation customers will face on the API', () => {
    const defs = buildTaskDefinitions({ redline: 'a'.repeat(24), pacificCrest: 'b'.repeat(24), harborMain: 'c'.repeat(24) })
    for (const d of defs) {
      const result = createTaskDefinitionBody.safeParse(d)
      expect({ name: d.name, ok: result.success }).toEqual({ name: d.name, ok: true })
    }
  })

  it('rule names are unique per customer', () => {
    const defs = buildTaskDefinitions({ redline: 'a', pacificCrest: 'b', harborMain: 'c' })
    const keys = defs.map(d => `${d.customerId}:${d.name}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('previously seeded rules keep working', () => {
  it('Redline high-value flag and email fire at $1M, not below; cash flag works', async () => {
    const big = await deal('redline', { agentEmail: 'a@x.test' })
    await patch(big, [{ key: 'purchasePrice', value: 1000000 }])
    expect(await flags(big)).toMatchObject({ highValue: true })
    expect(await emails(big)).toHaveLength(1)

    const small = await deal('redline', { agentEmail: 'a@x.test' })
    await patch(small, [{ key: 'purchasePrice', value: 999999 }])
    expect(await flags(small)).toEqual({})

    const cash = await deal('redline', {})
    await patch(cash, [{ key: 'financingType', value: 'cash' }])
    expect(await flags(cash)).toMatchObject({ cashDeal: true })
  })

  it('Pacific Crest inspection reminder still writes its note', async () => {
    const d = await deal('pacificCrest', { closingDate: '2030-01-01' })
    await patch(d, [{ key: 'inspectionStatus', value: 'scheduled' }])
    expect((await notes(d)).map(n => n.body)).toEqual(['Inspection still pending; closing date 2030-01-01.'])
  })

  it('Harbor & Main "Failed inspection note" now fires (it had a typo and never did)', async () => {
    const d = await deal('harborMain', {})
    await patch(d, [{ key: 'inspectionStatus', value: 'failed' }])
    expect((await notes(d)).map(n => n.body)).toContain('Inspection failed; schedule a re-inspection.')
  })
})

describe('Pacific Crest', () => {
  it('FHA set -> note about appraisal timelines (case-insensitive, once)', async () => {
    const d = await deal('pacificCrest', { financingType: 'conventional' })
    await patch(d, [{ key: 'financingType', value: 'FHA' }])
    const found = (await notes(d)).filter(n => /FHA appraisal timelines/.test(n.body))
    expect(found).toHaveLength(1)
    expect(found[0].source).toBe('task')

    await patch(d, [{ key: 'financingType', value: 'FHA' }]) // same value: no diff, no re-fire
    expect((await notes(d)).filter(n => /FHA appraisal/.test(n.body))).toHaveLength(1)
  })

  it('non-FHA financing creates no appraisal note', async () => {
    const d = await deal('pacificCrest', {})
    await patch(d, [{ key: 'financingType', value: 'va' }])
    expect((await notes(d)).filter(n => /FHA appraisal/.test(n.body))).toHaveLength(0)
  })

  it.each([
    ['fha', 1], ['FHA', 1], [' va ', 1], ['conventional', 0], ['cash', 0], [undefined, 0],
  ])('failed inspection with financing %p -> %i email(s)', async (financing, expected) => {
    const d = await deal('pacificCrest', financing === undefined ? {} : { financingType: financing })
    await patch(d, [{ key: 'inspectionStatus', value: 'failed' }])
    const sent = await emails(d)
    expect(sent).toHaveLength(expected)
    if (expected) expect(sent[0].to).toBe(CUSTOMER_EMAILS.pacificCrest)
  })

  it('passed or pending inspection on an FHA deal sends nothing', async () => {
    const d = await deal('pacificCrest', { financingType: 'fha' })
    await patch(d, [{ key: 'inspectionStatus', value: 'complete' }])
    expect(await emails(d)).toHaveLength(0)
  })

  it('switching an already-failed deal to FHA emails once: the condition just became true', async () => {
    const d = await deal('pacificCrest', { inspectionStatus: 'failed', financingType: 'cash' })
    await patch(d, [{ key: 'financingType', value: 'fha' }])
    expect(await emails(d)).toHaveLength(1)
    await patch(d, [{ key: 'financingType', value: 'va' }]) // still true: no second email
    expect(await emails(d)).toHaveLength(1)
  })

  it.each([
    [749999, false], [750000, true], [750001, true], ['875,000', true], ['$ 1,100,000', true], [0, false], [500000, false],
  ])('high-value flag at price %p -> %p', async (price, flagged) => {
    const d = await deal('pacificCrest', {})
    await patch(d, [{ key: 'purchasePrice', value: price }])
    expect(Boolean((await flags(d)).highValue)).toBe(flagged)
  })

  it('an unreadable price does not flag, does not crash, and leaves a skip record', async () => {
    const d = await deal('pacificCrest', {})
    await patch(d, [{ key: 'purchasePrice', value: 'TBD' }])
    expect(await flags(d)).toEqual({})
    const skipped = await TaskExecution.find({ transactionId: d._id, skipReason: { $exists: true } })
    expect(skipped).toHaveLength(1)
    expect(skipped[0].skipReason).toMatch(/purchasePrice/)
  })
})

describe('Redline earnest money under 5%', () => {
  type Case = { price?: unknown; earnest?: unknown; financing?: unknown }
  async function run({ price, earnest, financing }: Case) {
    const initial: Record<string, unknown> = {}
    if (price !== undefined) initial.purchasePrice = price
    if (financing !== undefined) initial.financingType = financing
    const d = await deal('redline', initial)
    // the edit that triggers evaluation
    if (earnest !== undefined) await patch(d, [{ key: 'earnestMoneyAmount', value: earnest }])
    else await patch(d, [{ key: 'agentName', value: 'x' }, { key: 'purchasePrice', value: price ?? 1 }]) // earnest left missing
    return { flag: Boolean((await flags(d)).lowEarnestMoney), mail: await emails(d), d }
  }

  it('non-FHA under 5% -> flag, no email', async () => {
    const r = await run({ price: 875000, earnest: 25000, financing: 'conventional' })
    expect(r.flag).toBe(true)
    expect(r.mail).toHaveLength(0)
  })

  it('FHA under 5% -> email the coordinator, no flag (also with "FHA")', async () => {
    for (const financing of ['fha', 'FHA']) {
      const r = await run({ price: 500000, earnest: 10000, financing })
      expect(r.flag).toBe(false)
      expect(r.mail).toHaveLength(1)
      expect(r.mail[0].to).toBe('jane.coordinator@minhome.test') // whoever edits is the coordinator
    }
  })

  it('exactly 5% is not "less than 5%"', async () => {
    const r = await run({ price: 600000, earnest: 30000, financing: 'conventional' })
    expect(r.flag).toBe(false)
    expect(r.mail).toHaveLength(0)
  })

  it('5% or more -> nothing', async () => {
    const r = await run({ price: 2400000, earnest: 200000, financing: 'cash' })
    expect(r.flag).toBe(false)
  })

  it('messy strings are read: $15,000 on 875,000 is 1.7% -> flag', async () => {
    const r = await run({ price: '875,000', earnest: '$15,000', financing: 'conventional' })
    expect(r.flag).toBe(true)
  })

  it('price 0 -> no flag and no crash', async () => {
    const r = await run({ price: 0, earnest: 5000, financing: 'cash' })
    expect(r.flag).toBe(false)
    expect(r.mail).toHaveLength(0)
  })

  it('unknown financing is treated as non-FHA -> flag', async () => {
    const r = await run({ price: 500000, earnest: 10000 })
    expect(r.flag).toBe(true)
  })

  it('missing price or missing earnest money -> nothing, quietly', async () => {
    expect((await run({ earnest: 10000, financing: 'conventional' })).flag).toBe(false)
    expect((await run({ price: 500000, financing: 'conventional' })).flag).toBe(false)
  })

  it('unreadable earnest money -> no flag, and a skip record explains why', async () => {
    const r = await run({ price: 500000, earnest: 'n/a', financing: 'conventional' })
    expect(r.flag).toBe(false)
    const skipped = await TaskExecution.find({ transactionId: r.d._id, skipReason: { $exists: true } })
    expect(skipped.length).toBeGreaterThan(0)
    expect(skipped[0].skipReason).toMatch(/earnestMoneyAmount/)
  })

  it('flips with financing: editing FHA -> conventional on a low-earnest deal flags it', async () => {
    const d = await deal('redline', { purchasePrice: 500000, earnestMoneyAmount: 10000, financingType: 'fha' })
    await patch(d, [{ key: 'financingType', value: 'conventional' }])
    expect((await flags(d)).lowEarnestMoney).toBe(true)
  })
})

describe('Harbor & Main closing soon + pending inspection', () => {
  async function closing(closingDate: unknown, inspectionStatus = 'scheduled') {
    const fields: Record<string, unknown> = { inspectionStatus }
    if (closingDate !== undefined) fields.closingDate = closingDate
    const d = await deal('harborMain', fields)
    await patch(d, [{ key: 'inspectionStatus', value: 'pending' }])
    const closingMail = (await emails(d)).filter(e => /Closing soon/.test(e.subject))
    return { flag: Boolean((await flags(d)).closingSoonInspectionPending), mail: closingMail, d }
  }

  it.each([
    [0, true], [3, true], [6, true], [7, false], [30, false], [-1, true], [-20, true],
  ])('closing in %i days with pending inspection -> fires: %p', async (days, fires) => {
    const r = await closing(utcDay(days))
    expect(r.flag).toBe(fires)
    expect(r.mail).toHaveLength(fires ? 1 : 0)
    if (fires) expect(r.mail[0].to).toBe(CUSTOMER_EMAILS.harborMain)
  })

  it('reads an ISO-string closing date', async () => {
    const r = await closing(utcDay(3).toISOString().slice(0, 10))
    expect(r.flag).toBe(true)
  })

  it('also fires when the closing date is what changes', async () => {
    const d = await deal('harborMain', { inspectionStatus: 'pending' })
    await patch(d, [{ key: 'closingDate', value: utcDay(2).toISOString() }])
    expect((await flags(d)).closingSoonInspectionPending).toBe(true)
  })

  it('does not fire once the inspection is complete', async () => {
    const d = await deal('harborMain', { closingDate: utcDay(2) })
    await patch(d, [{ key: 'inspectionStatus', value: 'complete' }])
    expect(await flags(d)).toEqual({})
  })

  it('a scheduled (not yet done) inspection counts as unresolved', async () => {
    const d = await deal('harborMain', { closingDate: utcDay(2) })
    await patch(d, [{ key: 'inspectionStatus', value: 'scheduled' }])
    expect((await flags(d)).closingSoonInspectionPending).toBe(true)
  })

  it('missing closing date -> nothing; unreadable closing date -> no flag plus skip record', async () => {
    expect((await closing(undefined)).flag).toBe(false)
    const r = await closing('sometime in May')
    expect(r.flag).toBe(false)
    expect(await TaskExecution.countDocuments({ transactionId: r.d._id, skipReason: /closingDate/ })).toBe(1)
  })
})

describe('Harbor & Main cash -> Harbor Title -> email the agent', () => {
  it('fills the title company when none is chosen, audits it as the rule, and emails the agent', async () => {
    const d = await deal('harborMain', { financingType: 'conventional', agentEmail: 'agent@x.test', propertyAddress: '9 Elm' })
    await patch(d, [{ key: 'financingType', value: ' CASH ' }])

    expect((await fieldsOf(d)).titleCompany).toBe('Harbor Title')
    const sent = await emails(d)
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe('agent@x.test')
    expect(sent[0].subject).toBe('Title company for 9 Elm: Harbor Title')

    const actors = (await AuditLogEntry.find({ transactionId: d._id }).sort({ _id: 1 })).map(a => a.actor)
    expect(actors).toEqual(['jane.coordinator@minhome.test', 'rule:Cash deals use Harbor Title'])
  })

  it('a title company someone already picked is never overwritten by the cash default', async () => {
    const d = await deal('harborMain', { financingType: 'conventional', titleCompany: 'Old Title', agentEmail: 'agent@x.test' })
    await patch(d, [{ key: 'financingType', value: 'cash' }])
    expect((await fieldsOf(d)).titleCompany).toBe('Old Title')
    expect(await emails(d)).toHaveLength(0)
  })

  it('no title company yet: sets it and emails', async () => {
    const d = await deal('harborMain', { agentEmail: 'agent@x.test' })
    await patch(d, [{ key: 'financingType', value: 'cash' }])
    expect((await fieldsOf(d)).titleCompany).toBe('Harbor Title')
    expect(await emails(d)).toHaveLength(1)
  })

  it('already Harbor Title: nothing changes, no email', async () => {
    const d = await deal('harborMain', { titleCompany: 'Harbor Title', agentEmail: 'agent@x.test' })
    await patch(d, [{ key: 'financingType', value: 'cash' }])
    expect(await emails(d)).toHaveLength(0)
    expect(await AuditLogEntry.countDocuments({ transactionId: d._id })).toBe(1)
  })

  it('non-cash financing leaves the title company alone', async () => {
    const d = await deal('harborMain', { titleCompany: 'Other Title', agentEmail: 'agent@x.test' })
    await patch(d, [{ key: 'financingType', value: 'va' }])
    expect((await fieldsOf(d)).titleCompany).toBe('Other Title')
    expect(await emails(d)).toHaveLength(0)
  })

  it('cash deal without an agent email: title is set, no email, no error', async () => {
    const d = await deal('harborMain', {})
    await patch(d, [{ key: 'financingType', value: 'cash' }])
    expect((await fieldsOf(d)).titleCompany).toBe('Harbor Title')
    expect(await emails(d)).toHaveLength(0)
  })

  it('a manual title change emails the agent; same value or clearing does not', async () => {
    const d = await deal('harborMain', { agentEmail: 'agent@x.test', titleCompany: 'A Title' })
    await patch(d, [{ key: 'titleCompany', value: 'B Title' }])
    const sent = await emails(d)
    expect(sent).toHaveLength(1)
    // the agent hears what it was, not just what it is now
    expect(sent[0].subject).toMatch(/A Title -> B Title/)
    expect(sent[0].body).toMatch(/not A Title/)

    await patch(d, [{ key: 'titleCompany', value: 'B Title' }])
    expect(await emails(d)).toHaveLength(1)

    await patch(d, [{ key: 'titleCompany', value: null }])
    expect(await emails(d)).toHaveLength(1)
  })
})

describe('customers only get their own rules', () => {
  it("Redline and Harbor & Main deals do not trigger Pacific Crest's FHA/VA email", async () => {
    for (const who of ['redline', 'harborMain'] as const) {
      const d = await deal(who, { financingType: 'fha' })
      await patch(d, [{ key: 'inspectionStatus', value: 'failed' }])
      expect((await emails(d)).filter(e => e.to === CUSTOMER_EMAILS.pacificCrest)).toHaveLength(0)
    }
  })

  it("a Pacific Crest cash deal does not get Harbor & Main's title company", async () => {
    const d = await deal('pacificCrest', {})
    await patch(d, [{ key: 'financingType', value: 'cash' }])
    expect((await fieldsOf(d)).titleCompany).toBeUndefined()
  })
})
