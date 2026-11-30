import { BadRequestException, Controller, Get, Param, Query } from '@nestjs/common';
import { AREA_UNITS, asDistrict, type AreaUnit } from '@bmpl/shared';
import { AgentSpecialty } from '@bmpl/database';
import { propertySearchNumericParamsSchema } from '@bmpl/validation';
import { Public } from '../common/decorators';
import { PropertyDiscoveryService } from './property-discovery.service';
import { AgentService } from './agent.service';
import { AgencyService } from './agency.service';

/** Public real-estate browse/search + agent/agency pages + listing detail (guests included). */
@Public()
@Controller('properties')
export class PropertyPublicController {
  constructor(
    private readonly discovery: PropertyDiscoveryService,
    private readonly agents: AgentService,
    private readonly agencies: AgencyService,
  ) {}

  @Get()
  search(
    @Query('q') q?: string,
    @Query('purpose') purpose?: string,
    @Query('propertyType') propertyType?: string,
    @Query('district') district?: string,
    @Query('locality') locality?: string,
    @Query('priceMin') priceMin?: string,
    @Query('priceMax') priceMax?: string,
    @Query('bedrooms') bedrooms?: string,
    @Query('bathrooms') bathrooms?: string,
    @Query('minPropertySize') minPropertySize?: string,
    @Query('minLandSize') minLandSize?: string,
    @Query('areaUnit') areaUnit?: string,
    @Query('furnishing') furnishing?: string,
    @Query('amenities') amenities?: string,
    @Query('availableNow') availableNow?: string,
    @Query('reference') reference?: string,
    @Query('parking') parking?: string,
    @Query('currency') currency?: string,
    @Query('agentSlug') agentSlug?: string,
    @Query('agencySlug') agencySlug?: string,
    @Query('includeSold') includeSold?: string,
    @Query('sort') sort?: string,
    @Query('page') page?: string,
  ) {
    if (areaUnit && !(AREA_UNITS as readonly string[]).includes(areaUnit)) throw new BadRequestException('areaUnit must be one of SQ_FT, SQ_M, ACRE, HECTARE.');
    if ((minPropertySize || minLandSize) && !areaUnit) throw new BadRequestException('areaUnit is required when filtering by minPropertySize or minLandSize.');
    const parsedNumeric = propertySearchNumericParamsSchema.safeParse({
      ...(priceMin ? { priceMin } : {}),
      ...(priceMax ? { priceMax } : {}),
      ...(bedrooms ? { bedrooms } : {}),
      ...(bathrooms ? { bathrooms } : {}),
      ...(minPropertySize ? { minPropertySize } : {}),
      ...(minLandSize ? { minLandSize } : {}),
    });
    if (!parsedNumeric.success) throw new BadRequestException(parsedNumeric.error.issues[0]?.message ?? 'Invalid numeric search parameter.');
    const n = parsedNumeric.data;
    return this.discovery.publicSearch({
      q,
      purpose,
      propertyType,
      district,
      locality,
      priceMin: n.priceMin != null ? Math.round(n.priceMin * 100) : undefined,
      priceMax: n.priceMax != null ? Math.round(n.priceMax * 100) : undefined,
      bedrooms: n.bedrooms,
      bathrooms: n.bathrooms,
      minPropertySize: n.minPropertySize,
      minLandSize: n.minLandSize,
      areaUnit: areaUnit as AreaUnit | undefined,
      furnishing,
      amenities: amenities ? amenities.split(',').map((a) => a.trim()).filter(Boolean) : undefined,
      availableNow: availableNow === 'true',
      reference: reference || undefined,
      parking: parking && Number.isFinite(Number(parking)) ? Number(parking) : undefined,
      currency: currency === 'BZD' || currency === 'USD' ? currency : undefined,
      agentSlug,
      agencySlug,
      includeSold: includeSold === 'true',
      sort,
      page: page ? Number(page) : 1,
    });
  }

  // ---- directories: static routes before :slug ----
  @Get('agents')
  agentDirectory(@Query('q') q?: string, @Query('district') district?: string, @Query('specialty') specialty?: string, @Query('page') page?: string) {
    if (district && !asDistrict(district)) throw new BadRequestException('Unknown district.');
    if (specialty && !(Object.values(AgentSpecialty) as string[]).includes(specialty)) throw new BadRequestException('Unknown specialty.');
    return this.agents.publicDirectory({ q, district: asDistrict(district) ?? undefined, specialty: specialty as AgentSpecialty | undefined, page: Math.max(1, Math.floor(Number(page)) || 1) });
  }

  @Get('agencies')
  agencyDirectory(@Query('q') q?: string, @Query('district') district?: string, @Query('page') page?: string) {
    if (district && !asDistrict(district)) throw new BadRequestException('Unknown district.');
    return this.agencies.publicDirectory({ q, district: asDistrict(district) ?? undefined, page: Math.max(1, Math.floor(Number(page)) || 1) });
  }

  // ---- static routes before :slug ----
  @Get('agents/:slug')
  agent(@Param('slug') slug: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.discovery.agentListings(slug, { page: Number(page) || 1, limit: limit ? Number(limit) : undefined });
  }

  @Get('agencies/:slug')
  agency(@Param('slug') slug: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.discovery.agencyListings(slug, { page: Number(page) || 1, limit: limit ? Number(limit) : undefined });
  }

  @Get(':slug')
  detail(@Param('slug') slug: string) {
    return this.discovery.publicDetail(slug);
  }
}
