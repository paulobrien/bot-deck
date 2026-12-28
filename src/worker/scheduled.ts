import type { DeckEnv } from './env.js'
import { readSettings } from './commands/settings.js'
import { modules } from './registry.js'

/** Runs what modules do on a schedule. One that fails does not stop the others. */
export async function runScheduled(env: DeckEnv): Promise<void> {
  const context = {
    db: env.DB,
    files: env.FILES ?? null,
    now: new Date().toISOString(),
    byOwner: false,
  }
  const off = new Set<string>((await readSettings(env.DB)).modulesOff)
  const enabled = modules.filter(({ name, scheduled }) => scheduled && !off.has(name))
  const settled = await Promise.allSettled(
    enabled.map(({ scheduled }) => Promise.resolve().then(() => scheduled!(context))),
  )
  settled.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(`${enabled[index]!.name} failed on schedule`, result.reason)
    }
  })
}
