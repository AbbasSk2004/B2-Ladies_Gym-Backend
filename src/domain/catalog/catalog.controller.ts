import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Public } from '../../core/auth/auth.decorators';
import { CatalogService, type PlanView } from './catalog.service';

@Public()
@Controller('plans')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get()
  async list(): Promise<PlanView[]> {
    return this.catalog.list('PUBLISHED');
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<PlanView> {
    return this.catalog.getById(id);
  }
}
