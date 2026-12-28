# Changelog

Notable changes to `@commish/sdk`, `@commish/next`, and `commish`, which release
together with one version. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.13.0 - 2026-12-28

### Added

- Old partner links keep working after a business imports its partners from Lemon Squeezy.
  `captureReferral` and `CommishProvider` read the code in `?aff=1042` with a Live key and
  credit the partner who holds it.
- `commish manage partner_imports.create`, `get`, `choose`, `send`, `list`, `remind` and
  `discard` bring a business's affiliates over from Lemon Squeezy and invite them, in Live.
- `commish setup` sets up an iPhone app that sells through RevenueCat, in Test: give
  `app.address` instead of `destination` and `stripe`. It puts the app on record, makes
  its app key and the value for RevenueCat's webhook, and waits until RevenueCat reaches
  Commish. The app itself uses
  [CommishKit](https://github.com/oftring-ventures/commish-swift), without server code.
- `commish status` and `commish test rehearsal` know such an app: its own steps, the
  owner's test code, and what is missing when a test purchase doesn't pass.
- Six operations in `commish manage`: `applications.set_checkout`, `applications.set_app`,
  `app_keys.create`, `revenuecat.get`, `revenuecat.set_value` and `programs.mark_tested`,
  which records a test that passed, for a website too.

### Changed

- The SDK, Next adapter and `commish` launcher release together at 0.13.0.
  The launcher pins `@commish/sdk@0.13.0`; Next accepts `@commish/sdk@~0.13.0`.

### Fixed

- `commish-next init` and `commish-next links init` write routes that build with
  `cacheComponents: true`. Before you turn it on in an app set up with an earlier version,
  remove the `runtime` and `dynamic` exports from those two routes.

## 0.12.0 - 2026-12-25

### Added

- Results and money from the terminal, in Test and Live. The new `reports.read`
  scope opens `commish manage activity.get`, `partners.list`,
  `commissions.totals`, `balance.get`, `payouts.list`, `deposits.list` and
  `statement.list`. Request it with `--workspace-scope`; `--automation` can hold
  it for up to 30 days.
- `commish add referrals` adds a referral widget to a Next.js App Router project
  (15.1 or later), in Test: files you own, and one line where your app signs people
  up, starts a Checkout and hears from Stripe. `--plan` shows every change first.
- `@commish/sdk/referrals`, the server helpers those files call. A friend who pays with
  a card of the customer who shared is noticed, and no card detail leaves your app.
  Customers get months and dollars as credit on their Stripe balance. A friend gets free
  months as a trial and dollars as a coupon, or as credit where a coupon can't be used.
  Any other reward calls a function you write. Each payment of a friend is reported with
  its amount and currency, and so is what goes back later. With a Live key, everything
  stays quiet until someone presses Go Live in Commish.
- `commish keys --live` makes the Live key for referrals and saves it with your host's
  production secrets, with your own Vercel command-line tool or as a private file to copy.
  It waits until your site uses the key.
- `commish pass "Maya Chen"` makes a pass: a metal card with one person's name on it, that
  gives them your product for a while, or for good. It draws the card in the terminal and
  gives you a link to send. The first time, a person allows the computer in the browser,
  for 30 days. `--list`, `--revoke` and `--sign-out` do the rest.
- `commish add passes` lets a Next.js App Router project (15.1 or later) give people what
  their pass says, without a code: three files you own and one line in your layout.
  `--plan` shows every change first, and `--key-only` makes the key for any other app.
- `@commish/sdk/passes`, the call those files make: `passes.redeem(ticket, customerId)`
  answers with what the pass gives and until when, or null.

### Changed

- `commish api list` and `commish api schema` describe operations in the words production
  publishes now. A customer's Stripe charge can be a bank debit, whose ID starts with `py_`.
- The SDK, Next adapter and `commish` launcher release together at 0.12.0.
  The launcher pins `@commish/sdk@0.12.0`; Next accepts `@commish/sdk@~0.12.0`.

### Security

- Raise the Next.js minimum and tested version to 16.4.6, fixing
  GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-mfr8-8qww-v76h,
  GHSA-pc58-hwjq-p385, GHSA-rhh4-g77r-r9qj, GHSA-vc7v-qv4w-wrv8 and
  GHSA-vvgp-ww4w-46vf. Next.js applications must upgrade to 16.4.6 or later
  in the 16.x line before installing this release.

### Fixed

- `withCommishStripeMetadata` in `@commish/next` accepts a variable typed as Stripe's
  `Checkout.SessionCreateParams`, for one-time payments and subscriptions. TypeScript
  refused it before. Nothing changes at run time.

## 0.11.0 - 2026-12-03

### Added

- Purchases the browser cannot follow, such as an app store purchase or a
  checkout on another device. `commish.attributions.claim` ties a captured
  referral to your customer ID when the buyer verifies an account, and
  `commish.attributions.lookupClaim` reads the claimed referral that would earn
  on a sale now, or null. A referral claimed by, or converted for, another
  customer is a 409 `attribution_claimed`.
- `commish.refunds.reverse(refundId, { occurredAt, reason }, { idempotencyKey })`
  undoes a whole refund you reported through the API and answers the restored
  commission. Refunds that came from Stripe events cannot be reversed this way.
- `originConversionId` on a sale continues an earlier API sale of the same
  customer, with its creator, offer and accepted terms.
- `@commish/next/guides/account-purchases.md`, the walkthrough for these
  purchases. `commish init` and the agent guide point to it.
- `commish attributions claim`, `commish attributions lookup-claim <customerId>`
  and `commish refunds reverse <refundId>`, and the three operations in
  `commish api`.

### Changed

- `programId` on a sale is optional. A sale without `attributionToken`,
  `couponCode` or `emailHash` earns for the customer's claimed referral; when
  none is eligible Commish answers 422 `no_eligible_referral` and records
  nothing. `programId` stays required with `couponCode` or `emailHash`.
- `commish api schema createConversion` no longer lists `programId` as required.
- The SDK, Next adapter and `commish` launcher release together at 0.11.0.
  The launcher pins `@commish/sdk@0.11.0`; Next accepts `@commish/sdk@~0.11.0`.

### Known limits

- Commish trusts the sales your server reports and verifies no store receipt.
  Verify the store's signed transaction on your server before you report it.
- A buyer who never verifies an account in the browser that holds the referral
  is not attributed.

## 0.10.0 - 2026-11-21

### Added

- Root links: a creator's referral link at `https://your-site.com/<handle>`,
  beside the prefix link. It needs both the install below and the business's
  root-links switch in the Commish dashboard; Commish refuses root requests
  while the switch is off, and shows creators a root link only after it has
  checked the site.
- `@commish/next/links/page`: `createReferralLinkPage` for
  `app/commish-link/[creator]/page.tsx`, and `referralLinkFallbackRewrite()`
  from `@commish/next/links` for the last entry of `rewrites().fallback`. A
  path that is not a creator shows the app's own `not-found` page.
- `createReferralLinkRoute(source, { root: true })`, for a top-level dynamic or
  catch-all route that hands the paths it does not own over itself.
- `createCreatorAliasHandler(options, { rootLinks: true })`: on a Commish Pages
  site, the alias handler also serves root links for creators without a page.
  Without the option it serves page aliases only, as before.
- `@commish/sdk`: `createReferralLinkResolver` (the lookup logic without a
  response), `links.handoff({ handle, check, root })`, the `LINK_CHECK_HEADER`
  and `LINK_ROOT_HEADER` constants, `links.verifyRoute({ root: true })` and the
  receipt's optional `root: { enabled, verified }`.
- `commish-next links init --root` writes the root link page, and
  `next.config.mjs` with the fallback rewrite when the project has no Next
  config; otherwise it reports what to merge by hand and what blocks root links
  (a rewrite that takes every path, a top-level dynamic route, a `loading` file
  at the top of `app/`, middleware). `commish-next links verify --root` reports
  the root check.

### Changed

- The prefix route remembers unknown handles for 60 seconds and known creators
  for ten minutes, asks Commish once for a burst on one unknown path, and allows
  60 lookups of never-seen handles per 10 seconds per server instance (or your
  own `admit`). A spent budget is the 503 notice. Commish's checks have their
  own allowance of 20 per 10 seconds per instance.
- Handlers forward Commish's `x-commish-link-check` header and mark root
  requests with `x-commish-link-root: 1`. 0.9.x handlers forward neither, so
  they cannot pass the site check for root links; a custom handler must forward
  both (`links.handoff({ handle, check, root: true })`).
- `createReferralLinkRoute` keeps one handler per route module and
  configuration (up to 16 configurations per module), so its caches and
  budgets last across requests.
- The SDK, Next adapter and `commish` launcher release together at 0.10.0.
  The launcher pins `@commish/sdk@0.10.0`; Next accepts `@commish/sdk@~0.10.0`
  and needs it (`@commish/next/links/page` uses exports 0.9.0 does not have).

### Known limits

- The check allowance is per instance and cannot tell Commish's checks from
  forged ones. A visitor who keeps sending forged checks to one instance can
  make Commish's check of the site fail; after three failed rechecks at least
  ten minutes apart Commish withdraws the route and creators see commish.sh
  links again until the business checks the site again. Attribution and
  payments are unaffected.
- A root path seen while the switch was off stays a 404 for up to 60 seconds
  per instance after the switch is turned on.
- The root link page cannot set its status or headers: the pause and outage
  notice is a 200 with a noindex meta tag, and the redirect is Next's own 307
  without `referrer-policy: no-referrer` or `x-robots-tag`.
- `links init --root` reads `rewrites()` as text, so a commented-out rule that
  takes every path still counts; on a Pages site whose aliases are served at a
  prefix other than `/c`, run it with `--prefix <that prefix>`.

## 0.9.0 - 2026-11-20

### Added

- Referral links on the business's own domain. One route at
  `https://your-site.com/c/<handle>` asks Commish for the referral handoff and
  forwards the buyer to the verified destination with the same short-lived
  `commish_ref` the commish.sh link uses; creators are shown that link once
  Commish has verified the route. commish.sh links keep working.
- `@commish/sdk`: `createReferralLinkHandler` for any `Request`/`Response` server,
  with `commish.links.handoff` and `commish.links.verifyRoute` (application secret
  key only), the `LinkHandoff` and `LinkRouteCheck` types and their assertions.
  The handler answers a pause with a static 503 notice, an unknown handle with a
  404 (or your `notFound`), and a Commish outage with a 503 notice; it never
  forwards a buyer without the referral. `onError` reports failed visits.
- `@commish/next/links`: `createReferralLinkRoute` for an App Router route
  handler. A Commish Pages page at the same prefix forwards creators who have no
  page to the same link.
- `commish-next links init` (plan, then `--apply`) writes
  `app/c/[creator]/route.ts` and refuses, like `pages init`, when a route group,
  the Pages Router or a dynamic or catch-all route could answer the same address.
  `commish-next links verify` asks Commish to check the deployed route.
- The `commish init` playbook for a Next.js repository includes the links install
  under `commands.links`.

### Changed

- The SDK, Next adapter and `commish` launcher release together at 0.9.0.
  The launcher pins `@commish/sdk@0.9.0`; Next accepts `@commish/sdk@~0.9.0`.

## 0.8.1 - 2026-11-17

### Added

- The management catalog includes `destinations.set_primary`, which makes a
  verified destination the application's primary referral destination.

### Changed

- `commish setup` writes `credentials.env` with the names the Next.js adapter
  reads (`NEXT_PUBLIC_COMMISH_APPLICATION_ID`,
  `NEXT_PUBLIC_COMMISH_PUBLISHABLE_KEY` and `COMMISH_API_URL`) beside the
  existing ones. A file written by 0.8.0 or earlier is still accepted and is not
  rewritten. A CLI at 0.8.0 or earlier answers `setup_credential_conflict` for a
  file written by 0.8.1, so do not go back to an earlier CLI in the same
  checkout.
- `commish keys create` and `commish keys rotate` write the same names for an
  application key. Workspace keys are unchanged.
- The SDK, Next adapter and `commish` launcher release together at 0.8.1.
  The launcher pins `@commish/sdk@0.8.1`; Next accepts `@commish/sdk@~0.8.1`.

## 0.8.0 - 2026-11-15

### Added

- `commish status` reports locally recorded setup progress, whether management
  access is still usable, and the remaining onboarding steps from diagnostics.
  `--app-url` selects the Commish application origin for its read-only checks.
- `commish agent setup` installs repository agent guidance, including the Pages
  rules where Pages is installed; `--remove` removes the managed guidance again.
  The CLAUDE.md report counts actual AGENTS.md imports rather than examples in
  comments or fenced code blocks.
- The management catalog includes `products.list` for listing the workspace's
  connected Stripe products and prices. `stripe_connection_required` is a
  recognized safe API error code.
- `ProgramTerm.returnWindowDays` is available in the SDK's public types.

### Fixed

- `commish api --body-file` explains refused files with a fixed `reason` and
  `guidance`, without echoing their paths or contents.
- Commands with missing required inputs return `missing_input` and name the
  fields in `missing`, including when `--non-interactive` is supplied.

### Changed

- Scripts consuming CLI error codes must handle `missing_input` instead of
  `invalid_arguments` for `doctor` without `--program`, `auth login` without
  workspace, target or scopes, `keys create|rotate` and
  `test fixture|rehearsal|webhook` with missing flags, and resource aliases
  without their required ID. `manage webhooks.secret` without `--output-file`
  now returns `missing_input` instead of `unsafe_file_path`.
- Setup reports its later stages on the progress stream. The init playbook and
  agent guide recommend `commish status` when resuming an installation.
- The SDK, Next adapter and `commish` launcher release together at 0.8.0.
  The launcher pins `@commish/sdk@0.8.0`; Next accepts `@commish/sdk@~0.8.0`.

## 0.7.1 - 2026-11-14

### Fixed

- `commish setup` accepts `terms.returnWindowDays` (an integer from 0 to 180),
  which the published setup schema already listed, and reports an invalid value
  under that field name instead of `terms`. An omitted value is not sent, and the
  final receipt reports the window the server stored next to `termVersion`.
  Progress saved by 0.7.0 still resumes.
- `commish verify --help` and `commish init --help --json` print help instead of
  failing with `invalid_arguments`.
- `commish manage --body-file` explains a refused file with a fixed `reason`
  (`path_not_repository_relative`, `file_missing`, `file_unreadable`,
  `invalid_json` or `json_object_required`) and `guidance`, without echoing the
  path or contents. Body files must still be inside the repository.
- `commish agent --json` returns a `configurationGuideUrl` pinned to the release
  tag, like its other links, instead of `main`.

### Changed

- A `commish setup` receipt that is still waiting for Stripe repeats the
  connection link as `browserActions: [{ action: "connect_stripe", url }]`, and
  the text output prints it. The field is absent once Stripe is connected.
- The Next guide explains how to wait for referral capture before Checkout and
  that `client_reference_id` must be the merchant's own stable customer ID. The
  SDK guide explains how to read the `commish doctor` report.
- The SDK, Next adapter and `commish` launcher release together at 0.7.1.
  The launcher pins `@commish/sdk@0.7.1`; Next accepts `@commish/sdk@~0.7.1`.

## 0.7.0 - 2026-11-13

### Added

- TEST setup requests onboarding access in the same browser approval, so setup,
  verification and program activation can share a management grant lasting up to
  one day. `--no-onboarding` declines it; LIVE setup never requests it. Older
  servers continue to provision setup and report `onboarding: null`.
- `commish test rehearsal` creates the approving owner's or admin's own Test
  partnership and returns its referral link. Repeated calls reuse the partnership.
  Owners without a creator role or handle can rehearse with a private test profile;
  the command reports any remaining handle, role or program activation steps.

### Changed

- The setup playbook uses onboarding access and the rehearsal command to guide
  an attributed TEST purchase. Opening the referral link and buying in Test
  remains necessary to prove the integration.
- The SDK, Next adapter and `commish` launcher release together at 0.7.0.
  The launcher pins `@commish/sdk@0.7.0`; Next accepts `@commish/sdk@~0.7.0`.

## 0.6.0 - 2026-11-12

### Added

- `commish auth login --onboarding` requests a browser-approved Test management
  grant for installation and testing, lasting up to one day without requiring
  the browser session to stay signed in. Live mode, invitation writes, longer
  lifetimes and widened server receipts are refused. Credential and webhook
  changes still require an authenticator check less than one hour old.

### Security

- Raise the Next.js minimum and tested version to 16.4.1, fixing
  GHSA-673q-mjm6-r5xr, GHSA-2464-fhr4-w9xw and GHSA-p3m5-59mp-jv5r.
  Next.js applications must upgrade to 16.4.1 or later in the 16.x line
  before installing this release.

### Changed

- Setup documentation names the Business server credential shown in the
  dashboard and explains the onboarding grant's authorization limits.
- The SDK, Next adapter and `commish` launcher release together at 0.6.0.
  The launcher pins `@commish/sdk@0.6.0`; Next accepts `@commish/sdk@~0.6.0`.

## 0.5.0 - 2026-10-20

### Added

- The server SDK's `checkoutPromotions` client prepares, confirms and reconciles
  buyer-promotion Checkout attempts, validates responses against their requests,
  and exposes structured API error details through `CommishError.details`.
- Next.js checkout helpers apply prepared discounts and trials, preserve the
  trial cancellation policy, and report the prepared attempt ID through
  `CommishCheckoutError` when checkout creation or confirmation fails.
- Optional Creator Pages v2 displays eligible buyer offers while retaining
  legacy coupon display when no buyer offer applies. Promotion availability
  remains controlled by the service and program configuration.
- `commish init`, also the default bare `commish` command, prints a repository
  setup playbook with install, plan, setup, wiring and verification steps. It
  reads repository metadata without making network requests or writing files.

### Fixed

- Checkout creation removes stale merchant-supplied referral attribution from
  both Session and subscription metadata when the visitor has no valid referral,
  preventing later renewals from inheriting an unrelated creator.

### Changed

- The unscoped `commish` launcher is now qualified and published alongside the
  SDK and Next package, and pins `@commish/sdk@0.5.0` exactly. `@commish/next`
  accepts the matching SDK minor version (`~0.5.0`).

## 0.4.0 - 2026-10-13

The removals and the wider `mode` type below are breaking, hence the minor
version.

### Fixed

- Public types report `mode: "test" | "live"` for customers, conversions,
  refunds, commissions, payouts, webhook deliveries and memberships, matching
  the API, which returns every resource in the authenticated key's mode.
- The root alias handler remembers verified creator aliases, keeps a recently
  verified alias redirecting while Commish is unreachable, and no longer lets
  crawler noise or a popular link exhaust its lookup budget into 404s.
- `commish setup` and `commish auth login` keep waiting through proxy error
  pages, rate limits and transport blips during browser approval; Ctrl-C cancels
  the request in flight and still revokes the pending setup session; failure and interrupt receipts name the authorization
  file; a directory without a git executable is accepted.

### Changed

- Both packages accept Node 22 or later (`engines.node: ">=22"`). Releases are
  still built on the version in `.node-version`.
- `@commish/next` accepts the SDK patch line (`@commish/sdk@~0.3.0`) instead of
  one exact version.
- `@commish/sdk` resolves on edge runtimes (Next.js Edge routes and middleware,
  Cloudflare Workers) through `edge-light` and `workerd` export conditions.
  `@commish/sdk/webhooks` and the `@commish/next` server helpers stay Node-only.
- Export maps list `types` first, declare `sideEffects: false` and expose
  `./package.json`. `CommishError` sets `name` to `"CommishError"`.
- Pages error receipts carry only stable snake_case codes; the Pages API base
  is validated like every other command.

### Added

- `commish --version`, `commish-next --version`, `-h`, and `COMMISH_DEBUG=1`
  to print the underlying error alongside a sanitized receipt.

### Removed

- `commish-next setup` and `commish-next verify`. Use `commish setup` and
  `commish verify --json`; the old commands exit with `command_moved`.
- Native Windows. Both CLIs exit with `unsupported_platform` for every command
  except `--version` and `--help`; use WSL.

## Earlier releases

Releases before 0.4.0 are described by their Git tags: `v0.3.0`
(2026-10-12), `v0.2.3` (2026-10-06), `v0.2.2` and `v0.2.1` (2026-10-05),
and `v0.2.0` (2026-10-04). `0.1.0-beta.10` (2026-09-28) was published to npm
without a Git tag.
