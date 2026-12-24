import type { FastifyInstance } from 'fastify';
import { accountPages } from './account-pages.ts';
import { adminsPages } from './admins-pages.ts';
import type { AdminOptions, AdminPages } from './area.ts';
import { dashboardPage, type DashboardProblems } from './dashboard-page.ts';
import { loginPages } from './login-pages.ts';
import { passkeyService } from './passkeys.ts';
import type { AdminEmail } from './password-reset.ts';
import { sessionAuth, type SessionAuthOptions } from './session-auth.ts';

export interface SignInOptions extends SessionAuthOptions, DashboardProblems {
  /** Feature pages, shown in the navigation between Home and Admins. */
  pages: readonly AdminPages[];
  /** Without this, "Forgot your password?" explains how to reset it on the server instead. */
  adminEmail?: AdminEmail;
}

/** Everything buildApp needs to serve /admin with real sign-in. */
export function signInOptions({
  pages,
  adminEmail,
  failedGalleries,
  emailProblems,
  ...options
}: SignInOptions): {
  admin: AdminOptions;
  loginPages: (app: FastifyInstance) => Promise<void>;
} {
  const { pool, baseUrl } = options;
  const auth = sessionAuth(options);
  const passkeys = passkeyService(pool, baseUrl);
  return {
    admin: {
      auth,
      pages: [
        dashboardPage(pool, {
          ...(failedGalleries && { failedGalleries }),
          ...(emailProblems && { emailProblems }),
        }),
        ...pages,
        adminsPages(pool, baseUrl),
        accountPages({ pool, auth, passkeys }),
      ],
    },
    loginPages: loginPages({
      pool,
      auth,
      passkeys,
      baseUrl,
      adminEmail: adminEmail?.enabled ? adminEmail : null,
    }),
  };
}
