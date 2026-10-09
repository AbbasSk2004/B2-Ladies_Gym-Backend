import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config';

/**
 * The tags the public site caches under. A publish may invalidate these and
 * nothing else.
 *
 * The list is duplicated from the frontend's `CONTENT_TAGS` on purpose: this is
 * the server's allowlist, and a tag that is not written here cannot be sent,
 * whatever a caller asks for. If the two ever drift, the site revalidates a tag
 * nobody has cached — a no-op, not a hole.
 */
export const REVALIDATABLE_TAGS = [
  'home-page',
  'about',
  'services',
  'membership-plans',
  'opening-hours',
  'location',
  'testimonials',
  'faq',
  'footer',
] as const;

export type RevalidationTag = (typeof REVALIDATABLE_TAGS)[number];

export type RevalidationOutcome = 'requested' | 'skipped' | 'failed';

export interface RevalidationResult {
  outcome: RevalidationOutcome;
  tags: string[];
}

/**
 * Tells the public site that cached content is stale.
 *
 * ─── WHEN IT RUNS ────────────────────────────────────────────────────────────
 *
 * Only after the database transaction that changed the content has committed.
 * Never inside one. A network call held open inside a transaction keeps a row
 * lock and a connection for as long as the other end takes to answer, and if it
 * fails the transaction rolls back a change that was perfectly valid — the
 * failure of a cache invalidation must never undo a committed write.
 *
 * ─── WHEN IT FAILS ───────────────────────────────────────────────────────────
 *
 * It does not throw. A publish that reached the database HAS succeeded; saying
 * otherwise would be a lie about state the administrator can see. The failure is
 * logged in full, and the change reaches the site on its own within the content
 * cache's revalidation window (the frontend revalidates after an hour), or
 * immediately on the next successful publish. That is the recovery path, and it
 * is why the failure is recoverable rather than merely survivable.
 *
 * ─── AUTHENTICATION ──────────────────────────────────────────────────────────
 *
 * A shared secret in a header, read from configuration. The endpoint is a
 * server-to-server hook that can clear a public site's cache, so it is not left
 * open. The secret is never logged and never returned.
 */
@Injectable()
export class RevalidationService {
  private readonly logger = new Logger(RevalidationService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /**
   * Requests revalidation of the given tags.
   *
   * Resolves with what happened; never rejects. Callers log the outcome but do
   * not branch on it — a publish is complete either way.
   */
  async request(tags: readonly string[]): Promise<RevalidationResult> {
    const allowed = REVALIDATABLE_TAGS.filter((tag) => tags.includes(tag));

    if (allowed.length === 0) {
      return { outcome: 'skipped', tags: [] };
    }

    const url = this.config.frontend.revalidateUrl;
    if (url === '') {
      // Not configured. Normal in local development, where the site is often
      // not running — and the next request rebuilds from the database anyway.
      this.logger.debug(
        `Revalidation not configured; ${allowed.join(', ')} will refresh on the site's own timer.`,
      );
      return { outcome: 'skipped', tags: allowed };
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // Never logged. The config banner redacts it as well.
          'x-revalidate-secret': this.config.frontend.revalidateSecret,
        },
        body: JSON.stringify({ tags: allowed }),
        // A publish must not hang on the frontend. Ten seconds is already
        // generous for an endpoint that only marks tags stale.
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        this.logger.error(
          `Revalidation request rejected: ${response.status} ${response.statusText} ` +
            `for tags ${allowed.join(', ')}. The content is committed; the site will ` +
            'pick it up on its next revalidation or on the next publish.',
        );
        return { outcome: 'failed', tags: allowed };
      }

      this.logger.log(`Revalidation requested for ${allowed.join(', ')}.`);
      return { outcome: 'requested', tags: allowed };
    } catch (error) {
      this.logger.error(
        `Revalidation request failed for tags ${allowed.join(', ')}: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          'The content is committed; the site will pick it up on its next ' +
          'revalidation or on the next publish.',
        error instanceof Error ? error.stack : undefined,
      );
      return { outcome: 'failed', tags: allowed };
    }
  }
}
