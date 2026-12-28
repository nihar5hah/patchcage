// Keyed Chat tool-call cards for PatchCage & ARTEX tools using DSH primitives.
import { useMemo, useState } from 'react'
import { DisclosureRow, JsonTree, StateDot, Tag, type JsonTreeLabels, type StateDotState, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { PatchCageMark } from './brand.js'
import css from './workspace.module.css'

/** Structural subset of ui-tool's `ToolCallOwnerProps` (avoids a hard peer dep). */
interface ToolBlockLike {
  readonly kind?: string
  readonly phase?: string
  readonly isError?: boolean
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
  readonly argsRaw?: string
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
}

export interface PatchCageToolViewProps extends PropsLocale<'patchcage'> {
  readonly callId: string
  readonly toolName: string
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: ToolBlockLike
  readonly useDisclosure?: (defaultOpen?: boolean) => readonly [boolean, () => void]
}

export const PATCHCAGE_TOOL_KEYS = [
  'patchcage_profiles',
  'patchcage_profile',
  'patchcage_select_profile',
  'patchcage_check',
  'patchcage_run',
  'patchcage_export',
  'artex_status',
  'artex_start',
  'artex_stop',
  'artex_findings',
  'artex_convert_finding',
  'artex_task_list',
  'artex_auth_status',
  'artex_task_create',
  'artex_task_get',
  'artex_task_watch',
  'artex_task_control',
  'artex_findings_api',
] as const

const TOOL_LABELS: Record<string, string> = {
  patchcage_profiles: 'List profiles',
  patchcage_profile: 'Read profile',
  patchcage_select_profile: 'Select profile',
  patchcage_check: 'Sandbox check',
  patchcage_run: 'Sandbox run',
  patchcage_export: 'Export patch',
  artex_status: 'ARTEX status',
  artex_start: 'Start ARTEX',
  artex_stop: 'Stop ARTEX',
  artex_findings: 'ARTEX findings',
  artex_convert_finding: 'Convert finding',
  artex_task_list: 'ARTEX tasks',
  artex_auth_status: 'ARTEX auth check',
  artex_task_create: 'Create ARTEX task',
  artex_task_get: 'Read ARTEX task',
  artex_task_watch: 'Watch ARTEX task',
  artex_task_control: 'Control ARTEX task',
  artex_findings_api: 'ARTEX findings API',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(raw: string | undefined): unknown {
  if (!raw) return undefined
  try { return JSON.parse(raw) } catch { /* Check for `Error: {...}` wrapper emitted by failed tool results. */ }
  const match = /^Error:\s*(\{[\s\S]*\})\s*$/.exec(raw)
  if (match?.[1]) {
    try { return JSON.parse(match[1]) } catch { return undefined }
  }
  return undefined
}

function summarize(toolName: string, args: Record<string, unknown> | undefined, payload: Record<string, unknown> | undefined, resultFallback?: string): {
  summary: string
  tone?: TagTone
  badge?: string
  fields: [string, string][]
} {
  const fields: [string, string][] = []
  const ok = payload?.ok === true
  const data = payload?.data
  const err = isRecord(payload?.error) ? payload.error : undefined

  if (err && typeof err.message === 'string') {
    return {
      summary: err.message,
      tone: 'danger',
      badge: typeof err.kind === 'string' ? err.kind : 'error',
      fields: typeof err.exitCode === 'number' ? [['Exit', String(err.exitCode)]] : [],
    }
  }
  if (!payload && resultFallback) {
    return {
      summary: resultFallback.replace(/^Error:\s*/, ''),
      tone: 'danger',
      badge: 'error',
      fields: [],
    }
  }

  if (toolName === 'patchcage_profiles' && ok && Array.isArray(data)) {
    return { summary: `${data.length} profiles`, tone: 'neutral', badge: String(data.length), fields }
  }
  if (toolName === 'patchcage_select_profile' && ok && isRecord(data)) {
    const sel = typeof data.selected === 'string' ? data.selected : 'Normal prompt'
    return { summary: sel, tone: data.selected ? 'info' : 'neutral', badge: data.selected ? 'active' : 'default', fields }
  }
  if ((toolName === 'patchcage_check' || toolName === 'patchcage_run') && isRecord(data)) {
    const runData = isRecord(data.run) ? data.run : data
    const status = typeof runData.status === 'string' ? runData.status : 'completed'
    const checks = Array.isArray(runData.checks) ? runData.checks : []
    const met = checks.filter(c => isRecord(c) && c.expectation_met === true).length
    if (typeof runData.run_dir === 'string') fields.push(['Run dir', runData.run_dir])
    if (typeof runData.evidence_path === 'string') fields.push(['Evidence', runData.evidence_path])
    if (typeof runData.detail === 'string') fields.push(['Detail', runData.detail])
    const good = ['check_passed', 'awaiting_approval', 'verified', 'exported'].includes(status)
    return {
      summary: checks.length ? `${met}/${checks.length} expectations met` : status,
      tone: good ? 'success' : 'warning',
      badge: status,
      fields,
    }
  }
  if (toolName.startsWith('artex_') && ok && isRecord(data)) {
    const inner = isRecord(data.data) ? data.data : data
    if (typeof inner.status === 'string') fields.push(['Status', inner.status])
    if (typeof inner.id === 'number' || typeof inner.id === 'string') fields.push(['ID', String(inner.id)])
    if (typeof inner.task_id === 'number' || typeof inner.task_id === 'string') fields.push(['Task', String(inner.task_id)])
    if (typeof data.url === 'string') fields.push(['URL', data.url])
    if (Array.isArray(inner.items)) return { summary: `${inner.items.length} items`, tone: 'neutral', badge: String(inner.items.length), fields }
    if (Array.isArray(inner.tasks)) return { summary: `${inner.tasks.length} tasks`, tone: 'neutral', badge: String(inner.tasks.length), fields }
    if (Array.isArray(inner.findings)) return { summary: `${inner.findings.length} findings`, tone: 'neutral', badge: String(inner.findings.length), fields }
    if (typeof inner.finding_yaml === 'string') fields.push(['Finding', inner.finding_yaml])
    if (typeof inner.manifest_path === 'string') fields.push(['Manifest', inner.manifest_path])
    const badge = typeof inner.status === 'string' ? inner.status : typeof inner.reachable === 'boolean' ? (inner.reachable ? 'reachable' : 'offline') : undefined
    return {
      summary: fields[0] ? `${fields[0][0]}: ${fields[0][1]}` : (typeof data.action === 'string' ? data.action : 'done'),
      tone: badge === 'offline' || badge === 'failed' ? 'danger' : badge === 'reachable' || badge === 'done' || badge === 'completed' ? 'success' : 'info',
      ...(badge ? { badge } : {}),
      fields,
    }
  }
  if (args) {
    const hint = typeof args.ref === 'string' ? args.ref
      : typeof args.task_id === 'number' ? `task #${args.task_id}`
        : typeof args.finding_id === 'number' ? `finding #${args.finding_id}`
          : typeof args.repo === 'string' ? args.repo
            : ''
    if (hint) return { summary: hint, fields }
  }
  return { summary: ok ? 'done' : '', fields }
}

export function PatchCageToolView({ toolName, phase, block, useDisclosure, t }: PatchCageToolViewProps) {
  const [fallbackOpen, setFallbackOpen] = useState(false)
  const [open, toggle] = useDisclosure ? useDisclosure(false) : [fallbackOpen, () => setFallbackOpen(v => !v)]

  const argsRaw = block.call?.argsRaw ?? block.argsRaw
  const args = useMemo(() => {
    const parsed = parseJson(argsRaw)
    return isRecord(parsed) ? parsed : undefined
  }, [argsRaw])
  const resultText = useMemo(() => {
    const content = block.content
    if (!Array.isArray(content) || content.length !== 1) return undefined
    const first = content[0]
    return first?.type === 'text' && typeof first.text === 'string' ? first.text : undefined
  }, [block.content])
  const payload = useMemo(() => {
    const parsed = parseJson(resultText)
    return isRecord(parsed) ? parsed : undefined
  }, [resultText])

  const failed = phase === 'result' && (block.isError === true || payload?.ok === false)
  const running = phase !== 'result'
  const dotState: StateDotState = running ? 'ongoing' : failed ? 'error' : 'done'
  const info = summarize(toolName, args, payload, failed ? resultText : undefined)
  const title = TOOL_LABELS[toolName] ?? toolName
  const treeLabels: JsonTreeLabels = useMemo(() => ({
    copyValue: t('jsonCopyValue'),
    copyJson: t('jsonCopyJson'),
    copyPath: t('jsonCopyPath'),
    copyPrettyJson: t('jsonCopyPretty'),
    copyCompactJson: t('jsonCopyCompact'),
    copied: t('jsonCopied'),
    copyFailed: t('jsonCopyFailed'),
    collapseNode: t('jsonCollapse'),
    expandNode: t('jsonExpand'),
    copyButtonTitle: action => action,
  }), [t])

  const expandable = Boolean(args || payload || resultText)
  return (
    <DisclosureRow
      icon={<PatchCageMark size={14} />}
      title={title}
      open={open}
      expandable={expandable}
      onToggle={toggle}
      running={running}
      expandOnRowClick
      className={css.toolCard}
      contentClassName={css.toolContent}
      contentLayoutClassName={css.toolRowLayout}
      collapsedContent={(
        <span className={css.toolMeta}>
          <StateDot state={dotState} size={8} />
          {info.badge && <Tag tone={info.tone ?? 'neutral'} className={css.toolBadge}>{info.badge}</Tag>}
          {info.summary && <span className={css.toolSummary}>{info.summary}</span>}
        </span>
      )}
    >
      <div className={css.toolBody}>
        {info.fields.length > 0 && (
          <dl className={css.toolFields}>
            {info.fields.map(([label, value]) => (
              <div key={label} className={css.toolFieldRow}>
                <dt>{label}</dt>
                <dd><code>{value}</code></dd>
              </div>
            ))}
          </dl>
        )}
        {args && Object.keys(args).length > 0 && (
          <div className={css.toolSection}>
            <span className={css.toolLabel}>Input</span>
            <JsonTree data={args} label={`${title} input`} expandTopLevel={false} labels={treeLabels} />
          </div>
        )}
        {payload ? (
          <div className={css.toolSection}>
            <span className={css.toolLabel}>Result</span>
            <JsonTree data={payload} label={`${title} result`} expandTopLevel={false} labels={treeLabels} />
          </div>
        ) : resultText ? (
          <pre className={css.toolPre}>{resultText}</pre>
        ) : null}
      </div>
    </DisclosureRow>
  )
}
