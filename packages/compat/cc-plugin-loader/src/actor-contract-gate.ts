/**
 * The `actor-contract` settings gate for the plugin loader (docs/plans/
 * 2026-09-21-subagent-actor-contract-prompts.md §3.2): the settings namespace
 * holding the model-pattern list that decides whether a marked actor-contract
 * block survives into a subagent persona. The section is installed at plugin
 * mount. The spawn-time READ moved to the Task tool's own gate (same
 * namespace): the `AgentProvider` that read this module's patterns at `start`
 * time is removed (design 2026-12-20-web-cc-mode-preset §3), so this package
 * now only OWNS the section mount and the local reader returned from
 * `mountCcPlugin`.
 *
 * This package publishes NO cordis service: the task package owns
 * `ccActorContractGate`, and a duplicate provide would throw on co-mount.
 * Only the settings section is installed here (installSectionSafe's
 * multi-owner semantics mean the second mounter gets a live setSource via
 * settings/updated; identical schema + defaults make that safe), and the
 * returned gate instance is the package's local live reader.
 *
 * KEEP IN SYNC: the namespace + schema are duplicated in
 * `packages/subagent/task/src/actor-contract-gate.ts` so either mount order
 * wins via installSectionSafe's multi-owner semantics; the candidates rule
 * and dispatch default are shared from `@dsh-cc/claude-code-agents`.
 *
 * @module @dsh-cc/plugin-loader/actor-contract-gate
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@dsh-cc/settings'
import z from '@deepseek-ai/schemastery'
import { installSectionSafe } from '@dsh-cc/settings/ns'
import { DEFAULT_ACTOR_CONTRACT_MODELS, gateCandidates } from '@dsh-cc/claude-code-agents'

// The candidates rule and dispatch default live in @dsh-cc/claude-code-agents
// so every seam (task, loader, resume-pins re-fingerprint) shares one source.
export { DEFAULT_ACTOR_CONTRACT_MODELS, gateCandidates }

/** The settings namespace for the actor-contract gate (kebab-case discipline). */
export const ACTOR_CONTRACT_NAMESPACE = 'actor-contract' as SettingsNamespace

/** The resolved settings section for the namespace. */
export interface ActorContractSettings {
  /** Model patterns (case-insensitive globs, `*` the only wildcard). */
  readonly models: string[]
}

/**
 * The section schema. The default DOES materialize (unlike permission-rules'
 * absence-preserving sub-objects): gate-on-by-default is the product decision,
 * while an explicit user `[]` stays a real array and closes the gate.
 */
export function actorContractSettingsSchema(): z<ActorContractSettings> {
  return z.object({
    models: z.array(z.string()).default([...DEFAULT_ACTOR_CONTRACT_MODELS]),
  }) as unknown as z<ActorContractSettings>
}

/**
 * Live gate state pinned to one context: `setSource`/`onChange` follow the
 * settings-ns hook surface (the second owner of the namespace gets a live
 * `setSource` via `settings/updated`, so patterns stay hot). When no settings
 * provider ever attaches, the class keeps the DISPATCH-TIME default.
 */
export class ActorContractGate {
  private current: readonly string[] = DEFAULT_ACTOR_CONTRACT_MODELS
  private read: (() => ActorContractSettings) | undefined

  /** The configured patterns; read at spawn time by the seam call site. */
  patterns(): readonly string[] {
    return this.current
  }

  /** Settings-ns hook: point the live read at the current section source. */
  setSource(current: () => ActorContractSettings): void {
    this.read = current
  }

  /** Settings-ns hook: re-read the section (attach or a committed change). */
  onChange(): void {
    this.current = this.read?.().models ?? [...DEFAULT_ACTOR_CONTRACT_MODELS]
  }
}

/**
 * Options for {@link mountActorContractGate}.
 */
export interface MountActorContractGateOptions {
  /**
   * Discovery scope (design 2026-12-20-web-cc-plugin-layer § Trust boundary
   * 4). `'user'` mounts NO settings section at all: the gate reads the
   * `actor-contract` key once through the provider's TRUSTED layers
   * (`trustedSection`, user/flag/policy — never launch-cwd project/local
   * layers), falling back to the fixed trusted defaults when the provider
   * lacks the reader or no trusted layer carries the key. The regular merged
   * reader stays for scope-free (TUI-lane) mounts.
   */
  readonly discoveryScope?: 'user'
}

/**
 * Resolve one trusted-read section through the section schema: valid shapes
 * resolve with defaults filled; junk shapes and absent sections both fall
 * back to the fixed trusted defaults (the gate never trusts a repo layer).
 */
function trustedActorContractSection(provider: { trustedSection?: (key: string) => Record<string, unknown> | undefined } | undefined): ActorContractSettings {
  const section = provider?.trustedSection?.(ACTOR_CONTRACT_NAMESPACE)
  if (section === undefined) return { models: [...DEFAULT_ACTOR_CONTRACT_MODELS] }
  try {
    return (actorContractSettingsSchema() as unknown as (value: unknown) => ActorContractSettings)(structuredClone(section))
  } catch {
    return { models: [...DEFAULT_ACTOR_CONTRACT_MODELS] }
  }
}

/**
 * Install the `actor-contract` settings section when a settings provider
 * exists (absent provider → default patterns) and return the local live gate
 * the plugin's `AgentProvider`s read at spawn time. No cordis service is
 * provided — the task package owns `ccActorContractGate`.
 *
 * With `discoveryScope: 'user'` the section is NOT installed (it must not
 * surface as a web-visible settings namespace); the gate keeps the trusted
 * one-shot read instead.
 * @param ctx - the context the loader mounts on.
 * @param options - the discovery-scope threading for the trusted-only reader.
 * @returns the live gate instance.
 */
export function mountActorContractGate(ctx: Context, options?: MountActorContractGateOptions): ActorContractGate {
  const gate = new ActorContractGate()
  ctx.inject(['settings'], () => {
    if (options?.discoveryScope === 'user') {
      const provider = ctx.get('settings') as { trustedSection?: (key: string) => Record<string, unknown> | undefined } | undefined
      const resolved = trustedActorContractSection(provider)
      gate.setSource(() => resolved)
      gate.onChange()
      return
    }
    installSectionSafe<ActorContractSettings>(ctx, ACTOR_CONTRACT_NAMESPACE, actorContractSettingsSchema(), {
      models: [...DEFAULT_ACTOR_CONTRACT_MODELS],
    }, {
      setSource: (current) => { gate.setSource(current) },
      onChange: () => gate.onChange(),
    })
  })
  return gate
}
