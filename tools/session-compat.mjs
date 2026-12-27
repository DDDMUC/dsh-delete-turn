// Compatibility shim for DSH Session APIs in contract tests and developer tools.
// DSH 0.4-rc moved Session and appendPluginRecord to
// `@deepseek-ai/dsh-session-store` and exposes ArraySessionData from
// `@deepseek-ai/dsh-session-data`. Older DSH keeps Session.create in dsh-session.
import { loadDshModule } from './dsh-modules.mjs'

const legacy = await loadDshModule('@deepseek-ai/dsh-session')
let Session = legacy.Session
let appendPluginRecord = legacy.appendPluginRecord
let SESSION_FORMAT_VERSION = legacy.SESSION_FORMAT_VERSION
let SessionId = legacy.SessionId

try {
  const store = await loadDshModule('@deepseek-ai/dsh-session-store')
  const data = await loadDshModule('@deepseek-ai/dsh-session-data')
  if (typeof store.appendPluginRecord === 'function') appendPluginRecord = store.appendPluginRecord
  if (
    typeof store.Session?.fromData === 'function' &&
    typeof data.ArraySessionData === 'function' &&
    typeof legacy.Session?.create !== 'function'
  ) {
    const fromData = store.Session.fromData
    Session = {
      create(id, events = [], header = undefined, inherited = 0, projections = []) {
        const h = header ?? {
          version: SESSION_FORMAT_VERSION,
          id,
          createdAt: Date.now(),
          isSeeded: false,
          delegationDepth: 0,
        }
        // rc.1 ArraySessionData takes ownership of a mutable event array and may
        // append the seed marker. snapshotEvents() returns a frozen array, so
        // give the detached test session its own shallow copy (events remain
        // immutable and are never mutated).
        const log = { header: h, events: Array.isArray(events) ? events.slice() : [], inheritedEventCount: inherited ?? 0 }
        return fromData(new data.ArraySessionData(log), { mode: 'create', projections: projections ?? [] })
      },
    }
  }
} catch {
  // Older DSH does not have session-store; the legacy Session.create path stays.
}

export { Session, appendPluginRecord, SESSION_FORMAT_VERSION, SessionId }
