import { SetMetadata } from '@nestjs/common';
import type { Industry } from '../hotels/industry';
import type { Permission } from './policy';

export const IS_PUBLIC_KEY = 'mehmaan:public';
export const REQUIRE_PERMISSION_KEY = 'mehmaan:permission';
export const HOTEL_SCOPED_KEY = 'mehmaan:hotel-scoped';
export const INDUSTRY_KEY = 'mehmaan:industry';

/** Route is reachable without a session (health, public webhooks). */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

/** Session is required, and the actor must hold this permission. */
export const RequirePermission = (permission: Permission) =>
  SetMetadata(REQUIRE_PERMISSION_KEY, permission);

/**
 * Route is scoped to the hotel in `:slug`. The guard resolves the hotel, builds
 * the actor's memberships and checks the permission against that hotel.
 */
export const HotelScoped = () => SetMetadata(HOTEL_SCOPED_KEY, true);

/**
 * The route exists only for businesses of these industries; any other business
 * gets a 404. Works together with @HotelScoped(), which resolves the business.
 */
export const ForIndustry = (...industries: [Industry, ...Industry[]]) =>
  SetMetadata(INDUSTRY_KEY, industries);
