import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
  assignDeliverySchema,
  cancelDeliverySchema,
  overrideDeliveryPinSchema,
  reassignDeliverySchema,
  type AssignDeliveryInput,
  type CancelDeliveryInput,
  type OverrideDeliveryPinInput,
  type ReassignDeliveryInput,
} from '@bmpl/validation';
import { ZodBody } from '../common/zod-validation.pipe';
import { CurrentUser, RequirePermission } from '../common/decorators';
import type { AuthContext } from '../common/auth-context';
import { DispatchService } from './dispatch.service';
import { DispatchEngineService } from './dispatch-engine.service';

/**
 * Admin dispatch console. Read (deliveries.read), assign/reassign
 * (deliveries.assign), cancel (deliveries.manage), PIN reveal (deliveries.verify),
 * proof (proof_of_delivery.read). NO automatic matching (preview never assigns).
 */
@Controller('admin/deliveries')
export class AdminDispatchController {
  constructor(
    private readonly dispatch: DispatchService,
    private readonly engine: DispatchEngineService,
  ) {}

  private actor(user: AuthContext, req: Request) {
    return { userId: user.userId, ipAddress: req.ip, sessionId: user.sessionId };
  }

  @Get()
  @RequirePermission('deliveries.read')
  async list(
    @Query('status') status?: string,
    @Query('district') district?: string,
    @Query('vendorProfileId') vendorProfileId?: string,
    @Query('unassigned') unassigned?: string,
  ) {
    // The console needs to know WHY nothing is moving: with automatic dispatch
    // off, every ready delivery waits for a person. The engine's settings()
    // is the one place that decides the effective value.
    const { automatic } = await this.engine.settings();
    const items = await this.dispatch.list(
      { status, district, vendorProfileId, unassigned: unassigned === 'true' },
      automatic,
    );
    // Envelope key is `items` — the console's parser (apps/admin/lib/dispatch
    // parseDispatchList) binds to it; agreed contract with the web side.
    return { automaticDispatch: automatic, items };
  }

  @Get(':id')
  @RequirePermission('deliveries.read')
  get(@Param('id') id: string) {
    return this.dispatch.get(id);
  }

  @Get(':id/timeline')
  @RequirePermission('deliveries.read')
  timeline(@Param('id') id: string) {
    return this.dispatch.timeline(id);
  }

  @Get(':id/history')
  @RequirePermission('deliveries.read')
  history(@Param('id') id: string) {
    return this.dispatch.history(id);
  }

  @Get(':id/eligible-drivers')
  @RequirePermission('deliveries.assign')
  eligibleDrivers(@Param('id') id: string) {
    return this.dispatch.eligibleDrivers(id);
  }

  /** MDF-1259: names every plausible driver NOT in the eligible pool above, and why. */
  @Get(':id/excluded-drivers')
  @RequirePermission('deliveries.assign')
  excludedDrivers(@Param('id') id: string) {
    return this.dispatch.excludedDriversForDelivery(id);
  }

  @Get(':id/auto-assign-preview')
  @RequirePermission('deliveries.assign')
  autoAssignPreview(@Param('id') id: string) {
    return this.dispatch.autoAssignPreview(id);
  }

  @Get(':id/proof')
  @RequirePermission('proof_of_delivery.read')
  proof(@Param('id') id: string) {
    return this.dispatch.proof(id);
  }

  @Get(':id/pins')
  @RequirePermission('deliveries.verify')
  pins(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string) {
    // API-PINS-REVEAL-NO-IP: this controller already builds {userId,
    // ipAddress, sessionId} via actor() for every other write below — this
    // route dropped ipAddress and sessionId on the floor instead of reusing
    // it, so a pin-reveal (a secret-disclosure event) recorded WHO without
    // WHERE FROM, the one thing that makes a compromised admin session
    // traceable afterward.
    return this.dispatch.revealPins(id, this.actor(u, req));
  }

  /** MDF-1839: clears a locked (FAILED) pickup/delivery PIN to OVERRIDDEN —
   *  the recovery `verifyPinOrThrow`'s own error message has promised since
   *  the lockout was built ("ask an admin to verify"), finally backed. */
  @Post(':id/pins/override')
  @RequirePermission('deliveries.manage')
  overridePin(
    @CurrentUser() u: AuthContext,
    @Req() req: Request,
    @Param('id') id: string,
    @Body(ZodBody(overrideDeliveryPinSchema)) b: OverrideDeliveryPinInput,
  ) {
    return this.dispatch.overridePin(this.actor(u, req), id, b);
  }

  @Post(':id/assign')
  @RequirePermission('deliveries.assign')
  assign(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(assignDeliverySchema)) b: AssignDeliveryInput) {
    return this.dispatch.assign(this.actor(u, req), id, b);
  }

  @Post(':id/reassign')
  @RequirePermission('deliveries.assign')
  reassign(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(reassignDeliverySchema)) b: ReassignDeliveryInput) {
    return this.dispatch.reassign(this.actor(u, req), id, b);
  }

  @Post(':id/cancel')
  @RequirePermission('deliveries.manage')
  cancel(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(cancelDeliverySchema)) b: CancelDeliveryInput) {
    return this.dispatch.cancel(this.actor(u, req), id, b);
  }
}
