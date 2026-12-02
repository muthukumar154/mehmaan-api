import { Injectable } from '@nestjs/common';
import { auth } from './auth';
import type { AuthenticatedSession, AuthenticatedUser } from './request-context';

/**
 * Thin Nest wrapper so controllers and guards never import Better Auth
 * directly, and so the session shape is normalised in one place.
 */
@Injectable()
export class AuthService {
  async getSession(
    headers: Headers,
  ): Promise<{ user: AuthenticatedUser; session: AuthenticatedSession } | null> {
    const result = await auth.api.getSession({ headers });
    if (!result?.user) return null;

    const user = result.user as unknown as {
      id: string;
      email: string;
      name: string;
      role?: string | null;
    };
    const session = result.session as unknown as {
      id: string;
      userId: string;
      expiresAt: Date;
      activeOrganizationId?: string | null;
    };

    return {
      user: { id: user.id, email: user.email, name: user.name, role: user.role ?? null },
      session: {
        id: session.id,
        userId: session.userId,
        expiresAt: session.expiresAt,
        activeOrganizationId: session.activeOrganizationId ?? null,
      },
    };
  }

  async signUpEmail(input: { email: string; password: string; name: string }) {
    return auth.api.signUpEmail({ body: input });
  }
}
