import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { SavedSearchesController } from './saved-searches.controller';
import { SavedSearchesService } from './saved-searches.service';
import { SavedSearchAlertsService } from './saved-search-alerts.service';
import { SavedSearchAlertsScheduler } from './saved-search-alerts.scheduler';
import { JobsModule } from '../jobs/jobs.module';
import { RealEstateModule } from '../realestate/realestate.module';

/** Saved searches for Belize Connect and Real Estate. Alerts are in-app only, delivered by SavedSearchAlertsScheduler. */
@Module({
  imports: [PrismaModule, JobsModule, RealEstateModule],
  controllers: [SavedSearchesController],
  providers: [SavedSearchesService, SavedSearchAlertsService, SavedSearchAlertsScheduler],
  exports: [SavedSearchesService],
})
export class SavedSearchesModule {}
