import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition, CommandInvocation } from '@deepseek-ai/dsh-commands'
import { expandTemplate, registerPromptTemplates } from '../src/prompts.ts'

test('template arguments preserve quoted paths and native quote concatenation', () => {
  assert.equal(expandTemplate('$1 | $2 | $ARGUMENTS', '"/tmp/a b.bin" next'), '/tmp/a b.bin | next | /tmp/a b.bin next')
  assert.equal(expandTemplate('$1 | $2 | $3', `one'two three' "" four`), 'onetwo three | four |')
  assert.equal(expandTemplate('$1 | $2', '"unfinished value'), 'unfinished value |')
})

test('template defaults and all-argument aliases use the parsed input', () => {
  const body = '${1:-first} | ${2:-second} | ${@:-all} | ${ARGUMENTS:-whole}'
  assert.equal(expandTemplate(body, ''), 'first | second | all | whole')
  assert.equal(expandTemplate(body, 'value'), 'value | second | value | value')
  assert.equal(expandTemplate('$@ | $ARGUMENTS', 'one   "two three"'), 'one two three | one two three')
})

test('template substitutions never expand placeholder text inside arguments or defaults', () => {
  assert.equal(expandTemplate('$ARGUMENTS', 'fix $1 shell handling'), 'fix $1 shell handling')
  assert.equal(expandTemplate('$1 | $2 | $3', '"$ARGUMENTS" "$@" "$2"'), '$ARGUMENTS | $@ | $2')
  assert.equal(expandTemplate('${1:-$2} | ${@:-$ARGUMENTS}', ''), '$2 | $ARGUMENTS')
})

test('template positions and slices follow native multi-digit and zero-index semantics', () => {
  const input = 'a b c d e f g h i j k'
  assert.equal(expandTemplate('$1 | $10 | $11 | $12 | $0', input), 'a | j | k |  |')
  assert.equal(expandTemplate('${@:2:3} | ${@:10} | ${@:0:2} | ${@:2:0} | ${@:20}', input), 'b c d | j k | a b |  |')
})

test('registered prompt commands admit complete arguments through the existing handler', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'patchcage-prompts-test-'))
  const commands = new Map<string, CommandDefinition>()
  // This fixture captures the registration and admission boundary without a running model.
  const ctx = { effect: (register: () => unknown) => register(), commands: {
    register(definition: CommandDefinition) { commands.set(definition.name, definition); return () => {} },
  } } as Context
  try {
    for (const [name, body] of [
      ['harden', 'Harden this codebase against: ${@:-the current change set}'],
      ['analyze-sample', 'Analyze this local sample: $1'],
      ['explain-finding', 'Explain this finding: $ARGUMENTS'],
    ]) await writeFile(join(directory, `${name}.md`), `---\ndescription: ${name}\n---\n${body}\n`)
    registerPromptTemplates(ctx, directory)
    for (const [name, rawInput, expected] of [
      ['harden', '', 'Harden this codebase against: the current change set'],
      ['harden', 'path traversal', 'Harden this codebase against: path traversal'],
      ['analyze-sample', '"/tmp/a b.bin"', 'Analyze this local sample: /tmp/a b.bin'],
      ['explain-finding', 'fix $1 shell handling', 'Explain this finding: fix $1 shell handling'],
    ]) {
      const admitted: string[] = []
      const definition = commands.get(name)
      assert.ok(definition)
      const result = await definition.handler({ rawInput, agent: {
        followup(message) {
          for (const block of message.content) if (block.type === 'text') admitted.push(block.text)
        },
      } } as CommandInvocation)
      assert.equal(result.kind, 'success')
      assert.deepEqual(admitted, [expected])
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
