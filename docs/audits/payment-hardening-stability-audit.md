# Stability audit — payment hardening blast radius (2026-07-30)

## Executive verdict

The accommodation “hardening” commits (`95f5f33`, `a984080`) made the **control plane** fragile. They did **not** rewrite gift-voucher purchase code, but they added flag coupling and UI auto-reload behavior that can make the whole site feel broken after deploy.

Gift voucher purchase (`/api/gift-vouchers/*`) is a separate router/service from accommodation CheckoutSession V2. Under `FINALIZE_INTENT_*=1` + `CHECKOUT_SESSION_V2=1`, `giftVoucherRoutes.test.cjs` still passes **8/8**.

If gift cards fail in production, the cause is more likely: deploy/SW churn, Stripe/config, rate limits, or a customer path that is **voucher redemption on accommodation checkout** (not gift purchase). Capture the failing URL + network response before assuming code coupling.

## What made the app weaker

1. **V2 inferred from finalize flags (a984080)**  
   `CHECKOUT_SESSION_V2=0` was ignored when finalize flags were on. Ops lost the ability to disable V2. Proven locally: explicit `0` still returned `true`.

2. **Capability handshake auto-reload (a984080)**  
   ConfirmBooking could force `location.reload()` on mismatch. That is customer-visible instability (loops, lost form state), not a payment fix.

3. **Deploy-coupled Vite flags**  
   Accommodation payment depends on compile-time `VITE_*` matching server env. A missing `VITE_CHECKOUT_SESSION_V2` previously caused `FINALIZE_INTENT_REQUIRED` (409). Hardening tried to paper over that with inference — which created (1).

4. **Service worker `skipWaiting` + `clientsClaim`**  
   Pre-existing. Every frontend deploy can replace JS under open tabs (gift + booking). NetworkOnly for `/api/` is not the gift-card breaker online.

5. **Complexity without production telemetry first**  
   Multiple layers (finalize intent, version races, retries, handshake) were stacked while customers still saw one generic error.

## What must stay

- Stable accommodation `checkoutId` before first PI request  
- Attach `guestInfo` + `legalAcceptance` whenever guest+legal are ready (not gated only on V2)  
- Strict finalize enforcement when intentionally enabled  
- Build verifier requiring explicit `VITE_CHECKOUT_SESSION_V2` with required finalize

## Stabilization applied (this follow-up)

- Remove server/client V2←finalize inference  
- Capability mismatch: show refresh message; **never auto-reload**  
- Keep finalize payload attach on guest+legal ready  

## Deploy checklist (do not skip)

Client build **must** include all of:

- `VITE_CHECKOUT_SESSION_V2=1`
- `VITE_FINALIZE_INTENT_PERSIST=1`
- `VITE_FINALIZE_INTENT_REQUIRED_FOR_PI=1`

Server runtime **must** include matching:

- `CHECKOUT_SESSION_V2=1`
- `FINALIZE_INTENT_PERSIST=1`
- `FINALIZE_INTENT_REQUIRED_FOR_PI=1`

Then run: `npm run verify:checkout-payment-prep-build`

## If gift cards still fail after this

Collect for one failing attempt:

1. Exact page URL (`/gift-vouchers` vs `/cabin/.../confirm` with voucher)  
2. Failed request path (`/api/gift-vouchers/create-payment-intent` vs `/api/bookings/create-payment-intent`)  
3. HTTP status + JSON `code`/`message`  
4. Whether Stripe Elements never mounted vs confirmPayment failed  

That distinguishes purchase vs accommodation-redemption vs Stripe.js.
