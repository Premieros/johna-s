# Johna’s two-level sidebar

The shell starts with all visible headings collapsed, including when an
operator enters using a deep link. Headings disclose links; they never change
the selected screen. The links open independently routed screens. The same
sidebar serves desktop and the mobile drawer. The active link is marked when
its group is expanded.

The live menu registry is `src/core/navigation/menu.config.ts` and the React
Router entry point is `src/app/routes.tsx`. Report links are generated from the
report registry and require their original per-view grants. Search uses the
same grants and translated names. Only visible sections are rendered.

Material consumption has one discovery link; its old sales-materials link
still works. Batch views also appear once: the inventory screen is preferred,
and raw-material-only roles retain their original guarded batch screen. The
adjustable raw balance remains separate from the read-only warehouse balance.

| Previous workspace | New screen entry points |
| --- | --- |
| Operations, inventory, procurement directories | Direct entries under sales and operations, warehouse, inventory, and purchasing. Old center URLs redirect to dashboard, inventory, or purchases respectively, retaining original route guards. |
| Reports picker | One `/reports/:reportKey` URL per approved report. Legacy report URLs and query parameters still open the corresponding view. |
| Costing tabs | Overview at `/costing`; direct period, raw price, valuation, order margin, and supplier-impact screens under Finance. |
| Settings rail | Branch profile and print settings at `/settings`; separate tax, online-pricing, business-day, staff, appearance, and language pages. |
| Platform tabs | Organizations at `/super-admin`; separate support, platform controls, branch settings, role matrix, users, audit, and diagnostics. The old `?tab=` links still resolve. |
| Raw materials, pricing, and purchase receiving modes | Separate list, stock, batches, price types, backorders, receipts, and supplier evaluation pages. Buying or stock modification controls remain on their owning screen. |
| Payment and file tools | Separate customer and supplier payment pages (old `?tab=ap` links work); separate import, export, templates, and operation history. |

Transactional actions, modal confirmations, report period filters, active POS
orders, KDS queue filters, and print behavior are not changed. This is a
frontend-only change; no database migration is included.
