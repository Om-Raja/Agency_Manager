# Agency Management System: v1 design

This document turns the initial outline into a data model and API that preserve stock and accounting history. It assumes a single agency initially, while including an `agencyId` boundary so multiple agencies can be supported safely later.

## Design choices

- Store money as integer paise (`Number` within safe range, or `Decimal128`), never floating point. Return decimal rupees in API JSON if that is more convenient for the UI.
- Store dates as BSON `Date`; use ISO 8601 strings in JSON. Unix seconds are easy to confuse with milliseconds and do not express a timezone.
- Bills and purchases contain line-item snapshots (name, batch, unit, price, tax/discount as applicable) as well as optional product references. Historical documents must remain readable if a product is renamed or archived.
- Track every stock change in an immutable stock-movement ledger. Keep a current stock balance for fast lists, updated in the same MongoDB transaction as its movement and source document.
- Keep customer balances derived from bills and payment/adjustment records, rather than a manually edited `Udhaari` field.
- Use `agencyId` on every business record and scope every query to the authenticated user's agency.

## Collections

### User

`_id`, `agencyId`, `name`, normalized unique `email`, `passwordHash`, `role` (`owner`, `staff`), `isActive`, timestamps. Store no plaintext password. Signup creates the first agency and owner; subsequent users are invited by an owner. Login issues a short-lived access token and a revocable refresh session. Logout revokes the session.

### Agency

`_id`, `name`, `timezone` (default `Asia/Kolkata`), `currency` (`INR`), timestamps.

### Product

`_id`, `agencyId`, `name`, normalized `searchName`, `composition`, `type`, `size`/`unit`, optional `barcode`, `reorderLevel`, `isActive`, timestamps. `type` is a validated enum: `syrup`, `tablet`, `capsule`, `oral_drop`, `eye_ear_drop`, `ampoule`, `vial`, `powder`, `water`, `cosmetic`, `tube`, `other`.

Do not put one batch number, expiry, or a single available quantity on Product. The same product can have multiple batches with different expiry dates and costs.

### StockBatch

`_id`, `agencyId`, `productId`, `batchNumber`, `expiryDate`, `purchaseUnitCostPaise`, `mrpPaise`, `sellPricePaise`, `quantityOnHand`, `quantityReserved` (optional), timestamps. Unique index on `(agencyId, productId, batchNumber)`. Sell/consume the earliest-expiring eligible batch first (FEFO); reject expired stock.

### Customer

`_id`, `agencyId`, `name`, normalized `searchName`, `address`, `phone`, `alternatePhone`, `email`, `whatsapp`, `isActive`, timestamps. Keep visits, purchases, and outstanding balance as reports/derived values, not editable source fields. Average purchase per visit is computed from settled business records and should define whether returns and unpaid bills count.

### Dealer

`_id`, `agencyId`, `name`, `address`, `phone`, optional tax/business identifiers, `isActive`, timestamps. Purchase records also snapshot dealer name/address/phone to retain history.

### Bill

`_id`, `agencyId`, `billNumber` (agency-scoped sequence), `customerId` (nullable for walk-in), `customerSnapshot`, `status` (`posted`, `void`), `items[]`, `subtotalPaise`, `discountPaise`, `taxPaise`, `totalPaise`, `paidPaise`, `balancePaise`, `issuedAt`, timestamps.

Each item snapshots `productId` (optional), `batchId`, product name, batch number, expiry, quantity, unit, unit price, discount/tax, and line total. A posted bill is corrected with a void/reversal and replacement or a credit note; never silently rewrite its accounting effect. Bill updates that change stock must write reversing and replacement stock movements atomically.

### Purchase

`_id`, `agencyId`, agency-scoped `purchaseNumber`, `dealerId` (optional), `dealerSnapshot`, `status` (`posted`, `void`), `items[]` snapshots (product/batch, quantities, unit costs, MRP, sell price, expiry), totals, `purchasedAt`, timestamps. Posting creates/updates batches and stock movements in one transaction.

### Payment

`_id`, `agencyId`, `customerId`, `billId` (optional), `kind` (`receipt`, `refund`, `adjustment`), `amountPaise`, `method` (`cash`, `upi`, `card`, `bank`, `other`), `reference`, `occurredAt`, `notes`, timestamps. This ledger is the source for customer credit and bill settlement.

### StockMovement

`_id`, `agencyId`, `productId`, `batchId` (optional for opening balance/unmatched adjustment), `kind` (`purchase`, `sale`, `consumption`, `adjustment`, `sale_return`, `purchase_return`, `void_reversal`), signed `quantity`, `unitCostPaise` (optional), `sourceType`, `sourceId`, `occurredAt`, `notes`, `createdBy`. Append-only; correct errors with compensating movements.

### Consumption

Represent consumption as a `StockMovement` with kind `consumption`, plus an optional `Consumption` record for reason/department/notes. Resolve the product to an ID whenever possible; allow a free-text name only for legacy/unmatched records.

### Reorder / order book

Do not maintain a second manually edited stock count. For a selected planning horizon, calculate average daily consumption from the previous lookback period, multiply by the horizon, round up to whole units, and subtract current unexpired stock. Include a product only when the result is positive. Formula: `quantityToPurchase = max(0, ceil(consumedInLookback / lookbackDays * horizonDays) - eligibleStock)`. For example, if 90-day consumption is 90 units, the plan is 10 days, and eligible stock is 4, the suggested purchase quantity is `max(0, ceil(90 / 90 * 10) - 4) = 6`. If staff need to save or edit a draft, use `OrderDraft` and `OrderDraftLine` snapshots with dealer, product, suggested/edited quantity, and status (`draft`, `placed`, `received`).

## API v1

Prefix: `/api/v1`. Require authentication on all routes except signup/login/refresh. List endpoints use `page`, `limit` (capped), `q`, and explicit sort; return `{ data, pagination }`. Validate ObjectIds, enum values, date ranges, quantities, and paise amounts at the boundary. Use consistent errors `{ error: { code, message, details? } }`.

### Authentication and agency

- `POST /auth/signup` — create agency and owner (rate-limit and validate).
- `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`.

### Products and stock

- `POST /products/bulk` — create multiple products; return per-row success/errors. Do not silently skip invalid rows.
- `GET /products?q=&type=&lowStock=&page=&limit=`; `GET /products/:id`.
- `PATCH /products/:id`; `POST /products/bulk-archive` — archive instead of hard-delete when referenced.
- `GET /products/:id/reports/sales?from=&to=&interval=day|week|month` — sales series plus current eligible stock and reorder shortfall. The UI can request a three-month default.
- `GET /products/:id/batches` — batch quantities and expiry dates.

### Customers

- `POST /customers`, `GET /customers?q=&page=&limit=`, `GET /customers/:id`, `PATCH /customers/:id`.
- `GET /customers/:id/summary?from=&to=` — visit count, purchase totals, average per visit, payments, and outstanding balance with stated period semantics.
- `POST /customers/bulk-archive` — archive; preserve bills and payments.
- `GET /customers/suggestions?q=` — bounded prefix search for bill entry.

### Bills and payments

- `POST /bills` — validate customer/products/batches and prices; atomically post bill + stock movements + stock balances.
- `GET /bills?from=&to=&customerId=&status=&page=&limit=`, `GET /bills/:id`.
- `POST /bills/:id/void` — reason required, compensating stock movements and payment/accounting reversal as appropriate.
- `POST /bills/:id/payments`, `GET /customers/:id/payments`.
- `GET /catalog/suggestions?q=` — bounded product suggestion endpoint, scoped to agency.

### Purchases

- `POST /purchases`, `GET /purchases?from=&to=&dealerId=&page=&limit=`, `GET /purchases/:id`.
- `POST /purchases/:id/void` — reverse its stock effect; reject if doing so would invalidate already-used stock unless stock reconciliation is recorded.

### Stock, consumption, and reorder

- `GET /stock/movements?productId=&batchId=&from=&to=&kind=&page=&limit=`.
- `POST /stock/adjustments` — reason required; creates a movement rather than editing quantity directly.
- `POST /consumptions` — product/batch and quantity, or explicit unmatched product name; atomically decrement eligible stock.
- `GET /reports/consumption?productId=&from=&to=` — daily totals for each product, with product id/name, date, and consumed quantity.
- `GET /reports/order-book?horizonDays=&lookbackDays=` — defaults to a 30-day horizon and 90-day lookback; returns only products whose projected requirement exceeds current unexpired stock, including `quantityToPurchase`. `/reports/reorder` is an alias.
- `POST /order-drafts`, `GET /order-drafts`, `GET /order-drafts/:id`, `PATCH /order-drafts/:id`.

## Important behavior and implementation order

1. Add configuration validation and safe startup/shutdown; never commit `.env`.
2. Add auth, agency scoping, shared validation/error handling, and indexes.
3. Add product, batch, movement, and adjustment flows.
4. Add purchases and atomic stock receipt.
5. Add customers, bills, payment ledger, and atomic sale posting.
6. Add list/search endpoints, reports, consumption, and order drafts.

MongoDB multi-document transactions require a replica set (Atlas provides this). If running a standalone local MongoDB, run it as a single-node replica set before relying on atomic document posting. Consider idempotency keys for bill/purchase posting so a client retry cannot double-charge or double-decrement stock.

The MongoDB URI shared in the initial notes should be rotated in Atlas because it has been exposed in chat. Put the replacement in the ignored `backend/.env` as `MONGO_URI=...`; do not add it to source control.
