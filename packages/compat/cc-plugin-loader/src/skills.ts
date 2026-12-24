/**
 * Mount a Claude Code plugin's skills.
 *
 * Discovers `SKILL.md` skills in the plugin's standard `skills/` directory and
 * any inline manifest `skills` paths, parses each with the skill-claude-code
 * frontmatter translator, registers it on the skill registry as a runtime
 * skill, and wires the consumer-side activation semantics (allowed-tools,
 * `context: fork`, `paths`, MCP-source shell). Every registration is a Cordis
 * effect so unmounting the plugin recalls it.
 *
 * @module
 */

import { access, readdir, readFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  ccInvocation,
  parseCcFrontmatter,
  parseCcFrontmatterDocument,
  type CcSkillMetadata,
  type ParsedCcFrontmatter,
} from '@dsh-cc/skill-loader'
import { isSkillName, type SkillDefinition } from '@deepseek-ai/dsh-skill'
import type { CcPluginManifest } from './types.ts'
import { ComponentTally } from './seams.ts'
import { globPathKind } from './manifest.ts'
import { PROVIDER, registerSkillPathActivator, activationFor } from './skill-semantics.ts'

/** Skills live under this directory in a plugin root, when present. */
export const STANDARD_SKILLS_DIR = 'skills'

/** One skill file located under a plugin skill root. */
interface PluginSkillFile {
  readonly name: string
  readonly path: string
  readonly directory: string
}

/** The skill registry seam that accepts runtime skill registrations. */
export interface SkillsSeam {
  /**
   * Register a runtime skill definition.
   * @param skill - the skill definition to register.
   * @returns the exact disposer that unregisters the skill.
   */
  register(skill: unknown): () => void
}

/** Options for mounting one plugin's skills. */
export interface MountSkillsOptions {
  /** Active context carrying the `fs/observed` event for path activation. */
  readonly ctx: Context
  /** The plugin root directory; standard `skills/` resolves against it. */
  readonly pluginRoot: string
  /** The parsed manifest, whose `skills` paths add extra skill roots. */
  readonly manifest: CcPluginManifest
  /** The skill registry seam (probed; `undefined` to skip skills). */
  readonly skills: SkillsSeam | undefined
  /** The subagent seam presence (drives `context: fork` routing). */
  readonly subagentsPresent: boolean
}

/**
 * Discover and register a plugin's skills, wiring activation semantics.
 * @param options - plugin root, manifest, and the skill/subagent seams.
 * @returns mounted disposers and per-component counts.
 */
export async function mountSkills(options: MountSkillsOptions): Promise<{ disposers: (() => void)[]; tally: ComponentTally; warnings: string[] }> {
  const tally = new ComponentTally('skills')
  const disposers: (() => void)[] = []
  const globWarnings: string[] = []
  if (options.skills === undefined) {
    tally.addSkipped('skill registry seam "skills" is not mounted')
    return { disposers, tally, warnings: globWarnings }
  }
  const roots = skillRoots(options.pluginRoot, options.manifest, globWarnings)
  if (roots.length === 0) {
    tally.addSkipped('plugin ships no skills directory or manifest skills paths')
    return { disposers, tally, warnings: globWarnings }
  }
  const files = await collectSkillFiles(roots)
  if (files.length === 0) {
    tally.addSkipped('plugin ships no skills')
    return { disposers, tally, warnings: globWarnings }
  }
  try {
    for (const file of files) {
      // Transactional per skill (design 2026-12-20 § Component fixes 3): each
      // skill's disposers are staged locally and transferred to the component
      // list ONLY after that skill fully succeeds — a parse error or an
      // activator failure after a successful registration unwinds exactly
      // that skill's registrations and is tallied, never the whole mount.
      const staged: (() => void)[] = []
      try {
        const loaded = await loadSkillFile(file)
        if (loaded === undefined) {
          tally.addFailed(`could not parse skill "${file.name}"`)
          continue
        }
        const { parsed, body } = loaded
        const name = resolveSkillName(file, parsed)
        if (!isSkillName(name)) {
          tally.addFailed(`skill "${file.name}" has no valid registry name (frontmatter name: ${declaredSkillName(parsed) ?? 'absent'})`)
          continue
        }
        const metadata = toMetadata(parsed)
        const definition: SkillDefinition = {
          name,
          description: parsed.description,
          ...parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {},
          invocation: ccInvocation(parsed),
          source: 'project-dsh',
          provider: PROVIDER,
          resourceBase: { kind: 'directory', path: file.directory },
          path: file.path,
          content: body,
          metadata: metadata as unknown as Readonly<Record<string, unknown>>,
        }
        staged.push(options.skills.register(definition))
        staged.push(registerSkillPathActivator(options.ctx, definition, options.pluginRoot))
        activationFor(metadata, options.subagentsPresent)
        tally.addLoaded()
        disposers.push(...staged)
      } catch (error) {
        // Unwind this skill's own registrations (reverse mount order), then
        // tally the failure individually; the rest of the plugin stands.
        for (const dispose of staged.reverse()) dispose()
        tally.addFailed(`skill "${file.name}": ${String(error)}`)
      }
    }
  } catch (error) {
    // Transactional (the mountAgents pattern): an escaping failure rolls back
    // every registration THIS call already made, so a mid-mount throw leaks
    // no partial mount into the host registry.
    for (const dispose of disposers) dispose()
    throw error
  }
  return { disposers, tally, warnings: globWarnings }
}

/** Default `skills/` plus manifest paths; overlay replace drops the default dir. */
function skillRoots(pluginRoot: string, manifest: CcPluginManifest, globWarnings: string[]): string[] {
  const roots: string[] = []
  if (!manifest.skillsReplaceDefault) roots.push(join(pluginRoot, STANDARD_SKILLS_DIR))
  for (const path of manifest.skills) {
    // Glob policy (plan §3.4): `dir/**` walks recursively; other globs skip
    // with a warning, never expanded; literals keep today's semantics.
    const kind = globPathKind(path)
    if (kind === 'unsupported') {
      globWarnings.push(`skipped skills entry "${path}": glob patterns other than a trailing "/**" are not expanded`)
      continue
    }
    if (kind === 'recursive') roots.push(...collectSkillDirsSync(resolve(pluginRoot, path.slice(0, -3))))
    else roots.push(resolve(pluginRoot, path))
  }
  return roots
}

/** The dir plus every subdir that directly holds a `SKILL.md` (cheap `/**` walk). */
function collectSkillDirsSync(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md')) {
      found.push(current)
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(current, entry.name))
    }
  }
  walk(dir)
  return found
}

/**
 * Collect `SKILL.md` files from plugin skill roots. A root that itself holds
 * `SKILL.md` is one skill (marketplace overlay listing `./skills/xlsx`);
 * otherwise scan one-level children (`skills/<name>/SKILL.md`).
 */
async function collectSkillFiles(roots: string[]): Promise<PluginSkillFile[]> {
  const found: PluginSkillFile[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    for (const file of await skillsInRoot(root)) {
      if (seen.has(file.path)) continue
      seen.add(file.path)
      found.push(file)
    }
  }
  return found
}

async function skillsInRoot(root: string): Promise<PluginSkillFile[]> {
  const direct = join(root, 'SKILL.md')
  if (await isReadable(direct)) {
    return [{ name: basename(root), path: direct, directory: root }]
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found: PluginSkillFile[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const directory = join(root, entry.name)
    const path = join(directory, 'SKILL.md')
    if (!await isReadable(path)) continue
    found.push({ name: entry.name, path, directory })
  }
  return found
}

/** The frontmatter `name`, when the parsed skill actually declares a string. */
function declaredSkillName(parsed: CcPluginFrontmatter): string | undefined {
  const value: unknown = parsed.name
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Registry name for one discovered skill.
 *
 * The directory-derived name wins whenever it is already a valid skill name
 * (the CC convention: a plugin skill's identity is its directory). A root
 * whose basename cannot be a registry name falls back to the frontmatter
 * `name`. That shape is reachable whenever a manifest lists a skill root
 * directly -- `"skills": ["./"]` makes the plugin root itself the skill, and
 * the install path is versioned (`<cache>/<marketplace>/<plugin>/3.1.0`), so
 * the basename is a version; any non-kebab directory hits it too. CC keys such
 * a skill `${pluginName}:${basename}` with no grammar check, so a fallback
 * name is a dsh-cc-side name rather than CC's key, and a collision with
 * another plugin's skill is resolved first-wins by the registry.
 */
function resolveSkillName(file: PluginSkillFile, parsed: CcPluginFrontmatter): string {
  if (isSkillName(file.name)) return file.name
  return declaredSkillName(parsed) ?? file.name
}

async function isReadable(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Read and parse one skill file's frontmatter and body. */
async function loadSkillFile(file: PluginSkillFile): Promise<{ parsed: CcPluginFrontmatter; body: string } | undefined> {
  let raw: string
  try {
    raw = await readFile(file.path, 'utf8')
  } catch {
    return undefined
  }
  const document = parseCcFrontmatterDocument(raw)
  const parsed = parseCcFrontmatter(raw)
  if (document === undefined || parsed === undefined) return undefined
  return { parsed, body: document.body }
}

/** The frontmatter surface the loader's metadata builder reads (strict view: the skill path never parses tolerantly). */
type CcPluginFrontmatter = ParsedCcFrontmatter

/** Build CC metadata for a parsed plugin skill, mirroring the provider's view. */
function toMetadata(parsed: CcPluginFrontmatter): CcSkillMetadata {
  return {
    allowedTools: parsed.allowedTools,
    arguments: parsed.arguments,
    deprecated: false,
    source: 'additional',
    unknown: parsed.unknown,
    ...parsed.argumentHint !== undefined ? { argumentHint: parsed.argumentHint } : {},
    ...parsed.version !== undefined ? { version: parsed.version } : {},
    ...parsed.model !== undefined ? { model: parsed.model } : {},
    ...parsed.executionContext !== undefined ? { executionContext: parsed.executionContext } : {},
    ...parsed.agent !== undefined ? { agent: parsed.agent } : {},
    ...parsed.effort !== undefined ? { effort: parsed.effort } : {},
    ...parsed.shell !== undefined ? { shell: parsed.shell } : {},
    ...parsed.hooks !== undefined ? { hooks: parsed.hooks } : {},
    ...parsed.paths !== undefined ? { paths: parsed.paths } : {},
  }
}
