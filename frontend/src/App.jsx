import React, { useCallback, useEffect, useMemo, useState } from "react";

const TOKEN_KEY = "agency-manager-token";
const navItems = [
  ["dashboard", "⌂", "Overview"], ["products", "▦", "Products"], ["customers", "♙", "Customers"],
  ["bills", "▤", "Bills"], ["purchases", "↙", "Purchases"], ["orderbook", "≋", "Order book"], ["consumption", "◷", "Consumption"],
];
const productTypes = ["tablet", "capsule", "syrup", "oral_drop", "eye_ear_drop", "ampoule", "vial", "powder", "water", "cosmetic", "tube", "other"];
const money = paise => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format((paise || 0) / 100);
const date = value => value ? new Date(value).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";
const esc = value => String(value ?? "");

async function request(path, token, options = {}) {
  const response = await fetch(`/api/v1${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...options.headers },
  });
  if (response.status === 204) return null;
  const raw = await response.text();
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; }
  catch {
    if (!response.ok) throw new Error(`API returned HTTP ${response.status}. Check that the backend is running on port 3001 and connected to MongoDB.`);
    throw new Error("API returned an invalid response. Check the backend terminal for errors.");
  }
  if (!response.ok && !body.error) throw new Error(`API returned HTTP ${response.status}. Check that the backend is running on port 3001 and connected to MongoDB.`);
  if (!response.ok) throw Object.assign(new Error(body.error?.message || "Request failed."), { status: response.status });
  return body.data;
}
const send = (path, token, data) => request(path, token, { method: "POST", body: JSON.stringify(data) });

function Auth({ onLogin, notify }) {
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault(); setBusy(true);
    const data = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await send(signup ? "/auth/signup" : "/auth/login", null, data);
      onLogin(result.accessToken);
    } catch (error) { notify(error.message); }
    finally { setBusy(false); }
  }
  return <div className="auth-wrap"><form className="auth-card" onSubmit={submit}>
    <div className="brand" style={{ padding: "0 0 22px", color: "#174c3a" }}>Agency<span>Manager</span></div>
    <h1>{signup ? "Set up your agency" : "Welcome back"}</h1>
    <p>{signup ? "Create an owner account to get started." : "Sign in to manage your business."}</p>
    {signup && <><Field label="Your name" name="name" required /><Field label="Agency name" name="agencyName" required /></>}
    <Field label="Email" name="email" type="email" autoComplete="email" required />
    <Field label="Password" name="password" type="password" minLength={10} autoComplete={signup ? "new-password" : "current-password"} required />
    <button className="btn" disabled={busy}>{busy ? "Please wait…" : signup ? "Create account" : "Sign in"}</button>
    <button className="auth-toggle" type="button" onClick={() => setSignup(!signup)}>{signup ? "Already have an account? Sign in" : "New to Agency Manager? Create an account"}</button>
  </form></div>;
}

function Field({ label, name, type = "text", required = false, ...props }) {
  return <label className="field">{label}<input className="input" name={name} type={type} required={required} {...props} /></label>;
}
function Modal({ title, onClose, onSubmit, children, submitLabel = "Save" }) {
  const [busy, setBusy] = useState(false);
  async function submit(event) { event.preventDefault(); setBusy(true); try { await onSubmit(new FormData(event.currentTarget)); onClose(); } catch (error) { window.dispatchEvent(new CustomEvent("app-toast", { detail: error.message })); } finally { setBusy(false); } }
  return <div className="modal-back" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><form className="modal" onSubmit={submit}>
    <h2>{title}</h2><div className="form-grid">{children}</div><div className="actions"><button type="button" className="btn secondary" onClick={onClose}>Cancel</button><button className="btn" disabled={busy}>{busy ? "Saving…" : submitLabel}</button></div>
  </form></div>;
}
function Toast({ message }) { return <div id="toast" className={message ? "show" : ""} role="status">{message}</div>; }
function TableShell({ children }) { return <div className="panel table-wrap"><table className="table">{children}</table></div>; }
function EmptyRow({ columns, children }) { return <tr><td colSpan={columns} className="empty">{children}</td></tr>; }

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY));
  const [page, setPage] = useState("dashboard");
  const [data, setData] = useState({ products: [], customers: [], bills: [], purchases: [], consumption: [], me: null });
  const [modal, setModal] = useState(null);
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);

  const notify = useCallback(message => { setToast(message); window.setTimeout(() => setToast(""), 2600); }, []);
  useEffect(() => { const listener = event => notify(event.detail); window.addEventListener("app-toast", listener); return () => window.removeEventListener("app-toast", listener); }, [notify]);
  const reload = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    try {
      const from = encodeURIComponent(new Date(Date.now() - 90 * 86400000).toISOString());
      const [me, products, customers, bills, purchases, consumption] = await Promise.all([
        request("/auth/me", token), request("/products?limit=100", token), request("/customers?limit=100", token),
        request("/bills?limit=100", token), request("/purchases?limit=100", token), request(`/reports/consumption?from=${from}`, token),
      ]);
      setData({ me, products: products || [], customers: customers || [], bills: bills || [], purchases: purchases || [], consumption: consumption || [] });
    } catch (error) {
      notify(error.message);
      if (error.status === 401) logout();
    } finally { setBusy(false); }
  }, [token, notify]);
  useEffect(() => { if (token) { sessionStorage.setItem(TOKEN_KEY, token); reload(); } else sessionStorage.removeItem(TOKEN_KEY); }, [token, reload]);
  function logout() { setToken(null); setData({ products: [], customers: [], bills: [], purchases: [], consumption: [], me: null }); }
  async function saved() { setModal(null); await reload(); notify("Saved successfully."); }
  const title = navItems.find(item => item[0] === page)?.[2] || "Overview";

  if (!token) return <><Auth onLogin={setToken} notify={notify} /><Toast message={toast} /></>;
  return <>
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">Agency<span>Manager</span></div><div className="nav-label">Workspace</div>
        {navItems.map(([key, icon, label]) => <button key={key} className={`nav ${page === key ? "active" : ""}`} onClick={() => setPage(key)}><i>{icon}</i>{label}</button>)}
        <div className="sidebar-foot">{esc(data.me?.user?.name || "Agency owner")}<br/><span>{esc(data.me?.agency?.name || "")}</span><br/><button onClick={async () => { try { await request("/auth/logout", token, { method: "POST" }); } finally { logout(); } }}>Sign out ↗</button></div>
      </aside>
      <section className="main">
        <header className="top"><div><div className="eyebrow">{esc(data.me?.agency?.name || "Your agency")}</div><h1>{title}</h1></div><div className="date">{new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</div></header>
        {busy && !data.me ? <div className="loading">Loading your workspace…</div> : <Page page={page} data={data} setPage={setPage} openModal={setModal} reload={reload} notify={notify} />}
      </section>
    </div>
    {modal && <ActionModal type={modal} data={data} onClose={() => setModal(null)} onSaved={saved} token={token} />}
    <Toast message={toast} />
  </>;
}

function Page({ page, data, setPage, openModal, reload, notify }) {
  if (page === "dashboard") {
    const stock = data.products.reduce((sum, product) => sum + (product.availableQuantity || 0), 0);
    const due = data.bills.filter(bill => bill.status === "posted").reduce((sum, bill) => sum + (bill.balancePaise || 0), 0);
    return <><div className="cards">
      <Metric label="Active products" value={data.products.length} note="In your catalog"/><Metric label="Units in stock" value={stock.toLocaleString("en-IN")} note="Unexpired inventory"/><Metric label="Customers" value={data.customers.length} note="Active accounts"/><Metric label="Customer balance" value={money(due)} note="Outstanding on bills"/>
    </div><Section title="Recent bills"><button className="btn secondary" onClick={() => setPage("bills")}>View all bills</button></Section><BillTable rows={data.bills.slice(0, 8)}/><Section title="Consumption-based order suggestions"><button className="btn secondary" onClick={() => setPage("orderbook")}>Open order book</button></Section><ProductTable rows={data.products.filter(product => product.lowStock).slice(0, 8)} onOpen={id => openModal({ kind: "product-detail", id })}/></>;
  }
  if (page === "products") return <ProductsPage data={data} openModal={openModal} reload={reload}/>;
  if (page === "customers") return <CustomersPage data={data} openModal={openModal}/>;
  if (page === "bills") return <><Section title="Sales and invoices"><button className="btn" onClick={() => openModal({ kind: "bill" })}>+ Create bill</button></Section><BillTable rows={data.bills}/></>;
  if (page === "purchases") return <><Section title="Stock receipts"><button className="btn" onClick={() => openModal({ kind: "purchase" })}>+ Receive stock</button></Section><PurchaseTable rows={data.purchases}/></>;
  if (page === "orderbook") return <OrderBook notify={notify} openPurchase={() => setPage("purchases")}/>;
  return <><Section title="Consumption history"><button className="btn" onClick={() => openModal({ kind: "consumption" })}>+ Record consumption</button></Section><p className="muted" style={{ fontSize: 13 }}>Daily totals by product, based on the date entered when consumption is recorded.</p><ConsumptionTable rows={data.consumption}/></>;
}
function Metric({ label, value, note }) { return <div className="card"><div className="label">{label}</div><strong>{value}</strong><small>{note}</small></div>; }
function Section({ title, children }) { return <div className="section-head"><h2>{title}</h2><div className="toolbar">{children}</div></div>; }

function ProductsPage({ data, openModal, reload }) {
  const [query, setQuery] = useState("");
  const rows = useMemo(() => data.products.filter(product => product.name.toLowerCase().includes(query.toLowerCase())), [data.products, query]);
  return <><Section title="Inventory catalog"><input className="input search" placeholder="Search products" value={query} onChange={event => setQuery(event.target.value)}/><button className="btn" onClick={() => openModal({ kind: "product" })}>+ Add product</button><button className="btn secondary" onClick={() => openModal({ kind: "purchase" })}>Receive stock</button></Section><ProductTable rows={rows} onOpen={id => openModal({ kind: "product-detail", id })}/></>;
}
function CustomersPage({ data, openModal }) {
  const [query, setQuery] = useState("");
  const rows = data.customers.filter(customer => customer.name.toLowerCase().includes(query.toLowerCase()) || (customer.phone || "").includes(query));
  return <><Section title="Customer directory"><input className="input search" placeholder="Search customers" value={query} onChange={event => setQuery(event.target.value)}/><button className="btn" onClick={() => openModal({ kind: "customer" })}>+ Add customer</button></Section><CustomerTable rows={rows}/></>;
}
function ProductTable({ rows, onOpen }) { return <TableShell><thead><tr><th>Product</th><th>Form</th><th>Available</th><th>Reorder at</th><th>Stock status</th></tr></thead><tbody>{rows.length ? rows.map(product => <tr key={product._id} className="product-row" onClick={() => onOpen?.(product._id)}><td><strong>{product.name}</strong><br/><span className="muted">{product.composition || product.size || ""}</span></td><td>{product.type}</td><td>{product.availableQuantity || 0}</td><td>{product.reorderLevel || 0}</td><td><span className={`pill ${product.lowStock ? "warn" : ""}`}>{product.lowStock ? "Reorder" : "In stock"}</span></td></tr>) : <EmptyRow columns={5}>No products yet. Add a product, then receive stock to add inventory.</EmptyRow>}</tbody></TableShell>; }
function CustomerTable({ rows }) { return <TableShell><thead><tr><th>Customer</th><th>Phone</th><th>Email</th><th>Location</th><th>Since</th></tr></thead><tbody>{rows.length ? rows.map(customer => <tr key={customer._id}><td><strong>{customer.name}</strong></td><td>{customer.phone || "—"}</td><td>{customer.email || "—"}</td><td>{customer.address || "—"}</td><td>{date(customer.createdAt)}</td></tr>) : <EmptyRow columns={5}>No customers added yet.</EmptyRow>}</tbody></TableShell>; }
function BillTable({ rows }) { return <TableShell><thead><tr><th>Bill</th><th>Date</th><th>Customer</th><th>Total</th><th>Balance</th><th>Status</th></tr></thead><tbody>{rows.length ? rows.map(bill => <tr key={bill._id}><td><strong>#{bill.documentNumber}</strong></td><td>{date(bill.issuedAt)}</td><td>{bill.customerSnapshot?.name || "Walk-in"}</td><td>{money(bill.totalPaise)}</td><td>{money(bill.balancePaise)}</td><td><span className={`pill ${bill.status === "void" ? "warn" : ""}`}>{bill.status}</span></td></tr>) : <EmptyRow columns={6}>No bills yet.</EmptyRow>}</tbody></TableShell>; }
function PurchaseTable({ rows }) { return <TableShell><thead><tr><th>Receipt</th><th>Date</th><th>Dealer</th><th>Items</th><th>Cost</th><th>Status</th></tr></thead><tbody>{rows.length ? rows.map(item => <tr key={item._id}><td><strong>#{item.documentNumber}</strong></td><td>{date(item.issuedAt)}</td><td>{item.dealerSnapshot?.name || "—"}</td><td>{item.items.length}</td><td>{money(item.totalPaise)}</td><td><span className="pill">{item.status}</span></td></tr>) : <EmptyRow columns={6}>No purchases recorded yet.</EmptyRow>}</tbody></TableShell>; }
function ConsumptionTable({ rows }) { return <TableShell><thead><tr><th>Date</th><th>Product</th><th>Quantity consumed</th></tr></thead><tbody>{rows.length ? rows.map((row, index) => <tr key={`${row.productId || row.productName}-${row.date}-${index}`}><td>{date(`${row.date}T12:00:00`)}</td><td><strong>{row.productName || "Unmatched product"}</strong></td><td>{row.quantity}</td></tr>) : <EmptyRow columns={3}>No consumption recorded in the last 90 days.</EmptyRow>}</tbody></TableShell>; }

function OrderBook({ notify, openPurchase }) {
  const [days, setDays] = useState(10); const [rows, setRows] = useState([]); const [loading, setLoading] = useState(false);
  const calculate = useCallback(async horizon => {
    setLoading(true);
    try { setRows(await request(`/reports/order-book?horizonDays=${horizon}&lookbackDays=90`, sessionStorage.getItem(TOKEN_KEY))); }
    catch (error) { notify(error.message); }
    finally { setLoading(false); }
  }, [notify]);
  useEffect(() => { calculate(days); }, []);
  return <><Section title="Suggested purchase quantities"><label className="field">Plan for (days)<input className="input" type="number" min="1" max="365" value={days} onChange={event => setDays(Math.min(365, Math.max(1, Number(event.target.value) || 1)))}/></label><button className="btn" onClick={() => calculate(days)}>Calculate</button><button className="btn secondary" onClick={openPurchase}>Receive stock</button></Section>
    <p className="muted" style={{ fontSize: 13 }}>Average daily consumption over the previous 90 days, projected for {days} days. Current unexpired stock is subtracted.</p>
    <TableShell><thead><tr><th>Product</th><th>Consumed in 90 days</th><th>Average / day</th><th>Required for {days} days</th><th>Available</th><th>Purchase quantity</th></tr></thead><tbody>{loading ? <EmptyRow columns={6}>Calculating from consumption history…</EmptyRow> : rows.length ? rows.map(item => <tr key={item.productId}><td><strong>{item.name}</strong></td><td>{item.consumedInPeriod}</td><td>{item.averageDailyConsumption}</td><td>{item.requiredForHorizon}</td><td>{item.availableQuantity}</td><td><strong>{item.quantityToPurchase}</strong></td></tr>) : <EmptyRow columns={6}>No purchase quantities are needed for this period based on recorded consumption and current stock.</EmptyRow>}</tbody></TableShell>
  </>;
}

function ActionModal({ type, data, token, onClose, onSaved }) {
  if (type.kind === "product-detail") return <ProductDetail id={type.id} token={token} onClose={onClose}/>;
  const save = async form => {
    const values = Object.fromEntries(form);
    if (type.kind === "product") await send("/products/bulk", token, { products: [{ ...values, reorderLevel: Number(values.reorderLevel || 0) }] });
    if (type.kind === "customer") await send("/customers", token, values);
    if (type.kind === "purchase") await send("/purchases", token, { items: [{ productId: values.productId, batchNumber: values.batchNumber, expiryDate: values.expiryDate, quantity: Number(values.quantity), unitCostPaise: Math.round(Number(values.cost) * 100), mrpPaise: Math.round(Number(values.mrp) * 100), sellPricePaise: Math.round(Number(values.sell) * 100) }] });
    if (type.kind === "bill") await send("/bills", token, { customerId: values.customerId || null, items: [{ productId: values.productId, quantity: Number(values.quantity), unitPricePaise: Math.round(Number(values.price) * 100) }], discountPaise: Math.round(Number(values.discount || 0) * 100), paidPaise: Math.round(Number(values.paid || 0) * 100) });
    if (type.kind === "consumption") await send("/consumptions", token, { productId: values.productId, quantity: Number(values.quantity), occurredAt: new Date(`${values.occurredAt}T12:00:00+05:30`).toISOString(), reason: values.reason });
    await onSaved();
  };
  const products = data.products;
  return <Modal title={{ product: "Add product", customer: "Add customer", purchase: "Receive stock", bill: "Create bill", consumption: "Record consumption" }[type.kind]} onClose={onClose} onSubmit={save}>
    {type.kind === "product" && <><Field label="Product name" name="name" required/><label className="field">Form<select className="input" name="type">{productTypes.map(value => <option key={value} value={value}>{value.replaceAll("_", " ")}</option>)}</select></label><Field label="Composition" name="composition"/><Field label="Size / unit" name="size"/><Field label="Reorder level" name="reorderLevel" type="number" min="0" defaultValue="0"/></>}
    {type.kind === "customer" && <><Field label="Full name" name="name" required/><Field label="Phone" name="phone" type="tel"/><Field label="Alternate phone" name="alternatePhone" type="tel"/><Field label="Email" name="email" type="email"/><label className="field full">Address<textarea className="input" name="address" rows="2"/></label><Field label="WhatsApp" name="whatsapp" type="tel"/></>}
    {type.kind === "purchase" && <><SelectField label="Product" name="productId" options={products.map(p => [p._id, p.name])} required/><Field label="Batch number" name="batchNumber" required/><Field label="Expiry date" name="expiryDate" type="date" required/><Field label="Quantity" name="quantity" type="number" min="1" required/><Field label="Unit cost (₹)" name="cost" type="number" min="0" step="0.01" required/><Field label="MRP (₹)" name="mrp" type="number" min="0" step="0.01" required/><Field label="Sell price (₹)" name="sell" type="number" min="0" step="0.01" required/></>}
    {type.kind === "bill" && <><SelectField label="Customer" name="customerId" options={[["", "Walk-in customer"], ...data.customers.map(c => [c._id, c.name])]}/><SelectField label="Product" name="productId" options={products.map(p => [p._id, `${p.name} · ${p.availableQuantity || 0} in stock`])} required/><Field label="Quantity" name="quantity" type="number" min="1" required/><Field label="Unit price (₹)" name="price" type="number" min="0" step="0.01" required/><Field label="Discount (₹)" name="discount" type="number" min="0" step="0.01" defaultValue="0"/><Field label="Paid now (₹)" name="paid" type="number" min="0" step="0.01" defaultValue="0"/></>}
    {type.kind === "consumption" && <><SelectField label="Product" name="productId" options={products.map(p => [p._id, p.name])} required/><Field label="Date consumed" name="occurredAt" type="date" defaultValue={new Date().toISOString().slice(0, 10)} required/><Field label="Quantity" name="quantity" type="number" min="1" required/><label className="field full">Reason<input className="input" name="reason" placeholder="Internal use, damaged, sample…"/></label></>}
  </Modal>;
}
function SelectField({ label, name, options, required }) { return <label className="field full">{label}<select className="input" name={name} required={required}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select></label>; }

function ProductDetail({ id, token, onClose }) {
  const [result, setResult] = useState(null); const [error, setError] = useState("");
  useEffect(() => { request(`/products/${id}/reports/sales?interval=week`, token).then(setResult).catch(e => setError(e.message)); }, [id, token]);
  const rows = result?.series || [], max = Math.max(1, ...rows.map(row => row.quantity)), width = 600, height = 190, gap = 5, barWidth = rows.length ? (width - gap * (rows.length - 1)) / rows.length : width;
  return <div className="modal-back" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section className="modal"><h2>{result?.product.name || "Product details"}</h2>{error ? <p>{error}</p> : !result ? <p className="muted">Loading…</p> : <><p className="muted">{result.product.composition || result.product.type} · {result.availableQuantity} units currently available · reorder at {result.product.reorderLevel}</p><div className="panel" style={{ padding: 12 }}><div className="muted" style={{ fontSize: 12, margin: "4px 0 10px" }}>Units sold per week · last 90 days</div><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Weekly product sales chart" style={{ width: "100%", height: "auto" }}><line x1="0" y1="155" x2="600" y2="155" stroke="#e6e5de"/>{rows.map((row, index) => { const h = Math.max(3, row.quantity / max * 145), x = index * (barWidth + gap); return <rect key={row.date} x={x} y={155 - h} width={Math.max(2, barWidth - 2)} height={h} rx="4" fill="#4b8b68"><title>{date(row.date)}: {row.quantity} units</title></rect>; })}</svg>{!rows.length && <div className="empty">No sales in this period.</div>}</div></>}<div className="actions"><button className="btn" onClick={onClose}>Done</button></div></section></div>;
}
