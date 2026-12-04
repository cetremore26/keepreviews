# KeepReviews

Shopify app that shows product reviews on a merchant's storefront, with one non-negotiable guarantee: **reviews already collected are never hidden or deleted, on any plan, ever.**

Downgrading, or a failed payment, only reduces how many reviews are *displayed*. The merchant's data and moderation panel stay complete on Free and Pro alike, and CSV export is available on every plan. Data portability is the differentiator, not a paid perk.

---

## Stack

**Framework** · Remix, Shopify's recommended stack, with Polaris and App Bridge

**Database** · PostgreSQL via Prisma

**Billing** · Shopify Billing API for the Free/Pro subscription

**Storefront widget** · Theme App Extension in plain Liquid and vanilla JS, no build step

**Photos** · Supabase Storage (same project as the database) for photos customers upload through the widget; photos imported by CSV are copied by Shopify, once the merchant allows it, into the merchant's own Shopify Files

**Email** · Resend, for post-purchase review requests

**Hosting** · Render

No AI anywhere in the core product. That is a deliberate product decision, not a gap.

---

## Architecture

**Plan definitions and price** live in app/config/plans.server.ts. Single source of truth, and the price is an environment variable rather than a hardcoded constant.

**The shop's plan is cached** on the Shop model. The storefront widget cannot afford an Admin API call per page view.

**Plan reconciliation** in app/services/billing.server.ts self-heals from Shopify's Billing API on every admin page load, so a missed webhook never leaves a merchant on the wrong plan.

**The never-hide guarantee is enforced once**, in app/services/reviews.server.ts, for every caller. It is not a rule scattered across route handlers.

**Storefront data** is reached through Shopify's App Proxy. Every request's HMAC signature is verified server-side in app/utils/app-proxy.server.ts before anything touches the database.

**Post-purchase emails** are scheduled by the orders/paid webhook and sent by a separate cron route. Sending is decoupled from the webhook so a slow or failing email provider never blocks order processing.

**Imported photos** are kept on every plan. A Postgres-backed queue asks Shopify to copy each CSV photo URL into the merchant's own Shopify Files, so our server never downloads them, and once copied the storefront shows them from cdn.shopify.com; photos imported before this feature keep showing from their original URL until their copy finishes. Copying needs the optional write_files scope, which is only requested on the import page when imported photos are waiting; installing the app never asks for it. Pro shows the photos, and a downgrade never hides ones already shown. The widget hides any photo that fails to load. After an uninstall, saved photos stay in the merchant's store.

**GDPR compliance** webhooks handle the three mandatory topics for public Shopify apps. This is legally mandated deletion, a different thing from the plan-based guarantee above. Both erasure webhooks queue the photos they must delete (the shop's Supabase folder, or a customer's files and their copies in Shopify Files) in the same transaction as the database change, and a cron-driven processor deletes them until they are gone: the Supabase files always, the copies in Shopify Files when the app still has access to the store (after an uninstall it has none).

**Scheduled jobs** are plain HTTP routes protected by a shared secret, so there is no worker process to run. Review request emails are triggered by a Render Cron Job every 10 minutes, with GitHub Actions as a backup. The same Render Cron Job also calls POST /cron/copy-review-photos, a safety net for the photo copy queue, which normally runs in the app right after an import or when the permission is granted, and POST /cron/delete-stored-photos, which carries out the photo deletions the GDPR webhooks queue; the daily storage check runs on GitHub Actions alone.

---

## Local setup

The Shopify CLI is not a dependency of this project: install it globally once with `npm install -g @shopify/cli@4` (the `shopify app ...` scripts in package.json use it).

Create a Postgres database. For local development a container keeps test data fully separate from production. Then copy .env.example to .env, fill in DATABASE_URL, and run:

    npm install
    npm run config:link
    npx prisma migrate deploy
    npm run dev

config:link connects this code to an app in your Partners account and fills in the Shopify keys. npm run dev gives you a tunnel URL and an install link for your development store.

Every environment variable is documented inline in .env.example.

Never commit real review exports or imports from a merchant's store: they hold their customers' names and reviews. Test data must be synthetic (invented names, example.com addresses); CSV files are gitignored except under tests/fixtures/.

---

## Status

Deployed and running. Built and live: OAuth install, Postgres schema, Free/Pro billing with self-healing sync, moderation panel, CSV export on both plans, storefront widget with submission form, photo uploads and widget customization gated to Pro, post-purchase review request emails, low-storage ops alerting, and the mandatory GDPR webhooks.

Shopify granted protected customer data access, so the orders/paid and orders/cancelled topics are active.

Still ahead: final Pro pricing, App Store listing copy and screenshots, and submission for review.

---

## License

Copyright (c) 2026 Manuel Cetre. All rights reserved. This code is shown for portfolio purposes only; no permission is granted to use, copy or distribute it. See [LICENSE](LICENSE).

Built by **Manuel Sebastián Cetre** · [GitHub](https://github.com/cetremore26)
