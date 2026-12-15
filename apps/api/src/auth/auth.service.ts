import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import {
  generateToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '@bmpl/authentication';
import { templates } from '@bmpl/notifications';
import type { ChangePasswordInput, RegisterInput, ResetPasswordInput } from '@bmpl/validation';
import { PrismaService } from '../prisma/prisma.service';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RedisService } from '../redis/redis.service';
import { SessionService, type IssuedSession } from './session.service';

const EMAIL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1h

interface RequestMeta {
  client: string;
  userAgent?: string;
  ipAddress?: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly redis: RedisService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Anti-enumeration, timing half (MDF-24). The anonymous routes below answer { ok: true }
   * whether or not the address has an account, so the body is identical; but a request that
   * awaits a mail round trip only when an account exists is told apart by response time alone.
   * So NO request waits for mail: the token is written (a local database write) and the send
   * is started in the background, after which the response goes out. The paths are identical
   * because neither waits on the transport, not because two costs were matched, and that
   * stays true if the transport changes. A request that sends nothing (no such account, deleted
   * account, already verified) does only the lookup plus one cheap indexed read, standing in for
   * the token write, so the remaining difference is database jitter.
   */
  private async noSendDatabaseCost(): Promise<void> {
    await this.prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(generateToken()) }, select: { id: true } });
  }

  /**
   * Starts the send and returns without waiting. The caller cannot see a failure (the response
   * is uniform by design), so a broken transport would otherwise silently stop every password
   * reset: failures are logged at error level here and by NotificationsService.sendEmail when
   * the provider declines, so they are detectable from the server side.
   */
  private sendInBackground(what: string, message: Parameters<NotificationsService['sendEmail']>[0], to: string): void {
    this.notifications.sendEmail(message, to).catch((err: unknown) => {
      this.logger.error(`${what} email could not be sent: ${err instanceof Error ? err.message : 'unknown error'}`);
    });
  }

  /**
   * Per-ADDRESS (not per-IP) ceiling on reset / verification-resend requests, so a caller
   * spread over many IPs still cannot mail-bomb one inbox. Counted BEFORE any account lookup
   * and identically for real and unknown addresses, so the limiter cannot be used to learn
   * existence. The key is a hash, so no address is stored in Redis. Fails open if Redis is
   * unavailable: the per-IP guard still applies, and a Redis outage must not stop password
   * reset. Skipped in the test environment on the same condition as BmplThrottlerGuard.
   */
  private async underAddressNoticeLimit(route: string, email: string): Promise<boolean> {
    if (
      process.env.NODE_ENV === 'test' &&
      !(process.env.THROTTLE_TEST_ENABLED === 'true' || process.env.THROTTLE_TEST_ENABLED === '1')
    ) {
      return true;
    }
    try {
      const key = `email-notice-limit:${route}:${createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;
      const count = await this.redis.client.incr(key);
      if (count === 1) await this.redis.client.expire(key, this.env.THROTTLE_TTL_SECONDS);
      return count <= this.env.EMAIL_NOTICE_ADDRESS_LIMIT;
    } catch (err) {
      this.logger.warn(`Per-address notice limit unavailable, allowing: ${err instanceof Error ? err.message : 'unknown error'}`);
      return true;
    }
  }

  /**
   * Register a new account. Every new user is created ACTIVE with an APPROVED
   * CUSTOMER role and a BZD wallet account, atomically. An email-verification
   * token is issued (verification gates business features, not basic login).
   */
  async register(input: RegisterInput, meta: RequestMeta): Promise<IssuedSession> {
    const existing = await this.prisma.user.findUnique({ where: { email: input.email } });
    if (existing) {
      // Do not disclose which emails are registered.
      throw new BadRequestException('Unable to register with those details.');
    }

    const passwordHash = await hashPassword(input.password);
    const emailToken = generateToken();

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          firstName: input.firstName,
          lastName: input.lastName,
          phone: input.phone ?? null,
          district: input.district ?? null,
          acceptedTermsAt: new Date(),
          activeRoleCode: 'CUSTOMER',
          roles: {
            create: { roleCode: 'CUSTOMER', status: 'APPROVED', approvedAt: new Date() },
          },
          walletAccounts: { create: { type: 'USER', currency: 'BZD' } },
          emailTokens: {
            create: {
              tokenHash: hashToken(emailToken),
              expiresAt: new Date(Date.now() + EMAIL_TOKEN_TTL_MS),
            },
          },
        },
      });

      await this.audit.record(
        {
          action: 'USER_REGISTERED',
          actorId: created.id,
          targetUserId: created.id,
          ipAddress: meta.ipAddress,
        },
        tx,
      );
      return created;
    });

    const link = `${this.env.NEXT_PUBLIC_SITE_URL}/verify-email?token=${emailToken}`;
    const tpl = templates.emailVerification(link);
    await this.notifications.sendEmail(
      { userId: user.id, type: 'ACCOUNT', title: tpl.title, body: tpl.body },
      user.email,
    );

    return this.sessions.create(
      { id: user.id, activeRoleCode: 'CUSTOMER' },
      meta,
    );
  }

  async login(
    input: { email: string; password: string },
    meta: RequestMeta,
  ): Promise<IssuedSession> {
    const user = await this.prisma.user.findUnique({ where: { email: input.email } });
    // Constant-ish work whether or not the user exists.
    const ok = user
      ? await verifyPassword(user.passwordHash, input.password)
      : await verifyPassword(
          '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$3Q0Xb8m2m0Q3m0Q3m0Q3mA',
          input.password,
        );

    if (!user || !ok) {
      throw new UnauthorizedException('Invalid email or password.');
    }
    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Your account is suspended. Contact support.');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });
    await this.audit.record({
      action: 'USER_LOGGED_IN',
      actorId: user.id,
      targetUserId: user.id,
      ipAddress: meta.ipAddress,
    });

    return this.sessions.create({ id: user.id, activeRoleCode: user.activeRoleCode }, meta);
  }

  async logout(sessionId: string): Promise<void> {
    await this.sessions.revoke(sessionId);
  }

  async verifyEmail(token: string): Promise<void> {
    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    if (!record || record.consumedAt || record.expiresAt < new Date()) {
      throw new BadRequestException('This verification link is invalid or has expired.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.emailVerificationToken.update({
        where: { id: record.id },
        data: { consumedAt: new Date() },
      });
      await tx.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: new Date() },
      });
      await this.audit.record(
        { action: 'EMAIL_VERIFIED', actorId: record.userId, targetUserId: record.userId },
        tx,
      );
    });
  }

  async resendVerification(email: string): Promise<void> {
    if (!(await this.underAddressNoticeLimit('resend-verification', email))) return;
    const user = await this.prisma.user.findUnique({ where: { email } });
    // ACCT-DELETED-ACCOUNT-RESURRECTION: a deleted account is folded into
    // the same silent no-op as "already verified" or "no such email" —
    // it is anti-enumeration by construction (the caller cannot tell which
    // of the three is true), and it is also correct on its own: no mail
    // should ever go out, and no token should ever be mintable, for an
    // account whose owner asked to be erased. Same rule, same shape, in
    // forgotPassword below.
    if (!user || user.emailVerifiedAt || user.deletedAt) {
      await this.noSendDatabaseCost();
      return;
    }
    const token = generateToken();
    await this.prisma.emailVerificationToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + EMAIL_TOKEN_TTL_MS),
      },
    });
    const link = `${this.env.NEXT_PUBLIC_SITE_URL}/verify-email?token=${token}`;
    const tpl = templates.emailVerification(link);
    this.sendInBackground('Verification', { userId: user.id, type: 'ACCOUNT', title: tpl.title, body: tpl.body }, user.email);
  }

  /**
   * Always returns success to prevent account enumeration.
   *
   * ACCT-DELETED-ACCOUNT-RESURRECTION: folded into the same silent no-op as
   * "no such email", for the same reason and the same rule as the twin
   * check in {@link resendVerification} just above — no mail should ever go
   * out, and no token should ever be mintable, for an account whose owner
   * asked to be erased. Read as one decision made twice, not two.
   */
  async forgotPassword(email: string): Promise<void> {
    if (!(await this.underAddressNoticeLimit('forgot-password', email))) return;
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || user.deletedAt) {
      await this.noSendDatabaseCost();
      return;
    }
    const token = generateToken();
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      },
    });
    const link = `${this.env.NEXT_PUBLIC_SITE_URL}/reset-password?token=${token}`;
    const tpl = templates.passwordReset(link);
    this.sendInBackground('Password reset', { userId: user.id, type: 'SECURITY', title: tpl.title, body: tpl.body }, user.email);
  }

  async resetPassword(input: ResetPasswordInput, meta: RequestMeta): Promise<void> {
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashToken(input.token) },
      include: { user: { select: { deletedAt: true } } },
    });
    // ACCT-DELETED-ACCOUNT-RESURRECTION: a token minted BEFORE deletion is
    // still unexpired and unconsumed at the time it's presented here — deletion
    // writes `deletedAt` but never touches outstanding tokens, so without this
    // check this would be a working account takeover on an account its owner
    // erased. Folded into the same generic "invalid or expired" refusal as
    // every other reason this token cannot be honored, rather than a distinct
    // message: the token itself is the only thing that correlates a caller to
    // this specific account, so there is no new enumeration surface either way,
    // and a caller who legitimately has this token gets no less useful an
    // answer than an expired one does today.
    if (!record || record.consumedAt || record.expiresAt < new Date() || record.user.deletedAt) {
      throw new BadRequestException('This reset link is invalid or has expired.');
    }
    const passwordHash = await hashPassword(input.password);
    await this.prisma.$transaction(async (tx) => {
      // Consume conditionally, not unconditionally. The check above is a read
      // taken before this transaction opened, so on its own it cannot promise
      // single use: two requests carrying the same token can both observe
      // `consumedAt: null` and both proceed, and the later one silently decides
      // the account's password. Making the claim itself the write — update only
      // the row that is still unconsumed, and require that it matched — means
      // exactly one racing request can win.
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException('This reset link is invalid or has expired.');
      }
      await tx.user.update({
        where: { id: record.userId },
        data: { passwordHash },
      });
      await this.audit.record(
        {
          action: 'PASSWORD_RESET',
          actorId: record.userId,
          targetUserId: record.userId,
          ipAddress: meta.ipAddress,
        },
        tx,
      );
    });
    // Revoke every existing session — a password reset invalidates all sessions.
    await this.sessions.revokeAllForUser(record.userId);
  }

  /**
   * Authenticated change-password. Unlike resetPassword (a mailed token
   * stands in for identity), the caller here already holds a live session —
   * so the CURRENT password itself is the proof of consent, checked fresh
   * against the stored hash rather than trusted from the session alone.
   *
   * Every account in this schema authenticates with a local password —
   * `User.passwordHash` is non-nullable and there is no external identity
   * provider field, login route or OAuth/SSO integration anywhere in this
   * codebase (verified: no `provider`/`ssoId`/`externalAuth`-shaped column
   * exists, and every "provider" hit elsewhere is a business-domain shipping
   * or passenger provider, unrelated to authentication). So there is no
   * external-IdP account to distinguish and refuse here — reported to god
   * rather than inventing a field or a code path for a case this schema
   * does not have.
   */
  async changePassword(
    userId: string,
    sessionId: string,
    input: ChangePasswordInput,
    meta: RequestMeta,
  ): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const ok = await verifyPassword(user.passwordHash, input.currentPassword);
    if (!ok) {
      throw new BadRequestException('Current password is incorrect.');
    }

    const passwordHash = await hashPassword(input.newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      await this.audit.record(
        {
          action: 'PASSWORD_CHANGED',
          actorId: userId,
          targetUserId: userId,
          ipAddress: meta.ipAddress,
        },
        tx,
      );
    });
    // MDF-23: a stolen session/refresh token must not survive its own
    // password change — but the session MAKING this authenticated change is
    // the legitimate holder's own proof of consent (the current-password
    // check above), not the thing this defends against, so it is the one
    // exception. `revokeOthersForUser` also audits the bulk revoke on its
    // own (SESSIONS_REVOKED_OTHERS), alongside this method's PASSWORD_CHANGED
    // row — two true audit facts, not a duplicate of one.
    await this.sessions.revokeOthersForUser(userId, sessionId, { ipAddress: meta.ipAddress });
  }
}
