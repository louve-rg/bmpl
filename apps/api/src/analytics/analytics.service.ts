import { Injectable } from '@nestjs/common';
import { belizeCalendarDate, DEFAULT_ANALYTICS_DAYS, MAX_ANALYTICS_DAYS, startOfBelizeDay, toCsv } from '@bmpl/shared';
import { Prisma } from '@bmpl/database';
import type { Currency } from '@bmpl/database';
import { PrismaService } from '../prisma/prisma.service';
import { OwnershipService } from '../products/ownership.service';

/** Money amounts collected (GMV basis) — mirrors @bmpl/shared PAID_PAYMENT_STATUSES. */
const PAID = Prisma.sql`('AUTHORIZED','SETTLING','SETTLED')`;
const n = (v: bigint | number | null | undefined) => Number(v ?? 0);

interface SeriesPoint { date: string; orders: number; grossMinor: number }

/**
 * Analytics & Reporting (M22). READ-ONLY aggregation over existing orders,
 * payments, and settlements — no money movement, no schema change. Admin views are
 * platform-wide (gated by `analytics.read`); vendor views are strictly scoped to the
 * caller's own storefront via OwnershipService. GMV counts only collected money
 * (AUTHORIZED/SETTLING/SETTLED payments); realized platform/vendor revenue comes from
 * POSTED settlements.
 */
/**
 * Every analytics aggregate excludes simulation orders.
 *
 * A rehearsal placed through the real checkout is a real row in `orders`. It
 * must never reach GMV, order volume, units sold or the CSV export, or the
 * client's own dashboards would lie to them the moment anyone tests anything.
 */
const NOT_TEST = { isTest: false } as const;

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ownership: OwnershipService,
  ) {}

  private clampDays(days?: number) {
    const d = Math.floor(days ?? DEFAULT_ANALYTICS_DAYS);
    return Math.min(Math.max(1, Number.isFinite(d) ? d : DEFAULT_ANALYTICS_DAYS), MAX_ANALYTICS_DAYS);
  }

  /** Fill a day-keyed aggregate into a continuous most-recent-first-free series. */
  private fillSeries(rows: Array<{ day: Date; orders: bigint | number; gross: bigint | number }>, days: number): SeriesPoint[] {
    const byDay = new Map(rows.map((r) => [new Date(r.day).toISOString().slice(0, 10), r]));
    const out: SeriesPoint[] = [];
    // The business's "today" is a Belize calendar day (see BMPL-197) - the SQL
    // side buckets `day` the same way (windowStart/the raw query below), so
    // the keys line up.
    const todayBelize = belizeCalendarDate(new Date());
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = new Date(todayBelize);
      d.setUTCDate(d.getUTCDate() - i);
      const key = d.toISOString().slice(0, 10);
      const row = byDay.get(key);
      out.push({ date: key, orders: n(row?.orders), grossMinor: n(row?.gross) });
    }
    return out;
  }

  // ===========================================================================
  // Admin (platform-wide) — requires analytics.read
  // ===========================================================================
  async adminOverview() {
    const [gmvRows, totalOrders, cancelledOrders, settlementRows, unitsAgg, approvedVendors, approvedDrivers, totalCustomers, publishedProducts, reviewAgg] =
      await Promise.all([
        // NOT_TEST on every aggregate: a rehearsal must not move GMV, order
        // volume or units. Payments are filtered through their order because a
        // simulation never has one anyway — belt and braces if that changes.
        // MDF-1626-follow-up (ADMIN-ANALYTICS-SETTLEMENTS-CURRENCY-BLIND-AGGREGATION):
        // grouped by Payment's own `currency` rather than a single blind sum —
        // a plain aggregate adds BZD cents to USD cents as if they were the
        // same unit the moment a USD order/payment ever exists.
        this.prisma.payment.groupBy({ by: ['currency'], where: { status: { in: ['AUTHORIZED', 'SETTLING', 'SETTLED'] }, order: NOT_TEST }, _sum: { amountMinor: true }, _count: true }),
        this.prisma.order.count({ where: NOT_TEST }),
        this.prisma.order.count({ where: { ...NOT_TEST, status: 'CANCELLED' } }),
        // MDF-777 exclusion #3: VendorSettlement has no isTest of its own —
        // one hop via vendorOrder.order, same as every other aggregate here.
        // MDF-1626-follow-up: grouped by VendorSettlement's own `currency`,
        // same reasoning as gmvRows above.
        this.prisma.vendorSettlement.groupBy({
          by: ['currency'],
          where: { status: 'POSTED', vendorOrder: { order: NOT_TEST } },
          _sum: { commissionMinor: true, platformFeeMinor: true, netMinor: true, grossMinor: true },
        }),
        this.prisma.orderItem.aggregate({ where: { vendorOrder: { order: { ...NOT_TEST, payment: { status: { in: ['AUTHORIZED', 'SETTLING', 'SETTLED'] } } } } }, _sum: { quantity: true } }),
        // MDF-777 exclusion #3: same shape as approvedDrivers below —
        // UserRole has no isTest of its own, `User.vendorProfile` is
        // optional (same as `driverProfile`), so `isNot` keeps an approved
        // vendor with no profile row yet in the count; only one positively
        // confirmed isTest:true is excluded.
        this.prisma.userRole.count({ where: { roleCode: 'VENDOR', status: 'APPROVED', user: { vendorProfile: { isNot: { isTest: true } } } } }),
        // MDF-777 exclusion #3: UserRole has no isTest of its own. Joined to
        // DriverProfile.isTest specifically (not the separate User.isTest) —
        // that is the exact flag DriverService's assignmentEligibility /
        // eligibleDriversForDistrict already trust for the real-dispatch
        // exclusion, so this count agrees with the mechanism that actually
        // decides who gets offered work rather than a second, independent
        // source that could disagree with it. `isNot` (not `is`) so an
        // approved driver who somehow has no profile row yet is still
        // counted — only a driver POSITIVELY confirmed as isTest:true is
        // excluded; absence of a profile is never treated as a test signal.
        this.prisma.userRole.count({ where: { roleCode: 'DELIVERY_DRIVER', status: 'APPROVED', user: { driverProfile: { isNot: { isTest: true } } } } }),
        // MDF-777 exclusion #3: was `user.count()` with no `where` at all —
        // wrong on two axes, not isTest-filtered AND not scoped to the
        // customer role, so it counted admins/vendors/drivers/UAT fixtures
        // as customers. Every registration creates an APPROVED CUSTOMER
        // UserRole (auth.service.ts), so "customer" is an explicit row, not
        // an implicit or ambiguous definition — a vendor who is also a
        // customer is correctly still counted once, here, as one.
        this.prisma.userRole.count({ where: { roleCode: 'CUSTOMER', status: 'APPROVED', user: NOT_TEST } }),
        // MDF-777 exclusion #3: Product has no isTest of its own (confirmed
        // against the UAT Walk Widget fixture — its vendor is deliberately
        // isTest:false, which is why this count is not visibly wrong today;
        // the gap is real but unexposed). vendorProfile is a required
        // relation on Product, so a plain filter is safe with no `isNot`
        // needed.
        this.prisma.product.count({ where: { status: 'PUBLISHED', vendorProfile: NOT_TEST } }),
        // MDF-1755: had no test filter at all — missed by the MDF-777 audit.
        // Review carries no isTest of its own (subjectId/contextId are
        // polymorphic strings, not FK relations Prisma can filter through);
        // `reviewer` is the one real, required relation it has, and isTest is
        // user-derived at the root everywhere else in this file (e.g. the
        // CUSTOMER count two lines up), so filtering through the author is
        // the same mechanism, not a new one.
        this.prisma.review.aggregate({ where: { status: 'PUBLISHED', reviewer: NOT_TEST }, _count: true, _avg: { rating: true } }),
      ]);
    // MDF-1626-follow-up: a count (how many payments/orders) is currency-agnostic —
    // it is not a money amount, so summing it across currencies is not the blind-
    // aggregation bug. Only the MINOR-UNIT figures need a currency tag, and each
    // one gets its own entry per currency actually present, rather than one
    // number that silently assumes every row is BZD.
    const paidOrders = gmvRows.reduce((s, r) => s + r._count, 0);
    const gmvByCurrency = gmvRows.map((r) => {
      const gmvMinor = n(r._sum.amountMinor);
      return { currency: r.currency, gmvMinor, paidOrders: r._count, aovMinor: r._count ? Math.round(gmvMinor / r._count) : 0 };
    });
    const settlementByCurrency = settlementRows.map((r) => ({
      currency: r.currency,
      platformRevenueMinor: n(r._sum.commissionMinor) + n(r._sum.platformFeeMinor),
      vendorNetMinor: n(r._sum.netMinor),
      settledGrossMinor: n(r._sum.grossMinor),
    }));
    return {
      gmvByCurrency,
      paidOrders,
      totalOrders,
      cancelledOrders,
      unitsSold: n(unitsAgg._sum.quantity),
      settlementByCurrency,
      approvedVendors,
      approvedDrivers,
      totalCustomers,
      publishedProducts,
      reviewCount: reviewAgg._count,
      avgRating: reviewAgg._avg.rating ? Math.round(reviewAgg._avg.rating * 100) / 100 : 0,
    };
  }

  /** Start of the Belize calendar day, `days-1` Belize days before today (inclusive window of `days`). */
  private windowStart(days: number) {
    const start = startOfBelizeDay(new Date());
    start.setUTCDate(start.getUTCDate() - (days - 1));
    return start;
  }

  async adminSales(days?: number) {
    const d = this.clampDays(days);
    const since = this.windowStart(d);
    // Bucketed by BELIZE calendar day, not UTC (BMPL-197): createdAt is a
    // TIMESTAMP(3) with no time zone, so this arithmetic is on the literal
    // stored value, not a session-timezone conversion.
    // MDF-777 exclusion #3: this query had no join to orders at all, so there
    // was no hop to isTest in existence — unlike the other four reads in this
    // file, which only needed a WHERE clause added to an existing join, this
    // one needed the join (p."orderId" -> o."isTest") added.
    // MDF-1626-follow-up: also grouped by p.currency — a day's `gross` summed
    // every payment regardless of currency, so a USD day would silently
    // inflate (or deflate, in cents terms) the BZD figure shown for that day.
    const rows = await this.prisma.$queryRaw<Array<{ day: Date; currency: Currency; orders: bigint; gross: bigint }>>`
      SELECT date_trunc('day', p."createdAt" - interval '6 hours') AS day, p.currency AS currency, COUNT(*)::bigint AS orders, COALESCE(SUM(p."amountMinor"),0)::bigint AS gross
      FROM payments p
      JOIN orders o ON o.id = p."orderId"
      WHERE p.status IN ${PAID} AND p."createdAt" >= ${since} AND o."isTest" = false
      GROUP BY day, p.currency ORDER BY day`;
    const byCurrencyRows = new Map<Currency, typeof rows>();
    for (const r of rows) {
      const list = byCurrencyRows.get(r.currency) ?? [];
      list.push(r);
      byCurrencyRows.set(r.currency, list);
    }
    // BZD is the system default (every money column defaults to it) — a
    // window with zero rows at all still gets one zero-filled BZD series
    // rather than an empty list, so the chart this feeds has a baseline to draw.
    if (byCurrencyRows.size === 0) byCurrencyRows.set('BZD', []);
    return {
      days: d,
      byCurrency: [...byCurrencyRows.entries()].map(([currency, currencyRows]) => ({ currency, series: this.fillSeries(currencyRows, d) })),
    };
  }

  async adminTopProducts(limit = 10) {
    // MDF-1626-follow-up: grouped by oi.currency too — a product sold in two
    // currencies would otherwise have its revenue blended into one meaningless
    // minor-unit total. In practice this only ever produces one row per
    // product today (no writer puts a non-BZD row in order_items).
    const rows = await this.prisma.$queryRaw<Array<{ id: string; title: string; currency: Currency; sold: bigint; revenue: bigint }>>`
      SELECT oi."productId" AS id, MAX(oi."productTitle") AS title, oi.currency AS currency, SUM(oi.quantity)::bigint AS sold, SUM(oi."subtotalMinor")::bigint AS revenue
      FROM order_items oi
      JOIN vendor_orders vo ON vo.id = oi."vendorOrderId"
      JOIN orders o ON o.id = vo."orderId"
      JOIN payments p ON p."orderId" = o.id
      WHERE oi."productId" IS NOT NULL AND p.status IN ${PAID} AND o."isTest" = false
      GROUP BY oi."productId", oi.currency ORDER BY sold DESC LIMIT ${limit}`;
    return rows.map((r) => ({ productId: r.id, title: r.title, currency: r.currency, unitsSold: n(r.sold), revenueMinor: n(r.revenue) }));
  }

  async adminTopVendors(limit = 10) {
    // MDF-1626-follow-up: grouped by vo.currency too, same reasoning as adminTopProducts.
    const rows = await this.prisma.$queryRaw<Array<{ id: string; name: string; currency: Currency; orders: bigint; revenue: bigint }>>`
      SELECT vo."vendorProfileId" AS id, MAX(vp."businessName") AS name, vo.currency AS currency, COUNT(DISTINCT vo.id)::bigint AS orders, SUM(vo."subtotalMinor")::bigint AS revenue
      FROM vendor_orders vo
      JOIN vendor_profiles vp ON vp.id = vo."vendorProfileId"
      JOIN orders o ON o.id = vo."orderId"
      JOIN payments p ON p."orderId" = o.id
      WHERE p.status IN ${PAID} AND o."isTest" = false
      GROUP BY vo."vendorProfileId", vo.currency ORDER BY revenue DESC LIMIT ${limit}`;
    return rows.map((r) => ({ vendorProfileId: r.id, businessName: r.name, currency: r.currency, orders: n(r.orders), revenueMinor: n(r.revenue) }));
  }

  async adminOrdersCsv() {
    const orders = await this.prisma.order.findMany({
      where: NOT_TEST,
      orderBy: { createdAt: 'desc' },
      take: 5000,
      include: { payment: { select: { status: true } }, vendorOrders: { select: { vendorProfile: { select: { businessName: true } } } } },
    });
    const header = ['orderNumber', 'createdAt', 'status', 'paymentStatus', 'itemCount', 'subtotalMinor', 'deliveryFeeMinor', 'totalMinor', 'vendors'];
    const rows = orders.map((o) => [
      o.orderNumber,
      o.createdAt.toISOString(),
      o.status,
      o.payment?.status ?? '',
      o.itemCount,
      n(o.subtotalMinor),
      n(o.deliveryFeeMinor),
      n(o.totalMinor),
      [...new Set(o.vendorOrders.map((v) => v.vendorProfile.businessName))].join('; '),
    ]);
    return toCsv(header, rows);
  }

  // ===========================================================================
  // Vendor (own storefront) — ownership-scoped
  // ===========================================================================
  async vendorOverview(userId: string) {
    const vp = await this.ownership.vendorProfileId(userId); // throws if not a vendor
    // MDF-1649: grouped by currency, same reasoning and shape as adminOverview's
    // gmvByCurrency/settlementByCurrency — a plain aggregate/sum here added BZD
    // cents to USD cents as if they were the same unit, exactly the bug #1127
    // fixed for the admin reads. The per-currency array is built unconditionally;
    // whether a vendor with only one currency sees a flat figure or a breakdown
    // is a presentation choice for the consumer, not this method's concern.
    const [paidRows, unitsAgg, settlementRows, pendingSettlements, publishedProducts, profile] = await Promise.all([
      this.prisma.vendorOrder.groupBy({
        by: ['currency'],
        where: { vendorProfileId: vp, order: { ...NOT_TEST, payment: { status: { in: ['AUTHORIZED', 'SETTLING', 'SETTLED'] } } } },
        _sum: { subtotalMinor: true },
        _count: true,
      }),
      this.prisma.orderItem.aggregate({ where: { vendorOrder: { vendorProfileId: vp, order: { ...NOT_TEST, payment: { status: { in: ['AUTHORIZED', 'SETTLING', 'SETTLED'] } } } } }, _sum: { quantity: true } }),
      // MDF-777 exclusion #3: same one-hop filter as adminOverview above.
      this.prisma.vendorSettlement.groupBy({
        by: ['currency'],
        where: { vendorProfileId: vp, status: 'POSTED', vendorOrder: { order: NOT_TEST } },
        _sum: { netMinor: true, commissionMinor: true, grossMinor: true },
      }),
      // MDF-777 exclusion #3: a simulation order's own pending settlement
      // must not show up in a vendor's pendingSettlements count.
      this.prisma.vendorSettlement.count({ where: { vendorProfileId: vp, status: 'PENDING', vendorOrder: { order: NOT_TEST } } }),
      this.prisma.product.count({ where: { vendorProfileId: vp, status: 'PUBLISHED' } }),
      this.prisma.vendorProfile.findUniqueOrThrow({ where: { id: vp }, select: { ratingAverage: true, ratingCount: true } }),
    ]);
    // A count is currency-agnostic — summing it across currencies is not the
    // blind-aggregation bug, same reasoning as adminOverview's paidOrders.
    const paidOrders = paidRows.reduce((s, r) => s + r._count, 0);
    const grossSalesByCurrency = paidRows.map((r) => ({ currency: r.currency, grossSalesMinor: n(r._sum.subtotalMinor), paidOrders: r._count }));
    const settlementByCurrency = settlementRows.map((r) => ({
      currency: r.currency,
      netRevenueMinor: n(r._sum.netMinor),
      commissionPaidMinor: n(r._sum.commissionMinor),
      settledGrossMinor: n(r._sum.grossMinor),
    }));
    return {
      paidOrders,
      grossSalesByCurrency,
      unitsSold: n(unitsAgg._sum.quantity),
      settlementByCurrency,
      pendingSettlements,
      publishedProducts,
      ratingAverage: profile.ratingAverage,
      ratingCount: profile.ratingCount,
    };
  }

  async vendorSales(userId: string, days?: number) {
    const vp = await this.ownership.vendorProfileId(userId);
    const d = this.clampDays(days);
    const since = this.windowStart(d);
    // Belize calendar day, same reasoning as adminSales above (BMPL-197).
    // MDF-1649: also grouped by vo.currency, same reasoning and shape as
    // adminSales's byCurrency — a day's gross summed every currency as if it
    // were the same unit.
    const rows = await this.prisma.$queryRaw<Array<{ day: Date; currency: Currency; orders: bigint; gross: bigint }>>`
      SELECT date_trunc('day', vo."createdAt" - interval '6 hours') AS day, vo.currency AS currency, COUNT(DISTINCT vo.id)::bigint AS orders, COALESCE(SUM(vo."subtotalMinor"),0)::bigint AS gross
      FROM vendor_orders vo
      JOIN orders o ON o.id = vo."orderId"
      JOIN payments p ON p."orderId" = o.id
      WHERE vo."vendorProfileId" = ${vp} AND p.status IN ${PAID} AND vo."createdAt" >= ${since} AND o."isTest" = false
      GROUP BY day, vo.currency ORDER BY day`;
    const byCurrencyRows = new Map<Currency, typeof rows>();
    for (const r of rows) {
      const list = byCurrencyRows.get(r.currency) ?? [];
      list.push(r);
      byCurrencyRows.set(r.currency, list);
    }
    // Same zero-filled BZD baseline as adminSales — a vendor with no sales at
    // all in the window still sees today's flat BZD chart, not an empty list.
    if (byCurrencyRows.size === 0) byCurrencyRows.set('BZD', []);
    return {
      days: d,
      byCurrency: [...byCurrencyRows.entries()].map(([currency, currencyRows]) => ({ currency, series: this.fillSeries(currencyRows, d) })),
    };
  }

  async vendorTopProducts(userId: string, limit = 10) {
    const vp = await this.ownership.vendorProfileId(userId);
    // MDF-1649: grouped by oi.currency too, same reasoning as adminTopProducts
    // — a product sold in two currencies would otherwise have its revenue
    // blended into one meaningless minor-unit total.
    const rows = await this.prisma.$queryRaw<Array<{ id: string; title: string; currency: Currency; sold: bigint; revenue: bigint }>>`
      SELECT oi."productId" AS id, MAX(oi."productTitle") AS title, oi.currency AS currency, SUM(oi.quantity)::bigint AS sold, SUM(oi."subtotalMinor")::bigint AS revenue
      FROM order_items oi
      JOIN vendor_orders vo ON vo.id = oi."vendorOrderId"
      JOIN orders o ON o.id = vo."orderId"
      JOIN payments p ON p."orderId" = o.id
      WHERE vo."vendorProfileId" = ${vp} AND oi."productId" IS NOT NULL AND p.status IN ${PAID} AND o."isTest" = false
      GROUP BY oi."productId", oi.currency ORDER BY sold DESC LIMIT ${limit}`;
    return rows.map((r) => ({ productId: r.id, title: r.title, currency: r.currency, unitsSold: n(r.sold), revenueMinor: n(r.revenue) }));
  }

  async vendorOrdersCsv(userId: string) {
    const vp = await this.ownership.vendorProfileId(userId);
    const rows = await this.prisma.vendorOrder.findMany({
      where: { vendorProfileId: vp },
      orderBy: { createdAt: 'desc' },
      take: 5000,
      include: { order: { select: { orderNumber: true, payment: { select: { status: true } } } } },
    });
    const header = ['vendorOrderNumber', 'orderNumber', 'createdAt', 'status', 'paymentStatus', 'deliveryMethod', 'itemCount', 'subtotalMinor'];
    const out = rows.map((r) => [
      r.orderNumber,
      r.order.orderNumber,
      r.createdAt.toISOString(),
      r.status,
      r.order.payment?.status ?? '',
      r.deliveryMethod,
      r.itemCount,
      n(r.subtotalMinor),
    ]);
    return toCsv(header, out);
  }
}
