/**
 * Optional DSH modules, resolved from the running installation.
 *
 * The plugin declares no package dependencies. Every DSH package it uses is
 * loaded here, opportunistically, so a checkout linked into a profile still
 * loads, and a missing package disables only the part that needs it.
 *
 * @module dsh-automated-instructions/lib/host/dsh
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'

/**
 * Import a DSH package. A `link:` install resolves imports from the checkout,
 * not the profile, so a failed plain import retries from the launcher's own
 * module graph, which always has the DSH packages.
 * @param {string} specifier - package or package subpath.
 * @returns {Promise<object|undefined>} the module, or undefined when unavailable.
 */
export async function loadDshModule(specifier) {
  try {
    return await import(specifier)
  } catch {
    const roots = []
    for (const candidate of [process.env.DSH_INSTALL_DIR && `${process.env.DSH_INSTALL_DIR}/package.json`, process.argv[1], process.execPath]) {
      if (typeof candidate !== 'string' || candidate === '') continue
      try {
        roots.push(realpathSync(candidate))
      } catch {
        roots.push(candidate)
      }
    }
    for (const root of roots) {
      try {
        // Wait for the launcher's in-progress module resolution. Synchronous
        // require() can race DSH's parallel ESM imports during a cold boot.
        return await import(pathToFileURL(createRequire(root).resolve(specifier)).href)
      } catch {
        // try the next root
      }
    }
    return undefined
  }
}

const schemastery = await loadDshModule('@deepseek-ai/schemastery')
/** Schemastery, the Config schema library. Without it there is no settings form. */
export const Schema = schemastery?.default ?? schemastery

const llm = await loadDshModule('@deepseek-ai/dsh-llm') ?? {}
export const createUserMessage = typeof llm.createUserMessage === 'function' ? llm.createUserMessage : undefined
export const isAgentLoopRequest = typeof llm.isAgentLoopRequest === 'function' ? llm.isAgentLoopRequest : undefined
export const HarnessError = typeof llm.HarnessError === 'function' ? llm.HarnessError : undefined

const tools = await loadDshModule('@deepseek-ai/dsh-tools')
/** `defineTool` validates model arguments; without it the settings tool is not offered. */
export const defineTool = typeof tools?.defineTool === 'function' ? tools.defineTool : undefined

const zodModule = await loadDshModule('zod')
/** zod validates the dock's session projection; without it the dock gets no live read model. */
export const z = zodModule?.z ?? (typeof zodModule?.object === 'function' ? zodModule : undefined)

const notice = await loadDshModule('@deepseek-ai/dsh-spill-policy/notice')
/** The notice DSH appends to a shortened tool result, so a shortened placeholder reads the same. */
export const formatSpillNotice = typeof notice?.formatSpillNotice === 'function' ? notice.formatSpillNotice : undefined

const estimate = await loadDshModule('@deepseek-ai/dsh-token-meter/estimate')
/** DSH's token estimate for content blocks, the measure its spill policy uses. */
export const estimateContent = typeof estimate?.estimateContent === 'function' ? estimate.estimateContent : undefined

const auxiliary = await loadDshModule('@deepseek-ai/dsh-auxiliary-model')
/** Optional DSH v0.4+ auxiliary-model service class for binding per-task model slots. */
export const AuxiliaryModel = typeof auxiliary?.AuxiliaryModel?.bindSlot === 'function'
  ? auxiliary.AuxiliaryModel
  : typeof auxiliary?.default?.bindSlot === 'function' ? auxiliary.default : undefined
