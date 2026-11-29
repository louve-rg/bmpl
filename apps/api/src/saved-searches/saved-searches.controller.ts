import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { createSavedSearchSchema, updateSavedSearchSchema, type CreateSavedSearchInput, type UpdateSavedSearchInput } from '@bmpl/validation';
import { ZodBody } from '../common/zod-validation.pipe';
import { CurrentUser, Roles } from '../common/decorators';
import type { AuthContext } from '../common/auth-context';
import { SavedSearchesService } from './saved-searches.service';

/** The signed-in user's own saved searches for jobs and homes (same account on both). */
@Controller('saved-searches')
@Roles('CUSTOMER')
export class SavedSearchesController {
  constructor(private readonly searches: SavedSearchesService) {}

  @Get()
  list(@CurrentUser() u: AuthContext, @Query('kind') kind?: string) {
    if (kind !== undefined && kind !== 'JOBS' && kind !== 'PROPERTIES') throw new BadRequestException('kind must be JOBS or PROPERTIES.');
    return this.searches.list(u.userId, kind);
  }

  @Post()
  create(@CurrentUser() u: AuthContext, @Body(ZodBody(createSavedSearchSchema)) b: CreateSavedSearchInput) {
    return this.searches.create(u.userId, b);
  }

  @Patch(':id')
  update(@CurrentUser() u: AuthContext, @Param('id') id: string, @Body(ZodBody(updateSavedSearchSchema)) b: UpdateSavedSearchInput) {
    return this.searches.update(u.userId, id, b);
  }

  @Delete(':id')
  remove(@CurrentUser() u: AuthContext, @Param('id') id: string) {
    return this.searches.remove(u.userId, id);
  }
}
