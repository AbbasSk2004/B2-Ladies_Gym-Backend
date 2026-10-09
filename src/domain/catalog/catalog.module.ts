import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';
import { CurrencyController } from './currency.controller';

@Module({
  controllers: [CatalogController, CurrencyController],
  providers: [CatalogService],
  exports: [CatalogService],
})
export class CatalogModule {}
