import { describe, expect, it } from 'vitest'
import {
  parseCcFrontmatter,
  parseCcFrontmatterDocument,
} from '../src/frontmatter.ts'

describe('parseCcFrontmatter', () => {
  it('parses a full Claude Code skill frontmatter document', () => {
    const doc = [
      '---',
      'name: my-skill',
      'description: A demo skill',
      'when_to_use: When the user asks about demos',
      'allowed-tools: Bash, Edit',
      'argument-hint: "[query]"',
      'arguments: query mode',
      'version: 1.2.0',
      'model: inherit',
      'user-invocable: true',
      'disable-model-invocation: false',
      'context: fork',
      'agent: codex',
      'effort: high',
      'shell: false',
      'hooks:',
      '  PreToolUse:',
      '    - matcher: "read"',
      '      hooks: []',
      'paths:',
      '  - "src/**"',
      'custom-unknown: whatever',
      '---',
      '',
      'Body text.',
    ].join('\n')
    const parsed = parseCcFrontmatter(doc)
    expect(parsed).toEqual({
      name: 'my-skill',
      description: 'A demo skill',
      whenToUse: 'When the user asks about demos',
      allowedTools: ['Bash', 'Edit'],
      argumentHint: '[query]',
      arguments: ['query', 'mode'],
      version: '1.2.0',
      userInvocable: true,
      disableModelInvocation: false,
      executionContext: 'fork',
      agent: 'codex',
      effort: 'high',
      shell: false,
      hooks: {
        PreToolUse: [
          {
            matcher: 'read',
            hooks: [],
          },
        ],
      },
      paths: ['src'],
      unknown: { 'custom-unknown': 'whatever' },
    })
    expect(parsed?.model).toBeUndefined()
  })

  it('returns undefined for a document without frontmatter', () => {
    expect(parseCcFrontmatter('Just body text')).toBeUndefined()
    expect(parseCcFrontmatter('')).toBeUndefined()
  })

  it('tolerates unknown fields', () => {
    const parsed = parseCcFrontmatter([
      '---',
      'description: hello',
      'totally-unknown-field: 123',
      'another: [a, b]',
      '---',
      '',
      'Body.',
    ].join('\n'))!
    expect(parsed.description).toBe('hello')
  })

  it('throws for a known field with a bad value', () => {
    expect(() => parseCcFrontmatter([
      '---',
      'description: hello',
      'user-invocable: banana',
      '---',
      '',
      'Body.',
    ].join('\n'))).toThrow(/user-invocable/)
    expect(() => parseCcFrontmatter([
      '---',
      'description: hello',
      'context: not-fork',
      '---',
      '',
      'Body.',
    ].join('\n'))).toThrow(/context/)
  })

  it('separates frontmatter from body', () => {
    const doc = '---\ndescription: hello\n---\n\nActual body.\nSecond line.'
    const parsed = parseCcFrontmatterDocument(doc)!
    expect(parsed.data.description).toBe('hello')
    expect(parsed.body).toBe('Actual body.\nSecond line.')
  })
})

describe('frontmatter field defaults', () => {
  it('defaults userInvocable true and modelInvocable from disable-model-invocation', () => {
    const parsed = parseCcFrontmatter('---\ndescription: hi\n---\n\nB.')!
    expect(parsed.userInvocable).toBe(true)
    expect(parsed.disableModelInvocation).toBe(false)
  })

  it('reads named model as inherit when absent', () => {
    const parsed = parseCcFrontmatter('---\ndescription: hi\nmodel: claude-sonnet-4\n---\n\nB.')!
    expect(parsed.model).toBe('claude-sonnet-4')
  })
})

describe('parseCcFrontmatter tolerateMissingDescription (command path)', () => {
  const tolerant = (doc: string) => parseCcFrontmatter(doc, { tolerateMissingDescription: true })

  it('tolerates a missing description with otherwise valid frontmatter', () => {
    const parsed = tolerant('---\nargument-hint: "[query]"\n---\n\nBody with $ARGUMENTS.\n')!
    expect(parsed.description).toBeUndefined()
    expect(parsed.argumentHint).toBe('[query]')
    expect(parsed.userInvocable).toBe(true)
  })

  it('tolerates YAML-null description and hint (unquoted empty values)', () => {
    const parsed = tolerant('---\ndescription:\nargument-hint:\n---\n\nBody.\n')!
    expect(parsed.description).toBeUndefined()
    expect(parsed.argumentHint).toBeUndefined()
  })

  it('normalizes empty-string and whitespace-only descriptions and hints to undefined', () => {
    const empty = tolerant('---\ndescription: ""\nargument-hint: ""\n---\n\nBody.\n')!
    expect(empty.description).toBeUndefined()
    expect(empty.argumentHint).toBeUndefined()
    const whitespace = tolerant('---\ndescription: "   "\nargument-hint: "  \t  "\n---\n\nBody.\n')!
    expect(whitespace.description).toBeUndefined()
    expect(whitespace.argumentHint).toBeUndefined()
  })

  it('trims descriptions and hints in tolerant mode', () => {
    const parsed = tolerant('---\ndescription: "  do the thing  "\nargument-hint: "  [query]  "\n---\n\nBody.\n')!
    expect(parsed.description).toBe('do the thing')
    expect(parsed.argumentHint).toBe('[query]')
  })

  it('still rejects unrelated invalid description types (numbers, lists)', () => {
    expect(() => tolerant('---\ndescription: 42\n---\n\nBody.\n')).toThrow(TypeError)
    expect(() => tolerant('---\ndescription: [a, b]\n---\n\nBody.\n')).toThrow(TypeError)
  })

  it('still rejects an invalid hint type in tolerant mode', () => {
    expect(() => tolerant('---\ndescription: ok\nargument-hint: 42\n---\n\nBody.\n')).toThrow(TypeError)
  })

  it('strict mode is unchanged: missing, null, and whitespace are tolerated nowhere', () => {
    expect(() => parseCcFrontmatter('---\nname: x\n---\n\nB.')).toThrow(TypeError)
    expect(() => parseCcFrontmatter('---\ndescription:\n---\n\nB.')).toThrow(TypeError)
    expect(() => parseCcFrontmatter('---\ndescription: ok\nargument-hint:\n---\n\nB.')).toThrow(TypeError)
    // A whitespace-only description parses as a plain string in strict mode.
    expect(parseCcFrontmatter('---\ndescription: "  "\n---\n\nB.')!.description).toBe('  ')
  })
})
