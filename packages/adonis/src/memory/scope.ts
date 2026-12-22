import type { Actor, AgentStructuredMemoryConfig, StructuredMemoryScope } from '../types.js';
import { normalizeScopeTags } from './scope-tags.js';
import type { UpsertMemoryBankInput } from './types.js';

/** What `resolveBank` is called with. */
export type MemoryScopeContext = Parameters<AgentStructuredMemoryConfig['resolveBank']>[0];

/**
 * May this person do this? Your own authorization (a Bouncer ability, a column on the user, an
 * external service), or `authzMemoryPermissions()` for `@adonis-agora/authz`.
 */
export type MemoryPermissionCheck = (
  actor: Actor,
  permission: string,
  context: MemoryScopeContext,
) => boolean | Promise<boolean>;

type PerTurn<T> = T | ((context: MemoryScopeContext) => T | Promise<T>);

export interface MemoryScopeOptions {
  /** The bank of a turn, or `null` for no memory in it. */
  bank: (context: MemoryScopeContext) => string | null | Promise<string | null>;
  /** Default: the actor's `tenantRef`. */
  tenant?: (context: MemoryScopeContext) => string | null | Promise<string | null>;
  /** Tags on what the turn writes; the turn also reads them. Default: none (the whole bank's). */
  write?: PerTurn<readonly string[]>;
  /** The permission each other tag needs to be read: `{ 'channel:managers': 'managers.read' }`. */
  read?: PerTurn<Readonly<Record<string, string>>>;
  /** Answers `read`. A check that throws counts as a no. */
  can?: MemoryPermissionCheck;
  /** Hide untagged units too. Default `false`. */
  strict?: boolean;
  /** Metadata of the bank, notably its `mission`. */
  describe?: Omit<UpsertMemoryBankInput, 'id' | 'tenantId'>;
}

/**
 * Builds `structuredMemory.resolveBank` for a bank people share, from who may read what:
 *
 * ```ts
 * resolveBank: memoryScope({
 *   bank: ({ actor }) => (actor.tenantRef ? `team:${actor.tenantRef}` : null),
 *   write: ({ actor }) => [`user:${actor.id}`],
 *   read: { 'channel:managers': 'managers.read' },
 *   can: (actor, permission) => myPermissions.check(actor.id, permission),
 * })
 * ```
 */
export function memoryScope(
  options: MemoryScopeOptions,
): AgentStructuredMemoryConfig['resolveBank'] {
  if (options.read && !options.can) {
    throw new Error(
      '[@adonis-agora/agent] memoryScope: `read` needs `can`, which says who has each permission.',
    );
  }
  return async (context): Promise<StructuredMemoryScope | null> => {
    const bankId = await options.bank(context);
    if (!bankId?.trim()) return null;
    const own = normalizeScopeTags(await perTurn(options.write, context));
    const guarded = Object.entries((await perTurn(options.read, context)) ?? {});
    // One check per permission, however many tags need it.
    const answers = new Map<string, Promise<boolean>>();
    const allowed = async (permission: string): Promise<boolean> => {
      try {
        return (await options.can!(context.actor, permission, context)) === true;
      } catch (error) {
        console.warn(
          `[@adonis-agora/agent] memoryScope: the check of "${permission}" failed, so its memories stay hidden: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
    };
    const readable = await Promise.all(
      guarded.map(async ([tag, permission]) => {
        const answer = answers.get(permission) ?? allowed(permission);
        answers.set(permission, answer);
        return (await answer) ? tag : null;
      }),
    );
    return {
      bankId,
      tenantId: options.tenant ? await options.tenant(context) : (context.actor.tenantRef ?? null),
      scopeTags: own,
      scopeFilter: {
        allowedTags: normalizeScopeTags([
          ...own,
          ...readable.filter((tag): tag is string => tag !== null),
        ]),
        ...(options.strict ? { strictTagsOnly: true } : {}),
      },
      ...(options.describe ? { bank: options.describe } : {}),
    };
  };
}

async function perTurn<T>(
  value: PerTurn<T> | undefined,
  context: MemoryScopeContext,
): Promise<T | undefined> {
  return typeof value === 'function'
    ? (value as (context: MemoryScopeContext) => T | Promise<T>)(context)
    : value;
}
