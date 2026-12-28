import type { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'
import { openPatchcagePanel, type PanelMode } from './panel-state.js'
import { type CommandSelectOption, type CommandUiContract, profileRows } from './command-ui.js'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-commands/types'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  Workspace, ArtexSwitcher, ArtexSidebarToggle, AgentSelector, PatchCageDock, PatchCageHeaderAction,
  Brand, PanelIcon, type Face,
} from './Workspace.js'
import { PATCHCAGE_TOOL_KEYS, PatchCageToolView } from './toolviews.js'
import { en, type LocaleKey } from './locales.js'

declare module '@deepseek-ai/dsh-client-ui-slots' { interface LocaleNamespaceMap { patchcage: LocaleKey } }
export const inject = ['connection', 'layout', 'slots', 'locale', 'remote', 'remote.commands', 'remote.session', 'sessions', 'uiWorkspace']

const RIGHT_TAB_ID = 'deepseek-harness-gui/patchcage'
const RIGHT_TAB_KIND = 'patchcage'

interface SidebarRightLike {
  openTab(kind: string, options?: Record<string, unknown>): void
  openTabIn?(sessionId: SessionId, kind: string, options?: Record<string, unknown>): void
}
interface SidebarRightTabsLike {
  register(def: { id: string; kind: string; multiple?: boolean; priority: 'extension' | 'builtin'; title: () => string }): () => void
}

export function apply(ctx: Context & { connection: ConnectionHandle }): void {
  // The launcher selects the host session once. Opening this link only reveals it.
  if (typeof window !== 'undefined') {
    const fragment = new URLSearchParams(window.location.hash.slice(1))
    const ids = fragment.getAll('patchcageSession')
    if (ids.length === 1 && ids[0] && ids[0].length <= 512 && !/[\x00-\x20\x7f]/.test(ids[0])) {
      const session = ids[0] as SessionId
      ctx.effect(() => {
        let disposed = false
        let queued = false
        const open = () => {
          if (disposed || queued || !ctx.sessions.list.getSnapshot().ids.includes(session)) return
          queued = true
          unsubscribe()
          // Native startup can publish this list inside an unfinished selection.
          queueMicrotask(() => {
            if (disposed) return
            try { ctx.uiWorkspace.openSession(session) }
            catch { console.warn('PatchCage could not open the linked session.'); return }
            const url = new URL(window.location.href)
            const fragment = new URLSearchParams(url.hash.slice(1))
            fragment.delete('patchcageSession')
            url.hash = fragment.toString()
            window.history.replaceState(window.history.state, '', url)
          })
        }
        const unsubscribe = ctx.sessions.list.subscribe(open)
        open()
        return () => { disposed = true; unsubscribe() }
      }, 'patchcage: browser handoff')
    }
  }

  const panel = 'patchcage' as MainPanelId
  const openPanel = (session?: SessionId, mode?: PanelMode) => {
    if (mode) openPatchcagePanel(mode)
    const right = ctx.get('sidebarRight') as SidebarRightLike | undefined
    if (right && session) {
      try {
        if (right.openTabIn) right.openTabIn(session, RIGHT_TAB_KIND, {})
        else right.openTab(RIGHT_TAB_KIND, {})
        return
      }
      catch { /* Fall through to the main panel if the right sidebar rejects the tab. */ }
    }
    ctx.layout.selectPanel(panel)
  }

  const face: Face = {
    async getArtexUrl(signal) {
      try {
        signal.throwIfAborted()
        const answer = await ctx.connection.rpc.call('/patchcage', 'surface', null, signal)
        signal.throwIfAborted()
        if (answer?.ok !== true || !answer.value || typeof answer.value !== 'object'
          || !('artexUrl' in answer.value) || typeof answer.value.artexUrl !== 'string' || !answer.value.artexUrl.trim()) {
          throw new Error(en.artexUnavailable)
        }
        const url = new URL(answer.value.artexUrl)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
          throw new Error(en.artexUnavailable)
        }
        if ('artexLoginUrl' in answer.value) {
          if (answer.value.artexLoginUrl !== '/api/patchcage/artex-login') throw new Error(en.artexUnavailable)
          return new URL(answer.value.artexLoginUrl, window.location.href).href
        }
        return url.href
      } catch {
        signal.throwIfAborted()
        throw new Error(en.artexUnavailable)
      }
    },
    async invoke(session, request, signal) {
      if (request.action === 'run') {
        await ctx.sessions.refreshProjections(session)
        signal.throwIfAborted()
        const projection = ctx.sessions.list.getSnapshot().projectionsBySession[session]
        if (projection?.state === 'error') throw new Error('Could not read the session model selection')
        const selection = projection?.values.modelSelection?.next ?? projection?.values.modelSelection?.lastUsed
        request = { ...request, provider: request.provider || selection?.provider, model_id: request.model_id || selection?.model }
      }
      const answer = await ctx.connection.rpc.call('/patchcage', 'invoke', { sessionId: session, request }, signal)
      if (!answer?.ok) throw new Error(answer?.error?.message ?? 'PatchCage command is unavailable')
      return answer.value as JsonValue
    },
    createSession: () => ctx.uiWorkspace.startSession(),
    openChat: session => ctx.uiWorkspace.openSession(session),
    openPanel: (session, mode) => openPanel(session, mode),
    async prompt(session, text) {
      const answer = await ctx.remote.session.prompt({ sessionId: session, requestId: crypto.randomUUID() as SessionRequestId,
        mode: 'queue', content: [{ type: 'text', text }] })
      if (!answer.ok) throw new Error(answer.error.message)
    },
  }

  ctx.effect(() => ctx.locale.register('patchcage', { en, zh: en }), 'patchcage: copy')

  // Native surfaces for slash commands: profile picker for /jailbreak & /profile,
  // and docked right-sidebar tab (with main-panel fallback) for /sandbox, /forge, /artex.
  ctx.inject(['commandUi'], scope => {
    const commands = scope.get('commandUi') as CommandUiContract | undefined
    if (commands === undefined) return
    const profileOptions = async (session: { sessionId: SessionId }, signal: AbortSignal): Promise<CommandSelectOption[]> => [
      { id: '', label: en.normal, detail: en.normalHint },
      ...profileRows(await face.invoke(session.sessionId, { action: 'profiles' }, signal)),
    ]
    for (const name of ['jailbreak', 'profile'] as const) {
      scope.effect(() => commands.register({
        name,
        label: () => (name === 'jailbreak' ? en.jailbreak : en.profiles),
        description: () => en.profileHint,
        available: () => true,
        ui: {
          kind: 'popupSelect',
          searchMode: 'fuzzy-label',
          options: profileOptions,
          onSelect: async (option: CommandSelectOption, session: { sessionId: SessionId }) => {
            await face.invoke(session.sessionId, { action: 'select', ref: option.id === '' ? null : option.id }, new AbortController().signal)
          },
        },
      }), `patchcage: /${name}`)
    }
    for (const [name, mode] of [['sandbox', 'sandbox'], ['forge', 'forge'], ['artex', 'artex']] as const) {
      scope.effect(() => commands.register({
        name,
        label: () => (name === 'sandbox' ? en.sandbox : name === 'forge' ? en.forge : en.artex),
        description: () => en.panelHint,
        available: () => true,
        ui: { kind: 'action', run: (session) => openPanel(session.sessionId, mode) },
      }), `patchcage: /${name}`)
    }
  })

  // Optional native right-sidebar docking tab beside Files & Terminal so chat stays primary.
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
    const rightTabs = scope.get('sidebarRightTabs') as SidebarRightTabsLike | undefined
    if (!rightTabs) return
    scope.effect(() => rightTabs.register({
      id: RIGHT_TAB_ID,
      kind: RIGHT_TAB_KIND,
      multiple: false,
      priority: 'extension',
      title: () => ctx.locale.bind('patchcage')('title'),
    }), 'patchcage: right sidebar type')
    const rightSlots = scope.slots as unknown as {
      inject(name: 'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title', cb: () => () => void): () => void
      register(opts: Record<string, unknown>, component: unknown): () => void
    }
    const RightTabBody = (props: Parameters<typeof Workspace>[0] & { sessionId: SessionId }) =>
      createElement(Workspace, {
        ...props,
        ...face,
        compact: true,
        pinnedSession: props.sessionId,
      })
    const RightTabTitle = () => createElement('span', null, ctx.locale.bind('patchcage')('title'))
    scope.effect(() => rightSlots.inject('sidebar.right.pane.tab', () =>
      rightSlots.register({ name: 'sidebar.right.pane.tab', key: RIGHT_TAB_ID, locale: 'patchcage' }, RightTabBody)),
    'patchcage: right sidebar body')
    scope.effect(() => rightSlots.inject('sidebar.right.pane.tab.title', () =>
      rightSlots.register({ name: 'sidebar.right.pane.tab.title', key: RIGHT_TAB_ID }, RightTabTitle)),
    'patchcage: right sidebar title')
  })

  ctx.effect(() => {
    const watching = new Map<SessionId, { binding: SessionBinding; unsubscribe: () => void }>()
    const observe = () => {
      const state = ctx.sessions.list.getSnapshot()
      for (const [id, entry] of watching) {
        if ((state.byId[id]?.retainedBy.mainView ?? 0) > 0 && ctx.sessions.binding(id) === entry.binding) continue
        entry.unsubscribe()
        watching.delete(id)
      }
      for (const [session, row] of Object.entries(state.byId)) {
        const id = session as SessionId
        if ((row.retainedBy.mainView ?? 0) <= 0 || watching.has(id)) continue
        const binding = ctx.sessions.binding(id)
        if (!binding) continue
        const entry = { binding, unsubscribe: () => {} }
        let attempted = false
        const recover = () => {
          if (attempted || binding.session.getSnapshot().openState !== 'open') return
          attempted = true
          // Let synchronous navigation and plugin cleanup release the candidate first.
          setTimeout(() => {
            if (watching.get(id) !== entry || ctx.sessions.binding(id) !== binding
              || (ctx.sessions.list.getSnapshot().byId[id]?.retainedBy.mainView ?? 0) <= 0
              || binding.session.getSnapshot().openState !== 'open') {
              attempted = false
              return
            }
            const notify = (key: 'recoveryFailed' | 'recoveryUncertain') => {
              if (watching.get(id) !== entry) return
              binding.ctx.get('conversation')?.input.for(binding.ctx).notify('error', ctx.locale.bind('patchcage')(key))
            }
            // Disconnecting this view must not cancel Host-owned recovery/jobs.
            void face.invoke(id, { action: 'recover' }, new AbortController().signal).then(value => {
              if (!value || typeof value !== 'object' || Array.isArray(value) || value.ok !== true) throw new Error()
              const data = value.data
              if (!data || typeof data !== 'object' || Array.isArray(data)
                || typeof data.uncertain_creations !== 'number' || !Number.isSafeInteger(data.uncertain_creations)
                || data.uncertain_creations < 0) throw new Error()
              if (data.uncertain_creations > 0) { notify('recoveryUncertain'); return }
              if (!Array.isArray(data.jobs) || !Array.isArray(data.deferred) || !Array.isArray(data.mismatched)
                || data.deferred.length > 0 || data.mismatched.length > 0) throw new Error()
            }).catch(() => notify('recoveryFailed'))
          }, 0)
        }
        entry.unsubscribe = binding.session.subscribe(recover)
        watching.set(id, entry)
        recover()
      }
    }
    const unsubscribe = ctx.sessions.list.subscribe(observe)
    observe()
    return () => {
      unsubscribe()
      for (const entry of watching.values()) entry.unsubscribe()
      watching.clear()
    }
  }, 'patchcage: recover attached sessions')

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'patchcage.artex',
    locale: 'patchcage', inject: () => face }, ArtexSwitcher)), 'patchcage: ARTEX switcher')
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel, locale: 'patchcage', inject: () => face }, Workspace)), 'patchcage: workspace')
  ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'patchcage.agents', order: -10, locale: 'patchcage', inject: () => face,
  }, AgentSelector)), 'patchcage: chat agent selector')

  const extraSlots = ctx.slots as unknown as {
    inject(name: string, cb: () => () => void): () => void
    register(opts: Record<string, unknown>, component: unknown): () => void
  }
  ctx.effect(() => extraSlots.inject('conversation.input.dock', () =>
    extraSlots.register({ name: 'conversation.input.dock', id: 'patchcage.dock', order: 10, locale: 'patchcage', inject: () => face }, PatchCageDock)),
  'patchcage: composer dock')
  ctx.effect(() => extraSlots.inject('conversation.session.header.utilities', () =>
    extraSlots.register({ name: 'conversation.session.header.utilities', id: 'patchcage.panel', order: 15, locale: 'patchcage', inject: () => ({ openPanel }) }, PatchCageHeaderAction)),
  'patchcage: chat header trigger')

  ctx.effect(() => extraSlots.inject('sidebar.footer.action', () =>
    extraSlots.register({ name: 'sidebar.footer.action', id: 'patchcage.artex-footer', order: 10, locale: 'patchcage' }, ArtexSidebarToggle)),
  'patchcage: sidebar ARTEX toggle')
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: panel, order: -10,
    locale: 'patchcage', label: () => ctx.locale.bind('patchcage')('title') }, PanelIcon)), 'patchcage: navigation')
  ctx.effect(() => ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name', priority: -10 }, Brand)), 'patchcage: brand')
  for (const name of ['sidebar.brand.mark', 'conversation.hero.brand.mark'] as const) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, priority: -10 }, PanelIcon)), `patchcage: ${name}`)
  }

  ctx.effect(() => extraSlots.inject('tool.call.toolview', () => {
    const disposers = PATCHCAGE_TOOL_KEYS.map(key =>
      extraSlots.register({ name: 'tool.call.toolview', key, locale: 'patchcage' }, PatchCageToolView))
    return () => { for (const dispose of disposers) dispose?.() }
  }), 'patchcage: tool views')
}
