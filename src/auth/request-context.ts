import type { Hotel } from '../generated/prisma-mongo';
import type { Actor, Permission } from './policy';

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role?: string | null;
}

export interface AuthenticatedSession {
  id: string;
  userId: string;
  expiresAt: Date;
  activeOrganizationId?: string | null;
}

export interface HotelScope {
  id: string;
  slug: string;
  name: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
      authSession?: AuthenticatedSession;
      actor?: Actor;
      hotel?: Hotel;
      hotelScope?: HotelScope;
    }
  }
}

/** Converts Node's incoming headers into the Web Headers object Better Auth expects. */
export function toHeaders(request: {
  headers: Record<string, string | string[] | undefined>;
}): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (!value) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
      continue;
    }
    headers.set(key, value);
  }
  return headers;
}

export type { Permission };
