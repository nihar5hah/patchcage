import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject } from '../src/index.ts'
import { createBackend } from '../src/tools.ts'
import { patchcageDispatchers } from '../src/workspace.ts'
import { Context } from '@deepseek-ai/cordis'
import * as connection from '@deepseek-ai/dsh-client-connection'
import { renderIndexInjections } from '@deepseek-ai/dsh-host-webserver'
import { createRequire } from 'node:module'
import { PassThrough, Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { bridge } from '../../../deepseek-harness/packages/client/connection/src/http-bridge.ts'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'

test('unavailable optional REA does not reject PatchCage host activation', async () => {
  const require = createRequire(new URL('../../../deepseek-harness/package.json', import.meta.url))
  const { parseDocument } = require('yaml')
  const overlay = parseDocument(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
  }).toJS()
  const rea = overlay.flatMap(entry => entry.insert ?? []).find(entry => entry.id === 'patchcage-rea')
  assert.ok(rea, 'Keep REA in the native MCP composition')
  const ctx = new Context()
  ctx.logger.warn = () => {}
  ctx.logger.error = () => {}
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await McpClient.apply(ctx, McpClient.Config({ ...rea.config,
      command: process.execPath, args: ['-e', 'process.exit(1)'], cwd: '',
      reconnect: { enabled: false },
    }))
    assert.ok(ctx.tools, 'The host tool registry stays available after optional MCP startup fails')
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX browser login uses an owner-only native route and keeps the session out of URLs and RPC', async () => {
  const previous = { ...process.env }
  delete process.env.PATCHCAGE_READY_FILE
  process.env.PATCHCAGE_ARTEX_URL = 'http://127.0.0.1:8787/'
  process.env.ARTEX_URL = 'http://127.0.0.1:8787'
  process.env.ARTEX_ADMIN_PASSWORD = 'synthetic-private-password'
  process.env.ARTEX_API_TOKEN = 'synthetic-private-token'
  process.env.UNRELATED_SECRET = 'unrelated-private-value'
  try {
    let route, surface, control
    let calls = 0
    let fail = false
    let responseUrl = 'http://127.0.0.1:8787'
    let session = 'synthetic.private.session'
    const ctx = {
      on() {}, effect: callback => callback(),
      webServer: { protocol: 'http:', getOrigin: () => 'http://127.0.0.1:34567', register: () => () => {} },
      connection: {
        rpc: { handle: (_channel, handler) => { surface = handler } },
        fetch: { register: value => { route = value; return async () => {} } },
      },
      subprocess: { spawn(spec) {
        calls++
        assert.ok(spec.argv.includes('browser-session'))
        assert.equal(spec.argv[spec.argv.indexOf('--expected-api-url') + 1], new URL(process.env.PATCHCAGE_ARTEX_URL).href)
        assert.equal(spec.stdio.control, 'pipe')
        assert.ok(!spec.argv.includes('--session-file'))
        assert.equal(spec.env.ARTEX_ADMIN_PASSWORD, 'synthetic-private-password')
        assert.equal(spec.env.ARTEX_API_TOKEN, 'synthetic-private-token')
        assert.equal(spec.env.ARTEX_URL, 'http://127.0.0.1:8787')
        assert.equal(spec.env.UNRELATED_SECRET, undefined)
        assert.ok(!spec.argv.some(arg => /synthetic-private/.test(arg)))
        if (fail) throw new Error('synthetic.private.session must stay private')
        control = new PassThrough()
        control.end(session)
        return {
          control, terminate() {}, waitForExit: async () => true,
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: () => ({ text: JSON.stringify({ ok: true, action: 'browser-session', url: responseUrl, authenticated: true }), lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        }
      } },
    }
    ctx.root = ctx
    apply(ctx)
    assert.equal(route?.path, '/api/patchcage/artex-login', 'Use native owner-authenticated Fetch admission')
    assert.deepEqual(route.methods, ['GET'])
    const metadata = await surface('surface', null, new AbortController().signal, { principal: { kind: 'owner' } })
    assert.equal(metadata.value.artexLoginUrl, route.path)
    assert.ok(!JSON.stringify(metadata).includes('synthetic.private.session'))
    assert.equal(calls, 0, 'Opening ordinary chat and reading metadata never log in')
    const request = Readable.from([])
    Object.assign(request, { url: route.path, method: 'GET', headers: { host: '127.0.0.1:34567' } })
    const sink = new EventEmitter()
    let status, headers
    Object.assign(sink, { destroyed: false, writableEnded: false,
      writeHead(code, values) { status = code; headers = values }, write: () => true,
      end() { this.writableEnded = true },
    })
    await bridge(request, sink, { requestBodyMode: () => 'buffered', fetch: route.fetch }, { principal: { kind: 'owner' } })
    const response = new Response(null, { status, headers })
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), 'http://127.0.0.1:8787/')
    assert.match(response.headers.get('set-cookie'), /^artex_token=synthetic\.private\.session; Path=\/; Max-Age=604800; SameSite=Strict$/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.ok(!(await response.text()).includes('synthetic.private.session'))
    assert.equal(control.destroyed, true, 'Close the private channel after reading it')
    assert.equal(calls, 1)
    const admittedHeaders = { host: '127.0.0.1:34567' }
    fail = true
    const failed = await route.fetch(new Request('http://127.0.0.1:34567' + route.path, { headers: admittedHeaders }))
    assert.equal(failed.status, 503)
    assert.equal(failed.headers.get('set-cookie'), null)
    assert.ok(!(await failed.text()).includes('synthetic.private.session'))
    const aborted = await route.fetch(new Request('http://127.0.0.1:34567' + route.path, { headers: admittedHeaders, signal: AbortSignal.abort() }))
    assert.equal(aborted.status, 503)
    assert.equal(calls, 2, 'An aborted login never invokes the bridge')
    fail = false
    for (const [url, token] of [['http://127.0.0.1:9876', session], [responseUrl, 'invalid\r\ncookie'], [responseUrl, 'x'.repeat(4000)]]) {
      responseUrl = url
      session = token
      const invalid = await route.fetch(new Request('http://127.0.0.1:34567' + route.path, { headers: admittedHeaders }))
      assert.equal(invalid.status, 503)
      assert.equal(invalid.headers.get('set-cookie'), null)
      assert.equal(control.destroyed, true)
    }
    const beforeOtherHost = calls
    process.env.PATCHCAGE_ARTEX_URL = 'http://localhost:8787/'
    const otherHost = await route.fetch(new Request('http://127.0.0.1:34567' + route.path, { headers: admittedHeaders }))
    assert.equal(otherHost.headers.get('set-cookie'), null)
    assert.equal(calls, beforeOtherHost, 'Do not send saved credentials across hostnames')
    session = 'synthetic.private.session'
    for (const [protocol, host, target, login] of [
      ['http:', 'localhost:34567', 'http://localhost:8787/', true],
      ['https:', 'localhost:34567', 'https://localhost:8787/', true],
      ['https:', '[::1]:34567', 'https://[::1]:8787/', true],
      ['http:', 'localhost:34567', 'http://127.0.0.1:8787/', false],
      ['http:', '127.0.0.1:34567', 'https://127.0.0.1:8787/', false],
      ['https:', '127.0.0.1:34567', 'http://127.0.0.1:8787/', false],
      ['http:', 'trusted.example:34567', 'http://trusted.example:8787/', false],
    ]) {
      ctx.webServer.protocol = protocol
      process.env.PATCHCAGE_ARTEX_URL = responseUrl = target
      const before = calls
      const proxyHost = login ? 'attacker.invalid' : new URL(target).host
      const proxyProtocol = protocol === 'http:' ? 'https' : 'http'
      const result = await route.fetch(new Request('http://dsh.internal' + route.path, { headers: {
        host, forwarded: `host=${proxyHost};proto=${proxyProtocol}`,
        'x-forwarded-host': proxyHost, 'x-forwarded-proto': proxyProtocol,
      } }))
      assert.equal(result.status, 302)
      assert.equal(result.headers.get('location'), target)
      assert.equal(result.headers.get('set-cookie'), login
        ? `artex_token=${session}; Path=/; Max-Age=604800; SameSite=Strict${protocol === 'https:' ? '; Secure' : ''}` : null)
      assert.equal(calls, before + Number(login), 'Only the admitted Host and native protocol can enable local login')
    }
  } finally { process.env = previous }
})

test('browser branding replaces native page metadata and follows native session titles', async () => {
  const { JSDOM } = createRequire(new URL('../../../deepseek-harness/package.json', import.meta.url))('jsdom')
  const ctx = new Context()
  const previous = process.env.PATCHCAGE_READY_FILE
  delete process.env.PATCHCAGE_READY_FILE
  try {
    const routes = []
    ctx.provide('webServer', { register(route) {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    } })
    ctx.provide('connection', { rpc: { handle() {} }, fetch: { register: () => async () => {} } })
    const plugin = ctx.plugin({ apply })
    await plugin.await()
    const rows = []
    ctx.emit('webserver/index-inject', rows)
    assert.ok(rows.length > 0, 'Contribute branding through the native injection schema')
    const html = await readFile(new URL('../../../deepseek-harness/apps/web/index.html', import.meta.url), 'utf8')
    const dom = new JSDOM(renderIndexInjections(html, rows), { runScripts: 'dangerously' })
    try {
      const { document } = dom.window
      assert.equal(document.title, 'PatchCage')
      const icons = [...document.querySelectorAll('link[rel~="icon"]')]
      const asset = path => {
        const route = routes.find(route => route.path === path)
        assert.equal(route?.kind, 'exact')
        let type, body
        route.handler({}, { writeHead: (_status, headers) => { type = headers['content-type'] }, end: value => { body = value } })
        return { type, body }
      }
      assert.equal(icons.length, 2)
      for (const icon of icons) {
        const response = asset(icon.getAttribute('href'))
        assert.equal(response.type, 'image/svg+xml')
        assert.ok(response.body.includes('<svg') && response.body.includes('<path d="M16 6.5'))
      }
      const original = JSON.parse(await readFile(new URL('../../../deepseek-harness/apps/web/public/manifest.webmanifest', import.meta.url), 'utf8'))
      const response = asset('/manifest.webmanifest')
      assert.equal(response.type, 'application/manifest+json')
      assert.deepEqual(JSON.parse(response.body), { ...original, name: 'PatchCage', short_name: 'PatchCage' })
      for (const [native, expected] of [
        ...await Promise.all(['en', 'zh'].map(async locale => {
          const source = await readFile(new URL(`../../../deepseek-harness/packages/client/locale/src/locales/${locale}.ts`, import.meta.url), 'utf8')
          const title = source.match(/'brand\.localBuild': '([^']+)'/)[1]
          return [[title, 'PatchCage'], [`My investigation — ${title}`, 'My investigation — PatchCage']]
        })).then(rows => rows.flat()),
        ['DSH Local Build', 'PatchCage'], ['DSH 本地构建', 'PatchCage'],
        ['DeepSeek model investigation — DSH Local Build', 'DeepSeek model investigation — PatchCage'],
        ['DeepSeek Harness — DSH Local Build', 'DeepSeek Harness — PatchCage'],
        ['DeepSeek Harness', 'PatchCage'],
      ]) {
        document.title = native
        await new Promise(resolve => dom.window.queueMicrotask(resolve))
        assert.equal(document.title, expected)
      }
    } finally { dom.window.close() }
    await plugin.dispose()
    const after = []
    ctx.emit('webserver/index-inject', after)
    assert.deepEqual(after, [], 'Unloading the GUI releases its metadata contribution')
    assert.deepEqual(routes, [], 'Unloading the GUI releases its asset routes')
  } finally {
    await ctx.fiber.dispose()
    if (previous === undefined) delete process.env.PATCHCAGE_READY_FILE
    else process.env.PATCHCAGE_READY_FILE = previous
  }
})

test('browser surface mounts through separate native provider and consumer plugin contexts', async () => {
  const ctx = new Context()
  const routes = []
  let record
  const previous = process.env.PATCHCAGE_READY_FILE
  delete process.env.PATCHCAGE_READY_FILE
  try {
    await ctx.plugin({ apply(host) {
      host.provide('credentials', {
        readRecord: async () => record,
        modifyRecord: async (_key, mutate) => { record = await mutate(record); return record },
      })
      host.provide('webServer', {
        host: '127.0.0.1', protocol: 'http:',
        register(route) { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1) } },
      })
    } }).await()
    await ctx.plugin(connection).await()
    let failure
    const browser = ctx.plugin({ inject, apply(host) {
      try { apply(host) } catch (error) { failure = error }
    } })
    await browser.await()
    assert.equal(failure, undefined)
    assert.ok(routes.some(route => route.path === '/patchcage'))
    const api = ctx.connection.createSharedFetchHandler('/api')
    const rejected = await api.fetch(new Request('http://127.0.0.1:34567/api/patchcage/artex-login'),
      { principal: { kind: 'agent', sessionId: 'fixture' } })
    assert.equal(rejected.status, 403, 'Native Fetch admission protects browser credentials from model peers')
    for (const [headers, rejection] of [
      [{ host: '127.0.0.1:34567' }, 401],
      [{ host: 'localhost:34567' }, 401],
      [{ host: '[::1]:34567' }, 401],
      [{}, 403],
      [{ host: '[' }, 403],
      [{ host: 'attacker.invalid', 'x-forwarded-host': '127.0.0.1:34567',
        'x-forwarded-proto': 'http', forwarded: 'host=127.0.0.1:34567;proto=http' }, 403],
      [{ host: '127.0.0.1:34567', origin: 'http://attacker.invalid' }, 403],
      [{ host: '127.0.0.1:34567', 'sec-fetch-site': 'cross-site' }, 403],
    ]) {
      assert.deepEqual(ctx.connection.admit({ headers }), { rejection }, 'Host trust precedes owner authentication')
    }
    await browser.dispose()
    assert.ok(!routes.some(route => route.path === '/patchcage'))
  } finally {
    await ctx.fiber.dispose()
    if (previous === undefined) delete process.env.PATCHCAGE_READY_FILE
    else process.env.PATCHCAGE_READY_FILE = previous
  }
})

test('browser startup defers ARTEX metadata and publishes only the private browser handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'patchcage-browser-test-'))
  const previous = { ...process.env }
  try {
    process.env.PATCHCAGE_ARTEX_URL = 'http://127.0.0.1:9876/'
    process.env.PATCHCAGE_READY_FILE = join(dir, 'ready.json')
    const handlers = new Map()
    let surface
    let bridgeCalls = 0
    let ready
    const origin = 'http://127.0.0.1:34567'
    const url = `${origin}/?token=synthetic-browser-token`
    assert.deepEqual(inject, ['webServer', 'connection'])
    const ctx = {
      effect() {},
      on: (name, callback) => handlers.set(name, callback),
      webServer: { getOrigin: () => origin },
      connection: {
        authenticatedUrl: value => { assert.equal(value, origin); return url },
        rpc: { handle: (channel, handler) => { assert.equal(channel, '/patchcage'); surface = handler } },
      },
      subprocess: { spawn: () => { bridgeCalls++; throw new Error('Bridge must stay unused') } },
      appReady: { onReady: callback => { ready = callback } },
    }
    ctx.root = ctx
    apply(ctx)
    assert.equal(handlers.has('webserver/index-inject'), true)
    // The browser plugin must not seize default configuration before the configured plugins load.
    createBackend(ctx, { workspaceRoot: dir })
    assert.deepEqual(await surface('surface', null, new AbortController().signal, { principal: { kind: 'owner' } }),
      { ok: true, value: { artexUrl: 'http://127.0.0.1:9876/', artexLoginUrl: '/api/patchcage/artex-login' } })
    assert.equal(bridgeCalls, 0)
    await assert.rejects(readFile(process.env.PATCHCAGE_READY_FILE), { code: 'ENOENT' })
    await ready()
    assert.deepEqual(JSON.parse(await readFile(process.env.PATCHCAGE_READY_FILE, 'utf8')), { url, pid: process.pid })
    assert.equal((await stat(process.env.PATCHCAGE_READY_FILE)).mode & 0o777, 0o600)
  } finally {
    process.env = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid ARTEX configuration affects authenticated surface reads only and never exposes raw values', async () => {
  const previous = { ...process.env }
  try {
    delete process.env.PATCHCAGE_READY_FILE
    for (const value of ['javascript:alert(1)', 'http://user:secret@localhost:8787', 'http://localhost:8787/?token=secret', 'http://localhost:8787/#secret', '']) {
      process.env.PATCHCAGE_ARTEX_URL = value
      let surface
      const ctx = { on() {}, effect() {}, connection: { rpc: { handle: (_channel, handler) => { surface = handler } } } }
      ctx.root = ctx
      assert.doesNotThrow(() => apply(ctx))
      const result = await surface('surface', null, new AbortController().signal, { principal: { kind: 'owner' } })
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'patchcage/surface-unavailable')
      assert.ok(!JSON.stringify(result).includes('secret'))
      if (value) assert.ok(!JSON.stringify(result).includes(value))
    }
  } finally {
    process.env = previous
  }
})

test('surface RPC rejects other principals, methods, payloads, and aborted calls before reading configuration', async () => {
  let surface
  const ctx = {
    on() {},
    effect() {},
    connection: { rpc: { handle: (_channel, handler) => { surface = handler } } },
    get root() { throw new Error('Must reject before configuration access') },
  }
  const previous = process.env.PATCHCAGE_READY_FILE
  delete process.env.PATCHCAGE_READY_FILE
  try {
    apply(ctx)
    const owner = { principal: { kind: 'owner' } }
    const signal = new AbortController().signal
    for (const [endpoint, payload, peer, expected] of [
      ['surface', null, { principal: { kind: 'agent', sessionId: 'fixture' } }, 'patchcage/forbidden'],
      ['start', null, owner, 'patchcage/invalid-request'],
      ['surface', { sessionId: 'fixture' }, owner, 'patchcage/invalid-request'],
    ]) {
      const result = await surface(endpoint, payload, signal, peer)
      assert.equal(result.ok, false)
      assert.equal(result.error.code, expected)
    }
    const result = await surface('surface', null, AbortSignal.abort(), owner)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'patchcage/surface-unavailable')
  } finally {
    if (previous === undefined) delete process.env.PATCHCAGE_READY_FILE
    else process.env.PATCHCAGE_READY_FILE = previous
  }
})

test('silent invoke RPC enforces owner auth, payload bounds, cancellation, and delegates to workspace dispatcher', async () => {
  let handler
  const root = {}
  const ctx = {
    root,
    on() {},
    effect() {},
    connection: { rpc: { handle: (_channel, fn) => { handler = fn } } },
  }
  const previous = process.env.PATCHCAGE_READY_FILE
  delete process.env.PATCHCAGE_READY_FILE
  try {
    apply(ctx)
    const owner = { principal: { kind: 'owner' } }
    const signal = new AbortController().signal
    assert.equal((await handler('invoke', { request: { action: 'profiles' } }, signal, { principal: { kind: 'agent', sessionId: 's1' } })).error.code, 'patchcage/forbidden')
    for (const bad of [null, [], {}, { request: 'profiles' }, { request: { action: 'profiles' }, extra: 1 }, { sessionId: '', request: {} }, { sessionId: 'a\nb', request: {} }, { sessionId: 'x'.repeat(513), request: {} }]) {
      const res = await handler('invoke', bad, signal, owner)
      assert.equal(res.ok, false)
      assert.equal(res.error.code, 'patchcage/invalid-request')
    }
    assert.equal((await handler('invoke', { request: { action: 'profiles' } }, AbortSignal.abort(), owner)).error.code, 'patchcage/cancelled')
    assert.equal((await handler('invoke', { request: { action: 'profiles' } }, signal, owner)).error.code, 'patchcage/unavailable')
    const seen = []
    patchcageDispatchers.set(root, async (sessionId, request, sig) => {
      seen.push({ sessionId, request, aborted: sig.aborted })
      return { ok: true, value: { ok: true, data: [{ name: 'blue-team' }] } }
    })
    try {
      const ok = await handler('invoke', { sessionId: 'session-1', request: { action: 'profiles' } }, signal, owner)
      assert.deepEqual(ok, { ok: true, value: { ok: true, data: [{ name: 'blue-team' }] } })
      assert.deepEqual(seen, [{ sessionId: 'session-1', request: { action: 'profiles' }, aborted: false }])
    } finally {
      patchcageDispatchers.delete(root)
    }
  } finally {
    if (previous === undefined) delete process.env.PATCHCAGE_READY_FILE
    else process.env.PATCHCAGE_READY_FILE = previous
  }
})

test('readiness never overwrites an existing file with a browser token and handles write failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'patchcage-browser-test-'))
  const previous = { ...process.env }
  const originalError = console.error
  const errors = []
  console.error = (...args) => errors.push(args)
  try {
    const existing = join(dir, 'existing.json')
    await writeFile(existing, 'keep existing bytes', { mode: 0o644 })
    for (const readyFile of [existing, join(dir, 'missing', 'ready.json')]) {
      process.env.PATCHCAGE_READY_FILE = readyFile
      let ready
      apply({
        on() {}, effect() {}, webServer: { getOrigin: () => 'http://127.0.0.1:34567' },
        connection: { rpc: { handle() {} }, authenticatedUrl: () => 'http://127.0.0.1:34567/?token=synthetic-private-token' },
        appReady: { onReady: callback => { ready = callback } },
      })
      await ready()
    }
    assert.equal(await readFile(existing, 'utf8'), 'keep existing bytes')
    assert.deepEqual(errors, [['PatchCage browser handoff failed'], ['PatchCage browser handoff failed']])
  } finally {
    console.error = originalError
    process.env = previous
    await rm(dir, { recursive: true, force: true })
  }
})
