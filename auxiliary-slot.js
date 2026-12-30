/**
 * Model preference row for the detached-check task.
 *
 * DSH 0.4 adds the auxiliary-model service and its preference-row plugin; DSH
 * 0.3 has neither. The row is inserted by this bundle, so it must resolve from
 * this package rather than name a DSH package the bundle does not declare.
 * Forward the shipped plugin where it exists, and stay a harmless no-op on a
 * host without auxiliary models.
 *
 * @module dsh-automated-instructions/auxiliary-slot
 */
import { loadDshModule } from './lib/host/dsh.js'

const slot = await loadDshModule('@deepseek-ai/dsh-auxiliary-model/slot')

export const name = slot?.name ?? 'auxiliary-model-slot'
export const inject = slot?.inject ?? []
export const Config = slot?.Config
export const apply = slot?.apply ?? (() => {})
