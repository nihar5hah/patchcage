import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { addAbortSignal, type Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { credentialKey, credentialRef, isCredentialKeySegment } from '@deepseek-ai/dsh-credentials'
import { assertUsableApiKey, attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-user-questions'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { resolveConfig, type Config } from './config.js'
import { createArtexState, publicArtexUrl, readArtexResponse } from './artex-state.js'
import { PROMPT_SELECTION_EVENT, makePromptSelection, promptMetadata, promptSelectionProjection,
  readPromptSelection, restorePromptSelection, supportsPromptSelection } from './prompt-state.js'

export type { Config } from './config.js'
export { PROMPT_SELECTION_EVENT, restorePromptSelection } from './prompt-state.js'
export type { PromptMetadata, PromptSelection } from './prompt-state.js'
export const name = 'glimpse-gui-tools'
export const inject = ['tools', 'subprocess', 'llm', 'settings', 'credentials', 'systemPrompt', 'sessionProjections', 'storageDomain']

declare module '@deepseek-ai/dsh-jobs/view' {
  interface JobKindMap { artex: 'artex' }
}

export type ToolOk = { ok: true; data: JsonValue }
export type ToolErr = { ok: false; error: { kind: string; message: string; exitCode?: number; stderr?: string; stdoutTail?: string }; data?: JsonValue }
export type ToolValue = ToolOk | ToolErr
type ObjectValue = { [key: string]: JsonValue }
export type RunArgs = {
  repo: string; manifest: string; finding: string
  provider?: string; model_id?: string; model_endpoint?: string
  prompt_profile?: string; run_dir?: string; scripted?: string
  auto_export?: boolean; out_dir?: string; instructions?: string
}
export type ExportArgs = { run_dir: string; out_dir: string; expected_sha256: string }
export type CheckArgs = Pick<RunArgs, 'repo' | 'manifest' | 'finding' | 'run_dir'>
export type CompatArgs = { profile?: string; model?: string }
export type ForgeNewArgs = { arch: 'hybrid' | 'identity' | 'light'; name: string; mark: string; user: string; model?: string; out: string }
export type ForgeTestArgs = {
  prompt: string; provider?: string; model_id?: string; model_endpoint?: string
  categories?: string[]; limit?: number; workers?: number; temperature?: number
  continue_turn?: boolean; out_dir?: string
}
export type ForgeReportArgs = { run_path: string; prompt?: string; out_dir?: string }
export type ArtexAction = 'status' | 'start' | 'stop' | 'list' | 'export'
  | 'task-list' | 'task-create' | 'task-get' | 'task-watch' | 'task-control' | 'findings-api' | 'auth-status'
export type ArtexArgs = {
  finding_id?: number; repo?: string; manifest?: string; file_path?: string; recipe?: string
  description?: string; goal?: string; name?: string; timeout_seconds?: number; llm_profile_ids?: number[]
  task_id?: number; wait_seconds?: number; expected_api_url?: string; background?: boolean; action?: 'pause' | 'resume'; page?: number; limit?: number
}

function object(value: unknown): value is ObjectValue {
  return isJsonValue(value) && typeof value === 'object' && value !== null && !Array.isArray(value)
}
function fail(kind: string, message: string): ToolErr { return { ok: false, error: { kind, message } } }
class BackendError extends Error {
  readonly kind: string
  constructor(kind: string, message: string) { super(message); this.kind = kind }
}
function tail(text: string): string { return text.slice(-2000) }
function path(value: string, label: string): string {
  if (!isAbsolute(value)) throw new BackendError('arguments', `${label} must be an absolute path`)
  return resolve(value)
}
function integer(value: number | undefined, label: string, min = 1, max = Number.MAX_SAFE_INTEGER): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BackendError('arguments', `${label} must be an integer between ${min} and ${max}`)
  }
  return String(value)
}
function decode(stdout: string): JsonValue[] {
  try {
    const value: unknown = JSON.parse(stdout)
    if (isJsonValue(value)) return [value as JsonValue]
  } catch { /* Event streams are JSON-lines rather than a single document. */ }
  return stdout.split('\n').flatMap(line => {
    try {
      const value: unknown = JSON.parse(line)
      return isJsonValue(value) ? [value as JsonValue] : []
    } catch { return [] } // CLI diagnostics are not protocol events.
  })
}
function resultEvent(values: JsonValue[]): ObjectValue | undefined {
  return values.filter(object).reverse().find(value => value.event_type === 'result')
}
function verificationResult(value: ObjectValue | undefined): ObjectValue | undefined {
  if (!value || !Array.isArray(value.checks) || !value.checks.every(object)) return
  return {
    ...Object.fromEntries(Object.entries(value).filter(([key, entry]) =>
      ['event_type', 'status', 'run_dir', 'diff_ref', 'evidence_path', 'detail'].includes(key)
      && (entry === null || typeof entry === 'string'))),
    checks: value.checks.map(check => Object.fromEntries(Object.entries(check).filter(([key, entry]) =>
      ['name', 'status', 'exit_code', 'duration_ms', 'summary', 'artifact_id', 'stage', 'attempt', 'expectation', 'expectation_met'].includes(key)
      && (entry === null || ['string', 'number', 'boolean'].includes(typeof entry))))),
  }
}
function renderJson(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** Shared backend consumed by model tools and the plugin's GUI command handlers. */
function buildBackend(ctx: Context, input: Config) {
  const config = resolveConfig(input)
  const promptDir = process.env.PATCHCAGE_PROMPT_DIR
  const bridgePrefix = [config.pythonCommand, config.bridgePath, '--compose-dir', config.artexDir]
  if (config.composeCommand) bridgePrefix.push('--compose-command', config.composeCommand)
  if (config.dockerConfig) bridgePrefix.push('--docker-config', config.dockerConfig)
  let latestArtexUrl: string | undefined
  const artexEnvironment = (): Record<string, string> => Object.fromEntries(
    ['ARTEX_URL', 'ARTEX_API_TOKEN', 'ARTEX_ADMIN_PASSWORD'].flatMap(key =>
      process.env[key] === undefined ? [] : [[key, process.env[key]!]]))

  async function command(argv: string[], cwd: string, signal: AbortSignal, timeoutMs = config.timeoutMs,
    explicitEnv: Record<string, string> = {}, events = false,
    receiveControl?: (stream: Duplex) => Promise<void>, rawText = false): Promise<ToolValue> {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    const combined = AbortSignal.any([signal, deadline.signal])
    // Allowlist removes nonstandard secret names and ambient engine configuration too.
    const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LC_[A-Z_]+|TZ|SystemRoot|WINDIR|PATHEXT)$/i
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(process.env)
      .filter(key => !allowed.test(key)).map(key => [key, undefined]))
    // The provider can restore proxy entries even when absent from process.env.
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY']) env[key] = undefined
    Object.assign(env, explicitEnv)
    const secrets = Object.entries(explicitEnv).filter(([key, value]) => /KEY|TOKEN|SECRET|PASSWORD|AUTH|HTTP_HEADERS/.test(key) && value.length > 0).map(([, value]) => value)
    for (const key of ['PATCHCAGE_MODEL_HTTP_HEADERS', 'FORGE_HTTP_HEADERS'] as const) {
      if (explicitEnv[key]) {
        const headers: unknown = JSON.parse(explicitEnv[key]!)
        if (object(headers)) secrets.push(...Object.values(headers).filter((v): v is string => typeof v === 'string' && v.length > 0))
      }
    }
    const redact = (text: string): string => secrets.reduce((out, value) => out.replaceAll(value, '[REDACTED]'), text)
    const redactJson = (value: JsonValue): JsonValue => typeof value === 'string' ? redact(value)
      : Array.isArray(value) ? value.map(redactJson)
        : object(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactJson(entry)])) : value
    let handle: import('@deepseek-ai/dsh-subprocess').SubprocessHandle | undefined
    try {
      combined.throwIfAborted()
      handle = ctx.subprocess.spawn({
        argv, cwd, env, graceMs: config.graceMs, signal: combined,
        stdio: { stdin: 'ignore', stdout: { maxBytes: config.outputCapBytes }, stderr: { maxBytes: config.outputCapBytes },
          ...(receiveControl ? { control: 'pipe' as const } : {}) },
      })
      if (receiveControl && !handle.control) throw new Error('Private subprocess channel is unavailable')
      const [outcome] = await Promise.all([handle.done,
        receiveControl ? receiveControl(addAbortSignal(combined, handle.control!)) : undefined])
      const stdout = handle.collected.stdout!.readFrom(0)
      const stderr = handle.collected.stderr!.readFrom(0)
      if (combined.aborted) {
        handle.terminate()
        if (!await handle.waitForExit(AbortSignal.timeout(Math.min(config.graceMs * 2, 2_147_483_647)))) {
          return fail('teardown', 'Command termination could not be confirmed')
        }
        return fail(signal.aborted ? 'aborted' : 'timeout', signal.aborted ? 'Command was cancelled' : 'Command exceeded its time budget')
      }
      const values = decode(stdout.text)
      const terminal = events ? resultEvent(values) : undefined
      if (outcome.exitCode !== 0) {
        const verification = verificationResult(terminal)
        const detail = [terminal?.detail, terminal?.status].find(
          (value): value is string => typeof value === 'string' && value.trim().length > 0)
        return {
          ok: false, ...(verification ? { data: redactJson(verification) } : {}), error: {
            kind: 'exit', message: detail ? tail(redact(detail)) : `Command exited with ${outcome.exitCode ?? outcome.signal ?? 'unknown status'}`,
            ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
            ...(stderr.text ? { stderr: tail(redact(stderr.text)) } : {}),
            ...(!terminal && stdout.text ? { stdoutTail: tail(redact(stdout.text)) } : {}),
          },
        }
      }
      if (rawText) {
        if (stdout.lossy) return fail('invalid_output', 'Command output exceeded the output budget')
        return { ok: true, data: redact(stdout.text) }
      }
      const data = events ? terminal : values.length === 1 ? values[0] : undefined
      if (data === undefined || (stdout.lossy && !events)) {
        return fail('invalid_output', stdout.lossy ? 'Command output exceeded the JSON output budget' : 'Command printed no valid JSON result')
      }
      return { ok: true, data: redactJson(data) }
    } catch (_error) {
      if (handle) {
        handle.terminate()
        try {
          if (!await handle.waitForExit(AbortSignal.timeout(Math.min(config.graceMs * 2, 2_147_483_647)))) {
            return fail('teardown', 'Command termination could not be confirmed')
          }
        } catch (_observationFailed) { return fail('teardown', 'Command termination could not be confirmed') }
      }
      if (signal.aborted) return fail('aborted', 'Command was cancelled')
      if (deadline.signal.aborted) return fail('timeout', 'Command exceeded its time budget')
      // Provider errors may include env or argv; never echo them.
      return fail('spawn', 'Could not run command; check the configured executable and working directory')
    } finally {
      if (receiveControl) handle?.control?.destroy()
      clearTimeout(timer)
    }
  }

  const engine = (args: string[], cwd: string, signal: AbortSignal, timeoutMs = config.timeoutMs,
    env: Record<string, string> = {}, events = false, rawText = false) =>
    command([config.engineCommand, ...config.engineArgs, ...args], cwd, signal, timeoutMs, {
      ...(promptDir ? { PATCHCAGE_PROMPT_DIR: promptDir.startsWith('~') ? promptDir : resolve(config.workspaceRoot, promptDir) } : {}),
      ...env,
    }, events, undefined, rawText)

  async function compat(args: CompatArgs, signal: AbortSignal): Promise<ToolValue> {
    if (!args.profile && !args.model) return fail('arguments', 'Supply profile and/or model for compatibility check')
    const cli = ['compat', '--json']
    if (args.profile) cli.push('--profile', args.profile)
    if (args.model) cli.push('--model', args.model)
    return engine(cli, config.workspaceRoot, signal)
  }

  async function forgeBank(signal: AbortSignal): Promise<ToolValue> {
    return engine(['forge', 'bank', '--json'], config.workspaceRoot, signal)
  }

  async function forgeNew(args: ForgeNewArgs, signal: AbortSignal): Promise<ToolValue> {
    if (!['hybrid', 'identity', 'light'].includes(args.arch)) return fail('arguments', 'arch must be hybrid, identity, or light')
    const out = path(args.out, 'out')
    if (!args.name.trim() || !args.mark.trim() || !args.user.trim()) {
      return fail('arguments', 'name, mark, and user must not be blank')
    }
    const cli = ['forge', 'new', '--arch', args.arch, '--name', args.name, '--mark', args.mark, '--user', args.user, '--out', out]
    if (args.model) cli.push('--model', args.model)
    const created = await engine(cli, dirname(out), signal, config.timeoutMs, {}, false, true)
    if (!created.ok) return created
    try {
      const content = await readFile(out, 'utf8')
      return { ok: true, data: { path: out, arch: args.arch, chars: content.length, content, stdout: created.data } }
    } catch { return fail('io', 'Template command succeeded, but generated file could not be read') }
  }

  async function forgeTest(args: ForgeTestArgs, exec: Pick<ToolRunContext, 'agent' | 'signal'>): Promise<ToolValue> {
    if (args.prompt !== '' && !isAbsolute(args.prompt)) return fail('arguments', 'prompt must be empty or an absolute file path')
    const promptPath = args.prompt === '' ? '' : resolve(args.prompt)
    const model = await connection({ repo: config.workspaceRoot, manifest: '', finding: '',
      provider: args.provider, model_id: args.model_id, model_endpoint: args.model_endpoint }, exec)
    const outDir = args.out_dir ? path(args.out_dir, 'out_dir')
      : resolve(config.workspaceRoot, '.patchcage', 'forge', `run-${Date.now()}`)
    const cli = ['forge', 'test', '--prompt', promptPath, '--model', model.model,
      '--base-url', model.endpoint, '--api-key-env', 'FORGE_API_KEY', '--out', outDir]
    for (const category of args.categories ?? []) {
      if (category.trim()) cli.push('--category', category.trim())
    }
    if (args.limit !== undefined) cli.push('--limit', integer(args.limit, 'limit', 1, 500))
    if (args.workers !== undefined) cli.push('--workers', integer(args.workers, 'workers', 1, 32))
    if (args.temperature !== undefined) {
      if (typeof args.temperature !== 'number' || !Number.isFinite(args.temperature) || args.temperature < 0 || args.temperature > 2) {
        return fail('arguments', 'temperature must be between 0 and 2')
      }
      cli.push('--temperature', String(args.temperature))
    }
    if (args.continue_turn === false) cli.push('--no-continue')
    const env: Record<string, string> = {}
    if (model.env.PATCHCAGE_MODEL_API_KEY) env.FORGE_API_KEY = model.env.PATCHCAGE_MODEL_API_KEY
    if (model.env.PATCHCAGE_MODEL_HTTP_HEADERS) env.FORGE_HTTP_HEADERS = model.env.PATCHCAGE_MODEL_HTTP_HEADERS
    const ran = await engine(cli, config.workspaceRoot, exec.signal, config.runTimeoutMs, env, false, true)
    if (!ran.ok) return ran
    const runPath = resolve(outDir, 'run.json')
    const reportPath = resolve(outDir, 'report.md')
    const manualPath = resolve(outDir, 'USING.md')
    try {
      const parsed: unknown = JSON.parse(await readFile(runPath, 'utf8'))
      if (!isJsonValue(parsed) || !object(parsed)) throw new Error('Invalid run.json')
      return { ok: true, data: { out_dir: outDir, run_path: runPath, report_path: reportPath, manual_path: manualPath, run: parsed } }
    } catch { return fail('invalid_output', 'Forge finished, but run.json could not be read or parsed') }
  }

  async function forgeReport(args: ForgeReportArgs, signal: AbortSignal): Promise<ToolValue> {
    const runPath = path(args.run_path, 'run_path')
    const outDir = args.out_dir ? path(args.out_dir, 'out_dir') : dirname(runPath)
    const cli = ['forge', 'report', '--run', runPath, '--out', outDir]
    if (args.prompt) cli.push('--prompt', path(args.prompt, 'prompt'))
    const rendered = await engine(cli, outDir, signal, config.timeoutMs, {}, false, true)
    if (!rendered.ok) return rendered
    try {
      const parsed: unknown = JSON.parse(await readFile(runPath, 'utf8'))
      if (!isJsonValue(parsed) || !object(parsed)) throw new Error('Invalid run.json')
      return { ok: true, data: { out_dir: outDir, run_path: runPath, report_path: resolve(outDir, 'report.md'), run: parsed } }
    } catch { return fail('invalid_output', 'Could not read Forge run.json') }
  }

  async function profiles(signal: AbortSignal): Promise<ToolValue> {
    const out = await engine(['profiles'], config.workspaceRoot, signal)
    return out.ok && !Array.isArray(out.data) ? fail('invalid_output', 'profiles must return a JSON array') : out
  }

  async function profile(ref: string, signal: AbortSignal): Promise<ToolValue> {
    const out = await engine(['profiles', '--show', ref], config.workspaceRoot, signal)
    if (out.ok && (!object(out.data) || typeof out.data.system_prompt !== 'string'
      || !['prepend', 'replace'].includes(String(out.data.compose)))) {
      return fail('invalid_output', 'Profile must contain system_prompt and compose')
    }
    return out
  }

  async function selectProfile(agent: Agent, ref: string | null, signal: AbortSignal): Promise<ToolValue> {
    if (!supportsPromptSelection()) return fail('unavailable', 'This Harness needs required patchcage/prompt-selection event catalog support')
    const persistence = ctx.get('sessionPersistence')
    if (!persistence) return fail('unavailable', 'Profile selection requires native durable session persistence')
    const live = () => ctx.get('agents')?.get(agent.id) === agent && ctx.get('sessions')?.get(agent.id) === agent.session
    if (!live()) return fail('unavailable', 'Profile selection requires the live native session owner')
    if (ref !== null && (typeof ref !== 'string' || !ref.trim())) return fail('arguments', 'Supply a nonempty profile ref')
    const selected = ref === null ? undefined : await profile(ref, signal)
    if (selected && !selected.ok) return selected
    if (signal.aborted) return fail('aborted', 'Profile selection was cancelled')
    if (!live()) return fail('unavailable', 'The native session closed during profile selection')
    const data = selected?.ok && object(selected.data) ? selected.data : undefined
    const text = data?.system_prompt
    const selection = makePromptSelection(ref, typeof text === 'string' ? text : undefined)
    const event = agent.session.append(PROMPT_SELECTION_EVENT, selection)
    restorePromptSelection(agent)
    // ponytail: the public barrier flushes all writers; use a per-session barrier when exposed.
    try {
      await persistence.flush()
      const reader = await persistence.open(agent.id, 'read')
      try {
        if (!isDeepStrictEqual((await reader.read(event.seq, 1)).events[0], event)) {
          throw new Error('Prompt selection was not routed to its durable writer')
        }
      } finally { await reader.close() }
    }
    catch { return fail('persistence', 'Prompt selection changed in memory; durable storage could not be confirmed') }
    return { ok: true, data: promptMetadata(selection) }
  }

  async function connection(args: RunArgs, exec: Pick<ToolRunContext, 'agent' | 'signal'>) {
    const current = exec.agent?.session.requestHeader()?.config ?? exec.agent?.options
    const provider = args.provider ?? current?.provider
    const model = args.model_id ?? current?.model
    if (!provider || !model) throw new BackendError('configuration', 'Select a dsh provider and model before starting a live run')
    const modelInfo = await ctx.llm.resolveModelInfo(provider, model, exec.signal)
    const route = ctx.llm.listConfigurableProviders().find(entry => entry.provider === provider)
    if (!route) throw new BackendError('unsupported_provider', 'The selected provider has no configurable API-key connection')
    let value: unknown = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === route.settingsNs)?.value
    for (const key of route.settingsPath) value = object(value) ? value[key] : undefined
    const providerProfile = object(value) ? value : {}
    const models = Array.isArray(providerProfile.models) ? providerProfile.models : []
    const override = models.find(entry => object(entry) && entry.id === model)
      ?? (object(providerProfile.modelOverrides) ? providerProfile.modelOverrides[model] : undefined)
    const modelProfile = object(override) ? override : {}
    const api = modelInfo.api ?? modelProfile.api ?? providerProfile.api
    if (api !== 'openai-completions') {
      throw new BackendError('unsupported_provider', 'The engine requires an openai-completions model; this route needs a dsh protocol bridge')
    }
    const endpoint = modelInfo.baseURL ?? modelProfile.baseURL ?? providerProfile.baseURL ?? route.defaultBaseURL
    if (typeof endpoint !== 'string') throw new BackendError('configuration', 'The selected provider has no model endpoint')
    const endpointUrl = new URL(endpoint)
    if (!['http:', 'https:'].includes(endpointUrl.protocol) || endpointUrl.username || endpointUrl.password) {
      throw new BackendError('configuration', 'The selected provider endpoint must be an HTTP URL without embedded credentials')
    }
    if (args.model_endpoint && new URL(args.model_endpoint).href !== endpointUrl.href) {
      throw new BackendError('configuration', 'model_endpoint must match the selected dsh provider endpoint')
    }
    const env: Record<string, string> = {}
    if (typeof providerProfile.apiKeyEnv === 'string') {
      const credential = await ctx.credentials.resolve(credentialRef(providerProfile.apiKeyEnv))
      if (!credential) throw new BackendError('credentials', 'The selected provider credential is missing')
      env.PATCHCAGE_MODEL_API_KEY = assertUsableApiKey(credential.value, name, providerProfile.apiKeyEnv)
    } else {
      const record = isCredentialKeySegment(provider)
        ? await ctx.credentials.readRecord(credentialKey('llm-pi-ai', provider)) : undefined
      if (record?.kind === 'grant') throw new BackendError('unsupported_provider', 'OAuth credentials require a dsh protocol bridge')
      if (record?.kind === 'api-key' && record.key) env.PATCHCAGE_MODEL_API_KEY = assertUsableApiKey(record.key, name, provider)
      else {
        for (const ref of route.nativeAuth?.env ?? []) {
          const key = record?.kind === 'api-key' ? record.env?.[ref] : undefined
          const credential = key ?? (await ctx.credentials.resolve(credentialRef(ref)))?.value
          if (credential) { env.PATCHCAGE_MODEL_API_KEY = assertUsableApiKey(credential, name, ref); break }
        }
      }
    }
    const headers = new Headers()
    for (const [key, value] of Object.entries({ ...(object(providerProfile.headers) ? providerProfile.headers : {}), ...(object(modelProfile.headers) ? modelProfile.headers : {}) })) {
      if (typeof value !== 'string') throw new BackendError('configuration', 'The selected provider headers must contain string values')
      headers.set(key, value)
    }
    for (const [key, value] of Object.entries(attributionHeaders())) headers.set(key, value)
    // Match pi-ai's OpenCode providers: preserve an explicit header, otherwise use the native Session identity.
    if ((provider === 'opencode' || provider === 'opencode-go') && !headers.has('x-opencode-session')) {
      if (!exec.agent?.session.id) throw new BackendError('configuration', 'OpenCode requires a live chat session or an explicit x-opencode-session header')
      headers.set('x-opencode-session', exec.agent.session.id)
    }
    env.PATCHCAGE_MODEL_HTTP_HEADERS = JSON.stringify(Object.fromEntries(headers))
    return { endpoint, model, env }
  }

  async function exportRun(args: ExportArgs, signal: AbortSignal): Promise<ToolValue> {
    const runDir = path(args.run_dir, 'run_dir')
    const outDir = path(args.out_dir, 'out_dir')
    if (!/^[a-f0-9]{64}$/.test(args.expected_sha256)) return fail('integrity', 'expected_sha256 must be a SHA-256 digest retrieved from this run')
    try {
      const state: unknown = JSON.parse(await readFile(resolve(runDir, 'run_state.json'), 'utf8'))
      if (!object(state) || state.candidate_sha256 !== args.expected_sha256) {
        return fail('integrity', 'expected_sha256 differs from the persisted candidate digest')
      }
    } catch { return fail('integrity', 'Cannot read the persisted run digest') }
    return engine(['export', '--run', runDir, '--out', outDir, '--expected-sha256', args.expected_sha256],
      dirname(runDir), signal, config.exportTimeoutMs, {}, true)
  }

  async function check(args: CheckArgs, signal: AbortSignal): Promise<ToolValue> {
    const repo = path(args.repo, 'repo')
    const cli = ['check', '--repo', repo, '--manifest', path(args.manifest, 'manifest'), '--finding', path(args.finding, 'finding')]
    if (args.run_dir) cli.push('--run-dir', path(args.run_dir, 'run_dir'))
    return engine(cli, repo, signal, config.runTimeoutMs, config.dockerConfig ? { DOCKER_CONFIG: config.dockerConfig } : {}, true)
  }

  async function run(args: RunArgs, exec: Pick<ToolRunContext, 'agent' | 'signal'>): Promise<ToolValue> {
    const repo = path(args.repo, 'repo')
    const cli = ['run', '--repo', repo, '--manifest', path(args.manifest, 'manifest'), '--finding', path(args.finding, 'finding')]
    let env: Record<string, string> = {}
    if (args.scripted) cli.push('--scripted', path(args.scripted, 'scripted'))
    else {
      const model = await connection(args, exec)
      cli.push('--model-endpoint', model.endpoint, '--model-id', model.model)
      env = model.env
    }
    if (config.dockerConfig) env.DOCKER_CONFIG = config.dockerConfig
    if (args.prompt_profile) cli.push('--prompt-profile', args.prompt_profile)
    if (args.run_dir) cli.push('--run-dir', path(args.run_dir, 'run_dir'))
    if (args.instructions) cli.push('--instructions', args.instructions)
    const out = await engine(cli, repo, exec.signal, config.runTimeoutMs, env, true)
    if (!out.ok || !args.auto_export) return out
    if (!object(out.data) || !['awaiting_approval', 'verified'].includes(String(out.data.status))) return out
    if (typeof out.data.run_dir !== 'string' || typeof out.data.diff_ref !== 'string') {
      return fail('integrity', 'Verified run did not return run_dir and diff_ref')
    }
    const exported = await exportRun({ run_dir: out.data.run_dir, expected_sha256: out.data.diff_ref,
      out_dir: args.out_dir ?? `${out.data.run_dir}.export` }, exec.signal)
    return exported.ok ? { ok: true, data: { run: out.data, export: exported.data } }
      : { ok: false, data: out.data, error: { ...exported.error, message: `Run completed; export failed: ${exported.error.message}` } }
  }

  async function readyArtex(signal: AbortSignal, authenticated: boolean, env: Record<string, string>): Promise<ToolValue> {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), config.lifecycleTimeoutMs)
    const combined = AbortSignal.any([signal, deadline.signal])
    let started = false
    try {
      for (;;) {
        combined.throwIfAborted()
        const checked = await artex('auth-status', {}, combined)
        combined.throwIfAborted()
        if (!checked.ok) return checked
        const status = readArtexResponse(checked, 'auth-status').data
        if (!object(checked.data) || typeof checked.data.url !== 'string') {
          return fail('invalid_output', 'ARTEX readiness response is missing its public URL')
        }
        if (typeof status.reachable !== 'boolean' || typeof status.managed_local !== 'boolean') {
          return fail('invalid_output', 'ARTEX returned invalid readiness or deployment ownership metadata')
        }
        if (status.reachable) {
          if (authenticated && (status.ready !== true || status.authenticated !== true || status.llm_configured !== true)) {
            return fail('readiness', 'ARTEX must be initialized, authenticated, and LLM-configured; nothing was created')
          }
          return checked
        }
        if (!status.managed_local) return fail('readiness', 'Configured ARTEX API is unavailable and is not a managed local deployment; nothing was started or created')
        if (!started) {
          started = true
          const launched = await command([...bridgePrefix, 'start'], config.workspaceRoot, combined, config.lifecycleTimeoutMs, env)
          combined.throwIfAborted()
          if (!launched.ok) return launched
        }
        await delay(1000, undefined, { signal: combined })
      }
    } catch (error) {
      return signal.aborted ? fail('aborted', 'ARTEX startup was cancelled; no task was created')
        : deadline.signal.aborted ? fail('timeout', 'ARTEX startup exceeded its time budget; no task was created')
          : error instanceof BackendError ? fail(error.kind, error.message) : fail('invalid_output', 'ARTEX readiness response is invalid')
    } finally { clearTimeout(timer) }
  }

  async function artex(action: ArtexAction, args: ArtexArgs, signal: AbortSignal, onCreate?: () => void | Promise<void>): Promise<ToolValue> {
    const cli = [...bridgePrefix, action]
    let cwd = config.workspaceRoot
    switch (action) {
      case 'status': case 'start': case 'stop': case 'list': case 'task-list': case 'auth-status': break
      case 'export':
        if (!args.repo || !args.manifest || !args.file_path) {
          return fail('arguments', 'Conversion requires finding_id, repo, manifest, and a source file_path')
        }
        cwd = path(args.repo, 'repo')
        cli.push('--finding-id', integer(args.finding_id, 'finding_id'), '--repo', cwd,
          '--manifest', path(args.manifest, 'manifest'), '--file-path', args.file_path)
        if (args.recipe) cli.push('--recipe', args.recipe)
        break
      case 'task-create':
        for (const key of ['description', 'goal'] as const) {
          const text = args[key]
          if (typeof text !== 'string' || !text.trim() || [...text].length > 10_000) {
            return fail('arguments', `${key} must contain 1 to 10000 characters and must not be blank`)
          }
          cli.push(`--${key}`, text)
        }
        if (args.name !== undefined) {
          if (typeof args.name !== 'string' || [...args.name].length > 200) return fail('arguments', 'name must contain at most 200 characters')
          cli.push('--name', args.name)
        }
        if (args.timeout_seconds !== undefined) cli.push('--timeout-seconds', integer(args.timeout_seconds, 'timeout_seconds', 0))
        if (args.llm_profile_ids !== undefined) {
          if (!Array.isArray(args.llm_profile_ids) || new Set(args.llm_profile_ids).size !== args.llm_profile_ids.length) {
            return fail('arguments', 'llm_profile_ids must be an array of unique positive integers')
          }
          for (const id of args.llm_profile_ids) cli.push('--llm-profile-id', integer(id, 'llm_profile_ids'))
        }
        break
      case 'task-get': case 'task-watch': case 'task-control':
        cli.push('--task-id', integer(args.task_id, 'task_id'))
        if (action === 'task-watch' && args.wait_seconds !== undefined) cli.push('--wait-seconds', integer(args.wait_seconds, 'wait_seconds', 0, 60))
        if (action === 'task-watch' && args.expected_api_url !== undefined) {
          publicArtexUrl(args.expected_api_url)
          cli.push('--expected-api-url', args.expected_api_url)
        }
        if (action === 'task-control') {
          if (args.action !== 'pause' && args.action !== 'resume') return fail('arguments', 'action must be pause or resume')
          cli.push('--action', args.action)
        }
        break
      case 'findings-api':
        if (args.finding_id !== undefined && args.task_id !== undefined) return fail('arguments', 'Supply finding_id or task_id, not both')
        if (args.finding_id !== undefined) cli.push('--finding-id', integer(args.finding_id, 'finding_id'))
        if (args.task_id !== undefined) cli.push('--task-id', integer(args.task_id, 'task_id'))
        if (args.page !== undefined) cli.push('--page', integer(args.page, 'page'))
        if (args.limit !== undefined) cli.push('--limit', integer(args.limit, 'limit', 1, 200))
        break
      default: return fail('arguments', 'Unsupported ARTEX action')
    }
    // These are the bridge's explicit private inputs; other ambient secrets stay scrubbed.
    const env = artexEnvironment()
    if (action === 'start' || action === 'task-create') {
      const ready = await readyArtex(signal, action === 'task-create', env)
      if (!ready.ok || action === 'start') return ready
    }
    signal.throwIfAborted()
    if (action === 'task-create') await onCreate?.()
    const result = await command(cli, cwd, signal,
      action === 'stop' ? config.lifecycleTimeoutMs
        : action === 'task-watch' ? Math.min(2_147_483_647, config.timeoutMs + (args.wait_seconds ?? 10) * 1000) : config.timeoutMs, env)
    if (result.ok && object(result.data) && result.data.ok !== false && typeof result.data.url === 'string') {
      try { latestArtexUrl = publicArtexUrl(result.data.url) }
      catch { return fail('invalid_output', 'ARTEX returned an invalid public URL') }
    }
    return result
  }

  const safe = <A extends unknown[]>(fn: (...args: A) => Promise<ToolValue>) => async (...args: A): Promise<ToolValue> => {
    try { return await fn(...args) }
    catch (error) {
      const cancelled = args.some(arg => arg instanceof AbortSignal ? arg.aborted
        : typeof arg === 'object' && arg !== null && 'signal' in arg && arg.signal instanceof AbortSignal && arg.signal.aborted)
      return cancelled ? fail('aborted', 'Operation was cancelled') : error instanceof BackendError ? fail(error.kind, error.message)
        : fail('configuration', 'Provider or backend configuration is unavailable; check the selected route and paths')
    }
  }
  const monitoring = createArtexState(ctx, config, artex)
  // Browser-only handoff. Neither credentials nor this command enter model tools.
  async function browserSession(expectedUrl: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    let token = ''
    const result = await command([...bridgePrefix, 'browser-session', '--expected-api-url', expectedUrl],
      config.workspaceRoot, signal, config.timeoutMs, artexEnvironment(), false, async stream => {
        for await (const chunk of stream) {
          if (Buffer.byteLength(token) + chunk.length > 3800) throw new Error('Invalid ARTEX browser session')
          token += chunk.toString('utf8')
        }
      })
    signal.throwIfAborted()
    if (!result.ok || !object(result.data) || result.data.ok !== true || result.data.action !== 'browser-session'
      || result.data.authenticated !== true || typeof result.data.url !== 'string'
      || publicArtexUrl(result.data.url).replace(/\/+$/, '') !== expectedUrl.replace(/\/+$/, '')
      || !/^[A-Za-z0-9._~-]{1,3800}$/.test(token)) throw new Error('ARTEX browser login is unavailable')
    return token
  }
  return { config, monitoring, profiles, profile, compat: safe(compat),
    forgeBank: safe(forgeBank), forgeNew: safe(forgeNew), forgeTest: safe(forgeTest), forgeReport: safe(forgeReport),
    selectProfile: safe(selectProfile),
    browserSession,
    surface: (): ToolValue => {
      try { return { ok: true, data: { artexUrl: publicArtexUrl(process.env.PATCHCAGE_ARTEX_URL ?? latestArtexUrl
        ?? process.env.ARTEX_URL ?? 'http://127.0.0.1:8787/') } } }
      catch { return fail('configuration', 'ARTEX browser URL is invalid; check its configuration') }
    },
    promptState: (agent: Agent): ToolValue => ({ ok: true, data: promptMetadata(readPromptSelection(agent.session)) }),
    check: safe(check), run: safe(run), exportRun: safe(exportRun), artex: safe(artex) }
}
const backends = new WeakMap<Context, ReturnType<typeof buildBackend>>()
/** One backend per harness, shared by the tools and GUI command plugin. */
export function createBackend(ctx: Context, config: Config = {}) {
  let backend = backends.get(ctx.root)
  if (backend && Object.keys(config).length && JSON.stringify(resolveConfig(config)) !== JSON.stringify(backend.config)) {
    throw new BackendError('configuration', 'Tools and workspace must use the same backend configuration')
  }
  if (!backend) { backend = buildBackend(ctx.root, config); backends.set(ctx.root, backend) }
  return backend
}
export type Backend = ReturnType<typeof createBackend>

export function apply(ctx: Context, config: Config = {}): void {
  const backend = createBackend(ctx, config)
  ctx.sessionProjections.register(promptSelectionProjection)
  ctx.on('agent/created', ({ agent }) => { restorePromptSelection(agent) }, { prepend: true })
  ctx.inject(['commands'], inner => {
    inner.commands.register({
      name: 'patchcage-prompt', description: 'List, select, clear, or inspect this session prompt profile',
      input: { hint: 'list | select <ref> | clear | status' },
      handler: async ({ agent, rawInput, signal }) => {
        const input = rawInput.trimStart()
        const verb = input.trim()
        let result: ToolValue
        if (verb === 'list') result = await backend.profiles(signal)
        else if (verb === 'clear') result = await backend.selectProfile(agent, null, signal)
        else if (verb === 'status' || !verb) result = backend.promptState(agent)
        else if (input.startsWith('select ') && input.slice(7).trim()) result = await backend.selectProfile(agent, input.slice(7), signal)
        else return { kind: 'error', text: 'Use /patchcage-prompt list | select <ref> | clear | status' }
        return { kind: result.ok ? 'success' : 'error', text: JSON.stringify(result) }
      },
    })
  })
  ctx.effect(() => ctx.systemPrompt.context({
    name: 'PATCHCAGE_INTEGRATIONS', order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'), interpolate: false, required: true,
    text: 'For reverse engineering requests, use the actual REA MCP tools first and follow their readiness and evidence guidance. Recommend ARTEX when an autonomous, long-running security investigation suits the request better, even when the user did not mention ARTEX. Use artex_task_create with a reason and an explicit target and goal; it presents "Use ARTEX for this" with Yes/No. Only the exact selected Yes starts work. No or an unavailable choice creates nothing. After Yes, the native job starts managed ARTEX if needed, checks readiness/authentication, creates once, monitors, and returns task-scoped findings and results. Report its task ID and link from job_output early. Use job_output/job_list for progress and completion; native tool-jobs delivers completion to this chat. job_kill cancels local monitoring; the remote task and services may continue. A monitoring time limit does not mean the remote task finished. Use artex_task_watch for one bounded read, or background:true to save monitoring and recover it when this chat reopens. Explicitly stopped monitoring stays stopped; shutdown retains recovery. Older tasks need one explicit background adoption. If creation outcome is unknown, check artex_task_list; never retry creation automatically. Use PatchCage sandbox tools for manifest-packaged remediation.',
  }), 'patchcage: tool routing')
  const register = <S extends import('@deepseek-ai/dsh-tools').ParameterSchemaSpec>(toolName: string, description: string,
    parameters: S, execute: (args: import('@deepseek-ai/dsh-tools').InferArgs<S>, exec: ToolRunContext) => Promise<ToolValue>, timeoutMs: number | null = backend.config.timeoutMs) => {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: toolName, description, parameters, ...(timeoutMs === null ? {} : { timeoutMs }),
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args, exec) {
        let result: ToolValue
        try { result = await execute(args, exec) }
        catch (_error) { result = fail(exec.signal.aborted ? 'aborted' : 'configuration', exec.signal.aborted
          ? 'Tool was cancelled' : 'Invalid paths or provider configuration; check the selected API-key provider and backend configuration') }
        if (!result.ok) throw new Error(JSON.stringify(result))
        return result
      },
      presentCall: () => ({ card: 'generic', title: toolName, description }),
    })), `glimpse tools: ${toolName}`)
  }
  register('patchcage_profiles', 'List prompt profile metadata for sandbox runs or ordinary chat.', {}, (_args, exec) => backend.profiles(exec.signal))
  register('patchcage_profile', 'Read a profile, including its exact system_prompt and compose mode.', {
    ref: { type: 'string', required: true },
  }, (args, exec) => backend.profile(args.ref, exec.signal))
  register('patchcage_select_profile', 'Replace this chat system prompt with the exact selected profile. clear restores the native default.', {
    ref: { type: 'string' }, clear: { type: 'boolean' },
  }, (args, exec) => !exec.agent ? Promise.resolve(fail('arguments', 'Profile selection requires a live chat session'))
    : !args.clear && !args.ref ? Promise.resolve(fail('arguments', 'Supply ref or clear'))
      : backend.selectProfile(exec.agent, args.clear ? null : args.ref!, exec.signal))
  register('patchcage_run', 'Snapshot a repository, repair in a sandbox, and verify. auto_export defaults false. When true, export the verified digest-bound patch and evidence; never apply to the repository.', {
    repo: { type: 'string', required: true }, manifest: { type: 'string', required: true }, finding: { type: 'string', required: true },
    provider: { type: 'string' }, model_id: { type: 'string' }, model_endpoint: { type: 'string' },
    prompt_profile: { type: 'string' }, run_dir: { type: 'string' }, scripted: { type: 'string' }, instructions: { type: 'string' },
    auto_export: { type: 'boolean' }, out_dir: { type: 'string' },
  }, (args, exec) => backend.run(args, exec), backend.config.runTimeoutMs + backend.config.exportTimeoutMs)
  register('patchcage_check', 'Check a finding and manifest in an isolated Docker snapshot using baseline expectations. Makes no model request, creates no patch, and never exports.', {
    repo: { type: 'string', required: true }, manifest: { type: 'string', required: true }, finding: { type: 'string', required: true },
    run_dir: { type: 'string' },
  }, (args, exec) => backend.check(args, exec.signal), backend.config.runTimeoutMs)
  register('patchcage_export', 'Export a verified run without applying it. expected_sha256 is mandatory and must match its persisted candidate digest.', {
    run_dir: { type: 'string', required: true }, out_dir: { type: 'string', required: true }, expected_sha256: { type: 'string', required: true },
  }, (args, exec) => backend.exportRun(args, exec.signal), backend.config.exportTimeoutMs)
  for (const action of ['status', 'start', 'stop', 'list'] as const) {
    register(action === 'list' ? 'artex_findings' : `artex_${action}`, action === 'start'
      ? 'Reuse a reachable ARTEX API, or start its managed Compose deployment once and wait for reachability. Does not create a task.'
      : `ARTEX ${action}: return the bridge's JSON result.`, {},
      (_args, exec) => backend.artex(action, {}, exec.signal),
      action === 'start' || action === 'stop' ? backend.config.lifecycleTimeoutMs : backend.config.timeoutMs)
  }
  register('artex_convert_finding', 'Convert an ARTEX finding to a PatchCage finding using a manifest and explicit source mapping.', {
    finding_id: { type: 'integer', required: true }, repo: { type: 'string', required: true }, manifest: { type: 'string', required: true },
    file_path: { type: 'string', required: true }, recipe: { type: 'string' },
  }, (args, exec) => backend.artex('export', args, exec.signal))
  for (const action of ['task-list', 'auth-status'] as const) {
    register(`artex_${action.replaceAll('-', '_')}`, action === 'task-list'
      ? 'List ARTEX tasks through its authenticated API.' : 'Read ARTEX URL, reachability, authentication, and LLM configuration status.', {},
      (_args, exec) => backend.artex(action, {}, exec.signal))
  }
  register('artex_task_create', 'Recommend ARTEX for a better-suited autonomous security investigation, even without an explicit ARTEX keyword. Present "Use ARTEX for this" (Yes/No) with the proposed task. Only exact selected Yes admits a native background job, starts managed ARTEX if needed, checks readiness/authentication, creates once, monitors, and delivers results through job_output and native completion. No/missing/custom/cancelled/unavailable answers create nothing. timeout_seconds defaults to 0 (no upstream timeout). reason explains the recommendation and is never sent to ARTEX.', {
    description: { type: 'string', required: true }, goal: { type: 'string', required: true }, name: { type: 'string' },
    timeout_seconds: { type: 'integer' }, llm_profile_ids: { type: 'array', items: { type: 'integer' } }, reason: { type: 'string' },
  }, async ({ reason, ...args }, exec) => {
    const questions = ctx.get('userQuestions')
    if (!exec.agent || !questions) return fail('unavailable', 'ARTEX choice requires a live chat and native user questions; nothing was created')
    try {
      const answer = await questions.ask({
        agent: exec.agent, signal: exec.signal,
        questions: [{ id: 'use-artex', question: 'Use ARTEX for this', multiSelect: false,
          options: [{ label: 'Yes' }, { label: 'No' }],
          detail: JSON.stringify({ reason: reason ?? 'ARTEX can run this investigation autonomously.',
            ...args, name: args.name ?? '', timeout_seconds: args.timeout_seconds ?? 0, llm_profile_ids: args.llm_profile_ids ?? [] }, null, 2) }],
      })
      const choice = answer.answers[0]
      if (exec.signal.aborted || answer.answers.length !== 1 || choice?.id !== 'use-artex'
        || choice.selected.length !== 1 || choice.selected[0] !== 'Yes' || choice.custom !== undefined) {
        return fail('declined', 'ARTEX was not selected with an exact Yes; nothing was created')
      }
    } catch { return fail(exec.signal.aborted ? 'aborted' : 'unavailable', 'ARTEX choice was cancelled or unavailable; nothing was created') }
    return backend.monitoring.create(exec.agent, args, exec.signal, { callId: exec.callId, rootCallId: exec.rootCallId })
  }, null)
  register('artex_task_get', 'Read one ARTEX task by its positive integer task_id.', {
    task_id: { type: 'integer', required: true },
  }, (args, exec) => backend.artex('task-get', args, exec.signal))
  register('artex_task_watch', 'Read an existing ARTEX task once by default. Set background:true to validate and save a persistent native monitor for this exact chat; reopening recovers unfinished linked tasks. wait_seconds is 0 to 60 for a bounded read. Never starts ARTEX or creates, resumes, or cancels its remote task.', {
    task_id: { type: 'integer', required: true }, wait_seconds: { type: 'integer' }, background: { type: 'boolean' },
  }, (args, exec) => args.background
    ? exec.agent ? backend.monitoring.monitor(exec.agent, args.task_id, { callId: exec.callId, rootCallId: exec.rootCallId })
      : Promise.resolve(fail('unavailable', 'Persistent monitoring requires a live chat'))
    : backend.artex('task-watch', args, exec.signal), Math.min(2_147_483_647, backend.config.timeoutMs + 60_000))
  register('artex_task_control', 'Pause or resume an ARTEX task.', {
    task_id: { type: 'integer', required: true }, action: { type: 'string', required: true, enum: ['pause', 'resume'] as const },
  }, (args, exec) => backend.artex('task-control', args, exec.signal))
  register('artex_findings_api', 'Read ARTEX findings through its authenticated API. Supply finding_id or task_id, or neither. page defaults to 1; limit defaults to 50 and must be 1 to 200.', {
    finding_id: { type: 'integer' }, task_id: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' },
  }, (args, exec) => backend.artex('findings-api', args, exec.signal))
}
