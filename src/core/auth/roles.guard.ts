import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FirebaseService } from '../firebase/firebase.service';
import { ROLES_METADATA_KEY } from './roles.decorator';

/**
 * Authorization guard backed by Firebase identity + Firestore profile.
 *
 *   1. Extract the bearer token from `Authorization`.
 *   2. Verify it via `firebase.getAuth().verifyIdToken()` → caller UID.
 *   3. Read `users/<uid>` from Firestore to get the canonical role.
 *   4. Compare against the `@Roles(...)` metadata on the route /
 *      controller. Missing metadata = guard does nothing (open route).
 *
 * Returning 401 vs 403:
 *   - missing/invalid token  → 401 UnauthorizedException
 *   - valid token but wrong role → 403 ForbiddenException
 *
 * The decoded principal is attached to `req.user = { uid, role }`
 * so downstream handlers can read it without re-verifying the token.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly firebase: FirebaseService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<string[] | undefined>(
      ROLES_METADATA_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    // No `@Roles` metadata = the route is intentionally open. We
    // still skip the rest to avoid an unnecessary Firestore read.
    if (!required || required.length === 0) return true;

    const req = ctx.switchToHttp().getRequest();
    const authHeader: string | undefined = req.headers['authorization'];
    const idToken =
      authHeader && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    if (!idToken) {
      throw new UnauthorizedException('Відсутній токен авторизації.');
    }

    let uid: string;
    try {
      const decoded = await this.firebase.getAuth().verifyIdToken(idToken);
      uid = decoded.uid;
    } catch {
      throw new UnauthorizedException('Недійсний токен авторизації.');
    }

    const snap = await this.firebase
      .getFirestore()
      .collection('users')
      .doc(uid)
      .get();
    if (!snap.exists) {
      // The Firebase account exists but the Firestore profile that
      // assigns roles does not — treat it as unauthorised, not just
      // forbidden, so the FE knows to log the user back out.
      throw new UnauthorizedException('Профіль користувача не знайдено.');
    }
    const data: any = snap.data() || {};
    const role = String(data.role || '').trim();
    if (!role || !required.includes(role)) {
      throw new ForbiddenException(
        'Недостатньо прав для виконання цієї операції.',
      );
    }

    // Stash on the request for downstream handlers (avoids re-verify).
    req.user = { uid, role };
    return true;
  }
}
