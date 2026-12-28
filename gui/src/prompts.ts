// PatchCage prompt templates, surfaced in the Web UI command palette.
//
// The templates are the same files the Pi terminal loads
// (`cli/packages/coding-agent/prompts/*.md`), so a prompt written once works in
// both frontends. A command cannot return a prompt as a result, but its handler
// can admit one to the Agent, which is how `/goal` submits a message.

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/** One parsed template file. */
export interface PromptTemplate {
  name: string
  description: string
  hint?: string
  body: string
}

/** Where the PatchCage checkout keeps its bundled templates. */
export function templateDirectory(root: string = process.env.PATCHCAGE_ROOT ?? process.cwd()): string {
  return resolve(root, 'cli/packages/coding-agent/prompts')
}

/** Match Pi's quoted arguments and nonrecursive positional, default, and slice placeholders. */
export function expandTemplate(body: string, rawInput: string): string {
  // ponytail: Pi has no standalone template export; replace this adapter when it exposes one.
  const args: string[] = []
  let current = ''
  let quote: string | undefined
  for (const char of rawInput) {
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
    } else if (char === '"' || char === "'") quote = char
    else if (/\s/.test(char)) {
      if (current) { args.push(current); current = '' }
    } else current += char
  }
  if (current) args.push(current)
  const all = args.join(' ')
  return body.replace(/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, target: string | undefined, fallback: string | undefined, start: string | undefined,
      length: string | undefined, simple: string | undefined) => {
      if (target) {
        const value = target === '@' || target === 'ARGUMENTS' ? all : args[Number(target) - 1]
        return value || fallback || ''
      }
      if (start) {
        const index = Math.max(0, Number(start) - 1)
        return args.slice(index, length === undefined ? undefined : index + Number(length)).join(' ')
      }
      return simple === '@' || simple === 'ARGUMENTS' ? all : args[Number(simple) - 1] ?? ''
    }).trim()
}

/** Read every `*.md` template, skipping files without front matter. */
export function loadTemplates(directory: string = templateDirectory()): PromptTemplate[] {
  let entries: string[]
  try {
    entries = readdirSync(directory).filter(name => name.endsWith('.md'))
  } catch {
    return []
  }
  const templates: PromptTemplate[] = []
  for (const entry of entries.sort()) {
    let source: string
    try {
      source = readFileSync(join(directory, entry), 'utf8')
    } catch {
      continue
    }
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(source)
    if (match === null) continue
    const [, front, body] = match
    const field = (key: string): string | undefined => {
      const line = new RegExp(`^${key}:\\s*(.+)$`, 'mu').exec(front ?? '')
      return line?.[1]?.trim().replace(/^["']|["']$/gu, '')
    }
    const description = field('description')
    if (description === undefined) continue
    const hint = field('argument-hint')
    templates.push({
      name: entry.replace(/\.md$/u, ''),
      description,
      ...(hint === undefined || hint === '' ? {} : { hint }),
      body: body ?? '',
    })
  }
  return templates
}

/** Register one command per template; each admits the expanded prompt to the Agent. */
export function registerPromptTemplates(ctx: Context, directory?: string): void {
  for (const template of loadTemplates(directory)) {
    ctx.effect(() => ctx.commands.register({
      name: template.name,
      description: template.description,
      ...(template.hint === undefined ? {} : { input: { hint: template.hint } }),
      handler: ({ agent, rawInput }) => {
        const text = expandTemplate(template.body, rawInput)
        if (text === '') return { kind: 'error', text: `${template.name}: the template is empty` }
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        return { kind: 'success', text: `Sent ${template.name} prompt` }
      },
    }), `patchcage: ${template.name} template`)
  }
}
