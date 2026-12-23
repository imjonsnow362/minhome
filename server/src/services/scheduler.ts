import { taskService } from './taskService'

const HOUR_MS = 60 * 60 * 1000

async function tick() {
  try {
    const n = await taskService.sweep()
    console.log(`Rule sweep evaluated ${n} (rule, transaction) pairs`)
  } catch (err) {
    console.error('Rule sweep failed:', err)
  }
}


export function startScheduler(intervalMs = HOUR_MS): () => void {
  void tick()
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
