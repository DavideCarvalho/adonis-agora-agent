import type { MemoryPermissionCheck } from '../memory/scope.js';
import type { Actor } from '../types.js';
import { type AuthzServiceLike, defaultUserFromActor } from './authz-tool-authorizer.js';

export interface AuthzMemoryPermissionsConfig {
  /** The `AuthzService`, or a function returning it (config files run before the container). */
  authz: AuthzServiceLike | (() => AuthzServiceLike | Promise<AuthzServiceLike>);
  /** The user authz checks. Default `{ id: actor.id }`. */
  userFromActor?: (actor: Actor) => unknown;
}

/** `memoryScope({ can })` answered by `@adonis-agora/authz`, in the actor's tenant. */
export function authzMemoryPermissions(
  config: AuthzMemoryPermissionsConfig,
): MemoryPermissionCheck {
  const userFromActor = config.userFromActor ?? defaultUserFromActor;
  return async (actor, permission) => {
    const authz = typeof config.authz === 'function' ? await config.authz() : config.authz;
    return authz.can(
      userFromActor(actor),
      permission,
      actor.tenantRef !== undefined ? { scope: { tenantId: actor.tenantRef } } : {},
    );
  };
}
