import {
  actorCan,
  buildActor,
  isPlatformAdmin,
  normalizeHotelRole,
  PERMISSIONS,
  permissionsForRole,
  visibleHotelIds,
  type Actor,
  type Permission,
} from '../../../src/auth/policy';
import { assert, assertEqual } from '../assert';

const HOTEL_A = 'hotel-a';
const HOTEL_B = 'hotel-b';

const ownerA: Actor = {
  userId: 'u1',
  platformAdmin: false,
  memberships: [{ hotelId: HOTEL_A, role: 'owner' }],
};
const staffA: Actor = {
  userId: 'u2',
  platformAdmin: false,
  memberships: [{ hotelId: HOTEL_A, role: 'staff' }],
};
const platformAdmin: Actor = { userId: 'u3', platformAdmin: true, memberships: [] };

function allowed(actor: Actor, permission: Permission, hotelId: string): boolean {
  return actorCan(actor, permission, hotelId);
}

export const policyCase = {
  name: 'policy',
  run(): void {
    // Platform admin bypasses hotel scoping entirely.
    for (const permission of PERMISSIONS) {
      assert(allowed(platformAdmin, permission, HOTEL_A), `platform admin ${permission}`);
    }
    assertEqual(visibleHotelIds(platformAdmin), 'all', 'platform admin sees all hotels');

    // Owner: full control of their hotel, no platform powers.
    assert(allowed(ownerA, 'hotel:manage', HOTEL_A), 'owner manages hotel');
    assert(allowed(ownerA, 'kb:manage', HOTEL_A), 'owner manages KB');
    assert(allowed(ownerA, 'member:manage', HOTEL_A), 'owner manages members');
    assert(allowed(ownerA, 'conversation:reply', HOTEL_A), 'owner replies');
    assert(allowed(ownerA, 'inquiry:manage', HOTEL_A), 'owner moves enquiries');
    assert(!allowed(ownerA, 'platform:manage', HOTEL_A), 'owner is not platform admin');

    // Staff: front-desk powers only.
    assert(allowed(staffA, 'conversation:reply', HOTEL_A), 'staff replies');
    assert(allowed(staffA, 'conversation:read', HOTEL_A), 'staff reads conversations');
    assert(allowed(staffA, 'lead:read', HOTEL_A), 'staff reads leads');
    assert(allowed(staffA, 'inquiry:read', HOTEL_A), 'staff reads enquiries');
    assert(!allowed(staffA, 'inquiry:manage', HOTEL_A), 'staff cannot move an enquiry');
    assert(!allowed(staffA, 'kb:manage', HOTEL_A), 'staff cannot manage KB');
    assert(!allowed(staffA, 'hotel:manage', HOTEL_A), 'staff cannot manage hotel');
    assert(!allowed(staffA, 'member:manage', HOTEL_A), 'staff cannot manage members');
    assert(!allowed(staffA, 'lead:manage', HOTEL_A), 'staff cannot manage leads');
    assert(!allowed(staffA, 'platform:manage', HOTEL_A), 'staff is not platform admin');

    // Tenant isolation: a member of A has no rights on B, in either direction.
    assert(!allowed(ownerA, 'hotel:read', HOTEL_B), 'owner A cannot read hotel B');
    assert(!allowed(staffA, 'conversation:reply', HOTEL_B), 'staff A cannot reply at hotel B');

    // A user with memberships at two hotels gets each role where it applies.
    const mixed: Actor = {
      userId: 'u4',
      platformAdmin: false,
      memberships: [
        { hotelId: HOTEL_A, role: 'owner' },
        { hotelId: HOTEL_B, role: 'staff' },
      ],
    };
    assert(allowed(mixed, 'kb:manage', HOTEL_A), 'owner at A can manage KB at A');
    assert(!allowed(mixed, 'kb:manage', HOTEL_B), 'staff at B cannot manage KB at B');
    assertEqual(visibleHotelIds(mixed).length, 2, 'mixed actor sees two hotels');

    // An actor with no memberships can do nothing.
    const nobody: Actor = { userId: 'u5', platformAdmin: false, memberships: [] };
    assert(!allowed(nobody, 'hotel:read', HOTEL_A), 'no membership, no access');
    assertEqual(visibleHotelIds(nobody).length, 0, 'no memberships, no hotels');

    // Role normalisation: unknown roles are dropped, not upgraded.
    assertEqual(normalizeHotelRole('owner'), 'owner', 'owner normalized');
    assertEqual(normalizeHotelRole('staff'), 'staff', 'staff normalized');
    assertEqual(normalizeHotelRole('admin'), null, 'unknown role dropped');
    assertEqual(normalizeHotelRole(null), null, 'null role dropped');

    // Only the admin plugin roles grant platform rights.
    assert(isPlatformAdmin('admin'), 'admin is platform admin');
    assert(isPlatformAdmin('platform_admin'), 'platform_admin is platform admin');
    assert(!isPlatformAdmin('user'), 'user is not platform admin');
    assert(!isPlatformAdmin(null), 'null is not platform admin');

    // Every permission is granted to owners except the platform one; this is a
    // control case so a future permission added to PERMISSIONS must be assigned
    // deliberately rather than silently defaulting to owner.
    const ownerPermissions = permissionsForRole('owner');
    for (const permission of PERMISSIONS) {
      if (permission === 'platform:manage') {
        assert(!ownerPermissions.has(permission), 'owner never gets platform:manage');
        continue;
      }
      assert(ownerPermissions.has(permission), `owner has ${permission}`);
    }

    // buildActor maps the stored role string exactly once.
    const built = buildActor({ userId: 'u9', userRole: 'admin', memberships: [] });
    assert(built.platformAdmin, 'buildActor honours admin role');
    assertEqual(built.userId, 'u9', 'buildActor keeps user id');
  },
};
