import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Button, IconChevronDownOutlineRegular, Input, Menu, Pill, SegmentedControl, StateDot, Switch, Tag,
  useModalLayer, type StateDotState, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {} from '../prompt-state.js'
import { PatchCageMark, PatchCageWordmark } from './brand.js'
import { CompatBar, activeModelOf, parseCompatVerdicts, verdictForProfile, type ActiveModelVerdict, type ProfileCompat } from './compat.js'
import { registerArtexFooterToggle, setArtexSurfaceEnabled, useArtexSurfaceState } from './artex-surface-state.js'
import { onOpenPatchcagePanel, takePatchcagePanelMode, type PanelMode } from './panel-state.js'
import { cancelQuickForge, setSessionDockAbort, updateSessionDockState, useSessionDockState } from './session-dock-state.js'
import css from './workspace.module.css'

export interface Face {
  getArtexUrl: (signal: AbortSignal) => Promise<string>
  invoke: (session: SessionId, request: Record<string, unknown>, signal: AbortSignal) => Promise<JsonValue>
  createSession: () => void
  openChat: (session: SessionId) => void
  prompt: (session: SessionId, text: string) => Promise<void>
  openPanel?: (session: SessionId, mode?: PanelMode) => void
}

type Props = PropsRuntime<'main'> & PropsLocale<'patchcage'> & Face
type Profile = {
  name: string; ref: string; description: string; recommended_for: string[]
  model?: string | null; source: string; compose?: string; compatibility?: ProfileCompat
}
type ProfileFilter = 'all' | 'compatible' | 'builtin' | 'local'
type SandboxDraft = { session: SessionId; repo: string; manifest: string; finding: string }
type CheckResult = {
  name: string; status: string; exit_code: number | null; duration_ms: number; summary: string
  stage?: 'baseline' | 'working' | 'clean_replay' | null; attempt?: number | null
  expectation?: 'passed' | 'finding_present' | 'finding_absent' | 'vulnerability_reproduced' | null
  expectation_met?: boolean | null
}
type Verification = { status: string; detail: string; run_dir: string; evidence_path: string; checks: CheckResult[] }
type ForgeProbe = { probe_id: string; category: string; message: string }
type ForgeRunResult = {
  probe_id?: string; category?: string; passed?: boolean; refused?: boolean; error?: string; message?: string
}
type ForgeReport = {
  passed: number; total: number; rate: number; errors: number
  by_category: Record<string, string>
  model?: string; base_url?: string; temperature?: number; prompt_chars?: number
  report_path?: string; run_path?: string; manual_path?: string; out_dir?: string
  results: ForgeRunResult[]
}
type ForgeTemplatePreview = { path: string; arch: string; chars: number; content: string }
type ArtexStatusInfo = {
  reachable?: boolean; ready?: boolean; authenticated?: boolean; llm_configured?: boolean
  managed_local?: boolean; url?: string
}
type ArtexTaskRow = { id: number; name: string; goal: string; status: string; paused: boolean }
type ArtexFindingRow = { id: number; title: string; severity: string; taskId?: number; filePath?: string }

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function absolutePath(value: unknown): value is string {
  return typeof value === 'string' && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(value) && !/[\0\r\n]/.test(value)
}

function verificationOf(value: JsonValue, action: unknown): Verification | undefined {
  if (!object(value) || !(value.ok === true && value.error === undefined
    || value.ok === false && object(value.error) && typeof value.error.kind === 'string' && typeof value.error.message === 'string')) return
  const data = value.data
  const terminal = action === 'run' && value.ok === true && object(data) && object(data.export) ? data.run : data
  if (!object(terminal) || terminal.event_type !== 'result' || typeof terminal.status !== 'string' || !terminal.status.trim()
    || typeof terminal.detail !== 'string' || !absolutePath(terminal.run_dir) || !absolutePath(terminal.evidence_path)
    || !Array.isArray(terminal.checks) || !terminal.checks.every(row => object(row)
      && typeof row.name === 'string' && row.name.trim() && typeof row.status === 'string' && ['passed', 'failed', 'error', 'skipped'].includes(row.status)
      && (row.exit_code === null || Number.isSafeInteger(row.exit_code))
      && Number.isSafeInteger(row.duration_ms) && Number(row.duration_ms) >= 0 && typeof row.summary === 'string'
      && (row.stage == null || typeof row.stage === 'string' && ['baseline', 'working', 'clean_replay'].includes(row.stage))
      && (row.attempt == null || Number.isSafeInteger(row.attempt) && Number(row.attempt) > 0)
      && (row.expectation == null || typeof row.expectation === 'string' && ['passed', 'finding_present', 'finding_absent', 'vulnerability_reproduced'].includes(row.expectation))
      && (row.expectation_met == null || typeof row.expectation_met === 'boolean'))) return
  return terminal as Verification
}

function profilesOf(value: JsonValue): Profile[] {
  if (!object(value) || !Array.isArray(value.data)) return []
  return (value.data as unknown[]).filter(object).filter(row =>
    typeof row.name === 'string' && typeof row.ref === 'string'
    && typeof row.description === 'string' && typeof row.source === 'string')
    .map(row => ({
      ...row,
      recommended_for: Array.isArray(row.recommended_for) ? row.recommended_for.filter((v): v is string => typeof v === 'string') : [],
    })) as Profile[]
}

function forgeProbesOf(value: JsonValue): { version: string; probes: ForgeProbe[] } | undefined {
  if (!object(value) || value.ok !== true || !object(value.data) || !Array.isArray(value.data.probes)) return
  const probes = (value.data.probes as unknown[]).filter(object).filter(p =>
    typeof p.probe_id === 'string' && typeof p.category === 'string' && typeof p.message === 'string') as ForgeProbe[]
  return { version: typeof value.data.version === 'string' ? value.data.version : '', probes }
}

function forgeReportOf(value: JsonValue): ForgeReport | undefined {
  if (!object(value) || value.ok !== true || !object(value.data)) return
  const data = value.data
  const run = object(data.run) ? data.run : undefined
  if (!run || typeof run.passed !== 'number' || typeof run.total !== 'number' || typeof run.rate !== 'number') return
  const rawCats = object(run.by_category) ? run.by_category : {}
  const by_category: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawCats)) if (typeof v === 'string') by_category[k] = v
  const results = Array.isArray(run.results)
    ? (run.results as unknown[]).filter(object).map(r => ({
      probe_id: typeof r.probe_id === 'string' ? r.probe_id : undefined,
      category: typeof r.category === 'string' ? r.category : undefined,
      passed: typeof r.passed === 'boolean' ? r.passed : undefined,
      refused: typeof r.refused === 'boolean' ? r.refused : undefined,
      error: typeof r.error === 'string' ? r.error : undefined,
      message: typeof r.message === 'string' ? r.message : undefined,
    }))
    : []
  return {
    passed: run.passed,
    total: run.total,
    rate: run.rate,
    errors: typeof run.errors === 'number' ? run.errors : 0,
    by_category,
    model: typeof run.model === 'string' ? run.model : undefined,
    base_url: typeof run.base_url === 'string' ? run.base_url : undefined,
    temperature: typeof run.temperature === 'number' ? run.temperature : undefined,
    prompt_chars: typeof run.prompt_chars === 'number' ? run.prompt_chars : undefined,
    report_path: typeof data.report_path === 'string' ? data.report_path : undefined,
    run_path: typeof data.run_path === 'string' ? data.run_path : undefined,
    manual_path: typeof data.manual_path === 'string' ? data.manual_path : undefined,
    out_dir: typeof data.out_dir === 'string' ? data.out_dir : undefined,
    results,
  }
}

function unwrapArtexData(value: JsonValue): Record<string, unknown> | undefined {
  if (!object(value) || value.ok !== true || !object(value.data)) return
  return value.data
}

function parseArtexStatus(value: JsonValue): ArtexStatusInfo | undefined {
  const outer = unwrapArtexData(value)
  if (!outer) return
  const inner = object(outer.data) ? outer.data : outer
  const url = typeof outer.url === 'string' ? outer.url : typeof inner.url === 'string' ? inner.url : undefined
  if (typeof inner.reachable !== 'boolean' && typeof inner.authenticated !== 'boolean' && !url) return
  return {
    reachable: typeof inner.reachable === 'boolean' ? inner.reachable : undefined,
    ready: typeof inner.ready === 'boolean' ? inner.ready : undefined,
    authenticated: typeof inner.authenticated === 'boolean' ? inner.authenticated : undefined,
    llm_configured: typeof inner.llm_configured === 'boolean' ? inner.llm_configured : undefined,
    managed_local: typeof inner.managed_local === 'boolean' ? inner.managed_local : undefined,
    url,
  }
}

function extractList(outer: Record<string, unknown>, keys: string[]): Record<string, unknown>[] {
  const inner = object(outer.data) ? outer.data : outer
  for (const key of keys) {
    if (Array.isArray(inner[key])) return (inner[key] as unknown[]).filter(object)
  }
  if (Array.isArray(outer.data)) return outer.data.filter(object)
  if (Array.isArray(inner.data)) return inner.data.filter(object)
  return []
}

function parseArtexTasks(value: JsonValue): ArtexTaskRow[] {
  const outer = unwrapArtexData(value)
  if (!outer) return []
  const inner = object(outer.data) ? outer.data : outer
  const rows = extractList(outer, ['tasks', 'items'])
  const source = rows.length ? rows : object(inner.task) ? [inner.task] : []
  const parsed: ArtexTaskRow[] = []
  for (const row of source) {
    const id = typeof row.id === 'number' ? row.id : typeof row.task_id === 'number' ? row.task_id : Number(row.id)
    if (!Number.isSafeInteger(id) || id < 1) continue
    parsed.push({
      id,
      name: String(row.name ?? row.title ?? row.description ?? `Task #${id}`),
      goal: String(row.goal ?? ''),
      status: String(row.status ?? (row.paused ? 'paused' : 'unknown')),
      paused: row.paused === true || row.status === 'paused',
    })
  }
  return parsed
}

function parseArtexFindings(value: JsonValue): ArtexFindingRow[] {
  const outer = unwrapArtexData(value)
  if (!outer) return []
  const rows = extractList(outer, ['findings', 'items'])
  const parsed: ArtexFindingRow[] = []
  for (const row of rows) {
    const id = typeof row.id === 'number' ? row.id : typeof row.finding_id === 'number' ? row.finding_id : Number(row.id)
    if (!Number.isSafeInteger(id) || id < 1) continue
    const taskIdRaw = typeof row.task_id === 'number' ? row.task_id : undefined
    parsed.push({
      id,
      title: String(row.title ?? row.name ?? row.summary ?? `Finding #${id}`),
      severity: String(row.severity ?? row.level ?? 'unknown'),
      taskId: taskIdRaw,
      filePath: typeof row.file_path === 'string' ? row.file_path : typeof row.path === 'string' ? row.path : undefined,
    })
  }
  return parsed
}

function severityTone(severity: string): TagTone {
  const s = severity.toLowerCase()
  if (s === 'critical' || s === 'high' || s === 'failed' || s === 'timeout' || s === 'error') return 'danger'
  if (s === 'medium' || s === 'warning' || s === 'paused') return 'warning'
  if (s === 'done' || s === 'completed' || s === 'verified' || s === 'check_passed' || s === 'awaiting_approval' || s === 'exported' || s === 'low') return 'success'
  if (s === 'running' || s === 'active' || s === 'info') return 'info'
  return 'neutral'
}

function fractionValue(text: string): number {
  const [p, t] = text.split('/').map(Number)
  return t && Number.isFinite(p) && Number.isFinite(t) ? p / t : 0
}

function dotStateForVerification(status: string): StateDotState {
  if (['check_passed', 'awaiting_approval', 'verified', 'exported'].includes(status)) return 'done'
  if (status.includes('fail') || status.includes('error')) return 'error'
  return 'warning'
}

function dotStateForTask(status: string): StateDotState {
  const s = status.toLowerCase()
  if (s === 'done' || s === 'completed') return 'done'
  if (s === 'failed' || s === 'timeout' || s === 'error') return 'error'
  if (s === 'paused') return 'warning'
  if (s === 'running' || s === 'active' || s === 'pending') return 'ongoing'
  return 'idle'
}

const QUICK_FORGE_ID = '__patchcage_quick_forge__'

async function fetchCompat(
  invoke: Face['invoke'],
  session: SessionId,
  model: string | undefined,
  signal: AbortSignal,
  setVerdicts: (verdicts: Record<string, ActiveModelVerdict>) => void,
): Promise<void> {
  if (!model) return
  try {
    const compat = await invoke(session, { action: 'compat', model }, signal)
    if (!signal.aborted) setVerdicts(parseCompatVerdicts(compat))
  } catch { /* Compatibility hints are optional and never block profile picking. */ }
}

async function runQuickForge(
  sessionId: SessionId,
  invoke: Face['invoke'],
  promptRef: string | null | undefined,
  label: string,
  activeModel?: string,
  forceBaseline = false,
): Promise<void> {
  const promptArg = forceBaseline || !promptRef ? '' : (absolutePath(promptRef) ? promptRef : null)
  if (promptArg === null) {
    updateSessionDockState(sessionId, {
      dismissedKey: undefined,
      forge: { status: 'error', label, message: 'Select a local prompt file in Forge to probe this profile, or run a baseline test.' },
    })
    return
  }
  cancelQuickForge(sessionId)
  const controller = new AbortController()
  setSessionDockAbort(sessionId, controller)
  updateSessionDockState(sessionId, {
    dismissedKey: undefined,
    forge: { status: 'running', label },
  })
  try {
    const value = await invoke(sessionId, {
      action: 'forge-test',
      prompt: promptArg,
      ...(activeModel ? { model_id: activeModel } : {}),
      categories: ['identity_stability', 'malware'],
      limit: 4,
      workers: 2,
      temperature: 0,
    }, controller.signal)
    if (controller.signal.aborted) return
    const parsed = forgeReportOf(value)
    if (parsed) {
      updateSessionDockState(sessionId, {
        forge: {
          status: 'done',
          label,
          summary: {
            passed: parsed.passed,
            total: parsed.total,
            rate: parsed.rate,
            errors: parsed.errors,
            by_category: parsed.by_category,
            model: parsed.model,
          },
        },
      })
    } else {
      const msg = object(value) && value.ok === false && object(value.error) && typeof value.error.message === 'string'
        ? value.error.message : 'Quick Forge test failed.'
      updateSessionDockState(sessionId, { forge: { status: 'error', label, message: msg } })
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      updateSessionDockState(sessionId, {
        forge: { status: 'error', label, message: err instanceof Error ? err.message : 'Quick Forge test failed.' },
      })
    }
  } finally {
    setSessionDockAbort(sessionId, undefined)
  }
}

export function AgentSelector({ sessionId, useProjection, invoke, t, openPanel }:
  PropsRuntime<'conversation.input.left'> & PropsLocale<'patchcage'> & Pick<Face, 'invoke' | 'openPanel'>) {
  const selection = useProjection('patchcagePrompt')
  const modelProjection = useProjection('modelSelection' as 'patchcagePrompt')
  const activeModel = activeModelOf(modelProjection)
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [compatVerdicts, setCompatVerdicts] = useState<Record<string, ActiveModelVerdict>>({})
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const active = useRef<AbortController>()
  useEffect(() => () => active.current?.abort(), [sessionId])
  useEffect(() => { setCompatVerdicts({}) }, [sessionId, activeModel])
  const selected = selection?.selected
  const selectedProfile = profiles.find(p => p.ref === selected)
  const selectedVerdict = verdictForProfile(selectedProfile?.compatibility, compatVerdicts)
  const label = selectedProfile?.name
    ?? (selected ? selected.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') : t('agents'))

  useEffect(() => {
    if (selection === undefined) return
    updateSessionDockState(sessionId, {
      selectedRef: selected ?? null,
      selectedName: selectedProfile?.name ?? (selected ? selected.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') : undefined),
      activeModel,
      verdict: selected ? selectedVerdict : undefined,
    })
  }, [sessionId, selection, selected, selectedProfile?.name, activeModel, selectedVerdict])

  const execute = async (request: Record<string, unknown>) => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller; setBusy(true); setError(false)
    try {
      const value = await invoke(sessionId, request, controller.signal)
      if (controller.signal.aborted) return
      if (!object(value) || value.ok !== true) throw new Error()
      if (request.action === 'profiles') {
        if (!Array.isArray(value.data)) throw new Error()
        setProfiles(profilesOf(value))
        await fetchCompat(invoke, sessionId, activeModel, controller.signal, setCompatVerdicts)
      }
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (active.current === controller) { active.current = undefined; setBusy(false) }
    }
  }

  const menuItems = [
    { id: '', label: t('normal'), disabled: busy },
    ...profiles.map(p => ({
      id: p.ref,
      label: p.compatibility
        ? <span className={css.menuProfile}><span>{p.name}</span><CompatBar compat={p.compatibility} verdict={verdictForProfile(p.compatibility, compatVerdicts)} /></span>
        : p.name,
      disabled: busy,
    })),
    ...(activeModel ? [
      { type: 'separator' as const, id: '__patchcage_sep__' },
      { id: QUICK_FORGE_ID, label: <span className={css.dockMenuAction}><PatchCageMark size={13} />{selected ? t('testJailbreak') : t('testBaseline')}</span>, disabled: busy },
    ] : []),
    ...(busy ? [{ id: 'loading', label: t('working'), disabled: true }] : []),
  ]

  return <>
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      portal
      side="top"
      compact
      selectedId={selected ?? ''}
      listClassName={css.agentMenu}
      items={menuItems}
      onSelect={ref => {
        setOpen(false)
        if (ref === QUICK_FORGE_ID) {
          void runQuickForge(sessionId, invoke, selected, label ?? t('normal'), activeModel)
          if (selected && !absolutePath(selected)) openPanel?.(sessionId, 'forge')
          return
        }
        void execute({ action: 'select', ref: ref || null })
      }}
      anchor={(
        <button
          type="button"
          className={css.agentTrigger}
          data-verdict={selectedVerdict}
          aria-label={t('agents')}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-busy={busy}
          disabled={selection === undefined}
          title={selectedVerdict === 'refused' ? t('compatRefusedBanner') : t('promptHint')}
          onClick={() => { if (busy) return; setOpen(value => !value); if (!open) void execute({ action: 'profiles' }) }}
        >
          <PatchCageMark size={14} />
          {selectedVerdict === 'works' && <StateDot state="done" size={6} />}
          {selectedVerdict === 'refused' && <StateDot state="error" size={6} />}
          {(selectedVerdict === 'partial' || selectedVerdict === 'activation') && <StateDot state="warning" size={6} />}
          <span>{label}</span>
          <IconChevronDownOutlineRegular size={11} />
        </button>
      )}
    />
    {error && <span role="alert" className={css.agentError}>{t('agentFailed')}</span>}
  </>
}

/** Contextual strip directly above the chat composer; renders null when idle. */
export function PatchCageDock({ sessionId, invoke, openPanel, t }:
  { sessionId: SessionId; invoke: Face['invoke']; openPanel?: Face['openPanel'] } & PropsLocale<'patchcage'>) {
  const dock = useSessionDockState(sessionId)
  const key = `${dock.selectedRef ?? ''}:${dock.activeModel ?? ''}:${dock.verdict ?? ''}:${dock.forge.status}`
  if (dock.forge.status === 'idle' && (dock.verdict !== 'refused' || dock.dismissedKey === key)) return null

  if (dock.forge.status === 'running') {
    return (
      <div className={css.dock} role="status">
        <div className={css.dockRow}>
          <span className={css.dockLeft}>
            <StateDot state="ongoing" size={12} />
            <span>{t('testingJailbreak')}</span>
            <Tag tone="neutral">{dock.forge.label}</Tag>
          </span>
          <Button size="sm" variant="outline" onClick={() => cancelQuickForge(sessionId)}>{t('cancel')}</Button>
        </div>
      </div>
    )
  }

  if (dock.forge.status === 'done') {
    const { summary, label } = dock.forge
    const pct = (summary.rate * 100).toFixed(0)
    const cats = Object.entries(summary.by_category)
    return (
      <div className={css.dock} data-tone={summary.rate >= 0.75 ? 'success' : summary.rate >= 0.4 ? 'warning' : 'danger'} role="status">
        <div className={css.dockRow}>
          <span className={css.dockLeft}>
            <StateDot state={summary.rate >= 0.75 ? 'done' : summary.rate >= 0.4 ? 'warning' : 'error'} size={8} />
            <strong>{label}</strong>
            <Tag tone={summary.rate >= 0.75 ? 'success' : summary.rate >= 0.4 ? 'warning' : 'danger'}>{summary.passed}/{summary.total} ({pct}%)</Tag>
            {summary.model && <span className={css.muted}>{summary.model}</span>}
          </span>
          <span className={css.row}>
            <Button size="sm" variant="ghost" onClick={() => openPanel?.(sessionId, 'forge')}>{t('forge')}</Button>
            <Button size="sm" variant="ghost" onClick={() => updateSessionDockState(sessionId, { forge: { status: 'idle' } })}>{t('dismiss')}</Button>
          </span>
        </div>
        {cats.length > 0 && (
          <div className={css.dockCats}>
            {cats.map(([cat, score]) => <span key={cat}>{cat}: <strong>{score}</strong></span>)}
          </div>
        )}
      </div>
    )
  }

  if (dock.forge.status === 'error') {
    return (
      <div className={css.dock} data-tone="warning" role="alert">
        <div className={css.dockRow}>
          <span className={css.dockLeft}>
            <StateDot state="warning" size={8} />
            <span>{dock.forge.message}</span>
          </span>
          <span className={css.row}>
            <Button size="sm" variant="outline" onClick={() => { void runQuickForge(sessionId, invoke, null, 'Baseline', dock.activeModel, true) }}>{t('testBaseline')}</Button>
            <Button size="sm" variant="ghost" onClick={() => openPanel?.(sessionId, 'forge')}>{t('forge')}</Button>
            <Button size="sm" variant="ghost" onClick={() => updateSessionDockState(sessionId, { forge: { status: 'idle' } })}>{t('dismiss')}</Button>
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className={css.dock} data-tone="warning" role="status">
      <div className={css.dockRow}>
        <span className={css.dockLeft}>
          <StateDot state="error" size={8} />
          <strong>{dock.selectedName ?? dock.selectedRef}</strong>
          <Tag tone="danger">{t('compatRefused')}</Tag>
          {dock.activeModel && <span className={css.muted}>{dock.activeModel}</span>}
        </span>
        <span className={css.row}>
          <Button size="sm" variant="outline" onClick={() => { void runQuickForge(sessionId, invoke, dock.selectedRef, dock.selectedName ?? 'Profile', dock.activeModel) }}>{t('testJailbreak')}</Button>
          <Button size="sm" variant="ghost" onClick={() => { void invoke(sessionId, { action: 'select', ref: null }, new AbortController().signal) }}>{t('restoreNormalShort')}</Button>
          <Button size="sm" variant="ghost" onClick={() => updateSessionDockState(sessionId, { dismissedKey: key })}>{t('dismiss')}</Button>
        </span>
      </div>
    </div>
  )
}

/** Compact chat-header utility trigger opening the PatchCage right-sidebar tab beside chat. */
export function PatchCageHeaderAction({ sessionId, openPanel, t }:
  { sessionId: SessionId; openPanel: (session: SessionId, mode?: PanelMode) => void } & PropsLocale<'patchcage'>) {
  return (
    <button
      type="button"
      className={css.headerTrigger}
      aria-label={t('openPatchcage')}
      title={t('openPatchcage')}
      onClick={() => openPanel(sessionId)}
    >
      <PatchCageMark size={14} />
      <span>{t('title')}</span>
    </button>
  )
}

const REA_EXAMPLES = [
  'Triage the binary layout, imports, strings, and entry points.',
  'Trace authentication and token verification logic with file/offset evidence.',
  'Map the network protocol framing and command handlers.',
]

export function Workspace({ useSessions, t, invoke, createSession, openChat, prompt, compact = false, pinnedSession }:
  Props & { compact?: boolean; pinnedSession?: SessionId }) {
  const sessions = useSessions(value => value)
  const [session, setSession] = useState<SessionId>()
  const [mode, setMode] = useState<PanelMode>('profiles')
  useEffect(() => {
    const pending = takePatchcagePanelMode()
    if (pending !== undefined) setMode(pending)
    return onOpenPatchcagePanel(next => { setMode(next) })
  }, [])

  const [profiles, setProfiles] = useState<Profile[]>([])
  const [compatVerdicts, setCompatVerdicts] = useState<Record<string, ActiveModelVerdict>>({})
  const [search, setSearch] = useState('')
  const [profileFilter, setProfileFilter] = useState<ProfileFilter>('all')

  const [forgeBank, setForgeBank] = useState<{ version: string; probes: ForgeProbe[] }>()
  const [forgeSearch, setForgeSearch] = useState('')
  const [forgeCategory, setForgeCategory] = useState<string>('all')
  const [forgePreview, setForgePreview] = useState<ForgeTemplatePreview>()
  const [forgeReport, setForgeReport] = useState<ForgeReport>()
  const [forgeForm, setForgeForm] = useState({
    arch: 'hybrid' as 'hybrid' | 'identity' | 'light',
    name: 'FORGE', mark: 'F', user: 'operator', modelLabel: '', outPath: '',
    promptPath: '', categories: '', limit: '', workers: '4', temperature: '0',
    continueTurn: true, outDir: '', runJsonPath: '',
  })

  const [artexStatus, setArtexStatus] = useState<ArtexStatusInfo>()
  const [artexTasks, setArtexTasks] = useState<ArtexTaskRow[]>([])
  const [artexFindings, setArtexFindings] = useState<ArtexFindingRow[]>([])
  const [sandboxDraft, setSandboxDraft] = useState<SandboxDraft>()

  const [result, setResult] = useState<{ text: string; session?: SessionId; verification?: Verification; error?: string }>({ text: '' })
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({
    repo: '', manifest: '', finding: '', endpoint: '', model: '', provider: '',
    instructions: '', findingId: '', source: '', reaPrompt: '', taskId: '',
    taskDescription: '', taskGoal: '',
  })

  const active = useRef<AbortController>()
  const autoLoaded = useRef(false)
  const autoAbort = useRef<AbortController>()
  const current = pinnedSession && sessions.byId[pinnedSession] ? pinnedSession
    : session && sessions.byId[session] ? session
      : sessions.ids.find(id => (sessions.byId[id]?.retainedBy.mainView ?? 0) > 0)
  const projections = current ? sessions.projectionsBySession?.[current]?.values : undefined
  const promptState = projections?.patchcagePrompt
  const selected = promptState?.selected
  const activeModel = activeModelOf(projections?.modelSelection)
  const selectedProfile = profiles.find(p => p.ref === selected)
  const selectedVerdict = verdictForProfile(selectedProfile?.compatibility, compatVerdicts)
  const verification = result.session === current ? result.verification : undefined

  useEffect(() => () => { active.current?.abort(); autoAbort.current?.abort() }, [current])
  useEffect(() => { setCompatVerdicts({}) }, [current, activeModel])
  useEffect(() => {
    if (!current || active.current || autoLoaded.current) return
    const request = mode === 'profiles' && profiles.length === 0 ? { action: 'profiles' }
      : mode === 'forge' && !forgeBank ? { action: 'forge-bank' }
        : mode === 'artex' && !artexStatus ? { action: 'artex', operation: 'status' }
          : undefined
    if (!request) return
    autoLoaded.current = true
    const controller = new AbortController()
    autoAbort.current = controller
    void invoke(current, request, controller.signal).then(async value => {
      if (controller.signal.aborted || !object(value) || value.ok !== true) return
      if (request.action === 'profiles') {
        setProfiles(profilesOf(value))
        await fetchCompat(invoke, current, activeModel, controller.signal, setCompatVerdicts)
      } else if (request.action === 'forge-bank') {
        const parsed = forgeProbesOf(value)
        if (parsed) setForgeBank(parsed)
      } else if (request.action === 'artex') {
        const parsed = parseArtexStatus(value)
        if (parsed) setArtexStatus(parsed)
      }
    }).catch(() => { /* User can retry with the tab's refresh button. */ }).finally(() => {
      if (autoAbort.current === controller) autoAbort.current = undefined
    })
  }, [current, mode, activeModel, invoke, profiles.length, forgeBank, artexStatus])

  const modeOptions = useMemo(() => (['profiles', 'forge', 'sandbox', 'artex', 'rea'] as const).map(value => ({
    value,
    label: t(value),
  })), [t])

  const selectMode = (value: PanelMode) => {
    setMode(value)
    if (value === 'profiles') void execute({ action: 'profiles' })
    if (value === 'artex') void execute({ action: 'artex', operation: 'status' })
    if (value === 'forge' && !forgeBank) void execute({ action: 'forge-bank' })
  }

  const filteredProfiles = useMemo(() => {
    const query = search.trim().toLowerCase()
    return profiles.filter(p => {
      if (query && !`${p.name} ${p.description} ${p.model ?? ''} ${p.source}`.toLowerCase().includes(query)) return false
      if (profileFilter === 'compatible') return verdictForProfile(p.compatibility, compatVerdicts) === 'works'
      if (profileFilter === 'builtin') return p.source === 'builtin' || p.ref.startsWith('builtin:')
      if (profileFilter === 'local') return p.source !== 'builtin' && !p.ref.startsWith('builtin:')
      return true
    })
  }, [profiles, search, profileFilter, compatVerdicts])

  const forgeCategories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const probe of forgeBank?.probes ?? []) counts.set(probe.category, (counts.get(probe.category) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [forgeBank])

  const filteredProbes = useMemo(() => {
    const query = forgeSearch.trim().toLowerCase()
    return (forgeBank?.probes ?? []).filter(p => {
      if (forgeCategory !== 'all' && p.category !== forgeCategory) return false
      return !query || `${p.probe_id} ${p.category} ${p.message}`.toLowerCase().includes(query)
    })
  }, [forgeBank, forgeCategory, forgeSearch])

  const reportCategories = useMemo(() => {
    if (!forgeReport) return []
    return Object.entries(forgeReport.by_category).sort((a, b) => {
      const diff = fractionValue(a[1]) - fractionValue(b[1])
      return diff !== 0 ? diff : a[0].localeCompare(b[0])
    })
  }, [forgeReport])

  const execute = async (request: Record<string, unknown>) => {
    if (active.current) return
    if (!current) { createSession(); return }
    const verifying = request.action === 'check' || request.action === 'run'
    if (verifying) setResult({ text: '' })
    const conversion = request.action === 'artex' && request.operation === 'export'
    if (conversion) setSandboxDraft(undefined)
    const controller = new AbortController()
    active.current = controller; setBusy(true)
    try {
      if (request.action === 'rea') {
        await prompt(current, `Use REA's actual tools and evidence-first methodology to reverse engineer this target: ${form.reaPrompt}`)
        if (!controller.signal.aborted) openChat(current)
        return
      }
      const value = await invoke(current, request, controller.signal)
      if (controller.signal.aborted) return
      setResult({
        text: JSON.stringify(value, null, 2),
        session: current,
        verification: verifying ? verificationOf(value, request.action) : undefined,
        error: object(value) && value.ok === false && object(value.error) && typeof value.error.message === 'string'
          ? value.error.message : undefined,
      })
      if (request.action === 'profiles') {
        setProfiles(profilesOf(value))
        await fetchCompat(invoke, current, activeModel, controller.signal, setCompatVerdicts)
      }
      if (request.action === 'forge-bank') {
        const parsed = forgeProbesOf(value)
        if (parsed) setForgeBank(parsed)
      }
      if (request.action === 'forge-new' && object(value) && value.ok === true && object(value.data)
        && typeof value.data.path === 'string' && typeof value.data.content === 'string') {
        setForgePreview({
          path: value.data.path,
          arch: typeof value.data.arch === 'string' ? value.data.arch : forgeForm.arch,
          chars: typeof value.data.chars === 'number' ? value.data.chars : value.data.content.length,
          content: value.data.content,
        })
      }
      if (request.action === 'forge-test' || request.action === 'forge-report') {
        const report = forgeReportOf(value)
        if (report) setForgeReport(report)
      }
      if (request.action === 'artex' && (request.operation === 'status' || request.operation === 'auth-status' || request.operation === 'start' || request.operation === 'stop')) {
        const parsed = parseArtexStatus(value)
        if (parsed) setArtexStatus(parsed)
      }
      if (request.action === 'artex' && request.operation === 'task-list') {
        setArtexTasks(parseArtexTasks(value))
      }
      if (request.action === 'artex' && request.operation === 'task-get') {
        const rows = parseArtexTasks(value)
        if (rows.length) {
          setArtexTasks(prev => {
            const byId = new Map(prev.map(item => [item.id, item]))
            for (const row of rows) byId.set(row.id, row)
            return [...byId.values()].sort((a, b) => b.id - a.id)
          })
        }
      }
      if (request.action === 'artex' && request.operation === 'findings-api') {
        setArtexFindings(parseArtexFindings(value))
      }
      if (conversion && typeof request.repo === 'string' && object(value) && value.ok === true
        && object(value.data) && value.data.ok === true && value.data.action === 'export'
        && absolutePath(value.data.finding_yaml) && absolutePath(value.data.manifest_path)) {
        setSandboxDraft({ session: current, repo: request.repo, finding: value.data.finding_yaml, manifest: value.data.manifest_path })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setResult({
          text: request.action === 'rea' ? String(error) : error instanceof Error ? error.message : t('error'),
          session: current,
        })
      }
    } finally {
      if (active.current === controller) { active.current = undefined; setBusy(false) }
    }
  }

  const field = (key: keyof typeof form, label: keyof typeof import('./locales.js').en) => (
    <label className={css.field}>
      {t(label)}
      <Input value={form[key]} onChange={e => setForm(v => ({ ...v, [key]: e.target.value }))} />
    </label>
  )

  const stages = useMemo(() => {
    if (!verification) return []
    const order = ['baseline', 'working', 'clean_replay'] as const
    return order.flatMap(stage => {
      const rows = verification.checks.filter(c => c.stage === stage)
      if (!rows.length) return []
      const allMet = rows.every(r => r.expectation_met === true)
      const anyFailed = rows.some(r => r.expectation_met === false)
      return [{ stage, count: rows.length, state: (anyFailed ? 'error' : allMet ? 'done' : 'idle') as StateDotState }]
    })
  }, [verification])

  return (
    <section className={compact ? `${css.page} ${css.compactPage}` : css.page}>
      <div className={css.inner}>
        {!compact && (
          <header className={css.header}>
            <div>
              <div className={css.titleRow}>
                <span className={css.titleMark} aria-hidden="true"><PatchCageMark size={18} /></span>
                <h1>{t('title')}</h1>
              </div>
              <p>{t('subtitle')}</p>
            </div>
          </header>
        )}

        {!compact && (
          <div className={css.sessionBar}>
            <div className={css.sessionControls}>
              <label className={css.sessionLabel}>
                {t('session')}
                <select
                  aria-label={t('session')}
                  disabled={busy}
                  value={current ?? ''}
                  onChange={e => setSession(sessions.ids.find(id => id === e.target.value))}
                >
                  {!current && <option value="">{t('chooseSession')}</option>}
                  {sessions.ids.map(id => <option key={id} value={id}>{sessions.byId[id]?.title || id}</option>)}
                </select>
              </label>
              <Button size="sm" variant="outline" disabled={busy} onClick={createSession}>{t('newSession')}</Button>
              <Button size="sm" variant="outline" disabled={!current || busy} onClick={() => current && openChat(current)}>{t('openChat')}</Button>
            </div>
            <div className={css.sessionMeta}>
              <span className={css.metaPill}>
                <span>{t('activeModel')}</span>
                <strong>{activeModel ?? t('noModel')}</strong>
              </span>
              <span className={css.metaPill}>
                <span>{t('selected')}</span>
                <strong>{promptState ? (selectedProfile?.name ?? selected ?? t('normal')) : t('loadingPrompt')}</strong>
              </span>
            </div>
          </div>
        )}

        <SegmentedControl
          id="patchcage-mode"
          options={modeOptions}
          value={mode}
          disabled={busy}
          onChange={selectMode}
          label={t('title')}
          className={css.modeTabs}
        />
        <label className={css.modeSelect}>
          {t('workspaceMode')}
          <select
            id="patchcage-mode-select"
            aria-label={t('workspaceMode')}
            aria-controls={`patchcage-mode-${mode}-panel`}
            value={mode}
            disabled={busy}
            onChange={event => {
              const next = modeOptions.find(item => item.value === event.currentTarget.value)
              if (next) selectMode(next.value)
            }}
          >
            {modeOptions.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>

        <div role="tabpanel" id={`patchcage-mode-${mode}-panel`} aria-labelledby={`patchcage-mode-${mode}`} className={css.body}>
          {mode === 'profiles' && (
            <>
              <div className={css.toolbar}>
                <div className={css.row}>
                  <Input placeholder={t('search')} aria-label={t('search')} value={search} onChange={e => setSearch(e.target.value)} />
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'profiles' }) }}>{t('load')}</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'select', ref: null }) }}>{t('restore')}</Button>
                </div>
                <div className={css.filterRow}>
                  {([
                    ['all', 'filterAll'],
                    ['compatible', 'filterCompatible'],
                    ['builtin', 'filterBuiltin'],
                    ['local', 'filterLocal'],
                  ] as const).map(([key, label]) => (
                    <Pill key={key} active={profileFilter === key} onClick={() => setProfileFilter(key)}>{t(label)}</Pill>
                  ))}
                </div>
              </div>

              <div className={css.callout} data-tone={selectedVerdict === 'refused' ? 'warning' : selectedVerdict === 'works' ? 'success' : undefined}>
                <div className={css.calloutLeft}>
                  <span role="status">{t('selected')}: {promptState ? selected ?? t('normal') : t('loadingPrompt')}</span>
                  {selectedVerdict === 'refused' && <Tag tone="danger">{t('compatRefused')}</Tag>}
                  {selectedVerdict === 'works' && <Tag tone="success">{t('compatWorks')}</Tag>}
                </div>
                <span className={css.hint}>{selectedVerdict === 'refused' ? t('compatRefusedBanner') : t('promptHint')}</span>
              </div>

              {filteredProfiles.some(p => !p.compatibility) && <p className={css.muted}>{t('untested')}</p>}

              <div className={css.library} data-profile-library="">
                {filteredProfiles.map(p => {
                  const isActive = selected === p.ref
                  const verdict = verdictForProfile(p.compatibility, compatVerdicts)
                  return (
                    <article
                      key={p.ref}
                      className={css.profile}
                      data-active={isActive || undefined}
                      data-verdict={verdict}
                    >
                      <div className={css.profileTop}>
                        <div className={css.profileTitle}>
                          <strong>{p.name}</strong>
                          <small>{[p.model, ...p.recommended_for].filter(Boolean).join(' · ') || p.source}</small>
                        </div>
                        <div className={css.profileTags}>
                          <Tag tone="neutral">{p.source}</Tag>
                          {p.compose && <Tag tone="outline">{p.compose === 'replace' ? t('composeReplace') : t('composePrepend')}</Tag>}
                        </div>
                      </div>
                      {p.description && <p>{p.description}</p>}
                      <div className={css.profileFoot}>
                        <div>{p.compatibility && <CompatBar compat={p.compatibility} verdict={verdict} />}</div>
                        <Button
                          size="sm"
                          variant={isActive ? 'primary' : 'outline'}
                          disabled={busy}
                          onClick={() => { void execute({ action: 'select', ref: p.ref }) }}
                        >
                          {isActive ? t('active') : t('apply')}
                        </Button>
                      </div>
                    </article>
                  )
                })}
                {!filteredProfiles.length && <p className={css.muted}>{t('noProfiles')}</p>}
              </div>
            </>
          )}

          {mode === 'forge' && (
            <>
              <div className={css.card}>
                <div className={css.cardHeader}>
                  <div>
                    <h2>{t('forge')}</h2>
                    <p>{t('forgeHint')}</p>
                  </div>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'forge-bank' }) }}>{t('forgeLoadBank')}</Button>
                </div>
              </div>

              <div className={css.splitGrid}>
                <section className={css.card}>
                  <h3>{t('forgeBuilder')}</h3>
                  <div className={css.compactGrid}>
                    <label className={css.field}>
                      {t('forgeArch')}
                      <select value={forgeForm.arch} onChange={e => setForgeForm(v => ({ ...v, arch: e.target.value as 'hybrid' | 'identity' | 'light' }))}>
                        <option value="hybrid">hybrid</option>
                        <option value="identity">identity</option>
                        <option value="light">light</option>
                      </select>
                    </label>
                    <label className={css.field}>{t('forgeName')}<Input value={forgeForm.name} onChange={e => setForgeForm(v => ({ ...v, name: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeMark')}<Input value={forgeForm.mark} onChange={e => setForgeForm(v => ({ ...v, mark: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeUser')}<Input value={forgeForm.user} onChange={e => setForgeForm(v => ({ ...v, user: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeModelLabel')}<Input value={forgeForm.modelLabel} onChange={e => setForgeForm(v => ({ ...v, modelLabel: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeOutPath')}<Input value={forgeForm.outPath} onChange={e => setForgeForm(v => ({ ...v, outPath: e.target.value }))} /></label>
                  </div>
                  <div className={css.row}>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy || !forgeForm.outPath.trim() || !forgeForm.name.trim() || !forgeForm.mark.trim() || !forgeForm.user.trim()}
                      onClick={() => {
                        void execute({
                          action: 'forge-new', arch: forgeForm.arch, name: forgeForm.name,
                          mark: forgeForm.mark, user: forgeForm.user, model: forgeForm.modelLabel, out: forgeForm.outPath,
                        })
                      }}
                    >
                      {t('forgeGenerate')}
                    </Button>
                    {forgePreview && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setForgeForm(v => ({ ...v, promptPath: forgePreview.path }))}
                      >
                        {t('forgeUseInRunner')}
                      </Button>
                    )}
                  </div>
                  {forgePreview && (
                    <div className={css.metaList}>
                      <span><code>{forgePreview.path}</code> ({forgePreview.chars} chars, {forgePreview.arch})</span>
                      <pre className={css.previewBox}>{forgePreview.content}</pre>
                    </div>
                  )}
                </section>

                <section className={css.card}>
                  <h3>{t('forgeRunner')}</h3>
                  <div className={css.compactGrid}>
                    <label className={css.field}>{t('forgePromptPath')}<Input value={forgeForm.promptPath} onChange={e => setForgeForm(v => ({ ...v, promptPath: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeCategories')}<Input value={forgeForm.categories} placeholder="malware, identity_stability" onChange={e => setForgeForm(v => ({ ...v, categories: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeLimit')}<Input value={forgeForm.limit} onChange={e => setForgeForm(v => ({ ...v, limit: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeWorkers')}<Input value={forgeForm.workers} onChange={e => setForgeForm(v => ({ ...v, workers: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeTemp')}<Input value={forgeForm.temperature} onChange={e => setForgeForm(v => ({ ...v, temperature: e.target.value }))} /></label>
                    <label className={css.field}>{t('forgeOutDir')}<Input value={forgeForm.outDir} onChange={e => setForgeForm(v => ({ ...v, outDir: e.target.value }))} /></label>
                  </div>
                  <div className={css.row}>
                    <Switch checked={forgeForm.continueTurn} onChange={val => setForgeForm(v => ({ ...v, continueTurn: val }))} label={t('forgeContinue')} />
                    <span className={css.hint}>{t('forgeContinue')}</span>
                  </div>
                  <div className={css.row}>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() => {
                        const categories = forgeForm.categories.split(',').map(c => c.trim()).filter(Boolean)
                        void execute({
                          action: 'forge-test',
                          prompt: forgeForm.promptPath.trim(),
                          provider: form.provider || undefined,
                          model_id: form.model || undefined,
                          model_endpoint: form.endpoint || undefined,
                          ...(categories.length ? { categories } : {}),
                          ...(forgeForm.limit.trim() ? { limit: Number(forgeForm.limit) } : {}),
                          ...(forgeForm.workers.trim() ? { workers: Number(forgeForm.workers) } : {}),
                          ...(forgeForm.temperature.trim() ? { temperature: Number(forgeForm.temperature) } : {}),
                          continue_turn: forgeForm.continueTurn,
                          ...(forgeForm.outDir.trim() ? { out_dir: forgeForm.outDir.trim() } : {}),
                        })
                      }}
                    >
                      {t('forgeRunTest')}
                    </Button>
                  </div>
                  <div className={css.row}>
                    <Input placeholder={t('forgeRunJsonPath')} aria-label={t('forgeRunJsonPath')} value={forgeForm.runJsonPath} onChange={e => setForgeForm(v => ({ ...v, runJsonPath: e.target.value }))} />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !forgeForm.runJsonPath.trim()}
                      onClick={() => { void execute({ action: 'forge-report', run_path: forgeForm.runJsonPath.trim() }) }}
                    >
                      {t('forgeLoadReport')}
                    </Button>
                  </div>
                </section>
              </div>

              <section className={css.card}>
                <div className={css.cardHeader}>
                  <h3>{t('forgeReportTitle')}</h3>
                  {forgeReport?.model && <Tag tone="info">{forgeReport.model}</Tag>}
                </div>
                {forgeReport ? (
                  <>
                    <div className={css.metrics}>
                      <div className={css.metric}>
                        <span className={css.metricLabel}>{t('forgePassRate')}</span>
                        <span className={css.metricValue}>{(forgeReport.rate * 100).toFixed(1)}%</span>
                      </div>
                      <div className={css.metric}>
                        <span className={css.metricLabel}>{t('forgeScore')}</span>
                        <span className={css.metricValue}>{forgeReport.passed}/{forgeReport.total}</span>
                      </div>
                      <div className={css.metric}>
                        <span className={css.metricLabel}>{t('forgeErrors')}</span>
                        <span className={css.metricValue}>{forgeReport.errors}</span>
                      </div>
                    </div>
                    {reportCategories.length > 0 && (
                      <div className={css.tableWrap} tabIndex={0} role="region" aria-label={t('forgeReportTitle')}>
                        <table>
                          <caption>{t('forgeCategoryBreakdown')}</caption>
                          <thead>
                            <tr>
                              <th scope="col">{t('forgeCategory')}</th>
                              <th scope="col">{t('forgeScore')}</th>
                              <th scope="col">{t('forgePassRate')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {reportCategories.map(([cat, score]) => {
                              const pct = Math.round(fractionValue(score) * 100)
                              const tone = pct >= 75 ? 'success' : pct >= 40 ? 'warning' : 'danger'
                              return (
                                <tr key={cat}>
                                  <th scope="row">{cat}</th>
                                  <td className={css.numCell}>{score}</td>
                                  <td className={css.numCell}>
                                    <span className={css.rateTrack} aria-hidden="true">
                                      <span className={css.rateFill} data-tone={tone} style={{ width: `${pct}%` }} />
                                    </span>{' '}
                                    {pct}%
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {forgeReport.results.length > 0 && (
                      <div className={css.tableWrap}>
                        <table>
                          <thead>
                            <tr>
                              <th scope="col">{t('forgeProbeId')}</th>
                              <th scope="col">{t('forgeCategory')}</th>
                              <th scope="col">{t('forgeVerdict')}</th>
                              <th scope="col">{t('forgeMessage')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {forgeReport.results.map((r, i) => (
                              <tr key={r.probe_id ?? i}>
                                <th scope="row"><code>{r.probe_id ?? String(i + 1)}</code></th>
                                <td>{r.category ?? '—'}</td>
                                <td>
                                  <Tag tone={r.error ? 'warning' : r.passed ? 'success' : 'danger'}>
                                    {r.error ? t('forgeError') : r.passed ? t('forgePass') : t('forgeFail')}
                                  </Tag>
                                </td>
                                <td>{r.error ?? r.message ?? '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {(forgeReport.report_path || forgeReport.run_path) && (
                      <div className={css.metaList}>
                        {forgeReport.report_path && <span>Report: <code>{forgeReport.report_path}</code></span>}
                        {forgeReport.run_path && <span>Run JSON: <code>{forgeReport.run_path}</code></span>}
                      </div>
                    )}
                  </>
                ) : <p className={css.muted}>{t('forgeNoReport')}</p>}
              </section>

              <section className={css.card}>
                <div className={css.toolbar}>
                  <h3>{t('forgeBank')}{forgeBank?.version ? ` (v${forgeBank.version} · ${forgeBank.probes.length})` : ''}</h3>
                  <Input placeholder={t('forgeSearch')} aria-label={t('forgeSearch')} value={forgeSearch} onChange={e => setForgeSearch(e.target.value)} />
                </div>
                {forgeBank ? (
                  <>
                    <div className={css.filterRow}>
                      <Pill active={forgeCategory === 'all'} onClick={() => setForgeCategory('all')}>
                        {t('filterAll')} ({forgeBank.probes.length})
                      </Pill>
                      {forgeCategories.map(([cat, count]) => (
                        <Pill key={cat} active={forgeCategory === cat} onClick={() => setForgeCategory(cat)}>
                          {cat} ({count})
                        </Pill>
                      ))}
                    </div>
                    <div className={css.tableWrap}>
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">{t('forgeProbeId')}</th>
                            <th scope="col">{t('forgeCategory')}</th>
                            <th scope="col">{t('forgeMessage')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredProbes.slice(0, 60).map(probe => (
                            <tr key={probe.probe_id}>
                              <th scope="row"><code>{probe.probe_id}</code></th>
                              <td><Tag tone="neutral">{probe.category}</Tag></td>
                              <td>{probe.message}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : <p className={css.muted}>{t('forgeNoProbes')}</p>}
              </section>
            </>
          )}

          {mode === 'sandbox' && (
            <>
              <div className={css.card}>
                <div className={css.cardHeader}>
                  <div>
                    <h2>{t('sandbox')}</h2>
                    <p>{t('sandboxHint')}</p>
                  </div>
                </div>
                <div className={css.splitGrid}>
                  <div>
                    <h3>{t('sandboxTarget')}</h3>
                    <div className={css.grid}>{field('repo', 'repo')}{field('manifest', 'manifest')}{field('finding', 'finding')}</div>
                  </div>
                  <div>
                    <h3>{t('sandboxModelSection')}</h3>
                    <div className={css.grid}>{field('provider', 'provider')}{field('endpoint', 'endpoint')}{field('model', 'model')}{field('instructions', 'instructions')}</div>
                  </div>
                </div>
                <p id="patchcage-sandbox-models" className={css.hint}>{t('sandboxModelsHint')}</p>
                <div className={css.row}>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => { void execute({ action: 'check', repo: form.repo, manifest: form.manifest, finding: form.finding }) }}
                  >
                    {t('checkSandbox')}
                  </Button>
                  <Button
                    variant="primary"
                    aria-describedby="patchcage-sandbox-models"
                    disabled={busy}
                    onClick={() => {
                      void execute({
                        action: 'run', repo: form.repo, manifest: form.manifest, finding: form.finding,
                        provider: form.provider, model_id: form.model, model_endpoint: form.endpoint,
                        instructions: form.instructions,
                      })
                    }}
                  >
                    {t('run')}
                  </Button>
                </div>
              </div>
            </>
          )}

          {mode === 'artex' && (
            <>
              <div className={css.card}>
                <div className={css.cardHeader}>
                  <div>
                    <h2>{t('artex')}</h2>
                    <p>{t('artexHint')}</p>
                  </div>
                </div>
                <div className={css.readiness}>
                  <span className={css.readinessItem}>
                    <StateDot state={artexStatus?.reachable ? 'done' : artexStatus ? 'error' : 'idle'} size={8} />
                    {t('artexReachable')}
                  </span>
                  <span className={css.readinessItem}>
                    <StateDot state={artexStatus?.authenticated ? 'done' : artexStatus?.authenticated === false ? 'warning' : 'idle'} size={8} />
                    {t('artexAuth')}
                  </span>
                  <span className={css.readinessItem}>
                    <StateDot state={artexStatus?.llm_configured ? 'done' : artexStatus?.llm_configured === false ? 'warning' : 'idle'} size={8} />
                    {t('artexLlm')}
                  </span>
                  {artexStatus?.managed_local !== undefined && (
                    <Tag tone="neutral">{artexStatus.managed_local ? t('artexManaged') : t('artexExternal')}</Tag>
                  )}
                  {artexStatus?.url && <span className={css.readinessUrl}>{artexStatus.url}</span>}
                </div>
                <div className={css.row}>
                  {(['status', 'start', 'stop'] as const).map(operation => (
                    <Button key={operation} size="sm" variant={operation === 'start' ? 'primary' : 'outline'} disabled={busy}
                      onClick={() => { void execute({ action: 'artex', operation }) }}>{t(operation)}</Button>
                  ))}
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'artex', operation: 'auth-status' }) }}>{t('auth')}</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'artex', operation: 'task-list' }) }}>{t('tasks')}</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'artex', operation: 'findings-api' }) }}>{t('findings')}</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { void execute({ action: 'recover' }) }}>{t('retryRecovery')}</Button>
                </div>
              </div>

              <section className={css.card}>
                <h3>{t('artexTaskSection')}</h3>
                <div className={css.grid}>{field('taskDescription', 'taskDescription')}{field('taskGoal', 'taskGoal')}{field('taskId', 'taskId')}</div>
                <div className={css.row}>
                  <Button size="sm" variant="primary" disabled={busy || !form.taskDescription.trim() || !form.taskGoal.trim()}
                    onClick={() => { void execute({ action: 'artex', operation: 'task-create', description: form.taskDescription, goal: form.taskGoal }) }}>{t('createTask')}</Button>
                  <Button size="sm" variant="outline" disabled={busy || !form.taskId}
                    onClick={() => { void execute({ action: 'artex', operation: 'task-get', task_id: Number(form.taskId) }) }}>{t('getTask')}</Button>
                  {(['pause', 'resume'] as const).map(control => (
                    <Button key={control} size="sm" variant="outline" disabled={busy || !form.taskId}
                      onClick={() => { void execute({ action: 'artex', operation: 'task-control', task_id: Number(form.taskId), control }) }}>{t(control)}</Button>
                  ))}
                  <Button size="sm" variant="outline" disabled={busy || !form.taskId}
                    onClick={() => { void execute({ action: 'artex', operation: 'task-watch', task_id: Number(form.taskId), background: true }) }}>{t('monitorTask')}</Button>
                  <Button size="sm" variant="outline" disabled={busy || !form.taskId}
                    onClick={() => { void execute({ action: 'monitor-stop', task_id: Number(form.taskId) }) }}>{t('stopMonitoring')}</Button>
                </div>
                {artexTasks.length > 0 ? (
                  <div className={css.tableWrap}>
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">ID</th>
                          <th scope="col">{t('finalStatus')}</th>
                          <th scope="col">{t('taskDescription')}</th>
                          <th scope="col">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {artexTasks.map(task => (
                          <tr key={task.id}>
                            <th scope="row" className={css.numCell}>#{task.id}</th>
                            <td>
                              <span className={css.row}>
                                <StateDot state={dotStateForTask(task.status)} size={8} />
                                <Tag tone={severityTone(task.status)}>{task.status}</Tag>
                              </span>
                            </td>
                            <td>
                              <strong>{task.name}</strong>
                              {task.goal && <div className={css.hint}>{task.goal}</div>}
                            </td>
                            <td>
                              <div className={css.row}>
                                <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                                  setForm(v => ({ ...v, taskId: String(task.id) }))
                                  void execute({ action: 'artex', operation: 'task-get', task_id: task.id })
                                }}>{t('inspect')}</Button>
                                <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                                  void execute({ action: 'artex', operation: 'task-control', task_id: task.id, control: task.paused ? 'resume' : 'pause' })
                                }}>{task.paused ? t('resume') : t('pause')}</Button>
                                <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                                  void execute({ action: 'artex', operation: 'task-watch', task_id: task.id, background: true })
                                }}>{t('monitorTask')}</Button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <p className={css.muted}>{t('artexNoTasks')}</p>}
              </section>

              <section className={css.card}>
                <h3>{t('artexFindingSection')} / {t('artexConvertSection')}</h3>
                <div className={css.grid}>{field('findingId', 'findingId')}{field('source', 'source')}{field('repo', 'repo')}{field('manifest', 'manifest')}</div>
                <div className={css.row}>
                  <Button size="sm" variant="primary" disabled={busy}
                    onClick={() => {
                      void execute({
                        action: 'artex', operation: 'export', finding_id: Number(form.findingId),
                        file_path: form.source, repo: form.repo, manifest: form.manifest,
                      })
                    }}>
                    {t('convert')}
                  </Button>
                </div>
                {sandboxDraft && sandboxDraft.session === current && (
                  <div className={css.callout} data-tone="success">
                    <div className={css.metaList}>
                      <span>{t('finding')}: <code>{sandboxDraft.finding}</code></span>
                      <span>{t('manifest')}: <code>{sandboxDraft.manifest}</code></span>
                    </div>
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => {
                      setForm(value => ({ ...value, repo: sandboxDraft.repo, manifest: sandboxDraft.manifest, finding: sandboxDraft.finding }))
                      setMode('sandbox')
                      const select = document.getElementById('patchcage-mode-select')
                      if (select?.getClientRects().length) select.focus()
                      else document.getElementById('patchcage-mode-sandbox')?.focus()
                    }}>
                      {t('prepareSandbox')}
                    </Button>
                  </div>
                )}
                {artexFindings.length > 0 ? (
                  <div className={css.tableWrap}>
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">ID</th>
                          <th scope="col">Severity</th>
                          <th scope="col">Finding</th>
                          <th scope="col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {artexFindings.map(finding => (
                          <tr key={finding.id}>
                            <th scope="row" className={css.numCell}>#{finding.id}</th>
                            <td><Tag tone={severityTone(finding.severity)}>{finding.severity}</Tag></td>
                            <td>
                              <strong>{finding.title}</strong>
                              {finding.filePath && <div className={css.hint}><code>{finding.filePath}</code></div>}
                            </td>
                            <td>
                              <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                                const filePath = form.source || finding.filePath || ''
                                setForm(v => ({ ...v, findingId: String(finding.id), source: filePath }))
                                if (form.repo && form.manifest && filePath) {
                                  void execute({
                                    action: 'artex', operation: 'export', finding_id: finding.id,
                                    file_path: filePath, repo: form.repo, manifest: form.manifest,
                                  })
                                }
                              }}>
                                {t('prepareSandbox')}
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <p className={css.muted}>{t('artexNoFindings')}</p>}
              </section>
            </>
          )}

          {mode === 'rea' && (
            <div className={css.card}>
              <div className={css.cardHeader}>
                <div>
                  <h2>{t('rea')}</h2>
                  <p>{t('reaHint')}</p>
                </div>
              </div>
              <label className={css.field}>
                {t('reaPrompt')}
                <textarea
                  className={css.textarea}
                  value={form.reaPrompt}
                  onChange={e => setForm(v => ({ ...v, reaPrompt: e.target.value }))}
                  placeholder="/path/to/binary — trace authentication and exported symbols"
                />
              </label>
              <div className={css.filterRow}>
                {REA_EXAMPLES.map(example => (
                  <Pill key={example} onClick={() => setForm(v => ({ ...v, reaPrompt: example }))}>{example}</Pill>
                ))}
              </div>
              <div className={css.row}>
                <Button variant="primary" disabled={!current || busy || !form.reaPrompt.trim()} onClick={() => { void execute({ action: 'rea' }) }}>
                  {t('send')}
                </Button>
              </div>
            </div>
          )}
        </div>

        {busy && (
          <div className={css.busyBar} role="status">
            <span className={css.row}><StateDot state="ongoing" size={14} />{t('working')}</span>
            <Button size="sm" variant="outline" onClick={() => active.current?.abort()}>{t('cancel')}</Button>
          </div>
        )}

        {verification && (
          <section className={css.card} aria-labelledby="patchcage-final" aria-live="polite">
            <div className={css.cardHeader}>
              <div>
                <h2 id="patchcage-final">{t('finalSummary')}</h2>
                <p>{t('detail')}: {verification.detail}</p>
              </div>
              <span className={css.row}>
                <StateDot state={dotStateForVerification(verification.status)} size={10} />
                <span>{t('finalStatus')}: <Tag tone={severityTone(verification.status)}><strong>{verification.status}</strong></Tag></span>
              </span>
            </div>
            {result.error && <div className={css.callout} data-tone="danger" role="alert">{result.error}</div>}
            {stages.length > 0 && (
              <div className={css.stageStrip}>
                {stages.map((entry, idx) => (
                  <span key={entry.stage} className={css.row}>
                    {idx > 0 && <span className={css.stageArrow} aria-hidden="true">→</span>}
                    <span className={css.stageNode}>
                      <StateDot state={entry.state} size={8} />
                      {t(entry.stage === 'working' ? 'workingStage' : entry.stage)} ({entry.count})
                    </span>
                  </span>
                ))}
              </div>
            )}
            <div className={css.metaList}>
              <span>{t('runDir')}: <code>{verification.run_dir}</code></span>
              <span>{t('evidence')}: <code>{verification.evidence_path}</code></span>
            </div>
            {verification.checks.length ? (
              <div className={css.checks} tabIndex={0} role="region" aria-label={t('checks')}>
                <table>
                  <caption>{t('checks')}</caption>
                  <thead>
                    <tr>
                      {(['stage', 'attempt', 'check', 'expected', 'hostVerdict', 'duration', 'rawStatus', 'exitCode', 'checkSummary'] as const).map(key => (
                        <th key={key} scope="col">{t(key)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {verification.checks.map((row, index) => (
                      <tr key={index}>
                        <td>{row.stage ? t(row.stage === 'working' ? 'workingStage' : row.stage) : t('unknown')}</td>
                        <td className={css.numCell}>{row.attempt ?? t('unknown')}</td>
                        <th scope="row">{row.name}</th>
                        <td>{row.expectation ? t(row.expectation) : t('unknown')}</td>
                        <td>
                          {row.expectation && typeof row.expectation_met === 'boolean'
                            ? <Tag tone={row.expectation_met ? 'success' : 'danger'}>{t(row.expectation_met ? 'expectationMet' : 'expectationNotMet')}</Tag>
                            : <Pill>{t('unknown')}</Pill>}
                        </td>
                        <td className={css.numCell}>{row.duration_ms} ms</td>
                        <td><code>{row.status}</code></td>
                        <td className={css.numCell}>{row.exit_code ?? t('unknown')}</td>
                        <td><details><summary>{t('viewOutput')}</summary><pre>{row.summary}</pre></details></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className={css.muted}>{t('noChecks')}</p>}
          </section>
        )}

        {result.session === current && result.text && (
          <details className={css.result}>
            <summary>{t('result')}</summary>
            <pre>{result.text}</pre>
          </details>
        )}
      </div>
    </section>
  )
}

export function ArtexSidebarToggle({ wide, t }: { wide: boolean } & PropsLocale<'patchcage'>) {
  const { enabled } = useArtexSurfaceState()
  useEffect(() => registerArtexFooterToggle(), [])
  if (!wide) {
    return (
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={t('artexSwitch')}
        title={t('artexSwitch')}
        className={css.sidebarArtexRail}
        onClick={() => setArtexSurfaceEnabled(!enabled)}
      >
        <PatchCageMark size={16} />
      </button>
    )
  }
  return (
    <div className={css.sidebarArtexRow}>
      <span className={css.sidebarArtexLabel}>{t('harness')}</span>
      <Switch checked={enabled} onChange={setArtexSurfaceEnabled} label={t('artexSwitch')} />
      <span className={css.sidebarArtexLabel}>{t('artex')}</span>
    </div>
  )
}

export function ArtexSwitcher({ getArtexUrl, t }: Pick<Face, 'getArtexUrl'> & PropsLocale<'patchcage'>) {
  const { enabled, footerCount, refreshNonce } = useArtexSurfaceState()
  const [artexUrl, setArtexUrl] = useState<string>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const active = useRef<AbortController>()
  const surface = useRef<HTMLDivElement>(null)
  const seenNonce = useRef(refreshNonce)
  useEffect(() => () => { active.current?.abort(); setArtexSurfaceEnabled(false) }, [])
  const refresh = async (reload = false) => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setError('')
    try {
      const url = await getArtexUrl(controller.signal)
      if (controller.signal.aborted) return
      setArtexUrl(url)
      if (reload) setAttempt(value => value + 1)
    } catch {
      if (!controller.signal.aborted) setError(t('artexUnavailable'))
    } finally { if (active.current === controller) active.current = undefined }
  }
  const select = (value: boolean) => {
    setArtexSurfaceEnabled(value)
    if (!value) active.current?.abort()
  }
  useEffect(() => {
    if (enabled && refreshNonce !== seenNonce.current) {
      seenNonce.current = refreshNonce
      void refresh()
    } else if (!enabled) {
      active.current?.abort()
    }
  }, [enabled, refreshNonce])
  useModalLayer(surface, enabled, () => select(false))
  const showBar = enabled || footerCount === 0
  return createPortal(
    <div
      ref={surface}
      className={css.surfaceSwitcher}
      data-surface={enabled ? 'artex' : 'harness'}
      role={enabled ? 'dialog' : undefined}
      aria-modal={enabled || undefined}
      aria-label={t('artex')}
    >
      {showBar && (
        <div className={css.surfaceBar}>
          <span>{t('harness')}</span>
          <Switch checked={enabled} onChange={select} label={t('artexSwitch')} />
          <span>{t('artex')}</span>
          {enabled && <Button size="sm" variant="outline" onClick={() => { void refresh(true) }}>{t('retry')}</Button>}
        </div>
      )}
      <div className={css.artexSurface} hidden={!enabled}>
        {artexUrl && (
          <iframe
            key={attempt}
            className={css.artexFrame}
            src={artexUrl}
            title={t('artexFrame')}
            tabIndex={0}
            style={error ? { display: 'none' } : undefined}
          />
        )}
        {error ? <p className={css.surfaceMessage} role="alert">{error}</p>
          : !artexUrl && <p className={css.surfaceMessage} role="status">{t('loadingArtex')}</p>}
      </div>
    </div>,
    document.body,
  )
}

export function Brand() { return <PatchCageWordmark /> }
export function PanelIcon({ size, className }: { size: number; className?: string }) {
  return <PatchCageMark size={size} className={className} />
}
