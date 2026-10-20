/**
 * What a content mutation tells the public site to forget, and when.
 *
 * The order matters as much as the set. Revalidation is a network call, and the
 * rule the whole CMS rests on is that it never runs inside the transaction that
 * changed the row: a frontend that is slow or down must not roll back a publish
 * the administrator has already been told succeeded. These tests pin both
 * halves — the tag vocabulary the frontend allowlist shares, and the
 * commit-then-invalidate order — without a database, a network or Cloudinary.
 *
 * The other half of the contract lives in the frontend's
 * `src/app/api/revalidate/route.ts`: it accepts exactly the tags in its
 * `ALLOWED_TAGS` set, so a tag that drifts to a name it does not know is a
 * silent no-op. The strings asserted here are that shared vocabulary.
 */

import { describe, expect, it, jest } from '@jest/globals';
import { ContentService } from '../src/domain/content/content.service';

const actor = { userId: 'admin-1', role: 'ADMIN' as const };

/**
 * A `ContentService` wired to fakes.
 *
 * `runInTransaction` runs the work and only then records the commit, so the
 * `events` array proves a revalidation happened AFTER the committed write and
 * not inside it. Cloudinary is switched off: image cleanup is not this story.
 */
function createHarness(tx: unknown, events: string[] = []) {
  const prisma = {
    runInTransaction: jest.fn(
      async (work: (context: unknown) => Promise<unknown>) => {
        const result = await work(tx);
        events.push('commit');
        return result;
      },
    ),
  };

  const audit = { recordByUser: jest.fn(async () => undefined) };

  const revalidation = {
    request: jest.fn(async (tags: readonly string[]) => {
      events.push('revalidate');
      return { outcome: 'requested' as const, tags: [...tags] };
    }),
  };

  const cloudinary = { configured: false };

  const service = new ContentService(
    prisma as never,
    audit as never,
    revalidation as never,
    cloudinary as never,
  );
  // The aggregate reply is a screen concern; here the mutation is the subject.
  jest.spyOn(service, 'getAdminContent').mockResolvedValue({} as never);

  return { service, request: revalidation.request, events };
}

describe('publishing a singleton section', () => {
  it('publishes the committed draft and invalidates the section tag after the commit', async () => {
    const events: string[] = [];
    const draft = { title: { en: 'Ladies only', ar: 'للسيدات فقط' } };
    const update = jest.fn(async () => {
      events.push('write');
    });
    const tx = {
      orm: {
        public: {
          ContentSections: {
            first: jest.fn(async () => ({ key: 'HERO', draft, published: { title: {} } })),
            where: jest.fn(() => ({ update })),
          },
        },
      },
    };
    const harness = createHarness(tx, events);

    await harness.service.publishSection('hero', actor);

    // The draft that was just saved, not the snapshot being replaced.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        published: draft,
        status: 'PUBLISHED',
        publishedAt: expect.any(String),
      }),
    );
    expect(harness.request).toHaveBeenCalledWith(['home-page']);
    expect(harness.events).toEqual(['write', 'commit', 'revalidate']);
  });

  it('revalidates the location tags when the section is hidden', async () => {
    const events: string[] = [];
    const update = jest.fn(async () => {
      events.push('write');
    });
    const tx = {
      orm: {
        public: {
          ContentSections: {
            first: jest.fn(async () => ({ key: 'LOCATION', draft: {}, published: {} })),
            where: jest.fn(() => ({ update })),
          },
        },
      },
    };
    const harness = createHarness(tx, events);

    await harness.service.unpublishSection('location', actor);

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'HIDDEN' }));
    expect(harness.request).toHaveBeenCalledWith(['location', 'home-page']);
    expect(harness.events).toEqual(['write', 'commit', 'revalidate']);
  });
});

describe('a collection row leaving the public query', () => {
  it('revalidates when a published service is set back to DRAFT', async () => {
    const events: string[] = [];
    const update = jest.fn(async () => {
      events.push('write');
    });
    const tx = {
      orm: {
        public: {
          Services: {
            first: jest.fn(async () => ({ id: 'svc-1', status: 'PUBLISHED' })),
            where: jest.fn(() => ({ update })),
          },
        },
      },
    };
    const harness = createHarness(tx, events);

    await harness.service.setServiceStatus('svc-1', 'DRAFT', actor);

    // The new status is not itself public, but the row has left the query the
    // homepage runs — so the cached page is stale all the same.
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'DRAFT' }));
    expect(harness.request).toHaveBeenCalledWith(['services', 'home-page']);
    expect(harness.events).toEqual(['write', 'commit', 'revalidate']);
  });

  it('does not revalidate when a new service is created as a draft', async () => {
    const events: string[] = [];
    const tx = {
      orm: {
        public: {
          Services: {
            orderBy: jest.fn(() => ({ first: jest.fn(async () => null) })),
            create: jest.fn(async () => {
              events.push('write');
              return { id: 'svc-2' };
            }),
          },
        },
      },
    };
    const harness = createHarness(tx, events);

    await harness.service.createService(
      {
        title: { en: 'Yoga', ar: 'يوغا' },
        description: { en: 'A calmer hour.', ar: 'ساعة أهدأ.' },
        icon: 'movement',
      },
      actor,
    );

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.events).toEqual(['write', 'commit']);
  });
});

describe('editing an opening schedule', () => {
  const scheduleTx = (isActive: boolean, update: () => Promise<void>) => ({
    orm: {
      public: {
        OpeningSchedules: {
          where: jest.fn(() => ({
            include: jest.fn(() => ({
              first: jest.fn(async () => ({ isActive, openingDays: [] })),
            })),
            update,
          })),
        },
      },
    },
  });

  it('revalidates the hours after the active schedule is edited', async () => {
    const events: string[] = [];
    const update = jest.fn(async () => {
      events.push('write');
    });
    const harness = createHarness(scheduleTx(true, update), events);

    await harness.service.updateSchedule(
      'sched-1',
      { name: { en: 'Winter', ar: 'شتوي' } },
      actor,
    );

    expect(harness.request).toHaveBeenCalledWith(['location', 'home-page']);
    expect(harness.events).toEqual(['write', 'commit', 'revalidate']);
  });

  it('does not revalidate an inactive schedule, which the site does not serve', async () => {
    const events: string[] = [];
    const update = jest.fn(async () => {
      events.push('write');
    });
    const harness = createHarness(scheduleTx(false, update), events);

    await harness.service.updateSchedule(
      'sched-2',
      { name: { en: 'Summer', ar: 'صيفي' } },
      actor,
    );

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.events).toEqual(['write', 'commit']);
  });
});
