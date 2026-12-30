import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
  declineJobSchema,
  legExceptionSchema,
  legHandoffSchema,
  legPickupPhotoSchema,
  legPickupSchema,
  type DeclineJobInput,
  type LegExceptionInput,
  type LegHandoffInput,
  type LegPickupInput,
  type LegPickupPhotoInput,
} from '@bmpl/validation';
import { ZodBody } from '../common/zod-validation.pipe';
import { rawBody, uploadFileName } from '../common/raw-upload';
import { CurrentUser, Roles } from '../common/decorators';
import { StrictThrottle } from '../throttling/throttle.decorators';
import type { AuthContext } from '../common/auth-context';
import { ShipmentDriverService } from './shipment-driver.service';

/**
 * A driver working a shipment courier leg.
 *
 * A sibling of `/driver/jobs`, not a replacement: the LIST is unified (a driver
 * sees one queue), but the transitions stay on separate routes because they act
 * on separate records with separate guards. The driver app reads `jobKind` off
 * the job and posts to the matching family — which is the seam staying in the
 * backend where it belongs, rather than two state machines being fused into one
 * that is correct for neither.
 */
@Roles('DELIVERY_DRIVER')
@Controller('driver/shipping-jobs')
export class DriverShippingController {
  constructor(private readonly jobs: ShipmentDriverService) {}

  private actor(user: AuthContext, req: Request) {
    return { userId: user.userId, ipAddress: req.ip, sessionId: user.sessionId };
  }

  @Get(':id')
  get(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.jobs.getJob(u.userId, id);
  }

  @Post(':id/accept')
  accept(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.jobs.accept(this.actor(u, req), id);
  }

  @Post(':id/decline')
  decline(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(declineJobSchema)) b: DeclineJobInput) {
    return this.jobs.decline(this.actor(u, req), id, b.reason);
  }

  /**
   * TERM-5: the courier's own code to present at a hub counter — never the
   * recipient's delivery code. See ShipmentService.revealCourierCode.
   */
  @StrictThrottle()
  @Get(':id/code')
  revealCode(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.jobs.revealOwnCode({ userId: u.userId }, id);
  }

  /**
   * The parcel is in the vehicle. Custody moves here. Throttled: on an
   * enforcing leg (FIRST_MILE/DIRECT, service needsFirstMile) this is now
   * also a code-verification endpoint, same reasoning as /handoff below.
   */
  @StrictThrottle()
  @Post(':id/pickup')
  pickup(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(legPickupSchema)) b: LegPickupInput) {
    return this.jobs.confirmPickup(this.actor(u, req), id, b);
  }

  @Post(':id/in-transit')
  inTransit(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.jobs.markInTransit(this.actor(u, req), id);
  }

  @Post(':id/arriving')
  arriving(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.jobs.markArriving(this.actor(u, req), id);
  }

  /** The end of the leg. Throttled: this is a code-verification endpoint. */
  @StrictThrottle()
  @Post(':id/handoff')
  handoff(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(legHandoffSchema)) b: LegHandoffInput) {
    return this.jobs.completeHandoff(this.actor(u, req), id, b);
  }

  /**
   * MDF-1837/MDF-1841: server-side proof-of-delivery photo upload: raw bytes
   * in, storage key out. The returned key goes in `podPhotoKeys` on the
   * `/handoff` call above — no separate confirm step, unlike pickup photos.
   */
  @StrictThrottle()
  @Post(':id/handoff-photo/upload')
  uploadHandoffPhoto(@CurrentUser() u: AuthContext, @Req() req: Request) {
    return this.jobs.uploadHandoffPhoto(u.userId, rawBody(req), uploadFileName(req));
  }

  /** Server-side pickup-evidence photo upload: raw bytes in, storage key out. */
  @StrictThrottle()
  @Post(':id/pickup-photo/upload')
  uploadPickupPhoto(@CurrentUser() u: AuthContext, @Req() req: Request) {
    return this.jobs.uploadPickupPhoto(u.userId, rawBody(req), uploadFileName(req));
  }

  /** Attach pickup-evidence photos (uploaded above) to this driver's own leg. */
  @Post(':id/pickup-photo/confirm')
  confirmPickupPhoto(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(legPickupPhotoSchema)) b: LegPickupPhotoInput) {
    return this.jobs.confirmPickupPhoto(this.actor(u, req), id, b);
  }

  /** The courier reports something wrong (MDF-96) — the same exception gate staff use, reused rather than duplicated. */
  @Post(':id/report-issue')
  reportIssue(@CurrentUser() u: AuthContext, @Req() req: Request, @Param('id') id: string, @Body(ZodBody(legExceptionSchema)) b: LegExceptionInput) {
    return this.jobs.reportIssue(this.actor(u, req), id, b);
  }
}
