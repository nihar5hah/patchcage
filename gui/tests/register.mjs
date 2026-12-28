// Resolve the already-built sibling checkout without installing dependencies.
import { registerHooks } from 'node:module'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const harnessRequire = createRequire(resolve(root, '../../deepseek-harness/packages/api/gateway/package.json'))
const dependencies = new Map(['ws', 'zod'].map(name => [name, harnessRequire.resolve(name)]))
const links = new Map([...readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8')
  .matchAll(/'(@deepseek-ai\/[^']+)': link:([^\n]+)/g)]
  .map(([, name, path]) => [name, resolve(root, path)]))
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (dependencies.has(specifier)) return nextResolve(dependencies.get(specifier), context)
    if (specifier.startsWith('@deepseek-ai/')) {
      const [scope, name, ...leaf] = specifier.split('/')
      const location = links.get(`${scope}/${name}`)
      if (location) {
        if (name === 'dsh-api-session-controller' && leaf.join('/') === 'transport') {
          return nextResolve(pathToFileURL(resolve(location, 'src/client/transport.ts')).href, context)
        }
        const pkg = JSON.parse(readFileSync(resolve(location, 'package.json'), 'utf8'))
        const key = leaf.length ? `./${leaf.join('/')}` : '.'
        const entry = pkg.exports[key]
        const target = typeof entry === 'string' ? entry : entry?.node ?? entry?.default
        if (target) return nextResolve(pathToFileURL(resolve(location, target)).href, context)
      }
    }
    if (specifier.endsWith('.js') && context.parentURL?.startsWith(pathToFileURL(resolve(root, 'src')).href)) {
      const target = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (existsSync(target)) return nextResolve(target.href, context)
    }
    return nextResolve(specifier, context)
  },
})
