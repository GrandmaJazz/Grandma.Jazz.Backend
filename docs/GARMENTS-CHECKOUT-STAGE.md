# GARMENTS shared-cart staging

This branch is not a deployable feature and exposes no new route. It is the first tested backend slice for the café-pickup and shipping lanes. It does not change default shipping quotes, the existing USD checkout, ticket payments, public availability, or the printed magazine.

- Unit prices use canonical baht minor units for GARMENTS. The normal product records remain authoritative in USD for Grandma Jazz merchandise. A trusted server-supplied, timestamped USD-base exchange-rate snapshot converts the entire mixed order to the customer's selected THB, USD or GBP. Missing or stale rates fail closed. GARMENTS-only THB needs no FX provider.
- Compute integer minor units and freeze the selected currency, quote fingerprint, totals and rate snapshot. Stripe uses the same currency for all lines and coupons, with automatic currency switching disabled. Preserve the agreed amount in webhooks and retries.
- One MongoDB lock per edition slug. In the eventual order endpoint, create the pending order and all holds together in one transaction before any Stripe call. Use the existing stable payment-attempt idempotency pattern. Keep the holds if Stripe's response is uncertain, then reconcile using the same key. Do not use a TTL to release a hold; only a matching, verified, unpaid expired session can release it. Order payment state and inventory must commit together.
- The edition list intentionally excludes sold 005 and 007. A separate commercial availability callback is required. Staff need an offline sale/withdraw action against the same stock; do not seed automatically from editorial copy without confirming the source of truth.
- Pending before merge: configure a server-only FX rate source with documented freshness and quote expiry; wire controlled routes, stock administration, cancellation/expiry, and Stripe signed events; bind the cart/review/receipt and currency selector on the storefront; verify concurrent purchases, payment/cancellation/retry, and currency totals in Stripe test mode and a transactional MongoDB environment. No real charge is part of acceptance.
- Proposed shopper prompt: “Happy with the fit? Sizing is a guide. If you’re happy to take this one-of-a-kind piece as it is, add it to your cart. Not sure? Ask Joy for a measurement.”

Run `node --test tests/garmentsPickupQuote.test.js tests/checkout.test.js`. Mocked cases do not establish database or Stripe end-to-end readiness.

The provider adapter targets [Open Exchange Rates](https://docs.openexchangerates.org/reference/latest-json) for current server-side snapshots. The provider's timestamp is carried into the saved quote; its frequency depends on the configured plan. Do not label this a real-time rate feed or substitute a stale rate. Confirm a server-side account and secret before enabling; no credential is committed. The matching storefront component is staged independently and not mounted.

## Shipping (approved Dec 3)

- Café pickup remains available. A shipped mixed order uses one combined parcel and one packaging allowance; postage is priced in baht by the existing authoritative rate calculator and converted with the same snapshot as the basket. Existing merchandise-only checkout is unchanged.
- Only trusted stock/shipping records can supply `packedItemGrams` (piece including any individual wrap, excluding the shared outer mailer) and `approvedDestinations`. Physically confirm Edition 013 and share online and café stock. Never infer a weight from an image or accept a client-supplied weight.
- The store's overseas rate review expired on 2026-11-19. No overseas rate has been reapproved here. Verify current carrier rates and used-clothing acceptance by destination before enabling the corresponding records. Never roll the review date forward without revalidation. The existing Thai domestic flat rate is not an overseas tariff.
- Bind a normalized shipping address and destination to the accepted order before starting Stripe. Use the address from the order, not another address entered after the quote. Stripe receives one postage line in the selected currency. Do not fulfill until payment and inventory claims reconcile together. Keep pickup and shipping information distinct in staff fulfillment and the buyer receipt.

## Edition 013 Thailand pilot (approved Dec 4)

A trusted record with `domesticFlatPilot: true` and Thailand approved permits one Edition 013 piece, alone or with ordinary merchandise, under existing ฿50 flat domestic postage without a measured weight. Other editions and overseas destinations do not get this exception. The quote indicates actual dispatch weight is needed and does not contain an estimated weight; weigh the finished parcel at drop-off and check carrier limits. The 750 g example is synthetic test data only. This change is not a checkout release.
