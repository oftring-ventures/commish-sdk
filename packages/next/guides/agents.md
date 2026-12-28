# Agent integration guide — Pages

Pages requires matching SDK/Next 0.3.0 or later. Check npm availability and the
installed versions, then read `pages.md` before changing a merchant app. Use the
merchant's own workspace. Setup approval, partner publication permission and
visitor consent are separate choices. No maintainer release process is required.

1. Inspect package manager, lockfile, Next version, app/src/app, config, auth/proxy, CMS catch-alls, current Commish integration and working-tree changes.
2. Run `commish-next pages init --dry-run --json`. Ask for missing product choices together: origin, prefix, program, consent behavior, approved content and whether short URLs are wanted. Use `--apply` only within authorized implementation scope; preserve custom files.
3. Keep credentials server-side. Never echo credentials, invent live keys, write secrets into source or expose them to a browser. Preserve TEST/LIVE and application binding.
4. Prefer `/c/[creator]`. Root aliases are optional fallback redirects after merchant routing. Never install blanket middleware, override auth/CMS, infer path ownership from a 404, or promote an unverified short URL.
5. Connect actual consent controls; default denied. Await bounded capture on the shopping path and propagate the separate measurement ID through trusted checkout. Wire `withdrawCreatorPageMeasurement` into the consent-update server handler and retry unsuccessful revocation. Browser purchases are not conversion evidence.
6. Run read-only doctor, package/build checks and a real TEST conversion/refund journey. Report installed, API-resolved, alias-verified and end-to-end-verified separately. Verify future partners work with no new merchant deploy.
7. Upgrade matching package versions deliberately. Removal preserves ordinary referral integration, merchant files and historical financial records. Follow the Pages guide.

## Referral links on the merchant's domain

Independent of Pages: `commish-next links init --dry-run --json`, then `--apply`,
installs one route so partners are shown `brand.com/c/<name>` instead of a
commish.sh link, and `commish-next links verify --json` asks Commish to check it
after deployment. Use the same application and TEST or LIVE key for the
deployment and the check. The installer follows the same route-ownership rules
as Pages and never overwrites a file. Where Pages is installed at that prefix
it already forwards visitors when a partner has no page. Do not add the link route
beside it. See the package README, "Referral links on your own domain".

With `cacheComponents: true`, omit the `runtime` and `dynamic` exports from the
capture and referral link route handlers. Check existing routes too. Rerunning
the installer preserves older templates.

Root links (`brand.com/<name>`, no prefix) are a second, separate opt-in. Only
when the merchant asks for them: `commish-next links init --root --dry-run --json`,
read `rootRewrite`, `routingReviewRequired`, `loadingBoundaryReviewRequired`
and `next`, then `--apply`. The
command writes a page at `app/commish-link/[creator]/page.tsx` and, only when
the project has no Next config, a fallback rewrite; it never edits an existing
config, alias handler or catch-all route, and says what to merge by hand. Do
not place the rewrite anywhere but last in `fallback`, and stop if the report is
`catch_all_rewrite_blocks_root_links`. A root `loading` file must move into a
route group before root links are turned on. After deploying, the order is
`links verify`, then the merchant turns on short links in the Commish dashboard
(an agent cannot), then `links verify --root`. A custom handler must forward
the `x-commish-link-check` header and send `x-commish-link-root: 1`.

## Purchases outside the browser

Independent of Pages. Only when the merchant sells through an app store or the
buyer may pay on another device, follow `account-purchases.md`: in the sign-up
and sign-in server handlers, claim the captured referral for the merchant's
customer ID with `commish.attributions.claim`; report each store transaction
from the server, after verifying the store's signed transaction, with
`commish.conversions.create` and only the customer ID; reverse a store-reversed
refund with `commish.refunds.reverse`. Never report a Stripe purchase this way:
Commish records those from Stripe events.

## Copyable AGENTS.md section

Review with the repository owner before copying; the installer never edits agent instructions.

```md
## Commish Pages

- Read the installed @commish/next/guides/pages.md and guides/agents.md. Confirm matching installed SDK/Next versions >=0.3.0; earlier versions do not include Pages.
- Inspect first; run commish-next pages init --dry-run --json before --apply. Preserve the package manager, lockfile, current routing, authentication and user edits.
- Keep Commish secret keys server-only and out of logs/commits. Use application-scoped TEST credentials until LIVE release is explicitly authorized.
- Default to /c/[creator]. Root aliases may run only after merchant routing via fallback or an explicit CMS handoff; verify before promoting them.
- Wire real consent; keep page measurement distinct from commission attribution. Never report browser purchases as trusted conversions.
- Before reporting a verified installation, test typed visits, capture, checkout, trusted conversion/refund, duplicates, consent withdrawal, routing conflicts and new partners without redeployment.
- Upgrade paired packages intentionally. On removal, disable Pages/aliases/tests and remove only owned integration code; preserve historical records and other referrals.
```
