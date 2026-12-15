import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
  avatarReviewSchema,
  type AvatarReviewInput,
  restoreRoleSchema,
  reviewApproveSchema,
  reviewMoreInfoSchema,
  reviewRejectSchema,
  restoreUserSchema,
  revokeRoleSchema,
  setAdminPermissionsSchema,
  suspendRoleSchema,
  setUserTestFlagSchema,
  suspendUserSchema,
  type SetUserTestFlagInput,
  userSearchSchema,
} from '@bmpl/validation';
import type { Permission, RoleCode } from '@bmpl/shared';
import { ZodBody } from '../common/zod-validation.pipe';
import { CurrentUser, RequirePermission } from '../common/decorators';
import { StrictThrottle } from '../throttling/throttle.decorators';
import type { AuthContext } from '../common/auth-context';
import { AdminService } from './admin.service';
import { UsersService } from '../users/users.service';

/**
 * All admin routes require an explicit AdminPermission (rule #2/#4: admin
 * capability is separate from customer-facing roles). The PermissionsGuard
 * enforces these on the backend regardless of what the UI shows.
 */
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly users: UsersService,
  ) {}

  private actor(user: AuthContext, req: Request) {
    return { userId: user.userId, ipAddress: req.ip, sessionId: user.sessionId };
  }

  @Get('summary')
  @RequirePermission('users.read')
  summary() {
    return this.admin.dashboardSummary();
  }

  @Get('users')
  @RequirePermission('users.read')
  searchUsers(@Query(ZodBody(userSearchSchema)) query: ReturnType<typeof userSearchSchema.parse>) {
    return this.admin.searchUsers(query);
  }

  @Get('users/:id')
  @RequirePermission('users.read')
  getUser(@Param('id') id: string) {
    return this.admin.getUser(id);
  }

  @Get('applications')
  @RequirePermission('role_applications.read')
  queue(@Query('status') status?: 'PENDING' | 'MORE_INFO_REQUIRED') {
    return this.admin.applicationQueue(status);
  }

  @Get('applications/:id')
  @RequirePermission('role_applications.read')
  application(@Param('id') id: string) {
    return this.admin.getApplication(id);
  }

  @StrictThrottle()
  @Get('documents/:id/url')
  @RequirePermission('documents.read')
  documentUrl(@Param('id') id: string) {
    return this.admin.getDocumentUrl(id);
  }

  @Post('applications/approve')
  @RequirePermission('role_applications.review')
  approve(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(reviewApproveSchema)) body: { applicationId: string; note?: string },
  ) {
    return this.admin.approve(body.applicationId, this.actor(user, req), body.note);
  }

  @Post('applications/reject')
  @RequirePermission('role_applications.review')
  reject(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(reviewRejectSchema)) body: { applicationId: string; reason: string },
  ) {
    return this.admin.reject(body.applicationId, this.actor(user, req), body.reason);
  }

  @Post('applications/request-more-info')
  @RequirePermission('role_applications.review')
  moreInfo(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(reviewMoreInfoSchema)) body: { applicationId: string; message: string },
  ) {
    return this.admin.requestMoreInfo(body.applicationId, this.actor(user, req), body.message);
  }

  @Post('roles/suspend')
  @RequirePermission('roles.suspend')
  suspendRole(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(suspendRoleSchema)) body: { userId: string; roleCode: RoleCode; reason: string },
  ) {
    return this.admin.suspendRole(this.actor(user, req), body.userId, body.roleCode, body.reason);
  }

  @Post('roles/restore')
  @RequirePermission('roles.restore')
  restoreRole(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(restoreRoleSchema)) body: { userId: string; roleCode: RoleCode; note?: string },
  ) {
    return this.admin.restoreRole(this.actor(user, req), body.userId, body.roleCode, body.note);
  }

  @Post('roles/revoke')
  @RequirePermission('roles.revoke')
  revokeRole(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(revokeRoleSchema)) body: { userId: string; roleCode: RoleCode; reason: string },
  ) {
    return this.admin.revokeRole(this.actor(user, req), body.userId, body.roleCode, body.reason);
  }

  /**
   * Designate (or undesignate) a simulation account. Unlocks test wallet
   * funding.
   *
   * MDF-1219: `users.suspend` alone used to gate this, which let any admin
   * holding that one permission silently move a real customer onto the
   * simulation boundary (or a test account off it) — the exact crossing
   * CLAUDE.md s4/s5 says must not happen without the right gate. `users.suspend`
   * itself is untouched (every other route it already gates keeps working
   * exactly as before); `wallet.credit_test` is ADDED here because this
   * route is the same kind of action wallet.credit_test already restricts —
   * its own catalog comment ("creating credit is not an everyday moderation
   * action") applies identically to reclassifying which side of the test
   * boundary an account is on. Reusing it, rather than adding a new
   * permission, keeps the blast radius exactly where the owner already drew
   * it (SUPER_ADMIN only) with no new bundle-placement decision to make.
   */
  @Post('users/test-flag')
  @RequirePermission('users.suspend', 'wallet.credit_test')
  setTestFlag(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(setUserTestFlagSchema)) body: SetUserTestFlagInput,
  ) {
    return this.admin.setTestFlag(this.actor(user, req), body.userId, body.isTest, body.reason);
  }

  @Post('users/suspend')
  @RequirePermission('users.suspend')
  suspendUser(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(suspendUserSchema)) body: { userId: string; reason: string },
  ) {
    return this.admin.suspendUser(this.actor(user, req), body.userId, body.reason);
  }

  @Post('users/restore')
  @RequirePermission('users.restore')
  restoreUser(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(restoreUserSchema)) body: { userId: string },
  ) {
    return this.admin.restoreUser(this.actor(user, req), body.userId);
  }

  @Get('audit')
  @RequirePermission('audit.read')
  audit(
    @Query('targetUserId') targetUserId?: string,
    @Query('page') page = '1',
    @Query('pageSize') pageSize = '25',
  ) {
    return this.admin.listAudit({
      targetUserId,
      page: Number(page),
      pageSize: Number(pageSize),
    });
  }

  @Get('users/:id/permissions')
  @RequirePermission('admin.manage')
  getPermissions(@Param('id') id: string) {
    return this.admin.getPermissions(id);
  }

  @Post('permissions')
  @RequirePermission('admin.manage')
  setPermissions(
    @CurrentUser() user: AuthContext,
    @Req() req: Request,
    @Body(ZodBody(setAdminPermissionsSchema)) body: { userId: string; permissions: Permission[] },
  ) {
    return this.admin.setPermissions(this.actor(user, req), body.userId, body.permissions);
  }

  // ---- Profile-picture moderation -------------------------------------------
  // Only pictures the automatic face check was UNSURE about reach this queue
  // (and, when no vision provider is configured, all of them). A confident
  // rejection never gets here — the uploader was told immediately.

  @Get('avatars')
  @RequirePermission('avatars.moderate')
  avatarQueue() {
    return this.users.avatarQueue();
  }

  @Post('avatars/:userId/approve')
  @RequirePermission('avatars.moderate')
  async approveAvatar(@CurrentUser() admin: AuthContext, @Param('userId') userId: string) {
    await this.users.approveAvatar(userId, admin.userId);
    return { ok: true };
  }

  @Post('avatars/:userId/reject')
  @RequirePermission('avatars.moderate')
  async rejectAvatar(
    @CurrentUser() admin: AuthContext,
    @Param('userId') userId: string,
    @Body(ZodBody(avatarReviewSchema)) body: AvatarReviewInput,
  ) {
    await this.users.rejectAvatar(userId, admin.userId, body.reason);
    return { ok: true };
  }
}
