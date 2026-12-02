import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AuthService } from '../auth.service';
import { IS_PUBLIC_KEY } from '../decorators';
import { toHeaders } from '../request-context';

/**
 * Authenticates every route by default. Routes opt out with @Public().
 * Runs before PermissionGuard, which reads the actor it attaches.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const session = await this.auth.getSession(toHeaders(request));

    if (!session) {
      throw new UnauthorizedException('Authentication required.');
    }

    request.authUser = session.user;
    request.authSession = session.session;
    return true;
  }
}
