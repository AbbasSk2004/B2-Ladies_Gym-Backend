# Content import inventory

What the public website says, where it comes from, and what the database now
holds. Written before the frontend was switched to read from this API, so the
imported content could be checked against the site it replaces.

## Where the content was read from

The public site renders one document. Following it from the page to its source:

| Source | What it supplies |
|--------|------------------|
| `frontend/src/lib/pricing.ts` | `scheduledPlans` and `trainingPackages` — every price, duration, entitlement and bundle |
| `frontend/src/lib/content/mock-content.ts` | the `HomePageContent` object: sections, services, reviews, FAQs, site settings and SEO |
| `frontend/src/app/page.tsx` → `getHomePageContent()` → `src/lib/content/repository.ts` | the only path from either file to a rendered page |

Nothing else supplies public content. `frontend/src/config/site.ts` holds only
`SITE_URL` and `SITE_PREVIEW`; `frontend/src/lib/seo/metadata.ts` reads the
settings above and emits no strings of its own.

**One conflict was found and resolved.** `frontend/src/lib/admin/seed.ts` carries
a second, different set of headings, opening hours and business details
(`"2nd floor, Cedar Center, Main Street"`, `+961 70 000 000`,
`instagram.com/ladiesgym`, `Mon–Thu 08:00–21:00`). None of it is wired to the
public site — the content repository never imports that file — so it is not the
website's content and was **not** imported. `prisma/seed.ts` used to carry a
third variant and no longer does: both the development seed and the production
bootstrap now read `prisma/content/public-content.ts`.

## What was imported

Stable ids in a reserved range (`00000000-0000-4000-8000-…`); sections keyed on
their enum. All money is integer minor units plus a currency code.

### Membership plans — 6

The same rows the website advertises and the ones a purchase snapshots. Public
price = backend price = charged price, by construction.

| # | Plan (EN / AR) | Price | Currency | Duration | Classes | Featured |
|---|----------------|-------|----------|----------|---------|----------|
| 1 | Per Visit (Class or Weights) / زيارة واحدة (صفوف أو حديد) | `400000` | LBP | 1 day | included ×1 per day | – |
| 2 | Half Month / نصف شهر | `2000` | USD | 15 days | pay per class | – |
| 3 | Classes or Weights (3 days/week) / صفوف أو حديد (٣ أيام في الأسبوع) | `2500` | USD | 30 days | included, unlimited | – |
| 4 | All Classes (5 days/week) / جميع الصفوف (٥ أيام في الأسبوع) | `3000` | USD | 30 days | included, unlimited | – |
| 5 | Weight Training (Full Month) / حديد (شهر كامل) | `3500` | USD | 30 days | pay per class | – |
| 6 | Weights + All Classes (Special Offer) / حديد + جميع الصفوف (عرض خاص) | `5500` | USD | 30 days | included, unlimited | ✔ |

Plan 1 carries `usdEquivalentDisplay = 4.44`, the card's display-only dollar
label at the site's published rate of $1 = 90,000 L.L. It is never a transaction
amount and is never summed. Exactly one plan is featured, as the source requires.

Not carried over: the retired `PER_CLASS_PRICE = 8` constant the audit flagged
as inconsistent. `perClassPriceMinor` is `null` on every plan, so a class on a
pay-per-class plan is charged at the session's own price.

### Personal-training bundles — 3 (`training_packages`)

| Bundle | Price | Sessions |
|--------|-------|----------|
| 1 Session / جلسة واحدة | `1500` USD | 1 |
| 10 Sessions / ١٠ جلسات | `13000` USD | 10 |
| 15 Sessions / ١٥ جلسات | `16000` USD | 15 |

A separate table from `membership_plans`, because the product is different: sold
by the session, not by the month. **Not sellable** — there is no relation to
`subscriptions` and no checkout. The public card's action is the site's enquiry
anchor, exactly as it is today. Adding a purchase flow would be a schema change
plus a checkout design, not a CMS toggle.

### Sections — 11 (`content_sections`)

| Key | Public section | Editable in the CMS |
|-----|----------------|---------------------|
| `SETTINGS` | site name `LADIES GYM` / `نادي السيدات`, descriptor, preview flag, navigation, SEO title/description/image | yes |
| `HERO` | hero heading, copy, action, footnote, image | yes |
| `ABOUT` | about heading, copy, supporting text, signature, image | yes |
| `LOCATION` | address, map URL, phone, WhatsApp, Instagram, coordinates | yes |
| `FOOTER` | description, copyright, note | yes |
| `SERVICES_HEADING` | services heading + the section's standfirst note | heading only |
| `PLANS_HEADING` | memberships heading + the training-group title and description | heading only |
| `VISIT_HEADING` | the visit section's heading | no screen yet |
| `TESTIMONIALS_HEADING` | reviews heading | heading only |
| `CTA` | the call-to-action block between the reviews and the FAQ | no screen yet |
| `FAQ_HEADING` | FAQ heading | heading only |

`VISIT_HEADING` and `CTA` had no key in the original schema and were added by
this phase's migrations. The visit heading is a section of its own rather than a
field on `LOCATION` because the location screen saves that payload whole.

The heading screens edit three fields; the two extra keys on
`SERVICES_HEADING` (`note`) and `PLANS_HEADING` (`packagesTitle`,
`packagesDescription`) are content the page renders, so saving a heading
**merges** into the payload rather than replacing it.

### Services — 3, FAQs — 4, reviews — 5

Services: Strength & weights, Group movement, Personal training, each with its
illustrative image and ordering. FAQs: the four the site answers. Reviews: the
five the content owner supplied (Hanin Abdallah, Sallyyy Ghaziii, Yasmine, Malak
Hammoud, Rayan Zaraket), all 5★, published verbatim in the language they were
written in. Their phones and original submitted names are moderation fields and
are absent from every public response.

### Opening hours — one schedule

"Regular", active, seven days, **none closed and no times**. That is what the
live site renders: `mock-content.ts` builds the week with `{ closed: false }` and
no open/close pair, so every row shows the site's "to be confirmed" label. No
hours were invented.

## What was deliberately NOT imported

- **Interface labels** (~40 UI strings: "Skip to content", "Previous review", …).
  Chrome, not content. The backend does not ship UI strings; they stay in the
  frontend.
- **A `business` block.** The live site has no address, phone, map URL or
  coordinates — `mock-content.ts` holds `location: {}` and its own comment says
  the details are "being finalised". Inventing them would put a false address on
  a real gym's website.
- **The admin demo seed.** See the conflict above.

## Preview state

`SETTINGS.preview` is `true`, which is what keeps the site out of search
indexes (`robots.ts` disallows everything and `sitemap.ts` returns `[]` while
`SITE_PREVIEW` is not `false`). It is imported as-is rather than cleared.

Two things follow, and both are honest rather than convenient:

1. Most of the editorial copy is the *design-preview* text the owner supplied,
   including lines that read as provisional ("Sample offerings shown for
   design."). It is imported verbatim. Replacing it with tidier prose would be
   inventing content; dropping it would be a reduced import.
2. The image paths (`/images/*-demo.jpg`) are stock, and each `MediaRef` keeps
   its `demo: true` flag so the site can keep marking them as illustrative.

## How to run it, and how to check it

```
npm run content:bootstrap              # fills gaps; overwrites nothing
npm run content:bootstrap -- --overwrite   # also replaces present values
```

Every run prints a report: `created`, `filled`, `unchanged`, `skipped`,
`DIVERGED` (already holds a different value — left alone) and `INCOMPLETE`
(rows the import could not complete; exits non-zero).

Re-running is a no-op: the second run of the six plans, eleven sections and
everything else reports `created 0, filled 0`. A value already present is never
replaced, so an administrator's edit survives.

To verify the imported content against the source, read it back through the
public endpoint the site will use:

```
curl -s localhost:3001/api/v1/content/home | jq '.plans, .serviceItems, .faqItems'
```

`GET /api/v1/plans` must report the same `priceMinor` and currency for every
plan as the content endpoint does — `test/content-cms.int.spec.ts` asserts
exactly that, along with the fact that editing a plan through the CMS cannot
reprice a membership that has already been sold.
