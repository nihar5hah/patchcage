import type { Context } from '@deepseek-ai/cordis'
import { writeFile } from 'node:fs/promises'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-cmdline'
import { createBackend } from './tools.js'
import { patchcageDispatchers } from './workspace.js'

export const name = 'patchcage-browser'
export const inject = ['webServer', 'connection']

/** Keep the stock Harness browser server, authentication, and command-line flags. */
export function apply(ctx: Context): void {
  const webServer = ctx.webServer
  const connection = ctx.connection
  const iconLight = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#18181b"/><path d="M16 6.5L24 9.8v6.9c0 4.6-3.2 7.8-8 9.3-4.8-1.5-8-4.7-8-9.3V9.8L16 6.5z" fill="none" stroke="#fafafa" stroke-width="2" stroke-linejoin="round"/><path d="M11.8 14h8.4M11.8 18h8.4M16 10.6v10.8" stroke="#fafafa" stroke-width="1.6" stroke-linecap="round" opacity="0.82"/><circle cx="16" cy="16" r="2" fill="#fafafa"/></svg>'
  const iconDark = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#18181b"/><rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.25" fill="none" stroke="#e4e4e7" stroke-opacity="0.24" stroke-width="1.5"/><path d="M16 6.5L24 9.8v6.9c0 4.6-3.2 7.8-8 9.3-4.8-1.5-8-4.7-8-9.3V9.8L16 6.5z" fill="none" stroke="#fafafa" stroke-width="2" stroke-linejoin="round"/><path d="M11.8 14h8.4M11.8 18h8.4M16 10.6v10.8" stroke="#fafafa" stroke-width="1.6" stroke-linecap="round" opacity="0.82"/><circle cx="16" cy="16" r="2" fill="#fafafa"/></svg>'
  // ponytail: Mirror the small native manifest until app identity has runtime config.
  const manifest = JSON.stringify({ name: 'PatchCage', short_name: 'PatchCage', start_url: './', scope: './', display: 'fullscreen',
    icons: [{ src: 'favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }] })
  for (const [path, type, body] of [
    ['/favicon.svg', 'image/svg+xml', iconLight], ['/favicon-dark.svg', 'image/svg+xml', iconDark],
    ['/manifest.webmanifest', 'application/manifest+json', manifest],
  ]) {
    ctx.effect(() => webServer.register({ kind: 'exact', path, handler(_request, response) {
      response.writeHead(200, { 'content-type': type })
      response.end(body)
    } }), `patchcage: ${path}`)
  }
  ctx.on('webserver/index-inject', table => table.push({
    kind: 'script', placement: 'body', text: `
      document.title = 'PatchCage';
      // ponytail: Match native title locales until a runtime product-title option exists.
      new MutationObserver(() => {
        const title = document.title.replace(/(?:DSH Local Build|DSH 本地构建|DeepSeek Harness|Local Build|本地构建)$/, 'PatchCage');
        if (title !== document.title) document.title = title;
      }).observe(document.querySelector('title'), { childList: true, subtree: true, characterData: true });
    `,
  }))
  const loginPath = '/api/patchcage/artex-login'
  ctx.effect(() => connection.fetch.register({
    path: loginPath, methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      const headers = new Headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
      try {
        request.signal.throwIfAborted()
        const backend = createBackend(ctx)
        const result = backend.surface()
        if (!result.ok || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)
          || typeof result.data.artexUrl !== 'string') throw new Error('ARTEX URL is unavailable')
        const target = new URL(result.data.artexUrl)
        // Native admission validates Host; request.url has a synthetic origin.
        const origin = new URL(`${ctx.webServer.protocol}//${request.headers.get('host')}`)
        // Cookies span ports, but never forward a local login to another host.
        if (target.hostname === origin.hostname && target.protocol === origin.protocol
          && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
          const token = await backend.browserSession(target.href, request.signal)
          headers.set('set-cookie', `artex_token=${token}; Path=/; Max-Age=604800; SameSite=Strict${target.protocol === 'https:' ? '; Secure' : ''}`)
        }
        headers.set('location', target.href)
        return new Response(null, { status: 302, headers })
      } catch {
        return new Response('ARTEX sign-in is unavailable. Check its saved local credentials, then use Retry.', { status: 503, headers })
      }
    },
  }), 'patchcage: private ARTEX browser login')
  connection.rpc.handle('/patchcage', async (endpoint, payload, signal, peer) => {
    if (peer.principal.kind !== 'owner') {
      return { ok: false, error: { code: 'patchcage/forbidden', message: 'Owner authentication required', details: {} } }
    }
    if (endpoint === 'invoke') {
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return { ok: false, error: { code: 'patchcage/invalid-request', message: 'Invalid PatchCage request', details: {} } }
      }
      const record = payload as Record<string, unknown>
      const keys = Object.keys(record)
      const sessionId = record.sessionId
      const request = record.request
      if (keys.some(k => k !== 'sessionId' && k !== 'request')
        || typeof request !== 'object' || request === null || Array.isArray(request)
        || (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || /[\x00-\x1f\x7f]/.test(sessionId)))) {
        return { ok: false, error: { code: 'patchcage/invalid-request', message: 'Invalid PatchCage request', details: {} } }
      }
      if (signal.aborted) {
        return { ok: false, error: { code: 'patchcage/cancelled', message: 'PatchCage operation cancelled', details: {} } }
      }
      const dispatch = patchcageDispatchers.get(ctx.root)
      if (!dispatch) {
        return { ok: false, error: { code: 'patchcage/unavailable', message: 'PatchCage workspace is unavailable', details: {} } }
      }
      return dispatch(sessionId, request as Record<string, unknown>, signal)
    }
    if (endpoint !== 'surface' || payload !== null) {
      return { ok: false, error: { code: 'patchcage/invalid-request', message: 'Invalid surface request', details: {} } }
    }
    try {
      signal.throwIfAborted()
      const result = createBackend(ctx).surface()
      if (result.ok && result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
        return { ok: true, value: { ...result.data, artexLoginUrl: loginPath } }
      }
    } catch { /* Configuration failures affect ARTEX use, not chat startup. */ }
    return { ok: false, error: { code: 'patchcage/surface-unavailable', message: 'ARTEX browser configuration is unavailable', details: {} } }
  })
  const readyFile = process.env.PATCHCAGE_READY_FILE
  if (!readyFile) return
  const ready = async (): Promise<void> => {
    try {
      const url = ctx.connection.authenticatedUrl(ctx.webServer.getOrigin())
      await writeFile(readyFile, JSON.stringify({ url, pid: process.pid }), { mode: 0o600, flag: 'wx' })
    } catch { console.error('PatchCage browser handoff failed') }
  }
  if (ctx.appReady) ctx.appReady.onReady(ready)
  else void ready()
}
