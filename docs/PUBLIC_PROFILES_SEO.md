# Public artisan profiles + SEO

Verified artisans get a shareable public profile they can send to clients
(WhatsApp, socials, Google). Clients can hire directly from it; payment
still goes through the normal escrow checkout.

## URLs

| Page | URL | Login |
| --- | --- | --- |
| Artisan directory | `/artisans` | no |
| Public profile | `/artisan/:slug` | no (hire requires login) |
| Trade/city landing | `/services/:trade/:city` (e.g. `/services/plumbing/abuja`) | no |
| Catalogue service | `/catalogue/:slug` | no (booking requires login) |
| Artisan editor | `/my-public-profile` (artisan dashboard → Public Profile) | artisan |
| Sitemap / robots | `/sitemap.xml`, `/robots.txt` | no |

API: `GET /api/public/artisans`, `GET /api/public/artisans/:slug`,
`POST /api/public/artisans/:slug/book`, `GET /api/public/services/:trade/:city`,
`GET|PATCH /api/public/me`, portfolio `POST|DELETE|PATCH /api/public/me/portfolio…`,
admin edit `PATCH /api/public/admin/artisans/:uid`.

## Visibility & privacy

- **Public = verified + not opted out.** Unverified, opted-out and unknown
  slugs return the identical 404 everywhere (API, HTML, sitemap, directory).
- Artisans can hide their profile anytime (editor toggle); hiding also
  blocks direct booking and portfolio serving.
- Public payloads are built field-by-field: name, photo, trade/services,
  bio, city + service areas, verified badge, rating/review count, completed
  jobs, response-time (only from ≥3 real accept timestamps), portfolio
  photos (max 12), reviews (client first name only), catalogue services
  they accept, availability days (never blocked dates).
- Phone, email, bank details, NIN, ID documents and exact address are
  never read into a public response; contact details typed into bio,
  tagline or reviews are scrubbed automatically.

## Slugs

Generated from name + trade (`adaeze-okafor-plumbing`, `-2` on collision)
when an artisan is verified (or first needed), claimed transactionally in
`artisanSlugs/{slug}`. Artisan/admin can change the slug in the editor;
the old slug stays as a permanent 301 redirect. Reserved words
(`admin`, `api`, `login`, …) cannot be taken.

## Views & attribution

- Profile views are counted once per visitor per day. Only a SHA-256 hash
  of `date|artisan|ip|user-agent` is stored (`profileViewDedupe`) — no IP
  or user-agent PII. The owner's own views don't count.
- Direct hire creates a matched job at the client's budget with
  `source: 'public_profile'`, `sourceArtisanId`, `sourceArtisanSlug`
  (verified + available + schedule-conflict guards, same as rebook).
  Catalogue bookings started from a profile carry the same attribution.
- The editor shows views + bookings-from-profile counts.

## SEO serving

Canonical URLs come from the backend `FRONTEND_URL` env var — set it to
the real frontend origin in production.

The backend serves crawler HTML (title/description, canonical, Open
Graph, Twitter cards, JSON-LD) at `/artisan/:slug`,
`/services/:trade/:city`, `/catalogue/:slug` (also under `/seo/…`), plus
`/sitemap.xml` and `/robots.txt`. `AggregateRating` is emitted only when
real reviews exist. All user content is HTML-escaped; JSON-LD is escaped
against `</script>` breakout.

`public/.htaccess` routes crawlers/social scrapers (Googlebot, Bingbot,
facebookexternalhit, WhatsApp, …) to the backend for those paths and
everyone else to the SPA; `/sitemap.xml` and `/robots.txt` always proxy
to the backend. **Before go-live:** replace `api.yourdomain.com` in those
rules with the real API origin (same placeholder as the CSP
`connect-src`). The rules use mod_proxy (`[P]`); if the host disables it,
change `[P,L]` to `[R=302,L]` — crawlers still get the content, on the
API origin.

Bounds: sitemap lists at most ~1,000 profiles and 500 landing pages;
directory pages are 24 by default (max 48).
