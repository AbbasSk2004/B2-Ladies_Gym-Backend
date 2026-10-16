import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { Audience, CurrentUser, Roles } from '../../core/auth/auth.decorators';
import type { SessionUser } from '../../core/auth/session.service';
import { errors } from '../../core/errors/app-error';
import { CloudinaryService, isMediaSection } from '../../core/media/cloudinary.service';
import { ContentService, type ContentActor } from './content.service';
import {
  AboutContentDto,
  CreateFaqDto,
  CreatePackageDto,
  CreatePlanDto,
  CreateScheduleDto,
  CreateServiceDto,
  CreateTestimonialDto,
  CtaContentDto,
  FooterContentDto,
  HEADING_KEYS,
  HeroContentDto,
  LocationContentDto,
  ReorderDto,
  SINGLETON_SECTIONS,
  SetStatusDto,
  SetTestimonialStatusDto,
  SiteMetaDto,
  SectionHeadingDto,
  UpdateFaqDto,
  UpdatePackageDto,
  UpdatePlanDto,
  UpdateScheduleDto,
  UpdateServiceDto,
  UpdateTestimonialDto,
  type HeadingKey,
  type SingletonSection,
} from './dto/content.dto';
import type { AdminContentView, ImageUploadView } from './views';

/**
 * The largest picture the CMS will accept, in bytes.
 *
 * A phone camera produces 3–6 MB and the coach will upload straight from one, so
 * the ceiling has to clear that. It is a ceiling nonetheless: without it a
 * single request can be made to buffer until the process is out of memory, and
 * the file arrives in memory rather than on disk precisely so nothing has to be
 * cleaned up afterwards.
 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * The image types an upload may carry.
 *
 * SVG is deliberately absent. It is a document format that can carry script, and
 * a file served back from a CDN under the gym's own name is not somewhere to
 * find out whether every consumer of that URL sanitises it. The four raster
 * formats below cover every photograph and every logo the gym has.
 */
const ALLOWED_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
];

/** What multer hands a `FileInterceptor` handler. Only what this file reads. */
interface UploadedImage {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

function actorFrom(user: SessionUser, req: Request): ContentActor {
  return {
    userId: user.userId,
    role: 'ADMIN',
    ip: req.ip ?? undefined,
    userAgent: req.headers['user-agent'] ?? undefined,
  };
}

/**
 * The website CMS.
 *
 * Every route here is ADMIN-only through the global guards, and every mutation
 * is CSRF-protected by the same header check the rest of the admin API uses.
 * The role is read from the session, never from the request body — a caller
 * cannot make itself an administrator by asking.
 *
 * ─── WHY THE WRITES RETURN THE WHOLE CONTENT ─────────────────────────────────
 *
 * A mutation answers with the full CMS view rather than the row it changed.
 * Every screen shows several collections at once — the plans screen renders the
 * heading, the plans and their order — so returning the aggregate removes a
 * class of bug where the response and the screen disagree about what the
 * database now holds, and it is one round trip instead of two.
 */
@Audience('ADMIN')
@Roles('ADMIN')
@Controller('admin/content')
export class AdminContentController {
  constructor(
    private readonly content: ContentService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  @Get()
  async get(): Promise<AdminContentView> {
    return this.content.getAdminContent();
  }

  /* ---- Images ---- */

  /**
   * Uploads one picture into the folder its section owns.
   *
   * ─── THE TWO-PHASE SAVE THIS BELONGS TO ──────────────────────────────────────
   *
   * The console stages a chosen file locally and shows it immediately, and calls
   * this only when Save draft or Publish is pressed. So a picture the coach tried
   * and then discarded never leaves her machine, and one she keeps is uploaded
   * exactly when the content that points at it is written.
   *
   * ─── WHY THE FOLDER IS THE ONLY THING THE CALLER CHOOSES ─────────────────────
   *
   * `section` is checked against `MEDIA_SECTIONS`, a server-side list, so a
   * request cannot name a path of its own. That keeps every asset under
   * `b2-gym/<section>/`, which is what makes the automatic cleanup safe: the
   * prefix is not a convention the client is trusted to follow, it is the only
   * shape that can be produced.
   *
   * The company of `publicId` is returned rather than derived from the URL by the
   * caller, because the URL is what the payload stores and the two must describe
   * the same object.
   */
  @Post('images')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 4 },
      fileFilter: (_request, file, accept) => {
        if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
          // A validation failure rather than a 500: the file is the input, and
          // the key is what the console turns into a sentence.
          accept(errors.validation({ file: ['unsupportedImageType'] }), false);
          return;
        }
        accept(null, true);
      },
    }),
  )
  async uploadImage(
    @UploadedFile() file: UploadedImage | undefined,
    @Body('section') section: unknown,
  ): Promise<ImageUploadView> {
    if (!isMediaSection(section)) {
      throw errors.validation({ section: ['isIn'] });
    }
    if (!file) {
      throw errors.validation({ file: ['isNotEmpty'] });
    }
    if (!this.cloudinary.configured) {
      // Named rather than generic: the fix is two environment variables, and
      // saying so is the difference between a support ticket and a five-minute
      // change. See CLOUDINARY_* in .env.example.
      throw errors.invalidState({ reason: 'uploadsNotConfigured' });
    }

    const uploaded = await this.cloudinary.upload({
      section,
      buffer: file.buffer,
      filename: file.originalname,
      mimeType: file.mimetype,
    });

    return {
      url: uploaded.url,
      publicId: uploaded.publicId,
      width: uploaded.width,
      height: uploaded.height,
    };
  }

  /* ---- Singleton sections ---- */

  @Put('hero')
  @HttpCode(HttpStatus.OK)
  async saveHero(
    @Body() body: HeroContentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveSection('hero', body, actorFrom(user, req));
  }

  @Put('about')
  @HttpCode(HttpStatus.OK)
  async saveAbout(
    @Body() body: AboutContentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveSection('about', body, actorFrom(user, req));
  }

  @Put('location')
  @HttpCode(HttpStatus.OK)
  async saveLocation(
    @Body() body: LocationContentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveSection('location', body, actorFrom(user, req));
  }

  @Put('footer')
  @HttpCode(HttpStatus.OK)
  async saveFooter(
    @Body() body: FooterContentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveSection('footer', body, actorFrom(user, req));
  }

  @Put('settings')
  @HttpCode(HttpStatus.OK)
  async saveSettings(
    @Body() body: SiteMetaDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveSection('settings', body, actorFrom(user, req));
  }

  @Put('cta')
  @HttpCode(HttpStatus.OK)
  async saveCta(
    @Body() body: CtaContentDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveSection('cta', body, actorFrom(user, req));
  }

  /**
   * The section's own publish switch.
   *
   * `:section` is constrained to the five singletons by a pipe, so a typo is a
   * 400 rather than a write to a section that does not exist.
   */
  @Post('sections/:section/publish')
  @HttpCode(HttpStatus.OK)
  async publishSection(
    @Param('section') section: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.publishSection(assertSection(section), actorFrom(user, req));
  }

  @Post('sections/:section/unpublish')
  @HttpCode(HttpStatus.OK)
  async unpublishSection(
    @Param('section') section: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.unpublishSection(assertSection(section), actorFrom(user, req));
  }

  /* ---- Section headings ---- */

  @Put('headings/:key')
  @HttpCode(HttpStatus.OK)
  async saveHeading(
    @Param('key') key: string,
    @Body() body: SectionHeadingDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.saveHeading(assertHeadingKey(key), body, actorFrom(user, req));
  }

  /* ---- Services ---- */

  @Post('services')
  @HttpCode(HttpStatus.CREATED)
  async createService(
    @Body() body: CreateServiceDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.createService(body, actorFrom(user, req));
  }

  // Declared before `:id` so "reorder" is never read as an id.
  @Post('services/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderServices(
    @Body() body: ReorderDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.reorderServices(body.orderedIds, actorFrom(user, req));
  }

  @Patch('services/:id')
  @HttpCode(HttpStatus.OK)
  async updateService(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateServiceDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.updateService(id, body, actorFrom(user, req));
  }

  @Post('services/:id/status')
  @HttpCode(HttpStatus.OK)
  async setServiceStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.setServiceStatus(id, body.status, actorFrom(user, req));
  }

  /**
   * Removes a service for good.
   *
   * DELETE rather than another status: a service has no archived state, and
   * "off the website for good" has to mean the row is gone.
   */
  @Delete('services/:id')
  @HttpCode(HttpStatus.OK)
  async deleteService(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.deleteService(id, actorFrom(user, req));
  }

  /* ---- Membership plans ---- */

  @Post('plans')
  @HttpCode(HttpStatus.CREATED)
  async createPlan(
    @Body() body: CreatePlanDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.createPlan(body, actorFrom(user, req));
  }

  @Post('plans/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderPlans(
    @Body() body: ReorderDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.reorderPlans(body.orderedIds, actorFrom(user, req));
  }

  @Patch('plans/:id')
  @HttpCode(HttpStatus.OK)
  async updatePlan(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdatePlanDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.updatePlan(id, body, actorFrom(user, req));
  }

  @Post('plans/:id/status')
  @HttpCode(HttpStatus.OK)
  async setPlanStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.setPlanStatus(id, body.status, actorFrom(user, req));
  }

  /* ---- Personal-training packages ---- */

  @Post('packages')
  @HttpCode(HttpStatus.CREATED)
  async createPackage(
    @Body() body: CreatePackageDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.createPackage(body, actorFrom(user, req));
  }

  @Post('packages/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderPackages(
    @Body() body: ReorderDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.reorderPackages(body.orderedIds, actorFrom(user, req));
  }

  @Patch('packages/:id')
  @HttpCode(HttpStatus.OK)
  async updatePackage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdatePackageDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.updatePackage(id, body, actorFrom(user, req));
  }

  @Post('packages/:id/status')
  @HttpCode(HttpStatus.OK)
  async setPackageStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.setPackageStatus(id, body.status, actorFrom(user, req));
  }

  /* ---- FAQs ---- */

  @Post('faqs')
  @HttpCode(HttpStatus.CREATED)
  async createFaq(
    @Body() body: CreateFaqDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.createFaq(body, actorFrom(user, req));
  }

  @Post('faqs/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderFaqs(
    @Body() body: ReorderDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.reorderFaqs(body.orderedIds, actorFrom(user, req));
  }

  @Patch('faqs/:id')
  @HttpCode(HttpStatus.OK)
  async updateFaq(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateFaqDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.updateFaq(id, body, actorFrom(user, req));
  }

  @Post('faqs/:id/status')
  @HttpCode(HttpStatus.OK)
  async setFaqStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.setFaqStatus(id, body.status, actorFrom(user, req));
  }

  /** Removes a question for good, rather than retiring it. */
  @Delete('faqs/:id')
  @HttpCode(HttpStatus.OK)
  async deleteFaq(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.deleteFaq(id, actorFrom(user, req));
  }

  /* ---- Reviews ---- */

  @Post('testimonials')
  @HttpCode(HttpStatus.CREATED)
  async createTestimonial(
    @Body() body: CreateTestimonialDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.createTestimonial(body, actorFrom(user, req));
  }

  @Post('testimonials/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approveTestimonial(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.approveTestimonial(id, actorFrom(user, req));
  }

  @Post('testimonials/:id/status')
  @HttpCode(HttpStatus.OK)
  async setTestimonialStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetTestimonialStatusDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.setTestimonialStatus(id, body.status, actorFrom(user, req));
  }

  /**
   * A correction to a review's own fields, in whatever state it is in.
   *
   * Separate from the status routes because editing is not moderating: the
   * words are fixed here, whether they are shown is decided by `status`.
   */
  @Patch('testimonials/:id')
  @HttpCode(HttpStatus.OK)
  async updateTestimonial(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateTestimonialDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.updateTestimonial(id, body, actorFrom(user, req));
  }

  /** Removes a review for good, rather than retiring it. */
  @Delete('testimonials/:id')
  @HttpCode(HttpStatus.OK)
  async deleteTestimonial(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.deleteTestimonial(id, actorFrom(user, req));
  }

  /* ---- Opening hours ---- */

  @Post('schedules')
  @HttpCode(HttpStatus.CREATED)
  async createSchedule(
    @Body() body: CreateScheduleDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.createSchedule(body, actorFrom(user, req));
  }

  @Patch('schedules/:id')
  @HttpCode(HttpStatus.OK)
  async updateSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateScheduleDto,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.updateSchedule(id, body, actorFrom(user, req));
  }

  @Post('schedules/:id/activate')
  @HttpCode(HttpStatus.OK)
  async activateSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.activateSchedule(id, actorFrom(user, req));
  }

  @Delete('schedules/:id')
  @HttpCode(HttpStatus.OK)
  async deleteSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<AdminContentView> {
    return this.content.deleteSchedule(id, actorFrom(user, req));
  }
}

/* -------------------------------------------------------------------------- */
/* Path guards                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The two path segments are typed `string` in the route, because a pipe cannot
 * narrow to a union the way `@IsIn` does on a body. These turn a bad value into
 * the same VALIDATION failure the global pipe produces rather than a 500.
 */
function assertSection(value: string): SingletonSection {
  if (!(SINGLETON_SECTIONS as readonly string[]).includes(value)) {
    throw errors.validation({ section: ['isIn'] });
  }
  return value as SingletonSection;
}

function assertHeadingKey(value: string): HeadingKey {
  if (!(HEADING_KEYS as readonly string[]).includes(value)) {
    throw errors.validation({ key: ['isIn'] });
  }
  return value as HeadingKey;
}
