# Agency Manager

Agency Manager is a web app for small pharmaceutical and medical-supply agencies. It brings product records, batch stock, customer billing, supplier receipts, and consumption-based reorder planning into one workspace.

## What it helps an agency owner do

Small agencies often track stock, sales, customer credit, supplier purchases, and expiry dates in separate notebooks or spreadsheets. This makes it easy to lose track of what is available, what is owed, or what needs to be reordered. Agency Manager keeps those workflows connected:

- **Know what is in stock:** Maintain a product catalog and see quantities by batch, expiry date, and price.
- **Receive supplier purchases:** Record the dealer, invoice, date, batches, expiry dates, quantities, and prices. Received quantities update inventory.
- **Create customer bills:** Select products and batches, calculate totals, apply discounts, record the amount paid, and track the remaining customer balance.
- **Record internal consumption:** Record stock used by the agency and review consumption history and product-level trends.
- **Plan reorders:** Estimate product needs from the previous 90 days of consumption, subtract usable unexpired stock, and show products that need replenishment.
- **Spot approaching expiries:** Review inventory expiring within a selected one-to-three-month window.
- **Keep records safer:** Stock changes from purchases, bills, and consumption are recorded through the API; financial and stock operations that span multiple records use MongoDB transactions.
- **Resume interrupted entry:** Unfinished forms—including bills, purchases, and other entry forms—save in this browser and can be restored for up to seven days after the last change. Drafts save on the device and do not sync to another device.
- **Keep an account signed in:** The app remembers the sign-in on that device and signs out after three days without opening the app. Passwords are stored as one-way scrypt hashes, never as readable text.
- **Recover account access:** Users can request a time-limited password reset link by email. New and reset passwords require at least eight characters, an uppercase letter, a lowercase letter, and a number.

The interface adapts to mobile screens and includes a mobile navigation menu and in-app dropdowns. The app is installable as a PWA on supported browsers when served over HTTPS. Its service worker caches the app shell only; posting bills, purchases, or stock changes still requires a network connection.

## Main sections

- **Overview:** Active product and customer counts, unexpired stock totals, outstanding customer balance, recent bills, low-stock products, and expiry alerts.
- **Products:** Search the catalog, inspect batch stock and pricing, and view product consumption history.
- **Customers:** Search customer records, review contact details, recent bills, visit information, and outstanding balance.
- **Dealers:** Keep supplier contact details and review purchase history.
- **Bills:** Create and review customer bills, filter by customer or amount, and export a bill as a PDF using the browser print dialog.
- **Purchases:** Record and review stock receipts.
- **Order book:** Generate purchase suggestions using average daily consumption over the previous 90 days and a configurable planning horizon.
- **Consumption:** Record stock use, review daily consumption totals, and explore product-level charts.

## How to use it

1. Create the owner account for the agency or sign in.
2. Add products to the catalog. For products with existing inventory, use **Receive stock** to record a purchase and its batches.
3. Add customers and dealers as needed.
4. Create bills from the **Bills** section. Choose a customer or walk-in sale, select available product batches, enter quantities, and record any discount or payment received.
5. Record internal product use in **Consumption** so reorder estimates reflect stock consumed outside sales too.
6. Review **Overview**, expiry alerts, and the **Order book** to monitor stock and plan replenishment.

Product and batch details can be updated from their detail screens. Posted stock and bill records are corrected through the app's available edit, void, or reversal workflows so the inventory history remains traceable.

## Technology

- **Frontend:** React 19, Vite 7, and CSS. The frontend uses responsive layouts and calls the API through `/api/v1`.
- **Backend:** Node.js (20 or later), Express 5, and Mongoose 9.
- **Database:** MongoDB. The data model scopes business records to an agency. Transactions require MongoDB to run as a replica set; MongoDB Atlas supports transactions.
- **Production serving:** Vite builds the frontend into `frontend/dist`; Express serves that build and the API from the same origin.

Money is displayed in Indian rupees. The API stores monetary amounts as integer paise (for example, `1250` means ₹12.50). API dates use ISO 8601 timestamps.

## Run locally

You need Node.js 20 or later and a MongoDB instance configured as a replica set. MongoDB Atlas is also suitable.

1. Create `backend/.env` from `backend/.env.example` and set `MONGO_URI` to your database connection string. Keep the credentials private; `.env` files are ignored by Git.
2. Install backend dependencies and start the API:

   ```sh
   cd backend
   npm ci
   npm run dev
   ```

   The API listens on `http://127.0.0.1:3001` by default. Its health endpoint is `http://127.0.0.1:3001/api/v1/health`.
3. In a second terminal, install frontend dependencies and start Vite:

   ```sh
   cd frontend
   npm ci
   npm run dev
   ```

4. Open `http://localhost:5173`. Vite proxies API requests to port 3001.

## Install on Android

Deploy the app to an HTTPS address, open that address in Chrome on Android, and choose **Install app** if the in-app button is available. You can also use Chrome's **Install app** or **Add to Home screen** menu. The browser only offers installation after its PWA requirements and engagement checks are met. On iPhone or iPad, open the site in Safari and choose **Share → Add to Home Screen**.

The service worker keeps the app shell available for launch when the network is unavailable. Business data and writes are not cached or queued offline; reconnect before using bills, purchases, inventory, or reports.

## Build and run the production app locally

From the repository root:

```sh
npm ci --prefix backend
npm ci --prefix frontend
npm run build --prefix frontend
npm start --prefix backend
```

The Express server serves the compiled frontend from `frontend/dist` and the API from `/api/v1`. Set `MONGO_URI` in the backend environment before starting it. `PORT` defaults to `3001`; `HOST` defaults to `127.0.0.1` for local use.

## Deployment notes

The app can be deployed as one Express service that serves `frontend/dist`, or as two projects. For separate Vercel projects:

1. Create the backend project with the Vercel project root set to `backend`. Vercel detects the Express app in `server.js`.
2. Configure backend environment variables: `MONGO_URI` for a production MongoDB replica set, and `CORS_ORIGINS` for the exact frontend origin (for example, `https://agency-manager.vercel.app`). Do not include a trailing slash in the origin.
   Configure `RESEND_API_KEY`, `PASSWORD_RESET_FROM`, and `FRONTEND_URL` to enable password reset email. `PASSWORD_RESET_FROM` must use a sender domain verified with Resend; `FRONTEND_URL` is the deployed frontend origin, without a trailing slash. Keep the Resend API key only in backend environment settings.
3. Deploy the backend and confirm its health endpoint: `https://<backend-domain>/api/v1/health`.
4. Create the frontend project with root set to `frontend`. Set `VITE_API_BASE_URL` to the backend origin only (for example, `https://agency-api.vercel.app`, without `/api/v1`). Vite includes this public value in the frontend bundle at build time.
5. If the frontend production URL was not known before deploying the backend, update `CORS_ORIGINS` to include it and redeploy the backend. Redeploy the frontend after changing `VITE_API_BASE_URL`.

The backend accepts local Vite development origins by default outside Vercel. In production, browser requests from other origins are allowed only when listed in `CORS_ORIGINS`. Keep `MONGO_URI` only in the backend environment. Use HTTPS, a database user limited to this app's database, and regular database backups. Never commit production credentials or a real `.env` file.

## Current limitations

This version is designed around an agency owner account. Staff invitations and role management, returns, tax configuration, supplier payment accounting, and offline transaction posting are not included. Browser-saved drafts are not server backups and are not shared between devices. The PWA service worker does not cache private API responses or support offline transaction posting.

For the current data model and API design notes, see [the agency management design](docs/agency-management-design.md).
