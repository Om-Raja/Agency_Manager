# Agency Manager

Agency Manager is a web app for small pharmaceutical and medical-supply agencies. It brings product records, batch stock, customer billing, supplier receipts, and consumption-based reorder planning into one workspace.

## What it helps an agency owner do

Small agencies often track stock, sales, customer credit, supplier purchases, and expiry dates in separate notebooks or spreadsheets. This makes it easy to lose track of what is available, what is owed, or what needs to be reordered. Agency Manager keeps those workflows connected:

- **Know what is in stock:** Maintain a product catalog and see quantities by batch, expiry date, and price.
- **Receive supplier purchases:** Record the dealer, invoice, date, batches, expiry dates, quantities, and prices. Received quantities update inventory.
- **Scan product barcodes:** Register a product barcode and use the phone camera to select products while creating bills or receiving stock. Manual product search and selection remain available. Scanning from the catalog opens the product's consumption detail.
- **Create customer bills:** Select products and batches, calculate totals, apply discounts, record the amount paid, and track the remaining customer balance.
- **Record internal consumption:** Record stock used by the agency and review consumption history and product-level trends.
- **Plan reorders:** Estimate product needs from the previous 90 days of consumption, subtract usable unexpired stock, and show products that need replenishment.
- **Spot approaching expiries:** Review inventory expiring within a selected one-to-three-month window.
- **Track inventory value:** The overview calculates current inventory cost by multiplying each unexpired batch's available quantity by its purchase unit cost.
- **Organize the catalog:** Use built-in product types such as tablets, syrups, and oil, or add agency-specific product types as the catalog grows.
- **Keep records safer:** Stock changes from purchases, bills, and consumption are recorded through the API; financial and stock operations that span multiple records use MongoDB transactions.
- **Resume interrupted entry:** Unfinished forms—including bills, purchases, and other entry forms—save in this browser and can be restored for up to seven days after the last change. Drafts save on the device and do not sync to another device.
- **Keep an account signed in:** The app remembers the sign-in on that device and signs out after three days without opening the app. Passwords are stored as one-way scrypt hashes, never as readable text.
- **Recover account access:** Users can request a time-limited password reset link by email. New and reset passwords require at least eight characters, an uppercase letter, a lowercase letter, and a number.

The interface adapts to mobile screens and includes a mobile navigation menu and in-app dropdowns. The app is installable as a PWA on supported browsers when served over HTTPS. Its service worker caches the app shell only; posting bills, purchases, or stock changes still requires a network connection.

## Main sections

- **Overview:** Active product and customer counts, current cost value of unexpired stock, outstanding customer balance, recent bills, low-stock products, and expiry alerts.
- **Products:** Search or scan the catalog, inspect batch stock and pricing, add custom product types, and view product consumption history.
- **Customers:** Search customer records, review contact details, recent bills, visit information, and outstanding balance.
- **Dealers:** Keep supplier contact details and review purchase history.
- **Bills:** Create and review customer bills, scan product barcodes, filter by customer or amount, and export a bill as a PDF using the browser print dialog.
- **Purchases:** Record and review stock receipts, including barcode-assisted product selection.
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

## Developer

**Om Raja** — Full-Stack Developer

- **LinkedIn:** [linkedin.com/in/om-raja](https://linkedin.com/in/om-raja)
- **Email:** [omraja451@gmail.com](mailto:omraja451@gmail.com)
- **Phone:** [+91 87577 10585](tel:+918757710585)
- **Live app:** [agency-manager-45yd.vercel.app](https://agency-manager-45yd.vercel.app/)

## Technology

- **Frontend:** React 19, Vite 7, and CSS.
- **Backend:** Node.js (20 or later), Express 5, and Mongoose 9.
- **Database:** MongoDB. The data model scopes business records to an agency.
- **Production serving:** Vite builds the frontend into `frontend/dist`; Express serves that build and the API from the same origin.

Money is displayed in Indian rupees. The API stores monetary amounts as integer paise (for example, `1250` means ₹12.50). API dates use ISO 8601 timestamps.

## Current limitations

This version is designed around an agency owner account. Staff invitations and role management, returns, tax configuration, supplier payment accounting, and offline transaction posting are not included. Browser-saved drafts are not server backups and are not shared between devices. The PWA service worker does not cache private API responses or support offline transaction posting.

For the current data model and API design notes, see [the agency management design](docs/agency-management-design.md).
