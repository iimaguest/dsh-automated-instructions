/**
 * The dock's read model: one session-projection unit whose state is the log
 * fold from ./core.js. Its view is what this session decided and delivered;
 * the dock combines it with the profile defaults it subscribes to separately
 * (./view.js), so a defaults edit shows up at once even in an idle session.
 * The registry drives `apply` over every committed event; the Client never
 * folds and never asks the host for a dump.
 *
 * @module dsh-automated-instructions/lib/projection
 */
import { createSessionState, foldSessionState } from './core.js'

/** The key the dock reads through `useProjection`. */
export const PROJECTION_KEY = 'automatedInstructions'

/** Bump when the fold's fields or semantics change. */
export const STATE_VERSION = 2

/**
 * Build the unit. `z` is the schema library the registry validates with; it
 * ships with DSH and is loaded by the host.
 *
 * @param z - zod.
 */
export function createProjectionDefinition(z) {
  const cacheByDecisions = new WeakMap()

  /**
   * The view is memoized per session state: the registry publishes only
   * when the view's reference changes, so an event that moved nothing the
   * dock shows (a staged command, someone else's event) costs the client
   * nothing, and concurrent sessions never evict each other's cached views.
   */
  function view(state) {
    const byDelivered = state?.decisions ? cacheByDecisions.get(state.decisions) : undefined
    const cached = state?.delivered ? byDelivered?.get(state.delivered) : undefined
    if (cached && cached.deliveries === state.deliveries && cached.wakes === state.wakes) {
      return cached.view
    }
    const next = {
      decisions: state.decisions,
      delivered: state.delivered,
      deliveries: state.deliveries,
      wakes: state.wakes,
    }
    if (state?.decisions && typeof state.decisions === 'object'
      && state?.delivered && typeof state.delivered === 'object') {
      let deliveredMap = byDelivered
      if (!deliveredMap) {
        deliveredMap = new WeakMap()
        cacheByDecisions.set(state.decisions, deliveredMap)
      }
      deliveredMap.set(state.delivered, {
        deliveries: state.deliveries,
        wakes: state.wakes,
        view: next,
      })
    }
    return next
  }

  const decisionsSchema = () => z.object({
    order: z.array(z.string()),
    byId: z.record(z.string(), z.object({
      id: z.string(),
      added: z.boolean(),
      rule: z.unknown().nullable(),
      enabled: z.boolean(),
      removed: z.boolean(),
    })),
  })

  return {
    key: PROJECTION_KEY,
    stateVersion: STATE_VERSION,
    stateSchema: z.object({
      decisions: decisionsSchema(),
      pending: z.record(z.string(), z.object({
        verb: z.string(), target: z.string(), rest: z.string(), line: z.string(),
      })),
      settingsCalls: z.record(z.string(), z.boolean()),
      delivered: z.record(z.string(), z.number()),
      deliveries: z.record(z.string(), z.number().int().nonnegative()),
      wakes: z.number().int().nonnegative(),
    }),
    init: () => createSessionState(),
    apply: foldSessionState,
    wire: {
      viewSchema: z.object({
        decisions: decisionsSchema(),
        delivered: z.record(z.string(), z.number()),
        deliveries: z.record(z.string(), z.number().int().nonnegative()),
        wakes: z.number().int().nonnegative(),
      }),
      view,
      // The decisions are too heavy for every session-list row; the dock
      // receives them through the session's own baseline and frames.
      summary: false,
    },
  }
}
