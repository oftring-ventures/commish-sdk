import {
  assertCreatorPageWithPromotion,
  type CreatorPageWithPromotion,
} from "./page-promotions.js";

export type { BuyerPromotionSummary, CreatorPageWithPromotion } from "./page-promotions.js";
export { assertCreatorPageWithPromotion } from "./page-promotions.js";

import {
  assertPreparedCheckoutPromotion,
  type CheckoutPromotionInput,
  type PreparedCheckoutPromotion,
  promotionAttemptId,
} from "./promotions.js";

export type { CheckoutPromotionInput, PreparedCheckoutPromotion } from "./promotions.js";

import {
  customerPageQuery,
  iteratePages,
  pageQuery,
  publicId,
  webhookDeliveryPageQuery,
} from "./reads.js";
import type {
  AttributionClaim,
  AttributionClaimInput,
  ClaimedAttribution,
  ClaimedAttributionQuery,
  ConversionInput,
  ConversionReceipt,
  CursorPage,
  CustomerIdentification,
  CustomerIdentifyInput,
  CustomerListOptions,
  InvitationInput,
  PageOptions,
  PublicCommission,
  PublicConversion,
  PublicCustomer,
  PublicMembership,
  PublicPayout,
  PublicProgram,
  PublicRefund,
  PublicWebhookDelivery,
  RefundInput,
  RefundReversalInput,
  RefundReversalReceipt,
  WebhookDeliveryListOptions,
} from "./types.js";

export type * from "./links.js";
export {
  assertLinkHandoff,
  assertLinkRouteCheck,
  createReferralLinkHandler,
  createReferralLinkResolver,
  LINK_CHECK_HEADER,
  LINK_ROOT_HEADER,
  referralLinkNotice,
} from "./links.js";
export type * from "./pages.js";
export { assertCreatorPage } from "./pages.js";
export type * from "./types.js";

import {
  assertLinkHandoff,
  assertLinkRouteCheck,
  LINK_CHECK_HEADER,
  LINK_ROOT_HEADER,
  type LinkHandoff,
  type LinkRouteCheck,
  linkCheck,
  linkHandle,
  linkPrefix,
} from "./links.js";
import { assertCreatorPage, type CreatorPage, pageHandle } from "./pages.js";

export type CommishOptions = {
  secretKey: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
};

export type ConversionCreateInput = Omit<ConversionInput, "metadata"> & {
  metadata?: ConversionInput["metadata"];
};

export class CommishError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly requestId?: string,
    /** Structured error details, such as an expired attempt's ID. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CommishError";
  }
}

export class Commish {
  private readonly baseUrl: string;
  private readonly fetcher: typeof globalThis.fetch;

  constructor(private readonly options: CommishOptions) {
    if (
      typeof options.secretKey !== "string" ||
      !/^cm_(?:test|live)_sk_[A-Za-z0-9_-]{12,}$/.test(options.secretKey)
    )
      throw new Error("Invalid Commish secret key");
    this.baseUrl = (options.baseUrl ?? "https://app.commish.sh/api/v1").replace(/\/$/, "");
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  private async request<T extends object>(
    path: string,
    init: RequestInit,
    idempotencyKey?: string,
  ): Promise<T> {
    const normalizedIdempotencyKey =
      typeof idempotencyKey === "string" ? idempotencyKey.trim() : undefined;
    if (
      idempotencyKey !== undefined &&
      (!normalizedIdempotencyKey || normalizedIdempotencyKey.length > 255)
    )
      throw new TypeError("Idempotency key must be between 1 and 255 characters");
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.options.secretKey}`,
        "content-type": "application/json",
        ...(normalizedIdempotencyKey ? { "idempotency-key": normalizedIdempotencyKey } : {}),
        ...init.headers,
      },
    });
    const responseText = await response.text();
    let body: unknown;
    try {
      body = responseText ? JSON.parse(responseText) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const error =
        body && typeof body === "object" && "error" in body
          ? (body.error as {
              message?: string;
              code?: string;
              request_id?: string;
              details?: unknown;
            })
          : undefined;
      const details = error?.details;
      throw new CommishError(
        error?.message ?? "Commish request failed",
        response.status,
        error?.code ?? "request_failed",
        error?.request_id ?? response.headers.get("x-request-id") ?? undefined,
        details && typeof details === "object" && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : undefined,
      );
    }
    if (!body || typeof body !== "object")
      throw new CommishError(
        "Commish returned an invalid response",
        response.status,
        "invalid_response",
      );
    return body as T;
  }

  /** Referral links on the business's own domain. Application-scoped secret key only. */
  readonly links = {
    /** Where to send a buyer who opened `https://brand.com/<prefix>/<handle>`. */
    handoff: async (input: {
      handle: string;
      /** A root check value from Commish, forwarded unchanged; such a request is never a handoff. */
      check?: string;
      /** The request came in at the root of the site; answered only while root links are switched on. */
      root?: boolean;
      signal?: AbortSignal;
    }) => {
      const headers = {
        ...(input.check === undefined ? {} : { [LINK_CHECK_HEADER]: linkCheck(input.check) }),
        ...(input.root ? { [LINK_ROOT_HEADER]: "1" } : {}),
      };
      const result = await this.request<{ data: LinkHandoff }>(
        `/links/${linkHandle(input.handle)}/handoff`,
        {
          method: "POST",
          cache: "no-store",
          signal: input.signal,
          ...(Object.keys(headers).length ? { headers } : {}),
        },
      );
      assertLinkHandoff(result.data);
      return result;
    },
    /** Ask Commish to check the installed route; creators are shown business-domain links only while it is verified. */
    verifyRoute: async (
      input: { prefix?: string; origin?: string; root?: boolean; signal?: AbortSignal } = {},
    ) => {
      const result = await this.request<{ data: LinkRouteCheck }>("/link-route/verify", {
        method: "POST",
        cache: "no-store",
        signal: input.signal,
        body: JSON.stringify({
          prefix: linkPrefix(input.prefix ?? "/c"),
          ...(input.origin === undefined ? {} : { origin: input.origin }),
          ...(input.root ? { root: true } : {}),
        }),
      });
      assertLinkRouteCheck(result.data);
      return result;
    },
  };

  readonly pages = {
    resolveWithPromotions: async (input: {
      programId: string;
      handle: string;
      signal?: AbortSignal;
    }) => {
      const result = await this.request<{ data: CreatorPageWithPromotion }>(
        `/pages/${publicId(input.programId, "prg")}/${pageHandle(input.handle)}`,
        {
          method: "GET",
          cache: "no-store",
          signal: input.signal,
          headers: { "x-commish-pages-protocol": "commish-pages-v2" },
        },
      );
      assertCreatorPageWithPromotion(result.data);
      if (
        result.data.page.programId !== input.programId ||
        !result.data.page.canonicalPath.endsWith(`/${input.handle}`)
      )
        throw new CommishError("Page scope mismatch", 502, "invalid_response");
      return result;
    },
    resolve: async (input: { programId: string; handle: string; signal?: AbortSignal }) => {
      const result = await this.request<{ data: CreatorPage }>(
        `/pages/${publicId(input.programId, "prg")}/${pageHandle(input.handle)}`,
        { method: "GET", cache: "no-store", signal: input.signal },
      );
      assertCreatorPage(result.data);
      if (
        result.data.programId !== input.programId ||
        !result.data.canonicalPath.endsWith(`/${input.handle}`)
      )
        throw new CommishError("Page scope mismatch", 502, "invalid_response");
      return result;
    },
  };
  readonly checkoutPromotions = {
    reconcile: async (input: { attemptId: string }) => {
      const attemptId = promotionAttemptId(input.attemptId);
      const result = await this.request<{ data: { attemptId: string; released: boolean } }>(
        "/checkout-promotions/reconcile",
        { method: "POST", body: JSON.stringify({ attemptId }) },
        attemptId,
      );
      // A stale or foreign success must not be mistaken for a release.
      if (result.data?.attemptId !== attemptId || result.data?.released !== true)
        throw new CommishError("Checkout reconciliation mismatch", 502, "invalid_response");
      return result;
    },
    prepare: async (input: CheckoutPromotionInput) => {
      const result = await this.request<{ data: PreparedCheckoutPromotion }>(
        "/checkout-promotions/prepare",
        { method: "POST", body: JSON.stringify(input) },
        input.attemptId,
      );
      assertPreparedCheckoutPromotion(result.data, input);
      return result;
    },
    confirm: async (input: { attemptId: string; sessionId: string }) => {
      const attemptId = promotionAttemptId(input.attemptId);
      const result = await this.request<{
        data: { attemptId: string; sessionId: string };
      }>(
        "/checkout-promotions/confirm",
        { method: "POST", body: JSON.stringify({ attemptId, sessionId: input.sessionId }) },
        attemptId,
      );
      if (result.data?.attemptId !== attemptId || result.data?.sessionId !== input.sessionId)
        throw new CommishError("Checkout confirmation mismatch", 502, "invalid_response");
      return result;
    },
  };
  readonly conversions = {
    lookup: (externalId: string) => {
      if (typeof externalId !== "string" || !externalId || externalId.length > 255)
        throw new TypeError("External ID must be between 1 and 255 characters");
      return this.request<{ data: ConversionReceipt | null }>(
        `/conversions?${new URLSearchParams({ externalId })}`,
        { method: "GET" },
      );
    },
    retrieve: (id: string) =>
      this.request<{ data: PublicConversion }>(`/conversions/${publicId(id, "cnv")}`, {
        method: "GET",
      }),
    listRefunds: (id: string, options: PageOptions = {}) =>
      this.request<CursorPage<PublicRefund>>(
        `/conversions/${publicId(id, "cnv")}/refunds${pageQuery(options)}`,
        { method: "GET" },
      ),
    listCommissions: (id: string, options: PageOptions = {}) =>
      this.request<CursorPage<PublicCommission>>(
        `/conversions/${publicId(id, "cnv")}/commissions${pageQuery(options)}`,
        { method: "GET" },
      ),
    iterateRefunds: (id: string, options: PageOptions = {}) =>
      iteratePages((page) => this.conversions.listRefunds(id, page), options),
    iterateCommissions: (id: string, options: PageOptions = {}) =>
      iteratePages((page) => this.conversions.listCommissions(id, page), options),
    create: (input: ConversionCreateInput, options: { idempotencyKey: string }) =>
      this.request<{ data: ConversionReceipt }>(
        "/conversions",
        { method: "POST", body: JSON.stringify(input) },
        options.idempotencyKey,
      ),
  };
  /** Referrals that travel with your customer account, for purchases the browser cannot follow. */
  readonly attributions = {
    /**
     * Claims a captured referral (`atr_…`) for your customer ID before the purchase.
     * A repeat claim for the same customer answers `replayed: true`; a referral held
     * by another customer is a 409 `attribution_claimed`. A claim moves no money.
     */
    claim: (input: AttributionClaimInput, options: { idempotencyKey: string }) =>
      this.request<{ data: AttributionClaim }>(
        "/attributions/claim",
        { method: "POST", body: JSON.stringify(input) },
        options.idempotencyKey,
      ),
    /** The claimed referral that would earn on this customer's sale now, or `{ data: null }`. */
    lookupClaim: async (input: ClaimedAttributionQuery) => {
      const { customerId, programId } = input ?? {};
      if (typeof customerId !== "string" || !customerId || customerId.length > 255)
        throw new TypeError("Customer ID must be between 1 and 255 characters");
      const query = new URLSearchParams({ customerId });
      if (programId !== undefined) {
        publicId(programId, "prg");
        query.set("programId", programId);
      }
      return this.request<{ data: ClaimedAttribution | null }>(`/attributions/claims?${query}`, {
        method: "GET",
      });
    },
  };
  readonly customers = {
    retrieve: (id: string) =>
      this.request<{ data: PublicCustomer }>(`/customers/${publicId(id, "cst")}`, {
        method: "GET",
      }),
    list: (options: CustomerListOptions = {}) =>
      this.request<CursorPage<PublicCustomer>>(`/customers${customerPageQuery(options)}`, {
        method: "GET",
      }),
    iterate: (options: CustomerListOptions = {}) =>
      iteratePages((page) => this.customers.list({ ...options, ...page }), options),
    identify: (input: CustomerIdentifyInput, options: { idempotencyKey: string }) =>
      this.request<{ data: CustomerIdentification }>(
        "/customers/identify",
        { method: "POST", body: JSON.stringify(input) },
        options.idempotencyKey,
      ),
  };
  readonly refunds = {
    retrieve: (id: string) =>
      this.request<{ data: PublicRefund }>(`/refunds/${publicId(id, "rfd")}`, {
        method: "GET",
      }),
    create: (input: RefundInput, options: { idempotencyKey: string }) =>
      this.request<{ data: { id: string; adjustment: number } }>(
        "/refunds",
        { method: "POST", body: JSON.stringify(input) },
        options.idempotencyKey,
      ),
    /**
     * Undoes a whole refund you reported through the API, such as when an app store
     * reverses its refund, and restores the commission it reversed. Refunds that came
     * from Stripe events cannot be reversed here.
     */
    reverse: (id: string, input: RefundReversalInput, options: { idempotencyKey: string }) =>
      this.request<{ data: RefundReversalReceipt }>(
        `/refunds/${publicId(id, "rfd")}/reverse`,
        { method: "POST", body: JSON.stringify(input) },
        options.idempotencyKey,
      ),
  };
  readonly commissions = {
    retrieve: (id: string) =>
      this.request<{ data: PublicCommission }>(`/commissions/${publicId(id, "cms")}`, {
        method: "GET",
      }),
  };
  readonly webhookDeliveries = {
    retrieve: (id: string) =>
      this.request<{ data: PublicWebhookDelivery }>(`/webhook-deliveries/${publicId(id, "evt")}`, {
        method: "GET",
      }),
    list: (options: WebhookDeliveryListOptions = {}) =>
      this.request<CursorPage<PublicWebhookDelivery>>(
        `/webhook-deliveries${webhookDeliveryPageQuery(options)}`,
        { method: "GET" },
      ),
    iterate: (options: WebhookDeliveryListOptions = {}) =>
      iteratePages((page) => this.webhookDeliveries.list({ ...options, ...page }), options),
  };
  readonly payouts = {
    retrieve: (id: string) =>
      this.request<{ data: PublicPayout }>(`/payouts/${publicId(id, "pay")}`, {
        method: "GET",
      }),
  };
  readonly programs = {
    retrieve: (id: string) =>
      this.request<{ data: PublicProgram }>(`/programs/${publicId(id, "prg")}`, { method: "GET" }),
  };
  readonly memberships = {
    list: (options: PageOptions = {}) =>
      this.request<CursorPage<PublicMembership>>(`/memberships${pageQuery(options)}`, {
        method: "GET",
      }),
    iterate: (options: PageOptions = {}) =>
      iteratePages((page) => this.memberships.list(page), options),
    retrieve: (id: string) =>
      this.request<{ data: PublicMembership }>(`/memberships/${publicId(id, "mbr")}`, {
        method: "GET",
      }),
  };
  readonly invitations = {
    create: (input: InvitationInput, options: { idempotencyKey: string }) =>
      this.request<{ data: { id: string; claimUrl: string } }>(
        `/programs/${publicId(input.programId, "prg")}/invitations`,
        { method: "POST", body: JSON.stringify(input) },
        options.idempotencyKey,
      ),
  };
}
