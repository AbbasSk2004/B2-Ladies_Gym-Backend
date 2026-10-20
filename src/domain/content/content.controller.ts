import { Body, Controller, Get, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../core/auth/auth.decorators';
import { ContentService } from './content.service';
import type { PublicHomeContentView } from './views';
import { SubmitTestimonialDto } from './dto/content.dto';

/**
 * The public website's content.
 *
 * Published homepage reads and visitor review submissions share the content
 * service. Submission is throttled and keeps the normal public POST CSRF guard.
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

  @Post('testimonials')
  @Throttle({ default: { limit: 5, ttl: 15 * 60_000, blockDuration: 15 * 60_000 } })
  async submitTestimonial(@Body() body: SubmitTestimonialDto): Promise<{ status: 'PENDING' }> {
    return this.content.submitTestimonial(body);
  }
}
