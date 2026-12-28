import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { registerPromptTemplates } from './prompts.js'
import { createBackend, type Config, type RunArgs, type ArtexArgs, type ArtexAction, type ToolValue } from './tools.js'

export const name = 'patchcage-workspace'
export const inject = ['commands', 'subprocess', 'llm', 'settings', 'credentials', 'systemPrompt', 'storageDomain']

export type PatchcageRpcDispatcher = (
  sessionId: string | undefined,
  request: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<{ ok: true; value: ToolValue } | { ok: false; error: { code: string; message: string; details: Record<string, never> } }>

// Shared between patchcage-workspace and patchcage-browser on ctx.root without changing plugin inject lists.
export const patchcageDispatchers = new WeakMap<object, PatchcageRpcDispatcher>()

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}
function string(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${key}`)
  return value
}
function needsAgent(request: Record<string, unknown>): boolean {
  if (request.action === 'select' || request.action === 'run' || request.action === 'forge-test'
    || request.action === 'recover' || request.action === 'monitor-stop') return true
  return request.action === 'artex'
    && (request.operation === 'task-create' || (request.operation === 'task-watch' && request.background === true))
}

/** Direct UI commands and silent owner-only RPC share the exact same backend dispatch. */
export function apply(ctx: Context, config: Config = {}): void {
  const backend = createBackend(ctx, config)
  // TUI prompt templates become palette commands; each admits its prompt directly.
  registerPromptTemplates(ctx)

  const dispatchRequest = async (
    agent: Agent | undefined,
    request: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolValue> => {
    switch (request.action) {
      case 'profiles': return backend.profiles(signal)
      case 'compat': return backend.compat({
        ...(request.profile !== undefined && request.profile !== '' ? { profile: string(request.profile, 'profile') } : {}),
        ...(request.model !== undefined && request.model !== '' ? { model: string(request.model, 'model') } : {}),
      }, signal)
      case 'forge-bank': return backend.forgeBank(signal)
      case 'forge-new': {
        const arch = string(request.arch, 'arch')
        if (arch !== 'hybrid' && arch !== 'identity' && arch !== 'light') throw new Error('arch must be hybrid, identity, or light')
        return backend.forgeNew({
          arch, name: string(request.name, 'name'), mark: string(request.mark, 'mark'), user: string(request.user, 'user'),
          ...(request.model !== undefined && request.model !== '' ? { model: string(request.model, 'model') } : {}),
          out: string(request.out, 'out'),
        }, signal)
      }
      case 'forge-test': {
        if (typeof request.prompt !== 'string') throw new Error('Missing prompt')
        if (request.categories !== undefined && (!Array.isArray(request.categories) || request.categories.some(c => typeof c !== 'string'))) {
          throw new Error('categories must be an array of strings')
        }
        if (request.continue_turn !== undefined && typeof request.continue_turn !== 'boolean') {
          throw new Error('continue_turn must be a boolean')
        }
        if (!agent) throw new Error('Active session agent is unavailable')
        return backend.forgeTest({
          prompt: request.prompt,
          ...(request.provider !== undefined && request.provider !== '' ? { provider: string(request.provider, 'provider') } : {}),
          ...(request.model_id !== undefined && request.model_id !== '' ? { model_id: string(request.model_id, 'model_id') } : {}),
          ...(request.model_endpoint !== undefined && request.model_endpoint !== '' ? { model_endpoint: string(request.model_endpoint, 'model_endpoint') } : {}),
          ...(request.categories !== undefined ? { categories: request.categories as string[] } : {}),
          ...(request.limit !== undefined ? { limit: Number(request.limit) } : {}),
          ...(request.workers !== undefined ? { workers: Number(request.workers) } : {}),
          ...(request.temperature !== undefined ? { temperature: Number(request.temperature) } : {}),
          ...(request.continue_turn !== undefined ? { continue_turn: request.continue_turn } : {}),
          ...(request.out_dir !== undefined && request.out_dir !== '' ? { out_dir: string(request.out_dir, 'out_dir') } : {}),
        }, { agent, signal })
      }
      case 'forge-report': return backend.forgeReport({
        run_path: string(request.run_path, 'run_path'),
        ...(request.prompt !== undefined && request.prompt !== '' ? { prompt: string(request.prompt, 'prompt') } : {}),
        ...(request.out_dir !== undefined && request.out_dir !== '' ? { out_dir: string(request.out_dir, 'out_dir') } : {}),
      }, signal)
      case 'select':
        if (!agent) throw new Error('Active session agent is unavailable')
        return backend.selectProfile(agent, request.ref === null ? null : string(request.ref, 'ref'), signal)
      case 'check': return backend.check({ repo: string(request.repo, 'repo'),
        manifest: string(request.manifest, 'manifest'), finding: string(request.finding, 'finding') }, signal)
      case 'run': {
        if (!agent) throw new Error('Active session agent is unavailable')
        const args: RunArgs = { repo: string(request.repo, 'repo'), manifest: string(request.manifest, 'manifest'),
          finding: string(request.finding, 'finding'), auto_export: true }
        for (const key of ['provider', 'model_id', 'model_endpoint', 'prompt_profile', 'instructions', 'out_dir'] as const) {
          if (request[key] !== undefined && request[key] !== '') args[key] = string(request[key], key)
        }
        return backend.run(args, { agent, signal })
      }
      case 'recover':
        if (!agent) throw new Error('Active session agent is unavailable')
        return backend.monitoring.recover(agent)
      case 'monitor-stop': {
        if (!agent) throw new Error('Active session agent is unavailable')
        if (!Number.isSafeInteger(request.task_id) || Number(request.task_id) < 1) throw new Error('task_id must be a positive safe integer')
        return backend.monitoring.stop(agent, Number(request.task_id))
      }
      case 'export': return backend.exportRun({ run_dir: string(request.run_dir, 'run_dir'),
        out_dir: string(request.out_dir, 'out_dir'), expected_sha256: string(request.expected_sha256, 'expected_sha256') }, signal)
      case 'artex': {
        if (!['status', 'start', 'stop', 'list', 'export', 'auth-status', 'task-list', 'task-create', 'task-get', 'task-watch', 'task-control', 'findings-api'].includes(String(request.operation))) throw new Error('Unknown ARTEX operation')
        const args: ArtexArgs = {}
        for (const key of ['repo', 'manifest', 'file_path', 'recipe', 'description', 'goal', 'name'] as const) {
          if (request[key] !== undefined && request[key] !== '') args[key] = string(request[key], key)
        }
        for (const key of ['finding_id', 'task_id', 'timeout_seconds', 'wait_seconds', 'page', 'limit'] as const) {
          if (request[key] !== undefined) {
            if (!Number.isSafeInteger(request[key]) || Number(request[key]) < (key === 'timeout_seconds' || key === 'wait_seconds' ? 0 : 1)) throw new Error(`${key} must be a valid integer`)
            args[key] = Number(request[key])
          }
        }
        if (request.control !== undefined) {
          if (request.control !== 'pause' && request.control !== 'resume') throw new Error('control must be pause or resume')
          args.action = request.control
        }
        if (request.llm_profile_ids !== undefined) {
          if (!Array.isArray(request.llm_profile_ids) || request.llm_profile_ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('llm_profile_ids must contain positive integers')
          args.llm_profile_ids = request.llm_profile_ids
        }
        if (request.background !== undefined && typeof request.background !== 'boolean') throw new Error('background must be a boolean')
        if (request.operation === 'task-create') {
          if (!agent) throw new Error('Active session agent is unavailable')
          return backend.monitoring.create(agent, args, signal)
        }
        if (request.operation === 'task-watch' && request.background === true) {
          if (!agent) throw new Error('Active session agent is unavailable')
          return backend.monitoring.monitor(agent, args.task_id!)
        }
        return backend.artex(request.operation as ArtexAction, args, signal)
      }
      default: throw new Error('Unknown PatchCage action')
    }
  }

  const sanitizeProfileResult = (request: Record<string, unknown>, result: ToolValue): ToolValue => {
    const profileAction = request.action === 'profiles' || request.action === 'select'
    return profileAction && !result.ok
      ? { ok: false, error: { kind: result.error.kind, message: 'Could not load or select the agent profile. Open the chooser to retry.' } }
      : result
  }

  /** One JSON request; the slash aliases below build the same envelope. */
  const runPatchcage = async ({ agent, rawInput, signal }: CommandInvocation): Promise<CommandResult> => {
    let profileAction = false
    try {
      const request = record(JSON.parse(rawInput))
      profileAction = request.action === 'profiles' || request.action === 'select'
      const result = sanitizeProfileResult(request, await dispatchRequest(agent, request, signal))
      return { kind: 'success', text: JSON.stringify(result) }
    } catch (error) {
      return { kind: 'error', text: signal.aborted ? 'PatchCage operation cancelled' : profileAction
        ? 'Could not load or select the agent profile. Open the chooser to retry.' : error instanceof SyntaxError
        ? 'Invalid PatchCage command JSON' : error instanceof Error ? error.message : 'PatchCage operation failed' }
    }
  }

  const rpcDispatch: PatchcageRpcDispatcher = async (sessionId, request, signal) => {
    const profileAction = request.action === 'profiles' || request.action === 'select'
    try {
      signal.throwIfAborted()
      const agent = sessionId
        ? (ctx.get('agents') as { get(id: string): Agent | undefined } | undefined)?.get(sessionId)
        : undefined
      if (needsAgent(request) && !agent) {
        return { ok: false, error: { code: 'patchcage/agent-unavailable', message: 'Active session agent is unavailable', details: {} } }
      }
      return { ok: true, value: sanitizeProfileResult(request, await dispatchRequest(agent, request, signal)) }
    } catch (error) {
      const code = signal.aborted ? 'patchcage/cancelled' : 'patchcage/operation-failed'
      const message = signal.aborted ? 'PatchCage operation cancelled'
        : profileAction ? 'Could not load or select the agent profile. Open the chooser to retry.'
        : error instanceof Error ? error.message : 'PatchCage operation failed'
      return { ok: false, error: { code, message, details: {} } }
    }
  }

  ctx.effect(() => {
    patchcageDispatchers.set(ctx.root, rpcDispatch)
    return () => {
      if (patchcageDispatchers.get(ctx.root) === rpcDispatch) patchcageDispatchers.delete(ctx.root)
    }
  }, 'patchcage: silent workspace rpc')

  ctx.effect(() => ctx.commands.register({
    name: 'patchcage', description: 'PatchCage profiles, sandbox, and ARTEX controls',
    handler: runPatchcage,
  }), 'patchcage: workspace command')
}
