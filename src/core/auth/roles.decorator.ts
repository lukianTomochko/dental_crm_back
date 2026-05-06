import { SetMetadata } from '@nestjs/common';

export const ROLES_METADATA_KEY = 'roles';

/**
 * Decorator: declare which Firestore `role` values are allowed to
 * call this controller / route. The `RolesGuard` reads the metadata
 * via `Reflector` and rejects anything else with 403.
 *
 * Usage:
 *   `@UseGuards(RolesGuard)`
 *   `@Roles('Admin', 'System')`
 *
 * String values must match the Firestore `users.<uid>.role` field
 * verbatim — there is no enum for them yet, just convention.
 */
export const Roles = (...roles: string[]) =>
  SetMetadata(ROLES_METADATA_KEY, roles);
