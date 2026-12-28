import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const harness = resolve(process.env.PATCHCAGE_DSH_ROOT ?? resolve(root, '../../deepseek-harness'))
const require = createRequire(resolve(harness, 'package.json'))
const { build } = await import(pathToFileURL(require.resolve('tsdown')).href)
const { clientBundle } = await import(pathToFileURL(resolve(harness, 'packages/client/tsdown.client.ts')).href)
process.chdir(root)
const configs = clientBundle(root, [])({ env: {} })
for (const config of (Array.isArray(configs) ? configs : [configs])) {
  if (typeof config.name === 'string' && config.name.endsWith('/client')) await build(config)
}
