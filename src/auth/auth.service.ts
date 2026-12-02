import { Injectable } from '@nestjs/common';
import { auth } from './auth';

/** Thin Nest wrapper so controllers never import Better Auth directly. */
@Injectable()
export class AuthService {
  get enabled(): boolean {
    return true;
  }

  async getSession(headers: Headers) {
    return auth.api.getSession({ headers });
  }

  async signUpEmail(input: { email: string; password: string; name: string }) {
    return auth.api.signUpEmail({ body: input });
  }
}
