/**
 * The plugin's Config: the schema the settings page renders, and the one
 * validation every write and every start goes through.
 *
 * @module dsh-automated-instructions/lib/host/config
 */
import { CONFIG_LIMITS, defaultRules, normalizeConfig } from '../core.js'

/**
 * Resolve one Config field. The settings service turns volatile fields into
 * live value holders; ordinary fields stay plain values.
 * @param {unknown} value - field as the loader supplied it.
 * @param {unknown} fallback - value when the field is unset.
 */
export function liveValue(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    const current = value.get()
    return current === undefined ? fallback : current
  }
  return value === undefined ? fallback : value
}

/**
 * The normalized settings one loader config stands for.
 * @param {object} config - the loader-supplied config (plain or live fields).
 * @returns {{rules: object[], maxAutoTurns: number, logFirings: boolean, agentTool: boolean}}
 * @throws when the host could not run the config.
 */
export function readSettings(config) {
  const raw = config ?? {}
  return normalizeConfig({
    maxAutoTurns: liveValue(raw.maxAutoTurns, 3),
    logFirings: liveValue(raw.logFirings, false),
    agentTool: liveValue(raw.agentTool, true),
    rules: liveValue(raw.rules, undefined),
  })
}

/**
 * Build the Config schema, or undefined when schemastery is unavailable (the
 * rule normalizer then remains the only gate and no settings form appears).
 * @param {Function|undefined} Schema - schemastery.
 */
export function createConfig(Schema) {
  if (!Schema?.object) return undefined
  const hardness = () => Schema.union(['soft', 'hard']).required()
  const ruleAction = Schema.union([
    'guide', 'steer', 'stand', 'compact', 'observe', 'deny', 'ask', 'block',
    Schema.object({ start: hardness(), text: hardness(), injection: Schema.const('hard').required() }),
    Schema.object({ start: Schema.const('soft').required(), text: hardness(), injection: Schema.const('soft').required() }),
    // The form the rule normalizer itself produces for non-message actions.
    Schema.object({ kind: Schema.union(['compact', 'observe', 'deny', 'ask', 'block']).required() }),
  ])
  const Config = Schema.object({
    maxAutoTurns: Schema.natural()
      .max(CONFIG_LIMITS.maxAutoTurns)
      .default(3)
      .volatile()
      .description(`Idle agent wake limit per session (0–${CONFIG_LIMITS.maxAutoTurns}; 0 means unlimited automatic turns, costly).`),
    logFirings: Schema.boolean()
      .default(false)
      .volatile()
      .description('Log every firing at info level.'),
    agentTool: Schema.boolean()
      .default(true)
      .volatile()
      .description('Expose the automated_settings tool to the agent. Only the operator changes this; the tool cannot.'),
    rules: Schema.array(Schema.object({
      id: Schema.string().required().description('Stable rule id.'),
      name: Schema.string().description('Display name; defaults to the id.'),
      enabled: Schema.boolean().default(true).description('Whether this session copy starts enabled.'),
      trial: Schema.boolean().description('Record when the rule would have acted, without acting.'),
      action: ruleAction.default('guide')
        .description('Use guide, steer, stand, compact, observe, deny, ask, block, or explicit start/text/injection switches. deny/ask require tool-pre; block requires tool-post.'),
      trigger: Schema.any().required().description('Trigger object; see docs/DETAIL.md section 3.'),
      prepare: Schema.any().required().description('Preparer object; see docs/DETAIL.md section 4.'),
      coalesce: Schema.object({
        everySteps: Schema.natural().min(CONFIG_LIMITS.minEverySteps).max(CONFIG_LIMITS.maxEverySteps).default(1)
          .description(`Deliver at most once per this many admitted steps (${CONFIG_LIMITS.minEverySteps}–${CONFIG_LIMITS.maxEverySteps}).`),
      }),
      wrapper: Schema.string().description('Custom system-reminder wrapper; empty sends the body bare.'),
    }))
      .default(defaultRules())
      .volatile()
      .description(`Per-session default rules (up to ${CONFIG_LIMITS.maxRules}). Clear every rule to run nothing; revert to inherit the shipped list.`),
  })
  // The loader and every settings write validate through this hook (Cordis
  // `resolveConfig`), and the settings service applies a write only after it
  // passes. Running the rule normalizer here refuses a value the host could
  // not run — a blank tool name, a duplicate id — before it is saved, instead
  // of failing the plugin at its next start.
  const standard = Config['~standard']
  Object.defineProperty(Config, '~standard', {
    configurable: true,
    value: {
      ...standard,
      validate(value) {
        const result = standard.validate(value)
        if (result.issues) return result
        try {
          readSettings(result.value)
        } catch (error) {
          return { issues: [{ message: String(error?.message ?? error) }] }
        }
        return result
      },
    },
  })
  return Config
}
