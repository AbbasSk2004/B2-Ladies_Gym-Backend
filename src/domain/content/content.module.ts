import { Module } from '@nestjs/common';
import { CloudinaryService } from '../../core/media/cloudinary.service';
import { AdminContentController } from './admin-content.controller';
import { ContentService } from './content.service';
import { PublicContentController } from './content.controller';
import { RevalidationService } from './revalidation.service';

/**
 * The website's content, and the CMS that edits it.
 *
 * Public reads and admin writes share a module because they share a service and
 * a set of tables; splitting them would mean two modules reading the same
 * `content_sections` row and disagreeing about what "published" means.
 *
 * The membership plans the website advertises live here too. `CatalogModule`
 * exposes them to the storefront as `PlanView` (a different, narrower shape for
 * a different consumer) but does not own them — one module owns a table.
 *
 * `RevalidationService` is exported so a future module that changes public
 * content can invalidate the site's cache the same way, rather than growing a
 * second mechanism.
 */
@Module({
  controllers: [PublicContentController, AdminContentController],
  providers: [ContentService, RevalidationService, CloudinaryService],
  exports: [ContentService, RevalidationService],
})
export class ContentModule {}
