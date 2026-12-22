// Static loop check for setField rules. Runtime guards (depth limit, per-chain
// visited set) already make loops harmless; this rejects them at save time so the
// admin hears about it instead of finding failed executions later.

export type RuleNode = {
  name: string
  watchedKeys: string[]
  actions: { type: string; config?: any }[]
}

const writes = (r: RuleNode): string[] =>
  r.actions.filter(a => a.type === 'setField' && typeof a.config?.key === 'string').map(a => a.config.key)

const triggers = (from: RuleNode, to: RuleNode) => writes(from).some(k => to.watchedKeys.includes(k))

/** Names along a loop that passes through `candidate` (candidate first and last), or null. */
export function findLoopThrough(candidate: RuleNode, others: RuleNode[]): string[] | null {
  const visited = new Set<RuleNode>()
  const walk = (node: RuleNode, path: string[]): string[] | null => {
    for (const next of [candidate, ...others]) {
      if (!triggers(node, next)) continue
      if (next === candidate) return [...path, candidate.name]
      if (visited.has(next)) continue
      visited.add(next)
      const found = walk(next, [...path, next.name])
      if (found) return found
    }
    return null
  }
  return walk(candidate, [candidate.name])
}
