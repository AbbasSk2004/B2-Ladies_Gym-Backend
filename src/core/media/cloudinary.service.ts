import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../config/app-config';

/**
 * Cloudinary, over its own REST API.
 *
 * ─── WHY THIS IS NOT THE SDK ─────────────────────────────────────────────────
 *
 * Uploading a picture and deleting one are two signed form posts. The signing
 * rule is six lines of `node:crypto` (see `buildSignature`), both endpoints are
 * documented and stable, and the SDK would add a dependency tree and its own
 * configuration layer on top of an API this application uses two verbs of. The
 * parts that are worth testing — the signature, the public id read back out of a
 * delivery URL, the folder allowlist — are pure functions here rather than
 * private methods inside a third party.
 *
 * ─── WHEN IT IS NOT CONFIGURED ───────────────────────────────────────────────
 *
 * The three credentials are optional at boot. A deployment that has not bought
 * Cloudinary yet still starts, still serves the website, and still renders every
 * image whose URL was typed in by hand — it simply refuses to accept an upload,
 * with a message that names the missing variables. Refusing at boot instead
 * would take the whole admin console down over an unused feature.
 */

/**
 * The one root every managed image lives under.
 *
 * It is the boundary of what this application may delete. `destroy` is
 * irreversible, and the delivery URL is the only thing stored — so without a
 * prefix that must match, a mistyped field or a payload from a previous life
 * could name an asset belonging to another project in the same cloud.
 */
export const MEDIA_ROOT = 'b2-gym';

/**
 * Which folders exist under the root, and therefore what an upload may ask for.
 *
 * A strict server-side allowlist, and the ONLY input the client has over where a
 * file lands. A folder taken from the request body would be a path-traversal
 * question and a way to fill arbitrary parts of the account; here a value not on
 * this list is a validation failure before anything is sent.
 */
export const MEDIA_SECTIONS = ['logo', 'seo', 'hero', 'about', 'services'] as const;
export type MediaSection = (typeof MEDIA_SECTIONS)[number];

/** The folder one section's images are uploaded into. */
export function mediaFolder(section: MediaSection): string {
  return `${MEDIA_ROOT}/${section}`;
}

/** True for a value that may be uploaded into. Narrows for the caller. */
export function isMediaSection(value: unknown): value is MediaSection {
  return (
    typeof value === 'string' && (MEDIA_SECTIONS as readonly string[]).includes(value)
  );
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The signature Cloudinary expects, from the parameters being signed.
 *
 * Documented rule: take every field that will be sent EXCEPT `file`,
 * `cloud_name`, `resource_type` and `api_key` — including `timestamp` — write
 * them as `name=value`, sort by name, join with `&`, append the API secret with
 * no separator, and SHA-1 the result.
 *
 * The sort is what makes this deterministic: the same set of fields always
 * produces the same signature, whatever order the caller built the object in.
 */
export function buildSignature(
  params: Record<string, string>,
  apiSecret: string,
): string {
  const serialised = Object.keys(params)
    .sort()
    .map((name) => `${name}=${params[name]}`)
    .join('&');
  return createHash('sha1').update(`${serialised}${apiSecret}`).digest('hex');
}

/**
 * The `public_id` inside a Cloudinary delivery URL, or null when the URL is not
 * one this application produced.
 *
 * The shape is `/image/upload/[v<version>/]<public_id>[.<extension>]`. The
 * version segment and the extension are both absent from the public id, and
 * `destroy` must be given the id exactly — passing `v1234/b2-gym/logo/x.png`
 * deletes nothing and reports `not found`, leaving the orphan behind.
 *
 * Only URLs on the configured cloud are read: an asset's `public_id` is unique
 * within one cloud, so handing this an id derived from someone else's URL would
 * delete an unrelated picture of the same name.
 */
export function publicIdFromUrl(url: unknown, cloudName: string): string | null {
  if (typeof url !== 'string' || url.trim() === '') return null;

  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }

  if (parsed.hostname.toLowerCase() !== 'res.cloudinary.com') return null;

  const segments = parsed.pathname.split('/').filter((segment) => segment !== '');
  // <cloud>/image/upload/…
  if (segments.length < 4) return null;
  if (segments[0] !== cloudName) return null;
  if (segments[1] !== 'image' || segments[2] !== 'upload') return null;

  const rest = segments.slice(3);
  // A version segment is the upload's timestamp, not part of the name.
  if (rest.length > 1 && /^v\d+$/.test(rest[0]!)) rest.shift();
  if (rest.length === 0) return null;

  const last = rest.length - 1;
  rest[last] = rest[last]!.replace(/\.[^./]+$/, '');

  const publicId = rest.join('/');
  return publicId === '' ? null : publicId;
}

/**
 * True for an id this application is allowed to delete.
 *
 * Both conditions matter. The prefix keeps every delete inside `b2-gym/`, which
 * is what makes "clean up orphaned images" a safe thing to run automatically; a
 * non-empty check keeps a malformed value from ever reaching the destroy call.
 */
export function isManagedPublicId(publicId: unknown): publicId is string {
  return (
    typeof publicId === 'string' &&
    publicId !== '' &&
    (publicId === MEDIA_ROOT || publicId.startsWith(`${MEDIA_ROOT}/`))
  );
}

/**
 * Every string inside a stored JSON payload, at any depth.
 *
 * Image URLs are not all in the same place: a section's own image is a nested
 * `{ src, alt, width, height }` object, a service's is the same, and a payload
 * written before the CMS had an uploader may hold a bare path. Rather than
 * teaching the cleanup each section's shape — and having it silently stop
 * finding an image the day a field is added — it walks whatever is stored and
 * considers every string in it. A string that is not a Cloudinary URL of ours is
 * ignored by the check that follows.
 */
export function* stringsIn(value: unknown): Generator<string> {
  if (typeof value === 'string') {
    yield value;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* stringsIn(item);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      yield* stringsIn(item);
    }
  }
}

/**
 * The images a write has orphaned: named by the old payloads, referenced by
 * nothing that is still stored.
 *
 * This is the whole of the automatic cleanup's judgement, kept as a pure
 * function so it can be exercised without a database, a network or a Cloudinary
 * account — which matters, because the failure it guards against is irreversible
 * and its input is arbitrary stored JSON.
 *
 * Three filters compose, and each is doing a different job:
 *
 *   1. Only strings that are Cloudinary delivery URLs of OUR cloud are read. An
 *      image the gym hosts elsewhere has no public id and is never touched.
 *   2. Only ids under `b2-gym/` survive the guard, so an asset belonging to
 *      another project in the same cloud cannot be named by a stray field.
 *   3. Anything still referenced — by any section's draft OR published payload —
 *      is kept. That third check is what stops a picture from disappearing while
 *      the live site is still serving it.
 */
export function orphanedPublicIds(
  displaced: readonly unknown[],
  referenced: ReadonlySet<string>,
  cloudName: string,
): string[] {
  const orphans = new Set<string>();

  for (const payload of displaced) {
    for (const url of stringsIn(payload)) {
      const publicId = publicIdFromUrl(url, cloudName);
      if (publicId === null || !isManagedPublicId(publicId)) continue;
      if (referenced.has(publicId)) continue;
      orphans.add(publicId);
    }
  }

  return [...orphans];
}

/* -------------------------------------------------------------------------- */
/* The client                                                                  */
/* -------------------------------------------------------------------------- */

export interface CloudinaryUpload {
  /** The `https://res.cloudinary.com/...` address the database stores. */
  url: string;
  publicId: string;
  width: number;
  height: number;
}

export class CloudinaryNotConfiguredError extends Error {
  constructor() {
    super(
      'Image uploads are not configured. Set CLOUDINARY_CLOUD_NAME, ' +
        'CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET. See .env.example.',
    );
    this.name = 'CloudinaryNotConfiguredError';
  }
}

@Injectable()
export class CloudinaryService {
  private readonly logger = new Logger(CloudinaryService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Whether every credential an upload needs is present. */
  get configured(): boolean {
    return (
      this.config.cloudinary.cloudName !== '' &&
      this.config.cloudinary.apiKey !== '' &&
      this.config.cloudinary.apiSecret !== ''
    );
  }

  /**
   * The public id inside one of this cloud's delivery URLs, or null.
   *
   * Bound to the configured cloud here so a caller never has to know its name
   * to ask "which asset is this URL?" — and so an id can never be read out of a
   * URL belonging to a different cloud, where the same name means another
   * picture.
   */
  publicIdOf(url: unknown): string | null {
    if (!this.configured) return null;
    return publicIdFromUrl(url, this.config.cloudinary.cloudName);
  }

  /**
   * Which of `displaced` may now be deleted, given what is still referenced.
   *
   * Answers an empty list when Cloudinary is not configured, which is the
   * correct answer rather than a short circuit: with no media library there is
   * nothing of ours in the cloud to remove.
   */
  orphansIn(displaced: readonly unknown[], referenced: ReadonlySet<string>): string[] {
    if (!this.configured) return [];
    return orphanedPublicIds(displaced, referenced, this.config.cloudinary.cloudName);
  }

  /**
   * Uploads one image into `b2-gym/<section>/`.
   *
   * `public_id` is left to Cloudinary, so an upload can never overwrite an
   * existing asset: replacing a picture must produce a NEW url, because the old
   * one is still referenced by `published` until the change is published, and
   * writing over it in place would change the live site the moment a draft was
   * saved.
   */
  async upload(input: {
    section: MediaSection;
    buffer: Buffer;
    filename: string;
    mimeType: string;
  }): Promise<CloudinaryUpload> {
    if (!this.configured) throw new CloudinaryNotConfiguredError();

    const { cloudName, apiKey, apiSecret } = this.config.cloudinary;
    const timestamp = unixSeconds();
    const folder = mediaFolder(input.section);

    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(input.buffer)], { type: input.mimeType }), input.filename);
    form.set('api_key', apiKey);
    form.set('timestamp', String(timestamp));
    form.set('folder', folder);
    // Signed over exactly the fields above bar `file` and `api_key`.
    form.set('signature', buildSignature({ folder, timestamp: String(timestamp) }, apiSecret));

    const body = await this.post(`/${cloudName}/image/upload`, form, 'upload');

    const url = body['secure_url'];
    const publicId = body['public_id'];
    if (typeof url !== 'string' || typeof publicId !== 'string') {
      throw new Error('Cloudinary accepted the upload but returned no secure_url.');
    }

    return {
      url,
      publicId,
      width: typeof body['width'] === 'number' ? body['width'] : 0,
      height: typeof body['height'] === 'number' ? body['height'] : 0,
    };
  }

  /**
   * Deletes one asset by public id.
   *
   * Returns whether the asset is gone, rather than throwing. The caller is a
   * cleanup pass that runs after a save has already committed: an image that
   * outlives its row is harmless, and failing the administrator's saved work
   * over it would not be.
   */
  async destroy(publicId: string): Promise<boolean> {
    if (!this.configured) return false;
    if (!isManagedPublicId(publicId)) {
      // Refused rather than attempted. This is the guard that keeps an automatic
      // cleanup inside the one folder this application owns.
      this.logger.warn(
        `Refusing to delete "${publicId}": not under ${MEDIA_ROOT}/.`,
      );
      return false;
    }

    const { cloudName, apiKey, apiSecret } = this.config.cloudinary;
    const timestamp = unixSeconds();
    const params = { public_id: publicId, timestamp: String(timestamp), invalidate: 'true' };

    const form = new FormData();
    form.set('public_id', publicId);
    form.set('timestamp', params.timestamp);
    form.set('invalidate', params.invalidate);
    form.set('api_key', apiKey);
    form.set('signature', buildSignature(params, apiSecret));

    try {
      const body = await this.post(`/${cloudName}/image/destroy`, form, 'destroy');
      const result = body['result'];
      if (result === 'ok' || result === 'not found') return true;
      this.logger.error(
        `Cloudinary refused to delete ${publicId}: ${JSON.stringify(body)}`,
      );
      return false;
    } catch (error) {
      this.logger.error(
        `Could not delete ${publicId} from Cloudinary: ` +
          `${error instanceof Error ? error.message : String(error)}. The image is ` +
          'still referenced by nothing; it can be removed from the Cloudinary console.',
        error instanceof Error ? error.stack : undefined,
      );
      return false;
    }
  }

  /**
   * One signed POST, with the answer parsed.
   *
   * The timeout is not decoration: this runs on the request path of a save, and
   * a Cloudinary that accepts the connection and then stalls would hold the
   * administrator's screen on "Saving" indefinitely.
   */
  private async post(
    path: string,
    form: FormData,
    operation: string,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(`https://api.cloudinary.com/v1_1${path}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === '' ? {} : JSON.parse(text);
    } catch {
      parsed = {};
    }
    const body = (parsed ?? {}) as Record<string, unknown>;

    if (!response.ok) {
      // The body carries `{ error: { message } }` and names the rejected field,
      // which is the difference between a five-minute fix and an afternoon.
      const detail =
        (body['error'] as { message?: string } | undefined)?.message ?? response.statusText;
      throw new Error(
        `Cloudinary ${operation} failed (${response.status}): ${detail}`,
      );
    }

    return body;
  }
}

/** Unix time in seconds, which is what a Cloudinary signature covers. */
function unixSeconds(): number {
  return Math.round(Date.now() / 1000);
}
