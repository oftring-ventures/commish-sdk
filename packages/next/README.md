# @commish/next

Next.js App Router integration for Commish referral capture, Checkout metadata
and optional partner Pages. Supports permanent TEST and LIVE environments and is
MIT licensed. Use Node 22 or later with the same SDK minor version (`~0.13.0`) and a
supported Next version. The CLI runs on macOS, Linux and WSL; native Windows is not
supported.

```sh
pnpm add --save-exact @commish/sdk@0.13.0 @commish/next@0.13.0
```

This guide describes 0.13.0; check [npm](https://www.npmjs.com/package/@commish/next)
for published availability. Pages first appears in 0.3.0. See the
[Pages integration guide](guides/pages.md) and [agent guide](guides/agents.md).
For app store purchases and checkouts on another device, see
[Purchases outside the browser](guides/account-purchases.md).

The `next` peer range is `>=16.4.6 <17`, which excludes Next.js versions
affected by the remote-code-execution and Server Actions denial-of-service
advisories fixed in 16.4.1 and the cache, cookie and image optimization
disclosure advisories fixed in 16.4.5.
Existing merchants should upgrade Next to 16.4.6 or newer before upgrading
this package so their production application uses the patched framework.

## Capture route

Set `COMMISH_API_URL` to the selected mode's API base, including `/api/v1`, and
`COMMISH_SECRET_KEY` to its application-scoped secret. Keep both on the server.
Only the publishable key and application ID belong in the public variables below.
Create `app/api/commish/attribution/route.ts` (or under `src/app`):

```ts
import { createAttributionHandler } from "@commish/next";

export const POST = createAttributionHandler({
  apiUrl: process.env.COMMISH_API_URL,
  secretKey: process.env.COMMISH_SECRET_KEY,
});
```

This route and the [referral link route](#referral-links-on-your-own-domain)
use the default Node.js runtime and run on demand. If you enable
`cacheComponents: true` in Next.js, remove the `runtime` and `dynamic` exports
from older copies of these two route files. The installer leaves existing files
in place.

The route exchanges the referral with Commish and stores successful attribution
in an HttpOnly cookie. Configure the API base explicitly for the selected deployment;
the helper otherwise uses its default Commish API origin.

## Application layout

Wrap the existing content in `app/layout.tsx` (or `src/app/layout.tsx`):

```tsx
import { CommishProvider } from "@commish/next/react";
import type { ReactNode } from "react";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <CommishProvider
          publishableKey={process.env.NEXT_PUBLIC_COMMISH_PUBLISHABLE_KEY!}
          applicationId={process.env.NEXT_PUBLIC_COMMISH_APPLICATION_ID!}
        >
          {children}
        </CommishProvider>
      </body>
    </html>
  );
}
```

The provider captures on client navigation through the same-origin route above.
Set `capturePath` on the provider if that route uses another same-origin path.
Successful capture removes `commish_ref` while preserving navigation state;
failure keeps the referral for retry. Wait for capture before starting Checkout:
in the client component that starts it, await `captureReferral` from
`@commish/next/browser` with the same keys as the provider. It joins a capture
the provider already started instead of sending a second one.

```tsx
"use client";
import { captureReferral } from "@commish/next/browser";

export function BuyButton() {
  return (
    <button
      onClick={async () => {
        await captureReferral({
          publishableKey: process.env.NEXT_PUBLIC_COMMISH_PUBLISHABLE_KEY!,
          applicationId: process.env.NEXT_PUBLIC_COMMISH_APPLICATION_ID!,
        });
        window.location.assign("/api/checkout");
      }}
    >
      Buy
    </button>
  );
}
```

### Links from the tool you used before

A business that imports its partners from Lemon Squeezy keeps their old links working.
When a partner who joined still shares `https://brand.example/?aff=1042`, the provider
sends the code through the same route, and the visit is credited to them. There is nothing
to set up.

- It works with your Live key, on your verified website, once the partner has joined and
  can be paid. In Test nothing is sent.
- `aff` stays in the address, because the other tool may still read it. A reload, Back and
  a link within your website are no new visit, and neither is the same link again within
  the hour. To know that, the browser keeps the time of the newest visit, when it runs out
  and its old code in `localStorage` (`commish_old_code`, with a Live key only).
- A code no partner earns from changes nothing: the route answers `captured: false`.
- `captureReferral` waits at most 2.5 seconds for an old link's code, so a slow answer
  doesn't hold up a buyer.
- A route of your own that calls `POST /v1/attributions/capture` gets
  `{ code, origin, applicationId }` in place of `{ token, applicationId }`. Pass it on as
  it came. A `404` with the code `not_found` means that no partner earns from it: answer
  `{ "data": { "captured": false } }`. Any other `2xx` answer means that the visit was
  kept. Add `data.expiresAt` as Commish gave it, so the browser forgets the visit with it.

## Agent-driven installation and Checkout

In your existing authenticated server Checkout route, await
`withCommishStripeMetadata(params)` from `@commish/next` before passing the result
to your existing Stripe Checkout integration. The helper preserves other
parameters and applies the request's attribution to payment or subscription
metadata. `getCommishAttribution()` reads that cookie directly; both helpers
require a Next request context. The root export is blocked in browser builds.

Set `client_reference_id` on the Checkout parameters to your own stable customer
ID before calling the helper. A shop without accounts gives each buyer one ID it
can find again, for example stored with their email, and reuses it on their
later orders; never send the email address itself. Without it Commish still
records the purchase, from the Checkout email, but `commish doctor` keeps
`stable_customer_identity` unmet and the TEST integration cannot be activated.
The provider belongs at `@commish/next/react`; `@commish/next/browser` also exports
`captureReferral` for direct browser integration.

After installing the matching packages, run from the consumer project root:

```sh
pnpm exec commish-next --json          # inspect the plan; no writes
pnpm exec commish-next --write --json  # install the integration files
```

The CLI creates the capture route above and `app/commish-provider.tsx` (under
`src/app` when there is no root `app`). JavaScript apps receive `.js`/`.jsx`
files; the installer does not enable TypeScript. Repeated runs preserve identical files;
custom files, conflicting extensions and symbolic links stop installation before
writing. It never reads or writes credentials. Supply matching application keys
for the selected mode through your environment configuration.

The coding agent must finish these existing application edits:

1. Import `CommishRootProvider` from `./commish-provider` in the root layout and
   wrap its existing children. Preserve other providers, metadata and layout content.
2. Add the awaited metadata helper to the authenticated Checkout handler as above.
3. Build, then exercise a TEST referral through capture and Checkout. Successful
   capture must set the HttpOnly cookie; Checkout must carry its attribution.

JSON output lists file outcomes, required environment variable names and next
steps. `files_installed` means those files exist; `integrationVerified: false`
explicitly leaves wiring, configuration and end-to-end verification outstanding.
If a custom route/provider already exists, integrate using the examples above;
the installer will not overwrite it or guess at customer code.

Package installation does not connect a Stripe account, configure a program,
activate a partner, or prove a conversion. Complete the hosted TEST setup and
verify a referral, simulated purchase, conversion and webhook delivery. A package
install or successful configuration check does not prove those steps worked.
Your own workspace administrator authorizes setup; each participant accepts their
own terms and Page publication choice. See the SDK
[authorization boundaries](https://github.com/oftring-ventures/commish-sdk/blob/v0.13.0/packages/sdk/README.md#authorization-boundaries).

## Provision TEST or LIVE credentials from the CLI

For a new integration, use the framework-independent
[`commish setup` workflow](../sdk/README.md#set-up-from-your-repository) from
`@commish/sdk`. It supports workspace creation/selection, program and terms
configuration, destination verification, webhooks and resumable progress. Then
run the Next installer above and complete layout and Checkout wiring. Setup's
`credentials.env` already carries `NEXT_PUBLIC_COMMISH_PUBLISHABLE_KEY`,
`NEXT_PUBLIC_COMMISH_APPLICATION_ID` and `COMMISH_API_URL` beside the
unprefixed names, so supply the file to the environment as it is. The file
`commish keys create` or `commish keys rotate` writes for an application key
carries them too. A file from
`@commish/sdk` 0.8.0 or earlier lacks those three lines: copy its
`COMMISH_PUBLISHABLE_KEY` and `COMMISH_APPLICATION_ID` to the `NEXT_PUBLIC_*`
names. Keep `COMMISH_SECRET_KEY` server-only.

Credential setup and configuration verification live in that CLI: run
`pnpm exec commish setup` to provision and `pnpm exec commish verify --json` with
`COMMISH_PROGRAM_ID` to check a configured key. `commish-next` keeps the installer
above and the Pages commands; its former `setup` and `verify` subcommands exit with
`command_moved` and name the replacement. `commish-next --version` prints the
installed version.

## Referral links on your own domain

By default a partner shares `https://commish.sh/p/live/<program>/<handle>`. Install
one route and partners are shown `https://your-site.com/c/<handle>` instead. The
route asks Commish where to send the buyer and forwards them to your verified
destination with the same short-lived `commish_ref` the commish.sh link uses, so
the capture route and provider above keep working unchanged.

```sh
pnpm exec commish-next links init --json           # plan only
pnpm exec commish-next links init --apply --json   # writes app/c/[creator]/route.ts
# deploy, then ask Commish to check the route on your verified website
pnpm exec commish-next links verify --json
```

```ts
// app/c/[creator]/route.ts
import { createReferralLinkRoute } from "@commish/next/links";

export const GET = createReferralLinkRoute(() => ({
  secretKey: process.env.COMMISH_SECRET_KEY!,
  apiUrl: process.env.COMMISH_API_URL,
}));
```

- One route serves every partner, including those who join after deployment.
- Use `--prefix /creators` for a different one-segment prefix. The installer never
  overwrites an existing file. A Commish Pages page at the same prefix already
  forwards visitors when a partner has no page, so the installer skips the link route.
- Partners are shown the link on your website only after `links verify` passes.
  Commish rechecks the route daily and falls back to commish.sh links if it stops
  answering. commish.sh links keep working throughout.
- A temporary funding or promotion pause shows a static notice on your domain
  instead of the store, exactly as the commish.sh link does. An unknown handle is
  a 404; pass `notFound` to render your own.
- When one website carries several programs, the link credits the partner's
  earliest partnership there. Later partnerships keep their commish.sh links.
- The key deployed with the route and the key `links verify` runs with must
  belong to the same application and the same TEST or LIVE mode. One address
  serves one mode: verifying it with the LIVE key takes it over from TEST.
- `links init` refuses, like `pages init`, when a route group, the Pages Router
  or a dynamic or catch-all route could answer the same address. A run that
  writes nothing reports `no_changes`.
- Pass `onError` to hear about visits that failed for a reason other than an
  unknown handle (a rejected key, a timeout); the visitor still gets the notice.

**With Commish Pages on the same prefix.** A published partner Page owns its
address. If one of your programs has Pages enabled and a partner's permitted
page uses `/c/maya`, that address shows the Page and credits that program's
partnership, and a bare link under the same name credits it too. Otherwise the
link credits the partner's earliest eligible partnership on your website. The
partner's dashboard only ever shows an address to the partnership it credits.
Installing Pages at a prefix where you already installed the link route:
delete `app/c/[creator]/route.ts` first, then run `pages init`; the Pages page
forwards visitors when a partner has no page.

**Other frameworks.** The same handler works with any `Request`/`Response`
server:

```ts
import { Commish, createReferralLinkHandler } from "@commish/sdk";

const commish = new Commish({ secretKey: process.env.COMMISH_SECRET_KEY! });
const link = createReferralLinkHandler({ handoff: commish.links.handoff });

// GET /c/:creator in your router
export const creatorLink = (request: Request, creator: string) => link(request, creator);
```

### Root links (`your-site.com/<name>`)

Root links drop the prefix. They share your site's own namespace, so they are
opt-in twice: you turn on short links for the product in the Commish dashboard,
and you add one fallback rewrite so that only paths none of your own routes
match reach Commish. Commish refuses a root request while the dashboard switch
is off, whatever is installed.

```sh
pnpm exec commish-next links init --root --apply --json
# deploy, then in this order:
pnpm exec commish-next links verify --json          # the prefix route comes first
# turn on short links for the product in the Commish dashboard
pnpm exec commish-next links verify --root --json
```

```js
// next.config.mjs: fallback only, and last, after every page, asset and route of yours
import { referralLinkFallbackRewrite } from "@commish/next/links";

export default {
  async rewrites() {
    return { beforeFiles: [], afterFiles: [], fallback: [referralLinkFallbackRewrite()] };
  },
};
```

```tsx
// app/commish-link/[creator]/page.tsx: the page the rewrite targets
import { createReferralLinkPage } from "@commish/next/links/page";

export const dynamic = "force-dynamic";
export default createReferralLinkPage(() => ({
  secretKey: process.env.COMMISH_SECRET_KEY!,
  apiUrl: process.env.COMMISH_API_URL,
}));
```

- `--root` writes that page and a `next.config.mjs` only when the project has
  no Next config. Run again, it reports both as unchanged.
- An existing config is merged by hand: add `referralLinkFallbackRewrite()` as
  the **last** `fallback` entry, after every rule of your own. If `rewrites()`
  returns an array today, return
  `{ afterFiles: [...thatArray], fallback: [referralLinkFallbackRewrite()] }`.
  If a rewrite already matches every path (such as `/:path*` or `/:path+` to a
  legacy site), root links cannot be added beside it: after that rule they are
  never reached, before it they would take one-segment paths from the site it
  serves. Keep prefix links, or narrow that rule first. Only `rewrites()`
  counts: a `headers()` or `redirects()` rule for every path is fine.
- Middleware or a proxy runs before every rewrite. The command lists such files
  as `routingReviewRequired`; confirm they let unknown one-segment paths through.
- A `loading` file at the top of `app/` (or `src/app/`) wraps the root link
  page. Every unknown one-segment path would answer 200 and partner links would
  arrive as a client-side refresh instead of a redirect. The command lists it
  as `loadingBoundaryReviewRequired`; move it into a route group such as
  `app/(site)/loading.tsx`.
- A top-level dynamic or catch-all route answers every path before a fallback
  rewrite is reached, so only it can hand a path over, for the paths it does
  not own. Both read the partner's handle from the `creator` parameter.
  Pass the segment your route received under that name. For a catch-all,
  do this only when the path has exactly one segment.
  From a page (`app/[slug]/page.tsx`), create
  `const RootLink = createReferralLinkPage(source)` from
  `@commish/next/links/page` at module scope and
  `return RootLink({ params: Promise.resolve({ creator: slug }) })`.
  From a route handler: create
  `const rootLink = createReferralLinkRoute(source, { root: true })` from
  `@commish/next/links` at module scope and
  `return rootLink(request, { params: Promise.resolve({ creator: slug }) })`,
  with `notFound` for your own 404.
- `links init --root` reads `rewrites()` as text: a commented-out rule that
  matches every path is still read as one. Remove such comments first.
- On a Commish Pages site whose aliases are served at a prefix other than
  `/c`, run `links init --root --prefix <that prefix>` so the command uses the
  Pages alias handler instead of installing a second root page.
- Your own pages always win. Commish checks each partner's name against your
  site and keeps that partner on the prefix link when a page of yours answers
  the path; the dashboard lists those names.
- The target is a page, not a route handler, so a path that is not a partner link
  (a typo, a removed page, an old campaign link) shows your own `not-found`
  page, as it did before the rewrite. So does a Commish outage for a path that
  never resolved. If a partner link resolved in the last ten minutes, the buyer
  sees a short notice instead. A buyer is never forwarded without the referral.
  Unknown paths are remembered briefly and lookups are rationed per server instance.
- What a page does differently from the route handler: the redirect is Next's
  own 307, without `referrer-policy: no-referrer` or `x-robots-tag` (add them
  for these paths in `headers()` if you need them); every method is answered
  like GET; the source's `notFound` is not used, your `not-found` page is; and
  the pause and outage notice is a 200 with a noindex meta tag.
- Commish sends its checks with an `x-commish-link-check` header. The page and
  the handlers forward it unchanged, together with `x-commish-link-root: 1`;
  a custom handler must forward both (`links.handoff({ handle, check, root: true })`).
  The site-level check passes only when the header arrives, so 0.9.x handlers
  cannot serve root links.
- With Commish Pages installed, the Pages alias handler serves root links for
  partners without a page too. Opt in with
  `createCreatorAliasHandler(options, { rootLinks: true })`. The command tells
  you which file to edit; it never edits an existing file. Without the option
  the handler serves page aliases only, as before.

<a name="creator-pages"></a>

## Partner Pages

Pages is optional and requires SDK/Next 0.3.0 or later. Installing it does not
enable Page publication or LIVE activity. Configure brand content, obtain each
partner's publication permission and honor visitor consent separately.

For manual integration, create a server-only configuration function returning `{secretKey, programId, origin, prefix:'/c'}`. Keep credentials out of client props and use the exact verified merchant origin.

- In `app/c/[creator]/page.tsx`, export `dynamic='force-dynamic'` and `createCreatorPage(options)` as the default page from `@commish/next/pages`.
- In a same-origin POST route at `/api/commish/pages`, use `createCreatorPageHandlers({options,publishableKey,consent})` from `@commish/next/pages/handlers`. Read real merchant consent server-side; attribution and measurement default denied.
- Pass authenticated Checkout parameters through `withCommishPageMeasurement(params,measurementAllowed)`, alongside the existing attribution helper. Call `withdrawCreatorPageMeasurement(options)` from the consent-update server handler on withdrawal, retrying a false receipt.
- Optional aliases use `creatorPageFallbackRewrite()` from `@commish/next/pages/routing` only in fallback rewrites after merchant routing. CMS-owned paths require explicit delegation. Never add a blanket interceptor.
- The alias handler answers every one-segment path that is not a partner alias, and every Commish failure, with a 404 (never a 5xx). Pass `createCreatorAliasHandler(options, { notFound })` to return your own not-found response for those paths. Verified aliases and misses are remembered briefly, an alias verified within the last ten minutes keeps redirecting while Commish is unreachable, and uncached lookups are bounded per instance.

Content and new eligible partners resolve at request time without a merchant rebuild. Test typed visits, consent withdrawal, root conflicts, capture failures and trusted TEST conversion/refund before enabling production. Installing the module is not end-to-end verification.

## Stripe buyer promotions (opt-in)

`createCommishCheckout({ commish, programId, attemptId, params, createSession })`
prepares a native Stripe offer, calls your existing Stripe client, and confirms
the session. Persist a cart attempt ID across retries. Derive both
`client_reference_id` and `customer` from authenticated merchant records.
The callback must pass the supplied `idempotencyKey` to Stripe. Preserve the
returned expiry, discount and trial parameters. Do not preconfigure a competing
discount or trial. Existing `withCommishStripeMetadata` behavior is unchanged.

If Stripe Checkout creation or confirmation fails after preparation, the
helper throws `CommishCheckoutError` with the prepared `attemptId`; store it
with the cart. After 24 hours plus five minutes, use
`commish.checkoutPromotions.reconcile({ attemptId })` to release an unused trial
reservation only after Stripe confirms abandonment. Retrying `prepare` with the
same cart attempt returns that ID too, or a `checkout_attempt_expired` error
whose `details.attemptId` names it.
Native Stripe codes apply discounts and partner attribution without a cookie.
Trials require referral preparation. Enable these helpers only when the Commish
service has buyer promotions enabled.
