// Task definitions (rules) for the seeded customers. Kept apart from seed.ts so
// tests can build exactly what `npm run seed` builds without wiping a database.

type Id = unknown // a Mongo ObjectId (or anything mongoose casts to one)

export type SeedCustomerIds = { redline: Id; pacificCrest: Id; harborMain: Id }

// PLACEHOLDER recipients. The requests say "email us" / "email the coordinator"
// without addresses; ops needs to supply the real ones (edit here, or PATCH the
// rule's sendEmail `to` via the API).
export const RECIPIENTS = {
  pacificCrest: 'ops@pacificcrest.test',
  redlineCoordinator: 'coordinator@redline.test',
  harborMain: 'ops@harborandmain.test',
} as const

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
            to: RECIPIENTS.redlineCoordinator,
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
      // Watches inspectionStatus only: the event is the inspection failing. Cash,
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
            to: RECIPIENTS.pacificCrest,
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
      // Closing within 0..6 calendar days (UTC) and inspection still pending.
      // Past closing dates and exactly 7 days out do not fire.
      customerId: harborMain,
      name: 'Closing soon, inspection pending',
      description: 'Flag and email when closing is under 7 days away and the inspection is still pending.',
      watchedKeys: ['closingDate', 'inspectionStatus'],
      predicates: [
        { key: 'inspectionStatus', op: 'eq', value: 'pending' },
        { key: 'closingDate', op: 'daysUntilGte', value: 0 },
        { key: 'closingDate', op: 'daysUntilLt', value: 7 },
      ],
      actions: [
        { type: 'setFlag', config: { flagName: 'closingSoonInspectionPending', value: true } },
        {
          type: 'sendEmail',
          config: {
            to: RECIPIENTS.harborMain,
            subject: 'Closing soon, inspection pending: {{propertyAddress}}',
            body: 'Closing is {{closingDate}} and the inspection is still pending.',
          },
        },
      ],
      enabled: true,
    },
    {
      customerId: harborMain,
      name: 'Cash deals use Harbor Title',
      description: 'When financing is set to cash, set the title company to Harbor Title.',
      watchedKeys: ['financingType'],
      predicates: [{ key: 'financingType', op: 'eq', value: 'cash' }],
      actions: [{ type: 'setField', config: { key: 'titleCompany', value: 'Harbor Title' } }],
      enabled: true,
    },
    {
      customerId: harborMain,
      name: 'Title company changed: email agent',
      description: 'Whenever the title company is set or changes, tell the agent where earnest money is going.',
      watchedKeys: ['titleCompany'],
      predicates: [
        { key: 'titleCompany', op: 'exists' },
        { key: 'agentEmail', op: 'exists' },
      ],
      actions: [
        {
          type: 'sendEmail',
          config: {
            to: '{{agentEmail}}',
            subject: 'Title company for {{propertyAddress}}: {{titleCompany}}',
            body: 'The title company is now {{titleCompany}}. Earnest money goes there.',
          },
        },
      ],
      enabled: true,
    },
  ]
}
