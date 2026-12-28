import { prepareSession, runTerminal } from '../lib/terminal.js'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

// The launcher sends private connection material through IPC, never argv.
const lifetime = new AbortController()
process.once('SIGINT', () => { process.exitCode = 130; lifetime.abort() })
process.once('SIGTERM', () => { process.exitCode = 143; lifetime.abort() })
process.once('disconnect', () => lifetime.abort())
process.once('message', async message => {
  try {
    if (!message || message.type !== 'attach' || !message.options) throw new Error('Invalid terminal invocation')
    const ready = message.viewModule ? once(process, 'message', { signal: lifetime.signal }).then(([reply]) => {
      if (reply?.type !== 'view-ready') throw new Error('Invalid terminal handoff')
      return reply
    }) : Promise.resolve()
    void ready.catch(() => {}) // The awaited handoff below handles cancellation.
    const { initialPrompt, browserOnly, ...options } = message.options
    const sessionId = await prepareSession({ ...options, signal: lifetime.signal })
    await new Promise((resolve, reject) => {
      process.send({ type: 'prepared', sessionId }, error => error ? reject(error) : resolve())
    })
    const handoff = await ready
    if (!browserOnly && !lifetime.signal.aborted) {
      // The installed CLI supplies its bundled Pi UI widgets; the Host owns the session.
      const view = message.viewModule ? (await import(pathToFileURL(message.viewModule).href)).createSharedTerminalView() : undefined
      await runTerminal({ url: options.url, cwd: options.cwd, sessionId, initialPrompt, signal: lifetime.signal, view,
        browserSignIn: handoff?.browserSignIn })
    }
  } catch {
    if (!lifetime.signal.aborted) {
      process.stderr.write('Could not attach the shared terminal. The host remains available.\n')
      process.exitCode = 1
    }
  } finally {
    if (process.connected) process.disconnect()
  }
})
