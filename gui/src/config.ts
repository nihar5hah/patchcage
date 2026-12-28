import { dirname, isAbsolute, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface Config {
  engineCommand?: string
  engineArgs?: string[]
  pythonCommand?: string
  workspaceRoot?: string
  bridgePath?: string
  artexDir?: string
  composeCommand?: string
  dockerConfig?: string
  outputCapBytes?: number
  graceMs?: number
  timeoutMs?: number
  runTimeoutMs?: number
  exportTimeoutMs?: number
  lifecycleTimeoutMs?: number
}

/** Explicit config wins over environment; defaults are installation-relative. */
export function resolveConfig(config: Config = {}) {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const siblingRoot = resolve(pluginRoot, '..')
  const workspaceRoot = resolve(config.workspaceRoot ?? process.env.PATCHCAGE_ROOT
    ?? (existsSync(resolve(siblingRoot, 'scripts/artex_bridge.py')) ? siblingRoot : pluginRoot))
  const venvPython = resolve(workspaceRoot, '.venv/bin/python')
  const dockerConfig = config.dockerConfig ?? process.env.PATCHCAGE_DOCKER_CONFIG ?? process.env.DOCKER_CONFIG
  const result = {
    engineCommand: config.engineCommand ?? process.env.PATCHCAGE_ENGINE ?? 'patchcage-engine',
    engineArgs: config.engineArgs ?? [],
    pythonCommand: config.pythonCommand ?? process.env.PATCHCAGE_PYTHON ?? (existsSync(venvPython) ? venvPython : 'python3'),
    workspaceRoot,
    bridgePath: resolve(workspaceRoot, config.bridgePath ?? process.env.PATCHCAGE_ARTEX_BRIDGE
      ?? process.env.ARTEX_BRIDGE ?? 'scripts/artex_bridge.py'),
    artexDir: resolve(workspaceRoot, config.artexDir ?? process.env.ARTEX_DIR ?? '../artex-global'),
    composeCommand: config.composeCommand ?? process.env.ARTEX_COMPOSE_COMMAND,
    dockerConfig: dockerConfig === undefined ? undefined : resolve(workspaceRoot, dockerConfig),
    outputCapBytes: config.outputCapBytes ?? 1024 * 1024,
    graceMs: config.graceMs ?? 5000,
    timeoutMs: config.timeoutMs ?? 60_000,
    runTimeoutMs: config.runTimeoutMs ?? 45 * 60_000,
    exportTimeoutMs: config.exportTimeoutMs ?? 5 * 60_000,
    lifecycleTimeoutMs: config.lifecycleTimeoutMs ?? 4 * 60_000,
  }
  for (const [key, value] of Object.entries(result)) {
    if ((key.endsWith('Ms') || key === 'outputCapBytes')
      && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)) {
      throw new TypeError(`${key} must be a positive integer no greater than 2147483647`)
    }
  }
  for (const key of ['engineCommand', 'pythonCommand'] as const) {
    const command = result[key]
    if (typeof command !== 'string' || !command.trim()) throw new TypeError(`${key} must name an executable`)
    if (!isAbsolute(command) && /[/\\]/.test(command)) result[key] = resolve(workspaceRoot, command)
  }
  if (!Array.isArray(result.engineArgs) || result.engineArgs.some(arg => typeof arg !== 'string')) {
    throw new TypeError('engineArgs must contain strings')
  }
  return result
}
export type ResolvedConfig = ReturnType<typeof resolveConfig>
