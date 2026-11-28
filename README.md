# Agency Manager

Agency Manager is a small agency-scoped inventory and billing app. The first version includes an Express/MongoDB API and a browser UI served by that API.

## Run locally

1. Use Node.js 20 or later.
2. Copy `backend/.env.example` to `backend/.env` and set `MONGO_URI` to your own MongoDB connection string. Keep credentials in `.env`; it is ignored by git.
3. MongoDB must run as a replica set because posting bills, purchases, payments, and stock movements uses transactions. Atlas clusters already support transactions. For local MongoDB, configure a single-node replica set.
4. In `backend`, run `npm install`, then `npm run dev` (API on port 3001).
5. In a second terminal, run `npm install` and `npm run dev` from `frontend` (React/Vite UI on port 5173; API calls proxy to port 3001).
6. Open `http://localhost:5173` and create the first agency owner account. API health is at `http://localhost:3001/api/v1/health`.

For production, run `npm run build` in `frontend`, then start the backend. Express serves the generated `frontend/dist` build.

Money values in the API use integer paise (`unitPricePaise: 1250` is ₹12.50). Dates use ISO 8601. All business endpoints require the bearer token returned by signup/login. The API notes and data model are in [the v1 design](docs/agency-management-design.md).

## Current scope

The first implementation provides signup/login/logout, tenant-scoped catalog and customer management, batch inventory, purchase receipts, billing, bill payments and voids, date-stamped consumption history, stock adjustments, and sales/order-book reports. The order book projects each product's average daily consumption over the previous 90 days across a configurable number of days, subtracts current unexpired stock, and lists only products with a positive amount to purchase. Posted financial documents are corrected through voids and replacement documents so their stock history stays auditable. Staff invites, returns, tax configuration, supplier payment accounting, and richer multi-line editing screens are not in this first pass.
