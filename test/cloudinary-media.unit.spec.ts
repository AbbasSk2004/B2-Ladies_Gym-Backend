/**
 * The Cloudinary media layer: the signature, the public id, and which images a
 * save is allowed to delete.
 *
 * The deletion half is the part worth this much attention. `destroy` is
 * irreversible, it is called automatically after a save no human is watching,
 * and its input is arbitrary JSON that an administrator typed into a CMS field.
 * The only thing standing between that and somebody else's photograph is the
 * three filters composed in `orphanedPublicIds` — so each is pinned separately,
 * and then together.
 *
 * Everything here is pure. There is no Cloudinary account, no network and no
 * database involved in running this suite.
 */

import {
  buildSignature,
  isManagedPublicId,
  isMediaSection,
  mediaFolder,
  MEDIA_ROOT,
  orphanedPublicIds,
  publicIdFromUrl,
  stringsIn,
} from '../src/core/media/cloudinary.service';

const CLOUD = 'b2-gym-cloud';

/** A delivery URL in the exact shape an upload answers with. */
const deliveryUrl = (publicId: string, version = '1712345678', extension = 'png'): string =>
  `https://res.cloudinary.com/${CLOUD}/image/upload/v${version}/${publicId}.${extension}`;

describe('the upload signature', () => {
  /**
   * Cloudinary's own worked example, reproduced rather than regenerated.
   *
   * The secret is `abcd`, the parameters are the ones in the documentation, and
   * the expected digest is the one it prints. A test written by running this
   * implementation and pasting its output would agree with the code even if the
   * code were wrong — which is the one thing a signature test must not do.
   */
  it('matches the vector in Cloudinary’s documentation', () => {
    const signature = buildSignature(
      {
        timestamp: '1315060510',
        public_id: 'sample_image',
        eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop',
      },
      'abcd',
    );

    expect(signature).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e');
  });

  it('does not depend on the order the parameters were built in', () => {
    // Sorting is what makes the signature deterministic across callers, and a
    // signature that changed with key order would fail one time in six.
    const alphabetical = buildSignature({ folder: 'b2-gym/logo', timestamp: '99' }, 's');
    const reversed = buildSignature({ timestamp: '99', folder: 'b2-gym/logo' }, 's');

    expect(alphabetical).toBe(reversed);
  });

  it('changes with the folder, so one signature cannot authorise another upload', () => {
    const logo = buildSignature({ folder: 'b2-gym/logo', timestamp: '99' }, 's');
    const seo = buildSignature({ folder: 'b2-gym/seo', timestamp: '99' }, 's');

    expect(logo).not.toBe(seo);
  });
});

describe('the public id read out of a delivery URL', () => {
  it('drops the version segment and the file extension', () => {
    // `destroy` is given the public id exactly. Passing the version alongside it
    // deletes nothing and reports "not found", leaving the orphan behind.
    expect(publicIdFromUrl(deliveryUrl('b2-gym/logo/mark'), CLOUD)).toBe('b2-gym/logo/mark');
    expect(publicIdFromUrl(deliveryUrl('b2-gym/hero/wide', '17', 'jpg'), CLOUD)).toBe(
      'b2-gym/hero/wide',
    );
  });

  it('reads an id that itself contains a dot', () => {
    expect(publicIdFromUrl(deliveryUrl('b2-gym/logo/v2.mark'), CLOUD)).toBe('b2-gym/logo/v2.mark');
  });

  it('reads a URL with no version segment', () => {
    expect(
      publicIdFromUrl(`https://res.cloudinary.com/${CLOUD}/image/upload/b2-gym/seo/card.png`, CLOUD),
    ).toBe('b2-gym/seo/card');
  });

  it('refuses a URL belonging to another cloud', () => {
    // A public id is unique within ONE cloud, so an id read from somebody else's
    // URL names a different picture here.
    expect(publicIdFromUrl(deliveryUrl('b2-gym/logo/mark'), 'someone-elses-cloud')).toBeNull();
  });

  it('refuses anything that is not a Cloudinary delivery URL', () => {
    for (const url of [
      '/images/hero-demo.jpg',
      'https://example.com/image/upload/v1/b2-gym/logo/mark.png',
      'https://res.cloudinary.com/other-cloud/video/upload/v1/b2-gym/promo.mp4',
      '',
      'not a url',
      null,
      undefined,
      42,
    ]) {
      expect(publicIdFromUrl(url, CLOUD)).toBeNull();
    }
  });
});

describe('what this application is allowed to delete', () => {
  it('only assets under the b2-gym root', () => {
    expect(isManagedPublicId('b2-gym/logo/mark')).toBe(true);
    expect(isManagedPublicId('b2-gym')).toBe(true);
    // The boundary is a path segment, not a string prefix: `b2-gym-old` is a
    // different folder that happens to start with the same eight characters.
    expect(isManagedPublicId('b2-gym-old/logo/mark')).toBe(false);
    expect(isManagedPublicId('b2-gymother/logo/mark')).toBe(false);
    expect(isManagedPublicId('other-project/logo/mark')).toBe(false);
    expect(isManagedPublicId('')).toBe(false);
    expect(isManagedPublicId(null)).toBe(false);
  });
});

describe('the folder an upload may name', () => {
  it('accepts only the sections on the server-side allowlist', () => {
    expect(isMediaSection('logo')).toBe(true);
    expect(isMediaSection('seo')).toBe(true);
    expect(isMediaSection('hero')).toBe(true);
    expect(isMediaSection('about')).toBe(true);
    expect(isMediaSection('services')).toBe(true);
  });

  it('refuses anything else, so a request cannot name a path of its own', () => {
    for (const value of ['../logo', 'logo/../../etc', 'b2-gym/logo', 'LOGO', '', null, 7, {}]) {
      expect(isMediaSection(value)).toBe(false);
    }
  });

  it('places every section under the one root', () => {
    expect(mediaFolder('logo')).toBe(`${MEDIA_ROOT}/logo`);
    expect(mediaFolder('seo')).toBe(`${MEDIA_ROOT}/seo`);
  });
});

describe('finding the images inside a stored payload', () => {
  it('walks nested objects and arrays at any depth', () => {
    const payload = {
      image: { src: 'https://one.example/a.png', alt: { en: 'a', ar: 'ب' } },
      list: [{ src: 'https://two.example/b.png' }],
      note: { deep: { deeper: ['https://three.example/c.png'] } },
    };

    expect([...stringsIn(payload)]).toEqual(
      expect.arrayContaining([
        'https://one.example/a.png',
        'https://two.example/b.png',
        'https://three.example/c.png',
      ]),
    );
  });

  it('yields nothing for a payload with no strings', () => {
    expect([...stringsIn({ width: 10, height: 20, demo: true, missing: null })]).toEqual([]);
  });
});

describe('the images a save has orphaned', () => {
  const previous = {
    logoUrl: deliveryUrl('b2-gym/logo/old-mark', '1712345678', 'png'),
    seoImage: deliveryUrl('b2-gym/seo/old-card', '1712345678', 'jpg'),
  };

  it('names a replaced image nothing points at any more', () => {
    const referenced = new Set(['b2-gym/logo/new-mark', 'b2-gym/seo/old-card']);

    expect(orphanedPublicIds([previous], referenced, CLOUD)).toEqual(['b2-gym/logo/old-mark']);
  });

  it('keeps an image the LIVE site is still serving', () => {
    // The draft has replaced the picture but the replacement is not published
    // yet. This is the ordering the whole two-copy design exists to guarantee,
    // and deleting here would blank the website the moment a draft was saved.
    const referenced = new Set([
      'b2-gym/logo/old-mark',
      'b2-gym/logo/new-mark',
      'b2-gym/seo/old-card',
    ]);

    expect(orphanedPublicIds([previous], referenced, CLOUD)).toEqual([]);
  });

  it('never names an image outside the b2-gym root', () => {
    const foreign = {
      src: `https://res.cloudinary.com/${CLOUD}/image/upload/v1/marketing/banner.png`,
    };

    expect(orphanedPublicIds([foreign], new Set(), CLOUD)).toEqual([]);
  });

  it('never names an image hosted somewhere that is not Cloudinary', () => {
    // `/images/hero-demo.jpg` and a hand-pasted link both live in the same
    // field as an upload. Neither has a public id, so neither can be deleted.
    const mixed = { src: '/images/hero-demo.jpg', other: 'https://example.com/logo.png' };

    expect(orphanedPublicIds([mixed], new Set(), CLOUD)).toEqual([]);
  });

  it('ignores an id that is empty or malformed', () => {
    const broken = { src: `https://res.cloudinary.com/${CLOUD}/image/upload/v1/.png` };

    expect(orphanedPublicIds([broken], new Set(), CLOUD)).toEqual([]);
  });

  it('reports each orphan once, however many times it appears', () => {
    const twice = { logoUrl: previous.logoUrl, seoImage: previous.logoUrl };

    expect(orphanedPublicIds([twice, previous], new Set(), CLOUD)).toEqual([
      'b2-gym/logo/old-mark',
      'b2-gym/seo/old-card',
    ]);
  });

  it('has nothing to say about a payload that is absent', () => {
    // A section that has never had a picture, or a service row with a null
    // image, arrives here as null.
    expect(orphanedPublicIds([null, undefined, {}], new Set(), CLOUD)).toEqual([]);
  });
});
