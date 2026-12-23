// Task definitions (rules) for the seeded customers. Kept apart from seed.ts so
// tests can build exactly what `npm run seed` builds without wiping a database.

type Id = unknown // a Mongo ObjectId (or anything mongoose casts to one)

export const CUSTOMER_EMAILS = {
  redline: 'ops@redline.test',
  pacificCrest: 'ops@pacificcrest.test',
  harborMain: 'ops@harborandmain.test',
} as const

export type SeedCustomerIds = { redline: Id; pacificCrest: Id; harborMain: Id }

// "Earnest money is less than 5% of the purchase price"
const LESS_THAN_5_PERCENT_OF_PRICE = {
  key: 'earnestMoneyAmount',
  op: 'lt',
  value: { field: 'purchasePrice', factor: 0.05 },
}

export function buildTaskDefinitions({ redline, pacificCrest, harborMain }: SeedCustomerIds) {
  return [
    {
      customerId: redline,
      name: 'High-value flag',
      description: 'Flag transactions over $1M for review.',
      watchedKeys: ['purchasePrice'],
      predicates: [{ key: 'purchasePrice', op: 'gte', value: 1000000 }],
      actions: [{ type: 'setFlag', config: { flagName: 'highValue', value: true } }],
      enabled: true,
    },
    {
      customerId: redline,
      name: 'High-value email',
      description: 'Notify the agent on a high-value transaction.',
      watchedKeys: ['purchasePrice', 'agentEmail'],
      predicates: [
        { key: 'purchasePrice', op: 'gte', value: 1000000 },
        { key: 'agentEmail', op: 'exists' },
      ],
      actions: [
        {
          type: 'sendEmail',
          config: {
            to: '{{agentEmail}}',
            subject: 'High-value transaction: {{propertyAddress}}',
            body: 'Heads up — purchase price is now {{purchasePrice}}. Please confirm financing details.',
          },
        },
      ],
      enabled: true,
    },
    {
      customerId: redline,
      name: 'Cash deal flag',
      description: 'Flag cash deals.',
      watchedKeys: ['financingType'],
      predicates: [{ key: 'financingType', op: 'eq', value: 'cash' }],
      actions: [{ type: 'setFlag', config: { flagName: 'cashDeal', value: true } }],
      enabled: true,
    },
    {
      // Redline request: flag when earnest money < 5% of price — unless FHA, where
      // we email the coordinator instead. The two rules are mutually exclusive on
      // financingType. A deal with no financing type counts as non-FHA.
      customerId: redline,
      name: 'Low earnest money flag',
      description: 'Flag non-FHA deals where earnest money is under 5% of the purchase price.',
      watchedKeys: ['earnestMoneyAmount', 'purchasePrice', 'financingType'],
      predicates: [
        { key: 'financingType', op: 'ne', value: 'fha' },
        LESS_THAN_5_PERCENT_OF_PRICE,
      ],
      actions: [{ type: 'setFlag', config: { flagName: 'lowEarnestMoney', value: true } }],
      enabled: true,
    },
    {
      customerId: redline,
      name: 'Low earnest money email (FHA)',
      description: 'FHA deals with earnest money under 5% of price: email the coordinator instead of flagging.',
      watchedKeys: ['earnestMoneyAmount', 'purchasePrice', 'financingType'],
      predicates: [
        { key: 'financingType', op: 'eq', value: 'fha' },
        LESS_THAN_5_PERCENT_OF_PRICE,
      ],
      actions: [
        {
          type: 'sendEmail',
          config: {
            to: '{{editor}}',
            subject: 'Low earnest money (FHA): {{propertyAddress}}',
            body: 'Earnest money is {{earnestMoneyAmount}} on a purchase price of {{purchasePrice}} (under 5%). FHA deal, so not flagged.',
          },
        },
      ],
      enabled: true,
    },

    // ---------------------------------------------------------- Pacific Crest
    {
      // Pacific Crest asked to stop flagging deals under $750k (was $500k).
      // `gte`, so a deal at exactly $750k is still flagged.
      customerId: pacificCrest,
      name: 'High-value flag',
      description: 'Flag transactions at or over $750k for review.',
      watchedKeys: ['purchasePrice'],
      predicates: [{ key: 'purchasePrice', op: 'gte', value: 750000 }],
      actions: [{ type: 'setFlag', config: { flagName: 'highValue', value: true } }],
      enabled: true,
    },
    {
      customerId: pacificCrest,
      name: 'Inspection reminder',
      description: 'Add a note when inspection is incomplete and closing is set.',
      watchedKeys: ['inspectionStatus', 'closingDate'],
      predicates: [
        { key: 'inspectionStatus', op: 'ne', value: 'complete' },
        { key: 'closingDate', op: 'exists' },
      ],
      actions: [
        {
          type: 'createNote',
          config: { body: 'Inspection still pending; closing date {{closingDate}}.' },
        },
      ],
      enabled: true,
    },
    {
      customerId: pacificCrest,
      name: 'FHA appraisal reminder',
      description: 'When financing is set to FHA, remind the coordinator to check FHA appraisal timelines.',
      watchedKeys: ['financingType'],
      predicates: [{ key: 'financingType', op: 'eq', value: 'fha' }],
      actions: [
        {
          type: 'createNote',
          config: { body: 'Financing is FHA: check FHA appraisal timelines.' },
        },
      ],
      enabled: true,
    },
    {
      // Fires once when the condition becomes true: the inspection fails on an
      // FHA/VA deal, or an already-failed deal is switched to FHA/VA. Cash,
      // conventional and unknown financing do not email.
      customerId: pacificCrest,
      name: 'Failed inspection email (FHA/VA)',
      description: 'Email when an inspection fails on an FHA or VA deal.',
      watchedKeys: ['inspectionStatus'],
      predicates: [
        { key: 'inspectionStatus', op: 'eq', value: 'failed' },
        { key: 'financingType', op: 'in', value: ['fha', 'va'] },
      ],
      actions: [
        {
          type: 'sendEmail',
          config: {
            to: '{{customerEmail}}',
            subject: 'Inspection failed ({{financingType}}): {{propertyAddress}}',
            body: 'The inspection failed on a {{financingType}} deal at {{propertyAddress}}.',
          },
        },
      ],
      enabled: true,
    },

    // ----------------------------------------------------------- Harbor & Main
    {
      customerId: harborMain,
      name: 'Title company missing',
      description: 'Create a note when title company is missing close to closing.',
      watchedKeys: ['titleCompany', 'closingDate'],
      predicates: [
        { key: 'closingDate', op: 'exists' },
        { key: 'titleCompany', op: 'notExists' },
      ],
      actions: [{ type: 'createNote', config: { body: 'Title company not yet selected.' } }],
      enabled: true,
    },
    {
      // Was watching/testing `inspectonStatus` (typo), which can never change, so
      // this rule never fired.
      customerId: harborMain,
      name: 'Failed inspection note',
      description: 'Add a note when an inspection fails.',
      watchedKeys: ['inspectionStatus'],
      predicates: [{ key: 'inspectionStatus', op: 'eq', value: 'failed' }],
      actions: [{ type: 'createNote', config: { body: 'Inspection failed; schedule a re-inspection.' } }],
      enabled: true,
    },
    {
      // Closing under 7 calendar days (UTC) away, or already past, with the
      // inspection not complete (scheduled, pending, failed, unset). Re-judged
      // daily by the sweep, so it fires as the date arrives without any edit.
      // Closed/cancelled deals are skipped by the engine. Flag clears on its own.
      customerId: harborMain,
      name: 'Closing soon, inspection pending',
      description: 'Flag and email when closing is under 7 days away (or past) and the inspection is not complete.',
      watchedKeys: ['closingDate', 'inspectionStatus'],
      predicates: [
        { key: 'inspectionStatus', op: 'ne', value: 'complete' },
        { key: 'closingDate', op: 'daysUntilLt', value: 7 },
      ],
      actions: [
        { type: 'setFlag', config: { flagName: 'closingSoonInspectionPending', value: true } },
        {
          type: 'sendEmail',
          config: {
            to: '{{customerEmail}}',
            subject: 'Closing soon, inspection pending: {{propertyAddress}}',
            body: 'Closing is {{closingDate}} and the inspection is still pending.',
          },
        },
      ],
      enabled: true,
    },
    {
      customerId: harborMain,
      // A default, not an override: if someone already picked a title company
      // their choice stands.
      name: 'Cash deals use Harbor Title',
      description: 'When financing is set to cash and no title company is chosen, set it to Harbor Title.',
      watchedKeys: ['financingType'],
      predicates: [
        { key: 'financingType', op: 'eq', value: 'cash' },
        { key: 'titleCompany', op: 'notExists' },
      ],
      actions: [{ type: 'setField', config: { key: 'titleCompany', value: 'Harbor Title' } }],
      enabled: true,
    },
    {
      // First selection: tell the agent where earnest money goes.
      customerId: harborMain,
      name: 'Title company selected: email agent',
      description: 'When a title company is first set, tell the agent where earnest money is going.',
      watchedKeys: ['titleCompany'],
      trigger: 'onEdit',
      predicates: [
        { key: 'titleCompany', op: 'exists' },
        { key: 'previous.titleCompany', op: 'notExists' },
        { key: 'agentEmail', op: 'exists' },
      ],
      actions: [
        {
          type: 'sendEmail',
          config: {
            to: '{{agentEmail}}',
            subject: 'Title company for {{propertyAddress}}: {{titleCompany}}',
            body: 'The title company is {{titleCompany}}. Earnest money goes there.',
          },
        },
      ],
      enabled: true,
    },
    {
      // Change after one was already picked: the agent may already have given
      // instructions or wired money to the old company, so say what it was.
      customerId: harborMain,
      name: 'Title company changed: email agent',
      description: 'When the title company changes from one already chosen, tell the agent the old and the new one.',
      watchedKeys: ['titleCompany'],
      trigger: 'onEdit',
      predicates: [
        { key: 'titleCompany', op: 'exists' },
        { key: 'previous.titleCompany', op: 'exists' },
        { key: 'agentEmail', op: 'exists' },
      ],
      actions: [
        {
          type: 'sendEmail',
          config: {
            to: '{{agentEmail}}',
            subject: 'Title company CHANGED for {{propertyAddress}}: {{prev_titleCompany}} -> {{titleCompany}}',
            body: 'The title company changed from {{prev_titleCompany}} to {{titleCompany}}. Earnest money now goes to {{titleCompany}}, not {{prev_titleCompany}}. If you already sent funds or instructions to {{prev_titleCompany}}, contact us right away.',
          },
        },
      ],
      enabled: true,
    },
  ]
}
