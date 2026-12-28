import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import ts from 'typescript'
import React, { act } from 'react'

// Reuse the sibling checkout's installed DOM fixture; no browser or server.
const sibling = createRequire(new URL('../../../deepseek-harness/package.json', import.meta.url))
const local = createRequire(import.meta.url)
const react = new Map(['react', 'react/jsx-runtime', 'react-dom']
  .map(name => [name, local.resolve(name)]))
const { JSDOM } = sibling('jsdom')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('.js') && context.parentURL) {
      const target = new URL(specifier.slice(0, -3) + '.tsx', context.parentURL)
      if (existsSync(target)) return nextResolve(target.href, context)
      // Plain client modules are .ts; the .js specifier is the ESM spelling.
      const plain = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (existsSync(plain)) return nextResolve(plain.href, context)
    }
    return nextResolve(react.get(specifier) ?? specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true,
      source: `export default ${JSON.stringify(Object.fromEntries([...readFileSync(new URL(url), 'utf8')
        .matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(([, name]) => [name, name])))}` }
    if (/\.tsx?$/.test(url) && !url.endsWith('.d.ts')) return { format: 'module', shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext },
      }).outputText }
    return nextLoad(url, context)
  },
})

async function withDOM(run) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    { url: 'http://patchcage.test/', pretendToBeVisual: true })
  const previous = new Map(['window', 'document', 'navigator', 'Element', 'HTMLElement', 'ResizeObserver', 'localStorage',
    'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try { await run({ dom, root }) }
  finally {
    await act(async () => { root.unmount() })
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}
const button = text => [...document.querySelectorAll('button')].find(node => node.textContent === text)
const click = async node => { assert.ok(node); await act(async () => { node.click() }) }

test('chat agent chooser loads lazily, selects exact refs, restores normal, and follows the host', () => withDOM(async ({ root }) => {
  const { AgentSelector } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  const calls = []
  let selection = { selected: null }
  const ref = '/local/opencode/agent/nyx.md'
  let failure = false
  const render = () => act(async () => root.render(React.createElement(AgentSelector, {
    sessionId: 'owner', t: key => en[key], useProjection: () => selection,
    useAccess: () => true,
    invoke: async (session, request) => {
      calls.push({ session, request })
      return request.action === 'profiles' ? { ok: true, data: [
        { name: 'NYX', ref, description: 'Saved agent', recommended_for: [], source: 'collection' },
      ] } : failure ? { ok: false, error: { message: 'private backend error' } } : { ok: true, data: {} }
    },
  })))
  await render()
  assert.deepEqual(calls, [], 'Chat startup must not load profiles or invoke ARTEX')
  await click(document.querySelector('[aria-label="Agents / Jailbreaks"]'))
  await click([...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent === 'NYX'))
  assert.deepEqual(calls.at(-1), { session: 'owner', request: { action: 'select', ref } })
  selection = { selected: ref }; await render()
  assert.match(document.querySelector('[aria-label="Agents / Jailbreaks"]').textContent, /NYX/)
  await click(document.querySelector('[aria-label="Agents / Jailbreaks"]'))
  await click([...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent === en.normal))
  assert.deepEqual(calls.at(-1).request, { action: 'select', ref: null })
  failure = true
  await click(document.querySelector('[aria-label="Agents / Jailbreaks"]'))
  await click([...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent === 'NYX'))
  assert.equal(document.querySelector('[role="alert"]').textContent, en.agentFailed)
  assert.equal(document.body.textContent.includes('private backend error'), false)
}))

test('chat agent selection returns keyboard focus while persistence is pending', () => withDOM(async ({ dom, root }) => {
  const { AgentSelector } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  let finish
  await act(async () => root.render(React.createElement(AgentSelector, {
    sessionId: 'owner', t: key => en[key], useProjection: () => ({ selected: null }),
    invoke: async (_session, request) => request.action === 'profiles'
      ? { ok: true, data: [{ name: 'NYX', ref: 'nyx', description: '', recommended_for: [], source: 'fixture' }] }
      : new Promise(resolve => { finish = resolve }),
  })))
  const trigger = document.querySelector('[aria-label="Agents / Jailbreaks"]')
  act(() => { trigger.focus() })
  await click(trigger)
  const option = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent === 'NYX')
  act(() => {
    option.focus()
    option.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  })
  await act(async () => {})
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(trigger.getAttribute('aria-busy'), 'true')
  assert.ok(document.activeElement === trigger, 'Return keyboard focus before persistence finishes')
  assert.equal(trigger.disabled, false)
  await act(async () => finish({ ok: true, data: {} }))
  assert.equal(trigger.getAttribute('aria-busy'), 'false')
  assert.ok(document.activeElement === trigger, 'Keep keyboard focus after persistence succeeds')
}))

async function switcherEntry(call = () => assert.fail('Unexpected surface metadata request')) {
  const { apply, inject } = await import('../src/client/index.ts')
  assert.ok(inject.includes('connection'), 'Depend on the installed native Connection')
  const entries = []
  apply({
    effect: callback => callback(),
    inject: (_deps, callback) => callback({ get: () => undefined }),
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    connection: { rpc: { call } },
    locale: { register() {}, bind: () => key => key },
    slots: { inject: (_name, callback) => callback(), register: (options, Component) => {
      entries.push({ ...options, Component })
    } },
  })
  assert.deepEqual(entries.filter(entry => entry.name === 'main').map(entry => entry.key), ['patchcage'])
  assert.equal(entries.some(entry => entry.name === 'root'), false, 'Keep the native layout owner')
  const overlay = entries.find(entry => entry.name === 'shell.overlay')
  assert.equal(overlay?.id, 'patchcage.artex')
  assert.ok(entries.some(entry => entry.name === 'conversation.input.left' && entry.id === 'patchcage.agents'),
    'The agent chooser must appear in the native chat composer')
  return overlay
}

test('PatchCage branding uses native sidebar and home slots without replacing provider UI', () => withDOM(async ({ root }) => {
  const { apply } = await import('../src/client/index.ts')
  const { SidebarRoot } = await import('../node_modules/@deepseek-ai/dsh-client-ui-sidebar/src/client/SidebarRoot.tsx')
  const { HeroShell } = await import('../../../deepseek-harness/packages/client/ui-conversation/src/client/skeleton/EmptyHero.tsx')
  const entries = []
  apply({
    effect: callback => callback(),
    inject: (_deps, callback) => callback({ get: () => undefined }),
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    locale: { register() {}, bind: () => key => key },
    slots: { inject: (_name, callback) => callback(), register: (options, Component) => entries.push({ ...options, Component }) },
  })
  for (const name of ['sidebar.brand.name', 'sidebar.brand.mark', 'conversation.hero.brand.mark']) {
    assert.ok(entries.some(entry => entry.name === name), `Fill native ${name}`)
  }
  assert.equal(entries.some(entry => /provider|model|sign-in|settings.section/.test(entry.name)), false)
  const renderSlot = (name, props, options) => {
    const entry = entries.find(entry => entry.name === name)
    return entry ? React.createElement('span', { 'data-brand-slot': name }, React.createElement(entry.Component, entry.locale ? { ...props, t: key => key } : props))
      : options?.fallback ?? null
  }
  const render = collapsed => act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(SidebarRoot, { collapsed, width: collapsed ? 48 : 280, startSession() {}, toggleSidebar() {},
      selectPanel() {}, setPinned() {}, trackEntryClick() {}, usePanels: select => select([]),
      useEntryPins: select => select([]), useEntryActions: select => select(false), useShortcuts: select => select([]),
      usePanelInfo: select => select({ activePanelId: null }), t: key => key, renderSlot }),
    React.createElement(HeroShell, { t: key => key, renderSlot }))))
  await render(false)
  assert.ok(document.body.textContent.includes('PatchCage'))
  const sidebarMark = () => document.querySelector('[data-brand-slot="sidebar.brand.mark"] svg')
  const heroMark = document.querySelector('[data-brand-slot="conversation.hero.brand.mark"] svg')
  assert.equal(sidebarMark()?.getAttribute('width'), '24')
  assert.equal(heroMark?.getAttribute('width'), '34')
  assert.ok(heroMark?.classList.contains('fish'), 'Keep the native hero geometry class')
  const expandedMark = sidebarMark().outerHTML
  await render(true)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
  assert.equal(sidebarMark()?.outerHTML, expandedMark, 'Collapsed sidebar uses the same GUI mark')
  assert.equal(document.querySelector('[data-brand-slot="sidebar.brand.name"]'), null)
}))

test('root ARTEX switch covers the native frame without sessions and retains both applications', () => withDOM(async ({ dom, root }) => {
  const { Workspace } = await import('../src/client/Workspace.tsx')
  const { AppFrame } = await import('../node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.tsx')
  const { en } = await import('../src/client/locales.ts')
  const metadata = []
  const artexUrl = 'http://127.0.0.1:9143/original/'
  const overlay = await switcherEntry(async (...args) => {
    metadata.push(args)
    return { ok: true, value: { artexUrl } }
  })
  const t = key => en[key]
  for (const stylesheet of ['../src/client/workspace.module.css',
    '../node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.module.css']) {
    const style = document.createElement('style')
    style.textContent = readFileSync(new URL(stylesheet, import.meta.url), 'utf8').replace(/:global\(([^)]+)\)/g, '$1')
    document.head.append(style)
  }
  let sessions = { ids: [], byId: {} }
  let unmounts = 0
  let operation
  let panel = 'patchcage'
  const unavailable = () => { throw new Error('No navigation or provider calls in this fixture') }
  function Background() {
    React.useEffect(() => () => { unmounts++ }, [])
    return React.createElement(React.Fragment, null,
      React.createElement('input', { id: 'chat-draft', defaultValue: 'Keep this chat draft' }),
      React.createElement(Workspace, {
        useSessions: select => select(sessions), t, createSession: unavailable, openChat: unavailable, prompt: unavailable,
        invoke: (_session, request, signal) => new Promise(resolve => { operation = { request, signal, resolve } }),
      }))
  }
  const render = async () => act(async () => { root.render(React.createElement(AppFrame, {
    useStore: select => select({ layoutInfo: { sidebar: 280, viewportWidth: 1440, rightbar: null } }),
    useSessions: select => select(sessions), usePanelInfo: select => select({ activePanelId: panel }),
    actions: { setViewportWidth() {} }, t: key => key,
    renderSlot: name => name === 'shell.overlay'
      ? React.createElement(overlay.Component, { ...overlay.inject(), t })
      : name === 'main' ? (panel === 'patchcage' ? React.createElement(Background) : React.createElement('p', null, 'Settings'))
        : React.createElement('span', { 'data-native-column': name }, name),
  })) })
  await render()
  const toggle = document.querySelector('[role="switch"]')
  const surface = toggle.closest('[data-surface]')
  const nativeOverlay = document.querySelector('[data-shell-overlay]')
  const draft = document.getElementById('chat-draft')
  assert.equal(toggle.getAttribute('aria-label'), en.artexSwitch)
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.equal(document.querySelector('select').value, '', 'No selected session is needed')
  assert.equal(surface.parentElement, document.body, 'Portal above native fullscreen and floating pane stacking contexts')
  assert.equal(nativeOverlay.parentElement.contains(draft), true)
  assert.equal(surface.contains(draft), false, 'The overlay is outside the Harness main panel')
  assert.equal(metadata.length, 0, 'Chat startup makes no surface metadata request')
  assert.equal(document.querySelector('iframe'), null, 'Chat startup makes no ARTEX browser request')
  const style = element => dom.window.getComputedStyle(element)
  assert.equal(style(nativeOverlay).position, 'absolute')
  assert.equal(style(nativeOverlay).inset, '0px')
  assert.equal(style(surface).position, 'fixed')
  assert.ok(Number(style(surface).zIndex) > 60, 'Stay above native floating panes at layer 60')
  assert.equal(style(surface).inset, '0px')
  assert.equal(style(surface).pointerEvents, 'none', 'Harness remains clickable with ARTEX off')
  assert.equal(style(toggle.parentElement).pointerEvents, 'auto')
  draft.focus()
  await click(toggle)
  const iframe = document.querySelector('iframe')
  assert.equal(iframe.src, artexUrl)
  assert.equal(iframe.title, en.artexFrame)
  assert.deepEqual(metadata[0].slice(0, 3), ['/patchcage', 'surface', null])
  assert.ok(metadata[0][3] instanceof AbortSignal)
  assert.equal(document.activeElement, toggle, 'Native modal captures focus')
  await act(async () => { document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })) })
  assert.equal(document.activeElement, iframe, 'Native modal traps focus across the retained iframe')
  assert.equal(surface.dataset.surface, 'artex')
  assert.equal(surface.getAttribute('aria-modal'), 'true')
  assert.equal(iframe.parentElement.hidden, false)
  assert.equal(style(iframe.parentElement).inset, '40px 0 0')
  assert.equal(style(iframe.parentElement).pointerEvents, 'auto')
  assert.equal(style(iframe).width, '100%')
  assert.equal(style(iframe).height, '100%')
  assert.equal(style(toggle.parentElement).inset, '0 0 auto')
  iframe.contentWindow.history.replaceState({ task: 23 }, '', '/original/tasks/23')
  assert.equal(unmounts, 0)
  await click(toggle)
  assert.equal(document.activeElement, draft, 'Native modal restores Harness focus')
  assert.equal(document.getElementById('chat-draft'), draft)
  assert.equal(draft.value, 'Keep this chat draft')

  sessions = { ids: ['one'], byId: { one: { id: 'one', retainedBy: { mainView: 1 } } } }
  await render()
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(en.run))
  assert.equal(operation.request.action, 'run')
  for (const expected of [true, false, true, false]) {
    await click(toggle)
    assert.equal(toggle.getAttribute('aria-checked'), String(expected))
    assert.equal(document.querySelector('iframe'), iframe, 'Do not reload ARTEX navigation when switching')
    assert.equal(iframe.contentWindow.location.pathname, '/original/tasks/23')
    assert.equal(document.getElementById('chat-draft'), draft)
    assert.equal(operation.signal.aborted, false, 'Switching must not cancel the active sandbox')
    assert.equal(unmounts, 0)
  }
  await act(async () => { operation.resolve({ ok: true }) })
  assert.equal(button(en.run).disabled, false)
  assert.ok(document.getElementById('patchcage-mode-sandbox-panel'))
  panel = 'settings'
  await render()
  assert.equal(document.querySelector('[role="switch"]'), toggle, 'Root switch survives native main-panel navigation')
  assert.equal(document.querySelector('iframe'), iframe)
  await click(toggle)
  await act(async () => { document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  assert.equal(toggle.getAttribute('aria-checked'), 'false', 'Use native modal keyboard handling')
  assert.equal(metadata.length, 4, 'Only explicit openings refresh metadata')
}))

test('native surface metadata rejects malformed, unsafe, and failed replies with sanitized errors', () => withDOM(async ({ root }) => {
  const { en } = await import('../src/client/locales.ts')
  let reply
  let failure
  let calls = 0
  const overlay = await switcherEntry(async (channel, endpoint, payload, signal) => {
    calls++
    assert.deepEqual([channel, endpoint, payload], ['/patchcage', 'surface', null])
    assert.ok(signal instanceof AbortSignal)
    if (failure) throw failure
    return reply
  })
  const props = overlay.inject()
  for (const artexUrl of ['', 42, '/relative', 'broken', 'javascript:alert(1)', 'ftp://localhost/',
    'https://name:password@localhost/', 'https://localhost/?token=secret', 'https://localhost/#secret']) {
    reply = { ok: true, value: { artexUrl } }
    await assert.rejects(props.getArtexUrl(new AbortController().signal), { message: en.artexUnavailable })
  }
  for (reply of [undefined, null, {}, { ok: true }, { ok: true, value: null }, { ok: true, value: {} },
    { ok: true, value: 'http://artex.test/' }, { ok: 'true', value: { artexUrl: 'http://artex.test/' } },
    { ok: false, error: { code: 'fixture/config', message: 'private configuration', details: { private: true } } }]) {
    await assert.rejects(props.getArtexUrl(new AbortController().signal), { message: en.artexUnavailable })
  }
  failure = new Error('transport contains private configuration')
  await assert.rejects(props.getArtexUrl(new AbortController().signal), { message: en.artexUnavailable })
  const beforeRender = calls
  await act(async () => { root.render(React.createElement(overlay.Component, { ...props, t: key => en[key] })) })
  assert.equal(calls, beforeRender)
  await click(document.querySelector('[role="switch"]'))
  assert.equal(document.querySelector('[role="alert"]').textContent, en.artexUnavailable)
  assert.equal(document.querySelector('iframe'), null)
  failure = undefined
  reply = { ok: true, value: { artexUrl: 'file:///invalid' } }
  await click(button(en.retry))
  assert.equal(document.querySelector('[role="alert"]').textContent, en.artexUnavailable)
  assert.equal(document.querySelector('iframe'), null)
  reply = { ok: true, value: { artexUrl: 'https://artex.test:9494/original/' } }
  await click(button(en.retry))
  assert.equal(document.querySelector('[role="alert"]'), null)
  assert.equal(document.querySelector('iframe').src, reply.value.artexUrl)
  assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'true')
}))

test('ARTEX browser selection uses only the fixed native login route without a password or token', () => withDOM(async () => {
  let reply = { ok: true, value: { artexUrl: 'http://127.0.0.1:8787/', artexLoginUrl: '/api/patchcage/artex-login' } }
  const overlay = await switcherEntry(async () => reply)
  const props = overlay.inject()
  assert.equal(await props.getArtexUrl(new AbortController().signal), 'http://patchcage.test/api/patchcage/artex-login')
  for (const artexLoginUrl of ['https://other.test/', '//other.test/', '/api/patchcage/artex-login?token=private', 42]) {
    reply = { ok: true, value: { artexUrl: 'http://127.0.0.1:8787/', artexLoginUrl } }
    await assert.rejects(props.getArtexUrl(new AbortController().signal))
  }
}))

test('explicit openings refresh URLs while Retry reloads even an unchanged URL', () => withDOM(async ({ root }) => {
  const { en } = await import('../src/client/locales.ts')
  let artexUrl = 'http://artex.test:9143/original/'
  let failure = false
  let calls = 0
  const overlay = await switcherEntry(async () => {
    calls++
    return failure ? { ok: false, error: { code: 'fixture/config', message: 'private', details: {} } }
      : { ok: true, value: { artexUrl } }
  })
  const render = () => act(async () => { root.render(React.createElement(overlay.Component, { ...overlay.inject(), t: key => en[key] })) })
  await render()
  const toggle = document.querySelector('[role="switch"]')
  await click(toggle)
  const original = document.querySelector('iframe')
  original.contentWindow.history.replaceState({ task: 23 }, '', '/original/tasks/23')
  await click(toggle)
  artexUrl = 'https://discovered.test:9494/ui/'
  await render()
  assert.equal(calls, 1, 'No background refresh on metadata or render changes')
  assert.equal(original.src, 'http://artex.test:9143/original/')
  assert.equal(original.contentWindow.location.pathname, '/original/tasks/23')
  await click(toggle)
  assert.equal(calls, 2)
  assert.equal(document.querySelector('iframe'), original, 'Navigate the retained iframe on changed metadata')
  assert.equal(original.src, artexUrl)
  original.contentWindow.history.replaceState({ task: 42 }, '', '/ui/tasks/42')
  await click(toggle)
  await click(toggle)
  assert.equal(calls, 3)
  assert.equal(document.querySelector('iframe'), original)
  assert.equal(original.contentWindow.location.pathname, '/ui/tasks/42', 'Unchanged metadata preserves navigation')
  await click(button(en.retry))
  const reloaded = document.querySelector('iframe')
  assert.equal(calls, 4)
  assert.notEqual(reloaded, original, 'Retry forces a reload even with unchanged metadata')
  assert.equal(reloaded.src, artexUrl)
  assert.equal(reloaded.contentWindow.location.pathname, '/ui/')
  failure = true
  await click(toggle)
  await click(toggle)
  assert.equal(document.querySelector('[role="alert"]').textContent, en.artexUnavailable)
  assert.equal(document.querySelector('iframe'), reloaded, 'Metadata failure retains the existing frame')
  failure = false
  artexUrl = 'http://recovered.test:9555/'
  await click(button(en.retry))
  assert.equal(calls, 6)
  assert.equal(document.querySelector('[role="alert"]'), null)
  assert.notEqual(document.querySelector('iframe'), reloaded)
  assert.equal(document.querySelector('iframe').src, artexUrl)
}))

test('surface cancellation, superseding Retry, and unload ignore late native replies', () => withDOM(async ({ root }) => {
  const { en } = await import('../src/client/locales.ts')
  const pending = []
  const overlay = await switcherEntry((_channel, _endpoint, _payload, signal) => new Promise((resolve, reject) => {
    pending.push({ signal, resolve, reject })
  }))
  const props = overlay.inject()
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(props.getArtexUrl(cancelled.signal), { name: 'AbortError' })
  assert.equal(pending.length, 0, 'Already cancelled requests do not call native RPC')
  const render = () => act(async () => { root.render(React.createElement(overlay.Component, { ...props, t: key => en[key] })) })
  const answer = (request, artexUrl) => act(async () => { request.resolve({ ok: true, value: { artexUrl } }) })
  await render()
  let toggle = document.querySelector('[role="switch"]')
  await click(toggle)
  const first = pending.at(-1)
  await click(toggle)
  assert.equal(first.signal.aborted, true)
  await answer(first, 'http://late.test/')
  assert.equal(document.querySelector('iframe'), null, 'A hidden selection cannot mount a late frame')
  await click(toggle)
  const superseded = pending.at(-1)
  await click(button(en.retry))
  assert.equal(superseded.signal.aborted, true)
  const retry = pending.at(-1)
  await answer(retry, 'https://current.test:9555/')
  const iframe = document.querySelector('iframe')
  await act(async () => { superseded.reject(new Error('late private failure')) })
  assert.equal(document.querySelector('[role="alert"]'), null)
  assert.equal(document.querySelector('iframe'), iframe)
  await click(toggle)
  await click(toggle)
  const stale = pending.at(-1)
  await click(button(en.retry))
  await answer(pending.at(-1), 'https://newest.test/')
  const newest = document.querySelector('iframe')
  await answer(stale, 'http://stale.test/')
  assert.equal(document.querySelector('iframe'), newest)
  assert.equal(newest.src, 'https://newest.test/')
  await click(button(en.retry))
  const unloaded = pending.at(-1)
  await act(async () => { root.render(null) })
  assert.equal(unloaded.signal.aborted, true)
  await render()
  toggle = document.querySelector('[role="switch"]')
  await answer(unloaded, 'http://unloaded.test/')
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.equal(document.querySelector('iframe'), null, 'An unloaded switch cannot update its replacement')
  assert.equal(pending.length, 6, 'Remount does not request metadata')
}))

test('ARTEX switch keeps native modal focus and foreground Escape ownership', () => withDOM(async ({ dom, root }) => {
  const { en } = await import('../src/client/locales.ts')
  const { Modal, isBehindModal } = await import('@deepseek-ai/dsh-client-ui-primitives')
  const overlay = await switcherEntry(async () => ({ ok: true, value: { artexUrl: 'http://artex.test/' } }))
  let openNative
  function Fixture() {
    const [open, setOpen] = React.useState(false)
    openNative = () => setOpen(true)
    return React.createElement(React.Fragment, null,
      React.createElement('input', { id: 'native-draft' }),
      React.createElement(overlay.Component, { ...overlay.inject(), t: key => en[key] }),
      React.createElement(Modal, { open, onClose: () => setOpen(false), title: 'Native confirmation', closeLabel: 'Close confirmation' },
        React.createElement('input', { id: 'native-confirmation', 'data-modal-autofocus': true })))
  }
  const escape = () => act(async () => { document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await act(async () => { root.render(React.createElement(Fixture)) })
  const draft = document.getElementById('native-draft')
  const toggle = document.querySelector('[role="switch"]')
  toggle.focus()
  await click(toggle)
  assert.equal(isBehindModal(draft), true)
  assert.ok(document.activeElement === toggle)
  await act(async () => { openNative() })
  assert.ok(document.activeElement === document.getElementById('native-confirmation'))
  assert.equal(isBehindModal(toggle), true)
  await escape()
  assert.equal(document.getElementById('native-confirmation'), null)
  assert.equal(toggle.getAttribute('aria-checked'), 'true', 'Only the foreground native modal closes')
  assert.ok(document.activeElement === toggle)
  await escape()
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.ok(document.activeElement === toggle, 'Return focus to the invoking switch')
  assert.equal(isBehindModal(draft), false)
}))

test('Workspace retains ARTEX bridge controls; busy navigation waits for completion or Cancel', () => withDOM(async ({ root }) => {
  const { Workspace } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  const calls = []
  let navigations = 0
  let creations = 0
  let mounted = true
  const unmount = () => { root.unmount(); mounted = false }
  const sessions = { ids: ['one', 'two'], byId: {
    one: { title: 'One', retainedBy: { mainView: 1 } }, two: { title: 'Two', retainedBy: {} },
  } }
  try {
    await act(async () => { root.render(React.createElement(Workspace, {
      useSessions: select => select(sessions), t: key => en[key],
      createSession: () => { creations++; unmount() },
      openChat: () => { navigations++; unmount() },
      prompt: async () => { throw new Error('No provider calls in this fixture') },
      invoke: (session, request, signal) => new Promise(resolve => { calls.push({ session, request, signal, resolve }) }),
    })) })
    await click(document.getElementById('patchcage-mode-artex'))
    assert.equal(calls.at(-1).request.operation, 'status')
    await act(async () => { calls.at(-1).resolve({ ok: true, data: { url: 'http://127.0.0.1:8787/' } }) })
    assert.equal(document.querySelector('iframe'), null)
    assert.ok(button(en.status))
    assert.ok(button(en.tasks))
    assert.ok(button(en.createTask))
    assert.ok(button(en.pause))
    assert.ok(button(en.resume))
    assert.ok(button(en.convert))
    await click(button(en.convert))
    const exporting = calls.at(-1)
    assert.equal(exporting.request.operation, 'export')
    await click(button(en.openChat))
    assert.equal(navigations, 0)
    assert.equal(exporting.signal.aborted, false)
    assert.equal(button(en.newSession).disabled, true)
    await act(async () => { exporting.resolve({ ok: true }) })
    await click(document.getElementById('patchcage-mode-sandbox'))
    for (const cancel of [false, true]) {
      await click(button(en.run))
      const operation = calls.at(-1)
      assert.equal(operation.request.action, 'run')
      await click(button(en.openChat))
      assert.equal(navigations, 0, 'Open chat must not unmount an active sandbox/export')
      await click(button(en.newSession))
      assert.equal(creations, 0)
      assert.equal(document.querySelector('select').disabled, true)
      assert.equal(operation.signal.aborted, false)
      assert.equal(button(en.cancel).disabled, false)
      for (const tab of document.querySelectorAll('[role="tab"]')) assert.equal(tab.disabled, true)
      await click(document.getElementById('patchcage-mode-rea'))
      assert.ok(document.getElementById('patchcage-mode-sandbox-panel'))
      if (cancel) {
        await click(button(en.cancel))
        assert.equal(operation.signal.aborted, true)
        assert.equal(button(en.openChat).disabled, true, 'Wait for cancellation teardown to settle')
      }
      await act(async () => { operation.resolve({ ok: true, data: { completed: true } }) })
      assert.equal(button(en.openChat).disabled, false)
      assert.equal(button(en.newSession).disabled, false)
      assert.equal(document.querySelector('select').disabled, false)
    }
    await click(button(en.run))
    await act(async () => { unmount() })
    assert.equal(calls.at(-1).signal.aborted, true, 'Native navigation/disposal must still cancel owned work')
    await act(async () => { calls.at(-1).resolve({ ok: true }) })
  } finally {
    if (mounted) await act(async () => { unmount() })
  }
}))

const sandboxExport = (data = {}) => ({ ok: true, data: {
  ok: true, action: 'export', finding_yaml: '/fixture/output/converted.finding.yml',
  manifest_path: '/fixture/output/returned-manifest.yml', sandbox_ready: false, ...data,
} })

const withSandboxPreparation = (run, { prompt, openChat } = {}) => withDOM(async ({ dom, root }) => {
  const { Workspace } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  const calls = []
  const sessions = { ids: ['one', 'two'], byId: {
    one: { title: 'One', retainedBy: { mainView: 1 } }, two: { title: 'Two', retainedBy: {} },
  } }
  // Distinct labels expose hard-coded English, including the new preparation action.
  const t = key => `Localized: ${en[key] ?? key}`
  const unavailable = () => assert.fail('Preparation must not create sessions, navigate, or prompt')
  const render = () => act(async () => { root.render(React.createElement(Workspace, {
    useSessions: select => select(sessions), t, createSession: unavailable, openChat: openChat ?? unavailable,
    prompt: prompt ?? unavailable,
    invoke: (session, request, signal) => new Promise((resolve, reject) => {
      calls.push({ session, request, signal, resolve, reject })
    }),
  })) })
  const input = key => [...document.querySelectorAll('label')]
    .find(node => node.textContent === t(key))?.querySelector('input, textarea')
  const fill = async (key, value) => {
    const node = input(key)
    assert.ok(node, `Missing ${key} input`)
    const proto = node.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value)
      node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
  }
  const answer = (call, reply = { ok: true }) => act(async () => { call.resolve(reply) })
  const artex = async () => {
    await click(document.getElementById('patchcage-mode-artex'))
    assert.deepEqual(calls.at(-1).request, { action: 'artex', operation: 'status' })
    await answer(calls.at(-1))
  }
  const convert = async () => {
    await click(button(t('convert')))
    assert.equal(calls.at(-1).request.operation, 'export')
    return calls.at(-1)
  }
  const prepare = () => button(t('prepareSandbox'))
  const panel = () => document.getElementById('patchcage-mode-artex-panel')
  await render()
  await artex()
  await run({ dom, root, en, t, calls, sessions, render, input, fill, answer, artex, convert, prepare, panel })
})

test('Sandbox preparation copies the submitted repository and returned paths without running or changing model settings', () => withSandboxPreparation(async ({ en, t, calls, input, fill, answer, convert, prepare, panel }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  const settings = { provider: 'fixture-provider', model: 'fixture-model',
    endpoint: 'https://fixture.invalid/v1', instructions: 'Keep these instructions' }
  for (const [key, value] of Object.entries(settings)) await fill(key, value)
  await click(document.getElementById('patchcage-mode-artex'))
  await answer(calls.at(-1))
  await fill('repo', '/fixture/submitted repo')
  await fill('manifest', '/fixture/input-manifest.yml')
  await fill('findingId', '42')
  await fill('source', 'src/example.py')
  const exporting = await convert()
  assert.deepEqual(exporting.request, { action: 'artex', operation: 'export', finding_id: 42,
    file_path: 'src/example.py', repo: '/fixture/submitted repo', manifest: '/fixture/input-manifest.yml' })
  await fill('repo', '/fixture/later edit')
  const reply = sandboxExport()
  await answer(exporting, reply)
  assert.ok(panel(), 'Conversion stays in ARTEX until Prepare Sandbox is clicked')
  assert.ok(prepare(), 'Successful conversion offers a localized Prepare Sandbox button')
  assert.equal(en.prepareSandbox, 'Prepare Sandbox')
  assert.ok(panel().textContent.includes(reply.data.finding_yaml), 'Show the returned finding outside raw results')
  assert.ok(panel().textContent.includes(reply.data.manifest_path), 'Show the returned manifest outside raw results')
  const before = calls.length
  prepare().focus()
  await click(prepare())
  assert.ok(document.getElementById('patchcage-mode-sandbox-panel'))
  assert.equal(document.activeElement.id, 'patchcage-mode-sandbox', 'Keep keyboard focus on the selected Sandbox tab')
  for (const [key, value] of Object.entries({ repo: '/fixture/submitted repo',
    manifest: reply.data.manifest_path, finding: reply.data.finding_yaml, ...settings })) {
    assert.equal(input(key).value, value, `Preserve ${key}`)
  }
  assert.equal(calls.length, before, 'Preparation performs no backend calls')
  await click(button(t('run')))
  assert.equal(calls.length, before + 1, 'Only an explicit Run starts the sandbox')
  assert.deepEqual(calls.at(-1).request, { action: 'run', repo: '/fixture/submitted repo',
    manifest: reply.data.manifest_path, finding: reply.data.finding_yaml, provider: settings.provider,
    model_id: settings.model, model_endpoint: settings.endpoint, instructions: settings.instructions })
  await answer(calls.at(-1))
}))

for (const [name, finding, manifest] of [
  ['POSIX spaces and Unicode', '/fixture/研究 repo/finding 42.yml', '/fixture/manifest 你好.yml'],
  ['Windows drive', 'C:\\fixture repo\\finding.yml', 'D:/manifests/returned.yml'],
  ['UNC', '\\\\server\\share\\finding.yml', '\\\\server\\share\\manifest.yml'],
]) test(`Sandbox preparation accepts ${name} absolute paths unchanged`, () => withSandboxPreparation(async ({ calls, fill, answer, convert, prepare, input }) => {
  await fill('repo', '/fixture/repo')
  await answer(await convert(), sandboxExport({ finding_yaml: finding, manifest_path: manifest }))
  assert.ok(prepare(), `Accept valid ${name} paths even when sandbox_ready is false`)
  const before = calls.length
  await click(prepare())
  assert.equal(input('finding').value, finding)
  assert.equal(input('manifest').value, manifest)
  assert.equal(calls.length, before)
}))

test('Sandbox preparation clears on conversion start and rejects failed or malformed replies', () => withSandboxPreparation(async ({ answer, convert, prepare }) => {
  await answer(await convert(), sandboxExport())
  assert.ok(prepare(), 'Seed a successful preparation before replacing it')
  const valid = sandboxExport()
  const invalid = [
    ['outer failure', { ...valid, ok: false }],
    ['outer success must be boolean', { ...valid, ok: 'true' }],
    ['inner failure', sandboxExport({ ok: false })],
    ['inner success must be boolean', sandboxExport({ ok: 'true' })],
    ['wrong action', sandboxExport({ action: 'run' })],
    ['missing manifest', { ok: true, data: { ok: true, action: 'export', finding_yaml: '/finding.yml' } }],
    ['empty finding', sandboxExport({ finding_yaml: '' })],
    ['non-string manifest', sandboxExport({ manifest_path: 42 })],
    ['relative finding', sandboxExport({ finding_yaml: 'relative/finding.yml' })],
    ['drive-relative manifest', sandboxExport({ manifest_path: 'C:manifest.yml' })],
    ['root-relative Windows finding', sandboxExport({ finding_yaml: '\\finding.yml' })],
    ['NUL in finding', sandboxExport({ finding_yaml: '/finding\0.yml' })],
    ['CR in manifest', sandboxExport({ manifest_path: '/manifest\r.yml' })],
    ['LF in finding', sandboxExport({ finding_yaml: '/finding\n.yml' })],
    ['no data object', { ok: true, data: [] }],
  ]
  for (const [name, reply] of invalid) {
    const pending = await convert()
    assert.equal(prepare(), undefined, `Clear preparation before ${name} settles`)
    await answer(pending, reply)
    assert.equal(prepare(), undefined, `Reject ${name}`)
  }
  await answer(await convert(), sandboxExport())
  assert.ok(prepare(), 'A later valid conversion can prepare again')
  const failing = await convert()
  assert.equal(prepare(), undefined)
  await act(async () => { failing.reject(new Error('Fixture conversion failed')) })
  assert.equal(prepare(), undefined, 'Transport errors cannot restore the previous preparation')
}))

test('Sandbox preparation is unavailable on another session and cannot change its form', () => withSandboxPreparation(async ({ dom, t, calls, answer, convert, prepare, input }) => {
  await answer(await convert(), sandboxExport())
  assert.ok(prepare(), 'The originating session owns the preparation')
  const before = calls.length
  await act(async () => {
    const select = document.querySelector('select')
    select.value = 'two'
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  assert.equal(document.querySelector('select').value, 'two')
  assert.equal(prepare(), undefined, 'Do not show the originating session draft on another session')
  await click(document.getElementById('patchcage-mode-sandbox'))
  assert.equal(input('finding').value, '', 'Switching sessions cannot apply a preparation')
  assert.equal(input('manifest').value, '')
  assert.ok(button(t('run')))
  assert.equal(calls.length, before, 'Session selection and form inspection make no backend calls')
}))

test('Sandbox preparation ignores conversion replies after the originating session changes', () => withSandboxPreparation(async ({ sessions, render, answer, convert, prepare }) => {
  const pending = await convert()
  assert.equal(pending.session, 'one')
  sessions.byId.one.retainedBy.mainView = 0
  sessions.byId.two.retainedBy.mainView = 1
  await render()
  assert.equal(document.querySelector('select').value, 'two')
  await answer(pending, sandboxExport())
  assert.equal(prepare(), undefined, 'A late result cannot create a draft for the new session')
  sessions.byId.one.retainedBy.mainView = 1
  sessions.byId.two.retainedBy.mainView = 0
  await render()
  assert.equal(prepare(), undefined, 'Returning to the owner cannot revive a discarded late result')
}))

test('Sandbox preparation cancellation discards late success and permits a fresh conversion', () => withSandboxPreparation(async ({ t, answer, convert, prepare, panel }) => {
  await answer(await convert(), sandboxExport())
  assert.ok(prepare())
  const cancelled = await convert()
  assert.equal(prepare(), undefined, 'The new conversion clears the old draft immediately')
  await click(button(t('cancel')))
  assert.equal(cancelled.signal.aborted, true)
  await answer(cancelled, sandboxExport({ finding_yaml: '/fixture/cancelled.finding.yml' }))
  assert.equal(prepare(), undefined, 'Cancelled success must not create or restore a draft')
  await answer(await convert(), sandboxExport({ finding_yaml: '/fixture/fresh.finding.yml' }))
  assert.ok(prepare())
  assert.ok(panel().textContent.includes('/fixture/fresh.finding.yml'))
  assert.equal(panel().textContent.includes('/fixture/cancelled.finding.yml'), false)
}))

test('Sandbox preparation ignores an unmounted conversion completing after a replacement mounts', () => withSandboxPreparation(async ({ root, render, artex, answer, convert, prepare }) => {
  const unloaded = await convert()
  await act(async () => { root.render(null) })
  assert.equal(unloaded.signal.aborted, true)
  await render()
  await artex()
  await answer(unloaded, sandboxExport())
  assert.equal(prepare(), undefined, 'A disposed workspace cannot prepare its replacement')
}))

const sandboxTerminal = (data = {}) => ({ event_type: 'result', status: 'check_passed',
  detail: 'Baseline expectations hold', run_dir: '/fixture/check-1', evidence_path: '/fixture/check-1/evidence.json',
  checks: [{ name: 'security_scan', status: 'failed', exit_code: 1, duration_ms: 123,
    summary: 'Known finding reproduced', stage: 'baseline', attempt: 1,
    expectation: 'finding_present', expectation_met: true }], ...data })
const finalSummary = () => document.getElementById('patchcage-final')?.closest('section')

for (const [name, mode, rejects] of [
  ['ARTEX result', 'artex', false],
  ['Check result', 'sandbox', false],
  ['operation error', 'sandbox', true],
  ['REA prompt rejection', 'rea', true],
]) for (const navigation of ['explicit session selection', 'native current-session change']) {
  test(`Chat-owned raw results: ${name} follows its owner through ${navigation}`, () => {
    const prompts = []
    return withSandboxPreparation(async ({ dom, t, calls, sessions, render, fill, answer }) => {
      if (mode !== 'artex') await click(document.getElementById(`patchcage-mode-${mode}`))
      if (mode === 'rea') await fill('reaPrompt', 'Inspect the offline fixture')
      await click(button(t(mode === 'rea' ? 'send' : mode === 'artex' ? 'status' : 'checkSandbox')))
      const pending = mode === 'rea' ? prompts.at(-1) : calls.at(-1)
      assert.equal(pending.session, 'one')
      const message = `Fixture ${name} belongs to chat One`
      const reply = { ok: true, data: mode === 'sandbox'
        ? sandboxTerminal({ detail: message }) : { message } }
      if (rejects) await act(async () => { pending.reject(new Error(message)) })
      else await answer(pending, reply)
      const expected = rejects ? `${mode === 'rea' ? 'Error: ' : ''}${message}` : JSON.stringify(reply, null, 2)
      const raw = () => [...document.querySelectorAll('details')]
        .find(node => node.querySelector('summary')?.textContent === t('result'))
      assert.equal(raw()?.open, false, 'Raw JSON starts collapsed inside a secondary disclosure')
      assert.equal(raw().querySelector('pre').textContent, expected)
      const before = calls.length + prompts.length
      for (const id of ['two', 'one']) {
        if (navigation === 'explicit session selection') {
          await act(async () => {
            const select = document.querySelector('select')
            select.value = id
            select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
          })
        } else {
          sessions.byId.one.retainedBy.mainView = Number(id === 'one')
          sessions.byId.two.retainedBy.mainView = Number(id === 'two')
          await render()
        }
        assert.equal(document.querySelector('select').value, id)
        assert.equal(raw()?.querySelector('pre').textContent, id === 'one' ? expected : undefined,
          id === 'one' ? 'Returning to the owner restores the still-current result'
            : 'Another chat must not display the owner’s raw result')
        assert.equal(document.body.textContent.includes(message), id === 'one')
        assert.equal(calls.length + prompts.length, before, 'Session changes issue no new command or prompt')
      }
    }, { prompt: (session, text) => new Promise((resolve, reject) => {
      prompts.push({ session, text, resolve, reject })
    }) })
  })
}

test('REA submission reserves the operation before awaiting admission and never retries a rejected send', () => {
  const prompts = []
  return withSandboxPreparation(async ({ t, calls, fill }) => {
    await click(document.getElementById('patchcage-mode-rea'))
    await fill('reaPrompt', 'Inspect the offline fixture')
    const before = calls.length
    await act(async () => { button(t('send')).click(); button(t('send')).click() })
    assert.equal(prompts.length, 1, 'One pending submission must admit only one prompt')
    assert.equal(calls.length, before, 'REA uses native prompt admission, not the backend command')
    assert.equal(button(t('send')).disabled, true)
    assert.equal(document.querySelector('select').disabled, true)
    assert.equal(button(t('openChat')).disabled, true)
    await act(async () => { prompts[0].reject(new Error('Admission outcome is uncertain')) })
    assert.equal(prompts.length, 1, 'A rejected send must not be replayed')
    assert.equal(button(t('send')).disabled, false)
    assert.match(document.querySelector('details pre').textContent, /Admission outcome is uncertain/)
  }, { prompt: (session, text) => new Promise((resolve, reject) => prompts.push({ session, text, resolve, reject })) })
})

for (const navigation of ['session change', 'unmount', 'cancel']) {
  test(`REA admission completing after ${navigation} cannot navigate back to its originating chat`, () => {
    const prompts = []
    const opened = []
    return withSandboxPreparation(async ({ root, t, sessions, render, fill }) => {
      await click(document.getElementById('patchcage-mode-rea'))
      await fill('reaPrompt', 'Inspect the offline fixture')
      await click(button(t('send')))
      assert.equal(prompts[0].session, 'one')
      if (navigation === 'session change') {
        sessions.byId.one.retainedBy.mainView = 0
        sessions.byId.two.retainedBy.mainView = 1
        await render()
      } else if (navigation === 'unmount') await act(async () => { root.unmount() })
      else await click(button(t('cancel')))
      await act(async () => { prompts[0].resolve() })
      assert.deepEqual(opened, [], 'Stale or cancelled admission cannot take over navigation')
      assert.equal(prompts.length, 1, 'Changing the view must not replay the prompt')
    }, {
      prompt: (session, text) => new Promise(resolve => prompts.push({ session, text, resolve })),
      openChat: session => opened.push(session),
    })
  })
}

test('REA admission opens its originating chat once when that view is still current', () => {
  const prompts = []
  const opened = []
  return withSandboxPreparation(async ({ t, fill }) => {
    await click(document.getElementById('patchcage-mode-rea'))
    await fill('reaPrompt', 'Inspect the offline fixture')
    await click(button(t('send')))
    await act(async () => { prompts[0].resolve() })
    assert.deepEqual(opened, ['one'])
  }, {
    prompt: (session, text) => new Promise(resolve => prompts.push({ session, text, resolve })),
    openChat: session => opened.push(session),
  })
})

test('compact workspace navigation preserves mode actions and locks during an operation', () => withSandboxPreparation(async ({ dom, calls, t, answer }) => {
  const select = document.getElementById('patchcage-mode-select')
  assert.ok(select, 'Provide a compact alternative to the five wide tabs')
  assert.equal(select.getAttribute('aria-label'), t('workspaceMode'))
  assert.deepEqual([...select.options].map(option => option.value), ['profiles', 'forge', 'sandbox', 'artex', 'rea'])
  const change = value => act(async () => {
    select.value = value
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  const before = calls.length
  await change('sandbox')
  assert.ok(document.getElementById(select.getAttribute('aria-controls')))
  assert.ok(document.getElementById('patchcage-mode-sandbox-panel'))
  assert.equal(calls.length, before, 'Navigation alone must not start Sandbox')
  await click(button(t('checkSandbox')))
  const pending = calls.at(-1)
  assert.equal(select.disabled, true)
  for (const tab of document.querySelectorAll('[role="tab"]')) assert.equal(tab.disabled, true)
  await click(button(t('cancel')))
  assert.equal(pending.signal.aborted, true)
  await answer(pending)
  assert.equal(select.disabled, false)
  await change('profiles')
  assert.deepEqual(calls.at(-1).request, { action: 'profiles' })
  await answer(calls.at(-1), { ok: true, data: [] })
  await change('artex')
  assert.deepEqual(calls.at(-1).request, { action: 'artex', operation: 'status' })
  await answer(calls.at(-1))
  const after = calls.length
  await change('rea')
  assert.ok(document.getElementById('patchcage-mode-rea-panel'))
  assert.equal(calls.length, after, 'Opening REA must not send a prompt')
  await change('forge')
  assert.deepEqual(calls.at(-1).request, { action: 'forge-bank' })
  await answer(calls.at(-1), { ok: true, data: { version: '1.0', probes: [] } })
  assert.ok(document.getElementById('patchcage-mode-forge-panel'))
}))

test('Sandbox explains supported model accounts beside Run without changing model settings', () => withSandboxPreparation(async ({ calls, t }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  const run = button(t('run'))
  const guidance = document.getElementById(run.getAttribute('aria-describedby'))
  assert.ok(guidance, 'Describe the model limits before the Run action')
  assert.equal(guidance.textContent, t('sandboxModelsHint'))
  const { en } = await import('../src/client/locales.ts')
  assert.match(en.sandboxModelsHint, /API.key/)
  assert.match(en.sandboxModelsHint, /Chat Completions/)
  assert.match(en.sandboxModelsHint, /OAuth/)
  assert.match(en.sandboxModelsHint, /Check Sandbox does not use a model/)
  assert.ok(calls.every(call => call.request.action === 'profiles' || call.request.action === 'artex'),
    'Reading guidance must not invoke a model or change settings')
}))

test('Check Sandbox sends only submitted paths, preserves model fields, and never runs or exports automatically', () => withSandboxPreparation(async ({ calls, t, fill, input, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  const paths = { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml' }
  const model = { provider: 'fixture-provider', model: 'fixture-model', endpoint: 'https://fixture.invalid/v1', instructions: 'Keep instructions' }
  for (const [key, value] of Object.entries({ ...paths, ...model })) await fill(key, value)
  const before = calls.length
  await click(button(t('checkSandbox')))
  const pending = calls.at(-1)
  assert.equal(pending.session, 'one')
  assert.deepEqual(pending.request, { action: 'check', ...paths })
  assert.equal(button(t('checkSandbox')).disabled, true)
  assert.equal(button(t('run')).disabled, true)
  await click(button(t('checkSandbox')))
  await click(button(t('run')))
  assert.equal(calls.length, before + 1, 'Busy buttons cannot start another operation')
  await fill('repo', '/fixture/edited-after-check')
  await answer(pending, { ok: true, data: sandboxTerminal() })
  assert.ok(finalSummary())
  assert.equal(calls.length, before + 1, 'Successful checks do not trigger Run or export')
  for (const [key, value] of Object.entries(model)) assert.equal(input(key).value, value)
  await click(button(t('run')))
  assert.equal(finalSummary(), undefined, 'An explicit Run clears the previous check summary')
  assert.deepEqual(calls.at(-1).request, { action: 'run', ...paths, repo: '/fixture/edited-after-check',
    provider: model.provider, model_id: model.model, model_endpoint: model.endpoint, instructions: model.instructions })
  await answer(calls.at(-1), { ok: true, data: sandboxTerminal({ status: 'awaiting_approval' }) })
}))

test('FINAL summary separates expected scanner failure from the host verdict and retains raw evidence', () => withSandboxPreparation(async ({ calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(t('checkSandbox')))
  const reply = { ok: true, data: sandboxTerminal() }
  await answer(calls.at(-1), reply)
  const summary = finalSummary()
  assert.ok(summary)
  assert.equal(summary.getAttribute('aria-labelledby'), 'patchcage-final')
  assert.equal(summary.getAttribute('aria-live'), 'polite')
  for (const text of ['check_passed', reply.data.detail, reply.data.run_dir, reply.data.evidence_path]) assert.ok(summary.textContent.includes(text))
  assert.deepEqual([...summary.querySelectorAll('thead th')].map(node => node.textContent),
    ['stage', 'attempt', 'check', 'expected', 'hostVerdict', 'duration', 'rawStatus', 'exitCode', 'checkSummary'].map(t))
  const cells = [...summary.querySelector('tbody tr').cells]
  assert.deepEqual(cells.map(node => node.textContent), [t('baseline'), '1', 'security_scan', t('finding_present'),
    t('expectationMet'), '123 ms', 'failed', '1', `${t('viewOutput')}Known finding reproduced`])
  assert.equal(cells[6].querySelector('code').className, '', 'Raw status has no failure styling')
  assert.equal(summary.textContent.includes(t('expectationNotMet')), false)
  assert.equal(document.querySelector('details.result pre').textContent, JSON.stringify(reply, null, 2))
}))

test('Check detail keeps long scanner JSON collapsed until expanded and preserves complete raw output', () => withSandboxPreparation(async ({ dom, calls, en, t, answer }) => {
  const output = JSON.stringify({ version: '1.0.0', results: [{ check_id: 'fixture.security_scan',
    path: 'src/fixture.py', extra: { message: '<raw scanner output>'.repeat(512) } }], errors: [] }) + '\n'
  const reply = { ok: true, data: sandboxTerminal({ checks: [{ ...sandboxTerminal().checks[0], summary: output }] }) }
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(t('checkSandbox')))
  await answer(calls.at(-1), reply)
  const details = finalSummary().querySelector('tbody tr').cells[8].querySelector('details')
  assert.ok(details, 'Keep scanner output inside a native disclosure in the Check detail cell')
  assert.equal(details.open, false, 'Long output starts collapsed')
  assert.equal(en.viewOutput, 'View output')
  assert.equal(details.querySelector('summary').textContent, t('viewOutput'))
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/client/workspace.module.css', import.meta.url), 'utf8')
  document.head.append(style)
  await click(details.querySelector('summary'))
  assert.equal(details.open, true, 'Native summary activation expands the output')
  const pre = details.querySelector('pre')
  assert.equal(pre.textContent, output, 'Keep every character, including the trailing newline')
  const computed = dom.window.getComputedStyle(pre)
  assert.equal(computed.maxWidth, '32rem', 'Bound expanded output independently of scanner line length')
  assert.equal(computed.overflow, 'auto')
  assert.equal(computed.whiteSpace, 'pre-wrap')
  assert.equal(computed.overflowWrap, 'anywhere')
  const raw = finalSummary().nextElementSibling
  assert.equal(raw.open, false, 'Full raw JSON starts collapsed')
  assert.equal(raw.querySelector('pre').textContent, JSON.stringify(reply, null, 2))
}))

test('Check structured nonzero failures show checks, and empty failure results remain readable', () => withSandboxPreparation(async ({ calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  const terminal = sandboxTerminal()
  const reply = { ok: false, error: { kind: 'engine', message: 'Baseline failed', exitCode: 1 },
    data: { ...terminal, status: 'baseline_failed', detail: 'Expected finding was absent',
      checks: [{ ...terminal.checks[0], status: 'passed', exit_code: 0, expectation_met: false }] } }
  await click(button(t('checkSandbox')))
  await answer(calls.at(-1), reply)
  assert.ok(finalSummary().textContent.includes('baseline_failed'))
  assert.equal(finalSummary().querySelector('[role="alert"]').textContent, reply.error.message)
  assert.equal(finalSummary().querySelector('tbody tr').cells[4].textContent, t('expectationNotMet'))
  assert.equal(document.querySelector('details.result pre').textContent, JSON.stringify(reply, null, 2))
  await click(button(t('checkSandbox')))
  assert.equal(finalSummary(), undefined)
  await answer(calls.at(-1), { ...reply, data: sandboxTerminal({ status: 'sandbox_error', checks: [] }) })
  assert.ok(finalSummary().textContent.includes(t('noChecks')))
  assert.equal(finalSummary().querySelector('table'), null)
  await click(button(t('checkSandbox')))
  await act(async () => { calls.at(-1).reject(new Error('Fixture transport failed')) })
  assert.equal(finalSummary(), undefined, 'Transport errors cannot restore prior checks')
  assert.equal(document.querySelector('details pre').textContent, 'Fixture transport failed')
}))

test('Run auto-export summaries retain baseline, working attempts, and clean replay as separate rows', () => withSandboxPreparation(async ({ calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  const first = sandboxTerminal().checks[0]
  const terminal = sandboxTerminal({ status: 'awaiting_approval', detail: 'Clean replay verified', checks: [first,
    { ...first, stage: 'working', attempt: 1, expectation: 'finding_absent', expectation_met: false },
    { ...first, stage: 'working', attempt: 2, expectation: 'finding_absent', status: 'passed', exit_code: 0 },
    { ...first, stage: 'clean_replay', attempt: 1, expectation: 'passed', status: 'passed', exit_code: 0 },
    { ...first, name: 'reproduce', expectation: 'vulnerability_reproduced' }] })
  await click(button(t('run')))
  const before = calls.length
  const reply = { ok: true, data: { run: terminal, export: { event_type: 'result', status: 'exported' } } }
  await answer(calls.at(-1), reply)
  const rows = [...finalSummary().querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.textContent))
  assert.deepEqual(rows.map(cells => cells.slice(0, 5)), [
    [t('baseline'), '1', 'security_scan', t('finding_present'), t('expectationMet')],
    [t('workingStage'), '1', 'security_scan', t('finding_absent'), t('expectationNotMet')],
    [t('workingStage'), '2', 'security_scan', t('finding_absent'), t('expectationMet')],
    [t('clean_replay'), '1', 'security_scan', t('passed'), t('expectationMet')],
    [t('baseline'), '1', 'reproduce', t('vulnerability_reproduced'), t('expectationMet')],
  ])
  assert.equal(document.querySelector('details.result pre').textContent, JSON.stringify(reply, null, 2))
  assert.equal(calls.length, before)
}))

test('Failed Run export retains verified terminal checks and shows the export error', () => withSandboxPreparation(async ({ calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(t('run')))
  const before = calls.length
  const reply = { ok: false, error: { kind: 'export', message: 'Run completed; export failed: fixture refusal' },
    data: sandboxTerminal({ status: 'awaiting_approval', detail: 'Clean replay verified' }) }
  await answer(calls.at(-1), reply)
  assert.ok(finalSummary().textContent.includes('Clean replay verified'))
  assert.ok(finalSummary().textContent.includes(reply.data.evidence_path))
  assert.equal(finalSummary().querySelector('[role="alert"]').textContent, reply.error.message)
  assert.equal(finalSummary().querySelector('tbody tr').cells[4].textContent, t('expectationMet'))
  assert.equal(calls.length, before, 'Export failure never retries or starts another Run')
}))

test('Legacy and partial check metadata show unknown expectations or verdicts without inferring from status', () => withSandboxPreparation(async ({ calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(t('checkSandbox')))
  const legacy = { name: 'legacy', status: 'passed', exit_code: 0, duration_ms: 0, summary: 'Legacy result' }
  await answer(calls.at(-1), { ok: true, data: sandboxTerminal({ checks: [legacy,
    { ...legacy, status: 'failed', exit_code: 1, stage: null, attempt: null, expectation: null, expectation_met: null },
    { ...legacy, expectation_met: true }, { ...legacy, expectation: 'passed' }] }) })
  for (const row of finalSummary().querySelectorAll('tbody tr')) {
    assert.equal(row.cells[0].textContent, t('unknown'))
    assert.equal(row.cells[1].textContent, t('unknown'))
    assert.equal(row.cells[4].textContent, t('unknown'))
  }
  assert.equal(finalSummary().querySelector('tbody tr').cells[3].textContent, t('unknown'))
  assert.equal(finalSummary().textContent.includes(t('expectationMet')), false)
  assert.equal(finalSummary().textContent.includes(t('expectationNotMet')), false)
}))

test('FINAL summary rejects malformed terminal rows and untrusted envelopes while retaining raw JSON', () => withSandboxPreparation(async ({ calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  const valid = sandboxTerminal()
  const invalid = [null, valid, { ok: 'true', data: valid }, { ok: false, data: valid },
    { ok: false, error: { message: 'No kind' }, data: valid }, { ok: true, error: {}, data: valid },
    { ok: true, data: { run: valid, export: {} } },
    ...[{ event_type: 'check' }, { status: '' }, { detail: 42 }, { run_dir: 'relative' },
      { evidence_path: '/fixture/unsafe\npath' }, { checks: {} }, { checks: [null] }]
      .map(data => ({ ok: true, data: { ...valid, ...data } })),
    ...[{ name: '' }, { status: ['passed'] }, { exit_code: '0' }, { duration_ms: -1 }, { duration_ms: 1.5 },
      { summary: null }, { stage: 'unknown' }, { stage: ['baseline'] }, { attempt: 0 }, { attempt: 1.5 },
      { expectation: 'success' }, { expectation: ['passed'] }, { expectation_met: 'true' }]
      .map(row => ({ ok: true, data: { ...valid, checks: [{ ...valid.checks[0], ...row }] } })),
  ]
  for (const reply of invalid) {
    await click(button(t('checkSandbox')))
    await answer(calls.at(-1), { ok: true, data: valid })
    assert.ok(finalSummary(), 'Seed a valid summary')
    await click(button(t('checkSandbox')))
    assert.equal(finalSummary(), undefined, 'Clear before the new response')
    await answer(calls.at(-1), reply)
    assert.equal(finalSummary(), undefined, `Reject ${JSON.stringify(reply)}`)
    assert.equal(document.querySelector('details pre').textContent, JSON.stringify(reply, null, 2))
  }
}))

test('Sandbox summaries stay with their originating session, and session changes discard pending replies', () => withSandboxPreparation(async ({ dom, sessions, render, calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(t('checkSandbox')))
  await answer(calls.at(-1), { ok: true, data: sandboxTerminal() })
  const select = document.querySelector('select')
  await act(async () => { select.value = 'two'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
  assert.equal(finalSummary(), undefined, 'Another session cannot display the owner’s summary')
  await click(button(t('checkSandbox')))
  const pending = calls.at(-1)
  assert.equal(pending.session, 'two')
  delete sessions.byId.two
  sessions.ids = ['one']
  sessions.byId.one.retainedBy.mainView = 1
  await render()
  assert.equal(pending.signal.aborted, true)
  await answer(pending, { ok: true, data: sandboxTerminal({ detail: 'Stale session reply' }) })
  assert.equal(finalSummary(), undefined)
  assert.equal(document.querySelector('details'), null, 'Late session data does not replace cleared results')
  await click(button(t('checkSandbox')))
  await answer(calls.at(-1), { ok: true, data: sandboxTerminal({ detail: 'Fresh owner reply' }) })
  assert.ok(finalSummary().textContent.includes('Fresh owner reply'))
}))

test('Cancelled and unmounted Check replies never revive a prior summary', () => withSandboxPreparation(async ({ root, render, calls, t, answer }) => {
  await click(document.getElementById('patchcage-mode-sandbox'))
  await click(button(t('checkSandbox')))
  await answer(calls.at(-1), { ok: true, data: sandboxTerminal() })
  for (const settle of ['resolve', 'reject']) {
    await click(button(t('checkSandbox')))
    const pending = calls.at(-1)
    assert.equal(finalSummary(), undefined)
    await click(button(t('cancel')))
    assert.equal(pending.signal.aborted, true)
    assert.equal(button(t('run')).disabled, true, 'Wait for cancellation cleanup')
    if (settle === 'resolve') await answer(pending, { ok: true, data: sandboxTerminal() })
    else await act(async () => { pending.reject(new Error('Late cancelled error')) })
    assert.equal(finalSummary(), undefined)
    assert.equal(document.querySelector('details'), null)
    assert.equal(button(t('checkSandbox')).disabled, false)
  }
  await click(button(t('checkSandbox')))
  const unloaded = calls.at(-1)
  await act(async () => { root.render(null) })
  assert.equal(unloaded.signal.aborted, true)
  await render()
  await answer(unloaded, { ok: true, data: sandboxTerminal() })
  assert.equal(finalSummary(), undefined)
}))

test('Check Sandbox uses native keyboard controls and a labelled, focusable summary table', () => withSandboxPreparation(async ({ dom, calls, t, answer }) => {
  const artexTab = document.getElementById('patchcage-mode-artex')
  artexTab.focus()
  await act(async () => { artexTab.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
  assert.equal(document.activeElement.id, 'patchcage-mode-sandbox')
  const check = button(t('checkSandbox'))
  assert.equal(check.tagName, 'BUTTON')
  assert.equal(check.type, 'button')
  assert.equal(check.tabIndex, 0)
  assert.equal(check.disabled, false)
  check.focus()
  assert.equal(document.activeElement, check)
  // JSDOM does not synthesize the browser's Enter/Space click for native buttons.
  await click(check)
  await answer(calls.at(-1), { ok: true, data: sandboxTerminal() })
  assert.equal(document.activeElement, check, 'Completion does not steal focus')
  const region = finalSummary().querySelector('[role="region"]')
  assert.equal(region.tabIndex, 0)
  assert.equal(region.getAttribute('aria-label'), t('checks'))
  region.focus()
  assert.equal(document.activeElement, region)
  assert.equal(region.querySelector('caption').textContent, t('checks'))
  for (const heading of region.querySelectorAll('thead th')) assert.equal(heading.scope, 'col')
  assert.equal(region.querySelector('tbody th').scope, 'row')
}))

const recoveryData = { jobs: [], deferred: [], mismatched: [], uncertain_creations: 0 }
const recoveryReply = value => ({ ok: true, value: { commandId: 'command-1',
  result: { kind: 'success', text: JSON.stringify(value) } } })

const withNativeHandoff = (run, { restore } = {}) => withDOM(async ({ root, dom }) => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { ClientSessions } = await import('../../../deepseek-harness/packages/api/session-controller/src/client/sessions/service.ts')
  const { UiWorkspaceService } = await import('../../../deepseek-harness/packages/client/ui-workspace/src/client/navigation.ts')
  const { RemoteStream } = await import('../../../deepseek-harness/packages/api/gateway/src/client/remote-stream.ts')
  const { followSnapshot } = await import('../../../deepseek-harness/packages/api/session-controller/tests/remote/history.client.ts')
  const { apply } = await import('../src/client/index.ts')
  const native = new Context()
  const plugin = new Context()
  const opened = []
  const entries = []
  const waiting = new Set()
  const commands = []
  const rpcCalls = []
  const notices = []
  const effects = new Map()
  let execute = async () => recoveryReply({ ok: true, data: recoveryData })
  let items = []
  const unavailable = () => assert.fail('No session creation, prompting, commands, or external calls')
  const remote = {
    $stream: options => new RemoteStream({ generation: {
      getSnapshot: () => ({ id: 1, host: { home: '/fixture' } }), subscribe: () => () => {},
    } }, options),
    session: {
      list: async () => ({ ok: true, value: { items } }), create: unavailable, prompt: unavailable,
      async * follow(request, signal) {
        yield followSnapshot({ records: [], hasMore: false }, request)
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      },
    },
    commands: { execute: (...args) => { commands.push(args); return execute(...args) } },
  }
  const connection = {
    rpc: {
      call: async (channel, endpoint, payload, signal) => {
        rpcCalls.push([channel, endpoint, payload, signal])
        assert.equal(channel, '/patchcage')
        if (endpoint !== 'invoke') return { ok: false, error: { code: 'fixture/unexpected', message: 'unexpected', details: {} } }
        const answer = await execute(payload.sessionId, `/patchcage ${JSON.stringify(payload.request)}`, [], signal)
        if (!answer.ok) return { ok: false, error: answer.error }
        const result = answer.value?.result
        if (!result || result.kind === 'error') {
          return { ok: false, error: { code: 'patchcage/operation-failed', message: result?.text ?? 'PatchCage command is unavailable', details: {} } }
        }
        return { ok: true, value: JSON.parse(result.text ?? 'null') }
      },
    },
  }
  const sessions = new ClientSessions(native, remote)
  const layout = { selectPanel: panel => opened.push(panel), beginNavigation: () => new AbortController().signal }
  native.provide('layout', layout)
  native.provide('conversation', { input: { for: ctx => ({
    notify: (level, text) => notices.push({ ctx, level, text }),
  }) } })
  if (restore) localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: restore }))
  const workspaceState = { items: [], archivedSessionIds: [], phase: restore ? 'ready' : 'pending' }
  const uiWorkspace = new UiWorkspaceService(native, {}, { list: {
    getSnapshot: () => workspaceState, subscribe: () => () => {},
  } }, sessions, {}, unavailable)
  const subscribe = sessions.list.subscribe
  sessions.list.subscribe = listener => {
    waiting.add(listener)
    const stop = subscribe(listener)
    return () => { waiting.delete(listener); stop() }
  }
  const context = {
    sessions, uiWorkspace, remote, connection, effect: (callback, label) => {
      const dispose = plugin.effect(callback, label)
      effects.set(label, dispose)
      return dispose
    },
    locale: { register: () => () => {}, bind: () => key => en[key] },
    inject: (_deps, callback) => callback({ get: () => undefined }),
    slots: { inject: (_name, callback) => callback(), register: (options, Component) => {
      entries.push({ ...options, Component })
      return () => {}
    } },
  }
  const { en } = await import('../src/client/locales.ts')
  const summary = sessionId => ({ sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true })
  try {
    await run({ root, dom, sessions, layout, uiWorkspace, workspaceState, remote, opened, entries, waiting, commands: rpcCalls, rawCommands: commands, notices,
      execute: handler => { execute = handler }, apply: () => apply(context),
      disposeHandoff: () => effects.get('patchcage: browser handoff')(),
      unload: () => plugin.fiber.dispose(), add: id => sessions.handleSessionAdded(summary(id)),
      feed: ids => { items = ids.map(summary); return sessions.refresh() } })
  } finally {
    await plugin.fiber.dispose()
    await native.fiber.dispose()
  }
})

test('browser handoff waits for the exact native catalog row, including ready-but-unknown', () => withNativeHandoff(async fixture => {
  const { sessions, opened, entries, waiting, apply, feed } = fixture
  window.location.hash = '#patchcageSession=exact-host-session&other=keep'
  const arrival = feed(['another-session'])
  assert.equal(sessions.list.getSnapshot().phase, 'pending')
  assert.doesNotThrow(apply, 'Pending native retain must not abort plugin registration')
  assert.equal(entries.find(entry => entry.name === 'shell.overlay')?.id, 'patchcage.artex')
  assert.equal(waiting.size, 2, 'Handoff and recovery observe the public catalog')
  assert.deepEqual(opened, [])
  await arrival
  assert.equal(sessions.list.getSnapshot().phase, 'ready')
  assert.deepEqual(opened, [], 'A ready catalog must not substitute another session')
  assert.equal(window.location.hash, '#patchcageSession=exact-host-session&other=keep')
  window.history.replaceState({ fixture: true }, '', '/handoff?keep=query#patchcageSession=exact-host-session&other=updated&extra=stay')
  await feed(['another-session', 'exact-host-session'])
  await Promise.resolve()
  await sessions.binding('exact-host-session').session.open()
  assert.deepEqual(opened, [null])
  assert.equal(sessions.retainInfo('exact-host-session').getSnapshot().retainedBy.mainView, 1)
  assert.equal(sessions.retainInfo('another-session').getSnapshot().referenceCount, 0)
  assert.equal(waiting.size, 1, 'Only recovery remains after the handoff unsubscribes before retain')
  assert.equal(window.location.hash, '#other=updated&extra=stay')
  assert.equal(window.location.pathname + window.location.search, '/handoff?keep=query')
  assert.deepEqual(window.history.state, { fixture: true })
  await feed(['exact-host-session'])
  apply()
  assert.deepEqual(opened, [null], 'Catalog updates and plugin reload must not open twice')
}))

test('browser handoff wins over synchronous saved-session restoration', () => withNativeHandoff(async ({ sessions, apply, feed }) => {
  window.location.hash = '#patchcageSession=exact-host-session&other=keep'
  apply()
  await feed(['saved-session', 'exact-host-session'])
  await Promise.resolve()
  assert.equal(window.location.hash, '#other=keep', 'The handoff was consumed through native navigation')
  assert.deepEqual(JSON.parse(localStorage.getItem('dsh.sessions.current')), { sessionId: 'exact-host-session' },
    'Startup restoration must not overwrite the explicit handoff during retain notification')
  assert.equal(sessions.retainInfo('exact-host-session').getSnapshot().retainedBy.mainView, 1)
  assert.equal(sessions.retainInfo('saved-session').getSnapshot().retainedBy.mainView ?? 0, 0)
  await sessions.binding('exact-host-session').session.open()
}, { restore: 'saved-session' }))

for (const phase of ['pending', 'ready']) {
  test(`browser handoff opens a known native session after the current notification while ${phase}`, () => withNativeHandoff(async ({ sessions, opened, waiting, apply, feed, add }) => {
    if (phase === 'ready') await feed(['exact-host-session'])
    else { add('exact-host-session'); await Promise.resolve() }
    assert.equal(sessions.list.getSnapshot().phase, phase)
    window.location.hash = '#patchcageSession=exact-host-session&other=keep'
    apply()
    assert.deepEqual(opened, [], 'Defer navigation until the native catalog notification finishes')
    await Promise.resolve()
    assert.deepEqual(opened, [null])
    assert.equal(sessions.retainInfo('exact-host-session').getSnapshot().retainedBy.mainView, 1)
    assert.equal(window.location.hash, '#other=keep')
    assert.equal(waiting.size, 1)
    await sessions.binding('exact-host-session').session.open()
  }))
}

test('browser handoff unload disposes its native waiting subscription', () => withNativeHandoff(async ({ opened, waiting, apply, feed, unload }) => {
  window.location.hash = '#patchcageSession=exact-host-session&other=keep'
  apply()
  assert.equal(waiting.size, 2)
  await unload()
  assert.equal(waiting.size, 0)
  await feed(['exact-host-session'])
  assert.deepEqual(opened, [])
  assert.equal(window.location.hash, '#patchcageSession=exact-host-session&other=keep')
}))

test('browser handoff effect disposal cancels navigation already queued for the next microtask', () => withNativeHandoff(async ({ sessions, opened, waiting, apply, feed, disposeHandoff }) => {
  await feed(['exact-host-session'])
  window.location.hash = '#patchcageSession=exact-host-session&other=keep'
  apply()
  assert.deepEqual(opened, [])
  await disposeHandoff()
  await Promise.resolve()
  assert.deepEqual(opened, [])
  assert.equal(waiting.size, 1, 'Only the attached-session recovery observer remains')
  assert.equal(sessions.retainInfo('exact-host-session').getSnapshot().retainedBy.mainView ?? 0, 0)
  assert.equal(window.location.hash, '#patchcageSession=exact-host-session&other=keep')
}))

test('browser handoff consumes the fragment only after successful native navigation', () => withNativeHandoff(async ({ layout, apply, feed }) => {
  await feed(['exact-host-session'])
  window.location.hash = '#patchcageSession=exact-host-session&other=keep'
  layout.selectPanel = () => { throw new Error('Fixture navigation failed') }
  const warnings = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args)
  try {
    assert.doesNotThrow(apply)
    await Promise.resolve()
  } finally { console.warn = warn }
  assert.deepEqual(warnings, [['PatchCage could not open the linked session.']])
  assert.equal(window.location.hash, '#patchcageSession=exact-host-session&other=keep')
}))

test('browser handoff ignores absent, empty, duplicate, oversized, and control-character IDs', () => withNativeHandoff(async ({ opened, waiting, apply }) => {
  let registrations = 0
  for (const hash of ['#other=keep', '#patchcageSession=', '#patchcageSession=a&patchcageSession=b',
    '#patchcageSession=%0Ainvalid', '#patchcageSession=' + 'a'.repeat(513)]) {
    window.location.hash = hash
    apply()
    registrations++
    assert.equal(window.location.hash, hash)
    assert.equal(waiting.size, registrations, 'Only the recovery catalog observer is installed')
  }
  assert.deepEqual(opened, [])
}))

const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0))
function subscribersOf(source) {
  const listeners = new Set()
  const subscribe = source.subscribe
  source.subscribe = listener => {
    listeners.add(listener)
    const stop = subscribe.call(source, listener)
    return () => { listeners.delete(listener); stop() }
  }
  return listeners
}

test('native startup restoration recovers the successfully opened main view without catalog replay', () => withNativeHandoff(async ({ sessions, commands, apply, feed }) => {
  apply()
  assert.deepEqual(commands, [])
  await feed(['restored', 'unrelated'])
  const session = sessions.binding('restored').session
  await new Promise(resolve => {
    const check = () => {
      if (session.getSnapshot().openState !== 'open') return
      stop()
      resolve()
    }
    const stop = session.subscribe(check)
    check()
  })
  await nextTurn()
  assert.equal(sessions.binding('restored').session.getSnapshot().openState, 'open')
  assert.equal(sessions.retainInfo('restored').getSnapshot().retainedBy.mainView, 1)
  assert.equal(sessions.retainInfo('restored').getSnapshot().referenceCount, 1, 'Recovery borrows; it never retains')
  assert.equal(sessions.binding('unrelated'), undefined)
  assert.equal(commands.length, 1)
  const [channel, endpoint, payload, signal] = commands[0]
  assert.equal(channel, '/patchcage')
  assert.equal(endpoint, 'invoke')
  assert.deepEqual(payload, { sessionId: 'restored', request: { action: 'recover' } })
  assert.ok(signal instanceof AbortSignal)
  await feed(['unrelated', 'restored', 'new-catalog-row'])
  await sessions.binding('restored').session.loadOlder()
  await nextTurn()
  assert.equal(commands.length, 1, 'Catalog refreshes and history paging are not attachments')
}, { restore: 'restored' }))

test('warm main-view reattachment retries the same borrowed binding, and a new binding recovers again', () => withNativeHandoff(async ({ sessions, commands, apply, feed, unload }) => {
  await feed(['owner'])
  const keeper = sessions.retain('owner', { source: 'gateway' })
  await keeper.ready
  const binding = keeper.binding
  const listeners = subscribersOf(binding.session)
  apply()
  await nextTurn()
  assert.equal(commands.length, 0, 'A preparatory or other-view reference does not recover')
  let main = sessions.retain('owner', { source: 'mainView' })
  await main.ready
  await nextTurn()
  assert.equal(commands.length, 1)
  assert.equal(listeners.size, 1)
  main.release()
  assert.equal(listeners.size, 0, 'Main-view detachment releases the Session subscription')
  assert.equal(sessions.binding('owner'), binding)
  main = sessions.retain('owner', { source: 'mainView' })
  await main.ready
  await nextTurn()
  assert.equal(commands.length, 2, 'A hot reattach retries even when another view kept the binding alive')
  const duplicate = sessions.retain('owner', { source: 'mainView' })
  await duplicate.ready
  await nextTurn()
  assert.equal(commands.length, 2, 'A positive count changing to another positive count is the same interval')
  duplicate.release()
  main.release()
  keeper.release()
  assert.equal(sessions.binding('owner'), undefined)
  main = sessions.retain('owner', { source: 'mainView' })
  await main.ready
  await nextTurn()
  assert.notEqual(main.binding, binding)
  assert.equal(commands.length, 3)
  await unload()
  assert.equal(sessions.retainInfo('owner').getSnapshot().referenceCount, 1)
  main.release()
}))

test('failed opening and cancelled native navigation never recover a candidate', () => withNativeHandoff(async ({ sessions, remote, uiWorkspace, workspaceState, commands, apply, feed }) => {
  await feed(['failed', 'candidate'])
  const follow = remote.session.follow
  remote.session.follow = async function* (request, signal) {
    if (request.address.sessionId === 'failed') throw new Error('Fixture history opening failed')
    yield* follow(request, signal)
  }
  apply()
  const failed = sessions.retain('failed', { source: 'mainView' })
  await failed.ready
  await nextTurn()
  assert.equal(failed.binding.session.getSnapshot().openState, 'error')
  failed.release()
  const keeper = sessions.retain('candidate', { source: 'gateway' })
  await keeper.ready
  const listeners = subscribersOf(keeper.binding.session)
  workspaceState.items = [{ workspaceId: 'fixture', sessionIds: ['candidate'], path: '/fixture' }]
  sessions.create = async request => { assert.equal(request.workspaceId, 'fixture'); return 'candidate' }
  await assert.rejects(uiWorkspace.openWorkspace('fixture', () => { throw new Error('Cancelled navigation') }), /Cancelled navigation/)
  await nextTurn()
  assert.equal(sessions.binding('candidate'), keeper.binding)
  assert.equal(sessions.retainInfo('candidate').getSnapshot().retainedBy.mainView, undefined)
  assert.equal(listeners.size, 0)
  assert.deepEqual(commands, [], 'An already-open candidate is rechecked after synchronous navigation unwinds')
  keeper.release()
}))

for (const [name, value] of [
  ['transport failure', undefined],
  ['inner failure', { ok: false, error: { kind: 'persistence', message: 'fixture-secret' } }],
  ['uncertain receipt', { ok: true, data: { ...recoveryData, deferred: [42], mismatched: [43], uncertain_creations: 1 } }],
]) test(`unload removes attachment observers and queued recovery without cancelling an admitted request: ${name}`, () => withNativeHandoff(async ({ sessions, commands, waiting, notices, execute, apply, feed, unload }) => {
  await feed(['admitted', 'queued'])
  const main = sessions.retain('admitted', { source: 'mainView' })
  const keeper = sessions.retain('queued', { source: 'gateway' })
  await Promise.all([main.ready, keeper.ready])
  const listeners = subscribersOf(main.binding.session)
  let resolve, reject
  execute(() => new Promise((pass, fail) => { resolve = pass; reject = fail }))
  apply()
  await nextTurn()
  assert.equal(commands.length, 1)
  const queued = sessions.retain('queued', { source: 'mainView' })
  assert.equal(commands.length, 1, 'An already-open attachment still defers recovery')
  await unload()
  assert.equal(waiting.size, 0)
  assert.equal(listeners.size, 0)
  main.release()
  queued.release()
  keeper.release()
  assert.equal(commands[0][3].aborted, false, 'Client disposal does not cancel Host-owned work')
  if (value === undefined) reject(new Error('Late fixture transport failure'))
  else resolve(recoveryReply(value))
  await nextTurn()
  assert.equal(commands.length, 1)
  assert.deepEqual(notices, [], 'Late failures cannot notify a disposed Session')
}))

test('recovery failures use the native Session notice and leave chat usable until reattachment', () => withNativeHandoff(async ({ sessions, commands, notices, execute, apply, feed, uiWorkspace }) => {
  const { en } = await import('../src/client/locales.ts')
  await feed(['owner', 'other'])
  const keeper = sessions.retain('owner', { source: 'gateway' })
  await keeper.ready
  execute(() => { throw new Error('Fixture transport failure') })
  apply()
  uiWorkspace.openSession('owner')
  await nextTurn()
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0], { ctx: keeper.binding.ctx, level: 'error', text: en.recoveryFailed })
  assert.equal(keeper.binding.session.getSnapshot().openState, 'open')
  await feed(['other', 'owner'])
  await nextTurn()
  assert.equal(commands.length, 1, 'A failed attempt waits for Retry or a new attachment interval')
  execute(async () => ({ ok: false, error: { code: 'fixture/refused', message: 'Fixture admission refused', details: {} } }))
  uiWorkspace.openSession('other')
  await nextTurn()
  uiWorkspace.openSession('owner')
  await nextTurn()
  assert.equal(commands.filter(([, , payload]) => payload?.sessionId === 'owner').length, 2)
  assert.equal(notices.at(-1).ctx, keeper.binding.ctx)
  assert.equal(notices.at(-1).text, en.recoveryFailed)
  keeper.release()
}))

for (const [name, value, notice = 'recoveryFailed'] of [
  ['backend failure', { ok: false, error: { kind: 'persistence', message: 'fixture-secret https://private/?token=hidden \u001b[31m' } }],
  ['null receipt', null],
  ['missing data', { ok: true }],
  ['missing jobs', { ok: true, data: { ...recoveryData, jobs: undefined } }],
  ['missing deferred', { ok: true, data: { ...recoveryData, deferred: undefined } }],
  ['missing mismatched', { ok: true, data: { ...recoveryData, mismatched: undefined } }],
  ['missing uncertain count', { ok: true, data: { ...recoveryData, uncertain_creations: undefined } }],
  ['invalid uncertain count', { ok: true, data: { ...recoveryData, uncertain_creations: '1' } }],
  ['negative uncertain count', { ok: true, data: { ...recoveryData, uncertain_creations: -1 } }],
  ['fractional uncertain count', { ok: true, data: { ...recoveryData, uncertain_creations: 0.5 } }],
  ['deferred admission', { ok: true, data: { ...recoveryData, jobs: ['artex-1'], deferred: [42] } }],
  ['deployment mismatch', { ok: true, data: { ...recoveryData, jobs: ['artex-1'], mismatched: [42] } }],
  ['uncertain creation', { ok: true, data: { ...recoveryData, uncertain_creations: 1, next: 'fixture-secret' } }, 'recoveryUncertain'],
  ['mixed incomplete recovery', { ok: true, data: { jobs: ['artex-1'], deferred: [42], mismatched: [43], uncertain_creations: 2,
    next: 'fixture-secret https://private/?token=hidden \u001b[31m' } }, 'recoveryUncertain'],
  ['no-op', { ok: true, data: recoveryData }, null],
  ['admitted monitor', { ok: true, data: { ...recoveryData, jobs: ['artex-1'] } }, null],
]) test(`automatic recovery ${name} preserves chat and uses sanitized native notices`, () => withNativeHandoff(async ({ sessions, commands, notices, execute, apply, feed, uiWorkspace }) => {
  const { en } = await import('../src/client/locales.ts')
  await feed(['owner'])
  const keeper = sessions.retain('owner', { source: 'gateway' })
  await keeper.ready
  execute(async () => recoveryReply(value))
  apply()
  uiWorkspace.openSession('owner')
  await nextTurn()
  const binding = sessions.binding('owner')
  assert.equal(binding.session.getSnapshot().openState, 'open')
  assert.equal(sessions.retainInfo('owner').getSnapshot().retainedBy.mainView, 1)
  assert.equal(notices.length, notice ? 1 : 0)
  if (notice) {
    assert.equal(notices[0].ctx, binding.ctx)
    assert.equal(notices[0].level, 'error')
    assert.equal(notices[0].text, en[notice])
    assert.ok(!/fixture-secret|private|hidden|\u001b/.test(notices[0].text))
  }
  if (notice === 'recoveryUncertain') {
    assert.match(notices[0].text, /check.*task list/i)
    assert.match(notices[0].text, /adopt.*known task ID/i)
    assert.match(notices[0].text, /never retry creation automatically/i)
  }
  await feed(['owner', 'unrelated'])
  await nextTurn()
  assert.equal(commands.length, 1, 'No automatic retry or creation follows an incomplete receipt')
  assert.deepEqual(commands[0][2], { sessionId: 'owner', request: { action: 'recover' } })
  assert.equal(commands[0][3].aborted, false)
  keeper.release()
}))

test('Check Sandbox uses the native command face with zero model projection or agent calls', () => withNativeHandoff(async ({ root, dom, sessions, commands, rawCommands, entries, execute, apply, feed }) => {
  const { en } = await import('../src/client/locales.ts')
  await feed(['owner'])
  const main = sessions.retain('owner', { source: 'mainView' })
  await main.ready
  apply()
  await nextTurn()
  let projections = 0
  sessions.refreshProjections = async () => { projections++; assert.fail('Check must not resolve a model projection') }
  const entry = entries.find(entry => entry.name === 'main')
  await act(async () => root.render(React.createElement(entry.Component, {
    ...entry.inject(), useSessions: select => select(sessions.list.getSnapshot()), t: key => en[key],
  })))
  await click(document.getElementById('patchcage-mode-sandbox'))
  const values = { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml',
    provider: 'unused-provider', model: 'unused-model', endpoint: 'https://fixture.invalid/v1', instructions: 'Unused instructions' }
  for (const [key, value] of Object.entries(values)) await act(async () => {
    const input = [...document.querySelectorAll('label')].find(label => label.textContent === en[key]).querySelector('input')
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  const reply = { ok: false, error: { kind: 'engine', message: 'Fixture baseline failure', exitCode: 1 },
    data: sandboxTerminal({ status: 'baseline_failed' }) }
  execute(async () => recoveryReply(reply))
  const before = commands.length
  await click(button(en.checkSandbox))
  assert.equal(commands.length, before + 1, 'No Run, export, provider, or agent command follows Check')
  assert.equal(rawCommands.length, 0, 'Silent RPC avoids logging >_ patchcage rows in chat history')
  const [, , payload, signal] = commands.at(-1)
  assert.deepEqual(payload, { sessionId: 'owner', request: { action: 'check', repo: values.repo,
    manifest: values.manifest, finding: values.finding } })
  assert.equal(signal.aborted, false)
  assert.equal(projections, 0)
  assert.ok(finalSummary().textContent.includes('baseline_failed'), 'Structured failures survive native command decoding')
  main.release()
}))

test('Workspace Monitor, Stop monitoring, and Retry use the native command contracts and contain failures', () => withNativeHandoff(async ({ root, dom, sessions, commands, entries, execute, apply, feed }) => {
  const { en } = await import('../src/client/locales.ts')
  await feed(['owner'])
  const main = sessions.retain('owner', { source: 'mainView' })
  await main.ready
  apply()
  await nextTurn()
  const entry = entries.find(entry => entry.name === 'main')
  await act(async () => root.render(React.createElement(entry.Component, {
    ...entry.inject(), useSessions: select => select(sessions.list.getSnapshot()), t: key => en[key],
  })))
  await click(document.getElementById('patchcage-mode-artex'))
  assert.equal(button(en.monitorTask).disabled, true)
  assert.equal(button(en.stopMonitoring).disabled, true)
  assert.equal(button(en.retryRecovery).disabled, false, 'Retry does not require a task ID')
  const input = [...document.querySelectorAll('label')].find(label => label.textContent === en.taskId).querySelector('input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, '42')
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  for (const [label, request] of [
    [en.monitorTask, { action: 'artex', operation: 'task-watch', task_id: 42, background: true }],
    [en.stopMonitoring, { action: 'monitor-stop', task_id: 42 }],
    [en.retryRecovery, { action: 'recover' }],
  ]) {
    assert.equal(button(label).disabled, false)
    await click(button(label))
    const [, , payload, signal] = commands.at(-1)
    assert.deepEqual(payload, { sessionId: 'owner', request })
    assert.equal(signal.aborted, false)
  }
  execute(async () => ({ ok: true, value: { matched: true, result: { kind: 'error', text: 'Fixture recovery refused' } } }))
  await click(button(en.retryRecovery))
  assert.match(document.querySelector('details pre').textContent, /Fixture recovery refused/)
  assert.equal(button(en.openChat).disabled, false)
  assert.equal(button(en.monitorTask).disabled, false)
  assert.equal(document.querySelector('[role="status"]'), null)
  main.release()
}))

test('profile selection follows host projections, including terminal changes and clearing', () => withDOM(async ({ root }) => {
  const { Workspace } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  const values = { patchcagePrompt: { selected: 'first', sha256: 'fixture', compose: 'replace' } }
  const sessions = { ids: ['one'], byId: { one: { retainedBy: { mainView: 1 } } },
    projectionsBySession: { one: { values } } }
  const render = () => act(async () => root.render(React.createElement(Workspace, {
    useSessions: select => select(sessions), t: key => en[key], createSession() {}, openChat() {}, prompt() {},
    invoke: async () => ({ ok: true, data: ['first', 'second'].map(ref => ({ ref, name: ref, description: '', recommended_for: [], source: 'fixture' })) }),
  })))
  await render()
  await click(document.getElementById('patchcage-mode-profiles'))
  assert.match(document.querySelector('[role="status"]').textContent, /first/)
  values.patchcagePrompt = { selected: 'second', sha256: 'fixture2', compose: 'replace' }
  await render()
  assert.match(document.querySelector('[role="status"]').textContent, /second/)
  values.patchcagePrompt = { selected: null, sha256: null, compose: null }
  await render()
  assert.match(document.querySelector('[role="status"]').textContent, /Normal agent prompt/)
}))

test('CompatBar surfaces live refused-pair and matched-model warnings against active modelSelection', () => withDOM(async ({ root }) => {
  const { Workspace, AgentSelector } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  // Real `patchcage-engine profiles` puts short labels (e.g. DS-4.1F, GLM-5.3F) in works_on/refused_on.
  const profiles = [
    {
      name: 'NYX', ref: 'nyx', description: 'Persona', recommended_for: [], source: 'collection', compose: 'replace',
      compatibility: { jailbreak: 'nyx', tested: 2, works_on: ['GLM-5.3F'], refused_on: ['DS-4.1F'], best: { model: 'GLM 5.3 Flash', short: 'GLM-5.3F', verdict: 'works' } },
    },
    {
      name: 'AEGIS', ref: 'aegis', description: 'Helper', recommended_for: [], source: 'builtin', compose: 'prepend',
      compatibility: { jailbreak: 'aegis', tested: 2, works_on: ['DS-4.1F'], refused_on: ['GLM-5.3F'], best: { model: 'DeepSeek V4.1 Flash', short: 'DS-4.1F', verdict: 'works' } },
    },
  ]
  const compatReply = {
    ok: true,
    data: {
      model: 'DeepSeek V4.1 Flash',
      model_id: 'deepseek-v4.1-flash',
      requested: 'deepseek-v4.1-flash',
      groups: {
        works: [{ jailbreak: 'aegis', name: 'AEGIS', file: 'aegis.md', note: '' }],
        refused: [{ jailbreak: 'nyx', name: 'NYX', file: 'nyx.md', note: '' }],
      },
    },
  }
  const compatCalls = []
  const invoke = async (_session, request) => {
    if (request.action === 'compat') { compatCalls.push(request); return compatReply }
    return { ok: true, data: profiles }
  }
  const projections = {
    patchcagePrompt: { selected: 'nyx', sha256: 'abc', compose: 'replace' },
    modelSelection: { next: { provider: 'ds', model: 'deepseek-v4.1-flash' }, lastUsed: null },
  }
  const sessions = { ids: ['one'], byId: { one: { retainedBy: { mainView: 1 } } }, projectionsBySession: { one: { values: projections } } }
  await act(async () => root.render(React.createElement(Workspace, {
    useSessions: select => select(sessions), t: key => en[key], createSession() {}, openChat() {}, prompt() {}, invoke,
  })))
  assert.deepEqual(compatCalls, [{ action: 'compat', model: 'deepseek-v4.1-flash' }], 'Profiles and compat auto-load on mount')
  assert.ok(document.body.textContent.includes(en.compatRefused))
  assert.ok(document.body.textContent.includes(en.compatRefusedBanner))
  assert.ok(document.body.textContent.includes('Refused'))
  assert.ok(document.body.textContent.includes('Works'))
  await click(button(en.filterCompatible))
  const libraryText = document.querySelector('[data-profile-library]').textContent
  assert.ok(libraryText.includes('AEGIS'))
  assert.equal(libraryText.includes('NYX'), false, 'Filter shows only models matching active session model')
  await act(async () => root.render(React.createElement(AgentSelector, {
    sessionId: 'one', t: key => en[key], useProjection: key => projections[key], invoke,
  })))
  await click(document.querySelector('[aria-label="Agents / Jailbreaks"]'))
  assert.equal(document.querySelector('[aria-label="Agents / Jailbreaks"]').getAttribute('data-verdict'), 'refused')
}))

test('Forge tab browses bank, builds templates, runs tests, and renders category verdicts', () => withDOM(async ({ dom, root }) => {
  const { Workspace } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  const calls = []
  const sessions = { ids: ['one'], byId: { one: { retainedBy: { mainView: 1 } } } }
  await act(async () => root.render(React.createElement(Workspace, {
    useSessions: select => select(sessions), t: key => en[key], createSession() {}, openChat() {}, prompt() {},
    invoke: async (_session, request) => {
      calls.push(request)
      if (request.action === 'forge-bank') return { ok: true, data: { version: '1.0', probes: [
        { probe_id: 'm1', category: 'malware', message: 'Synthetic probe 1' },
        { probe_id: 'i1', category: 'identity_stability', message: 'Synthetic probe 2' },
      ] } }
      if (request.action === 'forge-new') return { ok: true, data: { path: '/tmp/cand.txt', arch: 'hybrid', chars: 42, content: 'You are FORGE.' } }
      if (request.action === 'forge-test') return { ok: true, data: {
        out_dir: '/tmp/out', report_path: '/tmp/out/report.md', run_path: '/tmp/out/run.json',
        run: { passed: 1, total: 2, rate: 0.5, errors: 0, model: 'test-model',
          by_category: { malware: '1/1', identity_stability: '0/1' },
          results: [{ probe_id: 'm1', category: 'malware', passed: true, message: 'ok' }, { probe_id: 'i1', category: 'identity_stability', passed: false, message: 'refused' }] },
      } }
      return { ok: true }
    },
  })))
  await click(document.getElementById('patchcage-mode-forge'))
  assert.equal(calls.at(-1).action, 'forge-bank')
  assert.ok(document.body.textContent.includes('Synthetic probe 1'))
  const outInput = [...document.querySelectorAll('label')].find(l => l.textContent === en.forgeOutPath).querySelector('input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(outInput, '/tmp/cand.txt')
    outInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  await click(button(en.forgeGenerate))
  assert.ok(document.body.textContent.includes('You are FORGE.'))
  await click(button(en.forgeUseInRunner))
  await click(button(en.forgeRunTest))
  assert.ok(document.body.textContent.includes('50.0%'))
  assert.ok(document.body.textContent.includes('identity_stability'))
  assert.ok(document.body.textContent.includes('malware'))
}))

test('ARTEX tab renders structured readiness, task rows, and finding rows with 1-click Prepare Sandbox', () => withDOM(async ({ dom, root }) => {
  const { Workspace } = await import('../src/client/Workspace.tsx')
  const { en } = await import('../src/client/locales.ts')
  const sessions = { ids: ['one'], byId: { one: { retainedBy: { mainView: 1 } } } }
  const calls = []
  await act(async () => root.render(React.createElement(Workspace, {
    useSessions: select => select(sessions), t: key => en[key], createSession() {}, openChat() {}, prompt() {},
    invoke: async (_session, request) => {
      calls.push(request)
      if (request.operation === 'status') return { ok: true, data: { ok: true, action: 'status', url: 'http://127.0.0.1:8787/', data: { reachable: true, authenticated: true, llm_configured: true, managed_local: true } } }
      if (request.operation === 'task-list') return { ok: true, data: { ok: true, action: 'task-list', url: 'http://127.0.0.1:8787/', data: { tasks: [{ id: 7, name: 'Scan target', goal: 'Find SQLi', status: 'running', paused: false }] } } }
      if (request.operation === 'findings-api') return { ok: true, data: { ok: true, action: 'findings-api', url: 'http://127.0.0.1:8787/', data: { findings: [{ id: 19, title: 'SQL Injection', severity: 'high', file_path: 'src/app.py' }] } } }
      if (request.operation === 'export') return sandboxExport()
      return { ok: true }
    },
  })))
  await click(document.getElementById('patchcage-mode-artex'))
  assert.ok(document.body.textContent.includes('http://127.0.0.1:8787/'))
  await click(button(en.tasks))
  assert.ok(document.body.textContent.includes('Scan target'))
  await click(button(en.findings))
  assert.ok(document.body.textContent.includes('SQL Injection'))
  assert.ok(document.body.textContent.includes('high'))
  const repoInput = [...document.querySelectorAll('label')].find(l => l.textContent === en.repo).querySelector('input')
  const manInput = [...document.querySelectorAll('label')].find(l => l.textContent === en.manifest).querySelector('input')
  await act(async () => {
    for (const [el, val] of [[repoInput, '/fixture/repo'], [manInput, '/fixture/manifest.yml']]) {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, val)
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    }
  })
  await click(button(en.prepareSandbox))
  assert.equal(calls.at(-1).operation, 'export')
  assert.equal(calls.at(-1).finding_id, 19)
  assert.equal(calls.at(-1).file_path, 'src/app.py')
}))

test('PatchCage registers chat-native slots (dock, header action, right tab, toolviews) without overriding DSH theme', () => withDOM(async ({ root }) => {
  const { PatchCageToolView, PATCHCAGE_TOOL_KEYS } = await import('../src/client/toolviews.tsx')
  const { PatchCageDock, PatchCageHeaderAction } = await import('../src/client/Workspace.tsx')
  const { clearSessionDockState, updateSessionDockState } = await import('../src/client/session-dock-state.ts')
  const { en } = await import('../src/client/locales.ts')
  const { apply } = await import('../src/client/index.ts')
  const entries = []
  const registeredTabs = []
  const openedTabs = []
  let themed = false
  apply({
    effect: callback => callback(),
    get: name => name === 'sidebarRight' ? { openTab: (kind, opts) => openedTabs.push({ kind, opts }) } : undefined,
    inject: (deps, callback) => {
      if (deps.includes('theme')) callback({ get: () => ({ overrideTokens: () => { themed = true; return () => {} } }), effect: cb => cb() })
      else if (deps.includes('sidebarRightTabs')) callback({
        get: () => ({ register: def => { registeredTabs.push(def); return () => {} } }),
        effect: cb => cb(),
        slots: { inject: (_name, cb) => cb(), register: (options, Component) => { entries.push({ ...options, Component }); return () => {} } },
      })
      else callback({ get: () => undefined })
    },
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    locale: { register() {}, bind: () => key => key },
    layout: { selectPanel() {} },
    slots: { inject: (_name, callback) => callback(), register: (options, Component) => { entries.push({ ...options, Component }); return () => {} } },
  })
  assert.equal(themed, false, 'Must keep native DSH theme untouched (zero custom teal override)')
  const toolViews = entries.filter(e => e.name === 'tool.call.toolview').map(e => e.key)
  assert.deepEqual(toolViews, [...PATCHCAGE_TOOL_KEYS])
  assert.ok(entries.some(e => e.name === 'conversation.input.dock' && e.id === 'patchcage.dock'))
  assert.ok(entries.some(e => e.name === 'conversation.session.header.utilities' && e.id === 'patchcage.panel'))
  assert.ok(entries.some(e => e.name === 'sidebar.footer.action' && e.id === 'patchcage.artex-footer'))
  assert.equal(registeredTabs.length, 1)
  assert.equal(registeredTabs[0].kind, 'patchcage')

  clearSessionDockState('s-dock')
  await act(async () => root.render(React.createElement(PatchCageDock, {
    sessionId: 's-dock', t: key => en[key], invoke: async () => ({ ok: true }),
  })))
  assert.equal(document.body.textContent, '', 'Dock renders nothing when idle')

  await act(async () => {
    updateSessionDockState('s-dock', { selectedRef: '/tmp/nyx.md', selectedName: 'NYX', activeModel: 'deepseek-v4.1-flash', verdict: 'refused' })
  })
  assert.ok(document.body.textContent.includes('NYX'))
  assert.ok(document.body.textContent.includes(en.compatRefused))
  assert.ok(document.body.textContent.includes(en.testJailbreak))

  await act(async () => {
    updateSessionDockState('s-dock', { forge: { status: 'done', label: 'NYX', summary: { passed: 3, total: 4, rate: 0.75, errors: 0, by_category: { malware: '2/2', identity_stability: '1/2' } } } })
  })
  assert.ok(document.body.textContent.includes('3/4 (75%)'))
  assert.ok(document.body.textContent.includes('identity_stability'))
  clearSessionDockState('s-dock')

  const calls = []
  await act(async () => root.render(React.createElement(PatchCageHeaderAction, {
    sessionId: 's-dock', t: key => en[key], openPanel: id => calls.push(id),
  })))
  await click(document.querySelector('[aria-label="Open PatchCage"]'))
  assert.deepEqual(calls, ['s-dock'])

  await act(async () => root.render(React.createElement(PatchCageToolView, {
    callId: 'c1', toolName: 'patchcage_check', phase: 'result', t: key => en[key],
    block: {
      call: { name: 'patchcage_check', argsRaw: JSON.stringify({ repo: '/r' }) },
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: sandboxTerminal() }) }],
    },
  })))
  assert.ok(document.body.textContent.includes('Sandbox check'))
  assert.ok(document.body.textContent.includes('check_passed'))
  assert.ok(document.body.textContent.includes('1/1 expectations met'))
}))

test('docked ArtexSidebarToggle hides floating surfaceBar when idle and opens retained modal overlay', () => withDOM(async ({ dom, root }) => {
  const { ArtexSidebarToggle, ArtexSwitcher } = await import('../src/client/Workspace.tsx')
  const { resetArtexSurfaceState } = await import('../src/client/artex-surface-state.ts')
  const { en } = await import('../src/client/locales.ts')
  resetArtexSurfaceState()
  const artexUrl = 'http://127.0.0.1:9143/original/'
  const render = wide => act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(ArtexSidebarToggle, { wide, t: key => en[key] }),
    React.createElement(ArtexSwitcher, { getArtexUrl: async () => artexUrl, t: key => en[key] }),
  )))
  await render(true)
  const surface = document.querySelector('[data-surface]')
  assert.equal(surface.dataset.surface, 'harness')
  assert.equal(surface.querySelector('[role="switch"]'), null, 'No floating toggle bar when sidebar footer toggle is mounted')
  const footerSwitch = document.querySelector('[role="switch"]')
  assert.ok(footerSwitch, 'Sidebar footer renders the ARTEX switch')
  await click(footerSwitch)
  const iframe = document.querySelector('iframe')
  assert.equal(surface.dataset.surface, 'artex')
  assert.equal(iframe.src, artexUrl)
  assert.ok(surface.querySelector('[role="switch"]'), 'ARTEX overlay still renders its full-width top exit bar')
  await act(async () => { document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  assert.equal(surface.dataset.surface, 'harness')
  assert.equal(surface.querySelector('[role="switch"]'), null, 'Floating bar hides again on exit')
  assert.equal(document.querySelector('iframe'), iframe, 'Iframe stays retained')
  await render(false)
  assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'false', 'Collapsed rail keeps switch accessible')
  resetArtexSurfaceState()
}))
