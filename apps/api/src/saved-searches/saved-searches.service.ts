import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { jobSearchFiltersSchema, propertySearchFiltersSchema, type CreateSavedSearchInput, type UpdateSavedSearchInput } from '@bmpl/validation';
import { PrismaService } from '../prisma/prisma.service';

/**
 * A technical guard against runaway rows, not a product limit: how many saved searches
 * one account may keep per kind. Raising it is a one-line change.
 */
export const MAX_SAVED_SEARCHES_PER_KIND = 20;

/**
 * Saved searches for Belize Connect (jobs) and Real Estate (homes). Strictly per-user:
 * every read and write is scoped to the caller's userId in the query itself, so one
 * account can never see, change or delete another account's searches (a foreign id
 * reads as not found).
 */
@Injectable()
export class SavedSearchesService {
  constructor(private readonly prisma: PrismaService) {}

  private shape(r: { id: string; kind: string; name: string; filters: unknown; alertsEnabled: boolean; lastAlertedAt: Date | null; createdAt: Date; updatedAt: Date }) {
    return { id: r.id, kind: r.kind, name: r.name, filters: r.filters, alertsEnabled: r.alertsEnabled, lastAlertedAt: r.lastAlertedAt, createdAt: r.createdAt, updatedAt: r.updatedAt };
  }

  async list(userId: string, kind?: 'JOBS' | 'PROPERTIES') {
    const rows = await this.prisma.savedSearch.findMany({ where: { userId, ...(kind ? { kind } : {}) }, orderBy: { createdAt: 'desc' } });
    return rows.map((r) => this.shape(r));
  }

  async create(userId: string, dto: CreateSavedSearchInput) {
    const count = await this.prisma.savedSearch.count({ where: { userId, kind: dto.kind } });
    if (count >= MAX_SAVED_SEARCHES_PER_KIND) throw new BadRequestException(`You can keep up to ${MAX_SAVED_SEARCHES_PER_KIND} saved searches. Delete one to save another.`);
    const row = await this.prisma.savedSearch.create({
      data: { userId, kind: dto.kind, name: dto.name, filters: dto.filters as object, alertsEnabled: dto.alertsEnabled ?? false, lastAlertedAt: dto.alertsEnabled ? new Date() : null },
    });
    return this.shape(row);
  }

  async update(userId: string, id: string, dto: UpdateSavedSearchInput) {
    const existing = await this.prisma.savedSearch.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('Saved search not found.');
    let filters: object | undefined;
    if (dto.filters) {
      // A search's kind never changes, so its filters are checked against that kind's whitelist.
      const parsed = (existing.kind === 'JOBS' ? jobSearchFiltersSchema : propertySearchFiltersSchema).safeParse(dto.filters);
      if (!parsed.success) throw new BadRequestException('Those filters are not valid for this kind of search.');
      filters = parsed.data as object;
    }
    const row = await this.prisma.savedSearch.update({
      where: { id },
      data: { ...(dto.name !== undefined ? { name: dto.name } : {}), ...(filters ? { filters } : {}), ...(dto.alertsEnabled !== undefined ? { alertsEnabled: dto.alertsEnabled } : {}),
        // Switching alerts on starts the clock now: it never replays listings published while they were off.
        ...(dto.alertsEnabled === true && !existing.alertsEnabled ? { lastAlertedAt: new Date() } : {}) },
    });
    return this.shape(row);
  }

  async remove(userId: string, id: string) {
    const { count } = await this.prisma.savedSearch.deleteMany({ where: { id, userId } });
    if (count === 0) throw new NotFoundException('Saved search not found.');
    return { deleted: true };
  }
}
