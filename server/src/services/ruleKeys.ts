// Which field edits wake a rule.
//  - onEdit rules are event-style: only their explicit watchedKeys.
//  - onTrue rules track a condition, so they also wake on every field their
//    predicates read (otherwise the condition could change unseen and flags would go stale).

type KeyedRule = {
  watchedKeys?: string[]
  trigger?: string
  predicates?: { key: string; op?: string; value?: unknown }[]
}

const PREVIOUS = 'previous.'

export function wakeKeys(rule: KeyedRule): Set<string> {
  const keys = new Set(rule.watchedKeys ?? [])
  if (rule.trigger === 'onEdit') return keys
  for (const p of rule.predicates ?? []) {
    if (!p || typeof p.key !== 'string') continue // malformed rows are the engine's problem at judge time, not here
    keys.add(p.key.startsWith(PREVIOUS) ? p.key.slice(PREVIOUS.length) : p.key)
    const v = p.value as { field?: unknown } | undefined
    if (v && typeof v === 'object' && typeof v.field === 'string') keys.add(v.field)
  }
  return keys
}

export const isTimeBased = (rule: KeyedRule) =>
  (rule.predicates ?? []).some(p => !!p && typeof p.op === 'string' && p.op.startsWith('daysUntil'))
