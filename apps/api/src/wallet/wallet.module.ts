import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { WalletController } from './wallet.controller';
import { AdminWalletController } from './admin-wallet.controller';
import { WalletService } from './wallet.service';
import { FinancialActivationService } from './financial-activation.service';

// Double-entry ledger persistence (M12). Prisma comes from the @Global() module.
// Exported so PaymentsService can post escrow transactions during authorization.
@Module({
  imports: [PrismaModule],
  controllers: [WalletController, AdminWalletController],
  providers: [WalletService, FinancialActivationService],
  exports: [WalletService, FinancialActivationService],
})
export class WalletModule {}
