import { Controller, Get } from '@nestjs/common';
import { Public } from '../../core/auth/auth.decorators';
import { ContentService } from './content.service';
import type { PublicHomeContentView } from './views';

/**
 * The public website's content.
 *
 * Unauthenticated, and deliberately narrow: one endpoint, one document. The
 * site renders a single page and the shape is fixed, so pagination would be
 * ceremony and a per-section endpoint would be nine round trips for one render.
 *
 * Everything served here is read from a published snapshot. Drafts are not
 * filtered out of the response — the query never selects them.
 */
@Public()
@Controller('content')
export class PublicContentController {
  constructor(private readonly content: ContentService) {}

  @Get('home')
  async home(): Promise<PublicHomeContentView> {
    return this.content.getPublicHome();
  }
}
