/**
 * Authorization is a pure function of the actor's memberships, so it can be
 * tested without a database, an HTTP request or Nest.
 *
 * Two levels exist:
 *   - platform admin: us. Sees and administers every hotel.
 *   - hotel roles: owner / staff, scoped to one hotel via the organization
 *     membership that Better Auth stores in `members`.
 */

export const PERMISSIONS = [
  'hotel:read',
  'hotel:manage',
  'kb:read',
  'kb:manage',
  'conversation:read',
  'conversation:reply',
  'lead:read',
  'lead:manage',
  'inquiry:read',
  'inquiry:manage',
  'member:manage',
  // Direct booking engine: room types and prices, and booking requests.
  'rooms:manage',
  'rates:manage',
  'reservation:read',
  'reservation:decide',
  // Retail: the product catalogue, and order requests.
  'product:read',
  'product:manage',
  'product:stock',
  'order:read',
  'order:decide',
  // Real estate: property listings.
  'listing:read',
  'listing:manage',
  'platform:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type HotelRole = 'owner' | 'staff';

export interface ActorMembership {
  hotelId: string;
  role: HotelRole;
}

export interface Actor {
  userId: string;
  platformAdmin: boolean;
  memberships: ActorMembership[];
}

/** Roles stored on the Better Auth user by the admin plugin. */
const PLATFORM_ADMIN_ROLES = new Set(['admin', 'platform_admin']);

export function isPlatformAdmin(userRole: string | null | undefined): boolean {
  return Boolean(userRole && PLATFORM_ADMIN_ROLES.has(userRole));
}

const OWNER_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'hotel:read',
  'hotel:manage',
  'kb:read',
  'kb:manage',
  'conversation:read',
  'conversation:reply',
  'lead:read',
  'lead:manage',
  'inquiry:read',
  'inquiry:manage',
  'member:manage',
  'rooms:manage',
  'rates:manage',
  'reservation:read',
  'reservation:decide',
  'product:read',
  'product:manage',
  'product:stock',
  'order:read',
  'order:decide',
  'listing:read',
  'listing:manage',
]);

const STAFF_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'hotel:read',
  'kb:read',
  'conversation:read',
  'conversation:reply',
  'lead:read',
  'inquiry:read',
  // Front-desk staff accept and reject booking requests.
  'reservation:read',
  'reservation:decide',
  // Shop staff handle orders and stock; only owners change products and prices.
  'product:read',
  'product:stock',
  'order:read',
  'order:decide',
  // Agents see listings; only owners change them.
  'listing:read',
]);

/** Permissions granted by a hotel-level role, ignoring platform admin. */
export function permissionsForRole(role: HotelRole): ReadonlySet<Permission> {
  return role === 'owner' ? OWNER_PERMISSIONS : STAFF_PERMISSIONS;
}

export function normalizeHotelRole(role: string | null | undefined): HotelRole | null {
  if (role === 'owner') return 'owner';
  if (role === 'staff') return 'staff';
  return null;
}

export function actorCan(actor: Actor, permission: Permission, hotelId: string): boolean {
  if (actor.platformAdmin) return true;

  const memberships = actor.memberships.filter((membership) => membership.hotelId === hotelId);
  return memberships.some((membership) => permissionsForRole(membership.role).has(permission));
}

/** Hotels the actor may see at all, used to scope list endpoints. */
export function visibleHotelIds(actor: Actor): string[] | 'all' {
  if (actor.platformAdmin) return 'all';
  return [...new Set(actor.memberships.map((membership) => membership.hotelId))];
}

export function buildActor(input: {
  userId: string;
  userRole: string | null | undefined;
  memberships: ActorMembership[];
}): Actor {
  return {
    userId: input.userId,
    platformAdmin: isPlatformAdmin(input.userRole),
    memberships: input.memberships,
  };
}
