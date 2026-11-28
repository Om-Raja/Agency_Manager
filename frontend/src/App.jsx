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
const quantityValue = value => { const s=String(value||"").trim(); if(/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(s)){const [a,b]=s.split("/").map(Number);return b?a/b:NaN;} return Number(s); };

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
  useEffect(() => { const bill = event => setModal({ kind: "bill-detail", id: event.detail }); const customer = event => setModal({ kind: "customer-detail", id: event.detail }); window.addEventListener("open-bill", bill); window.addEventListener("open-customer", customer); return () => { window.removeEventListener("open-bill", bill); window.removeEventListener("open-customer", customer); }; }, []);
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
  const title = page === "bill-create" ? "Create bill" : navItems.find(item => item[0] === page)?.[2] || "Overview";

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
        {busy && !data.me ? <div className="loading">Loading your workspace…</div> : <Page page={page} data={data} setPage={setPage} openModal={setModal} reload={reload} notify={notify} token={token} onBillSaved={async()=>{setPage("bills");await reload();notify("Bill saved successfully.");}} />}
      </section>
    </div>
    {modal && <ActionModal type={modal} data={data} onClose={() => setModal(null)} onSaved={saved} token={token} />}
    <Toast message={toast} />
  </>;
}

function Page({ page, data, setPage, openModal, reload, notify, token, onBillSaved }) {
  if (page === "bill-create") return <BillComposer data={data} token={token} onClose={() => setPage("bills")} onSaved={onBillSaved} />;
  if (page === "dashboard") {
    const stock = data.products.filter(product=>product.isActive).reduce((sum, product) => sum + (product.availableQuantity || 0), 0);
    const due = data.bills.filter(bill => bill.status === "posted").reduce((sum, bill) => sum + (bill.balancePaise || 0), 0);
    return <><div className="cards">
      <Metric label="Active products" value={data.products.filter(p=>p.isActive).length} note="In your catalog"/><Metric label="Units in stock" value={stock.toLocaleString("en-IN")} note="Unexpired inventory"/><Metric label="Customers" value={data.customers.length} note="Active accounts"/><Metric label="Customer balance" value={money(due)} note="Outstanding on bills"/>
    </div><ExpiryPanel notify={notify}/><Section title="Recent bills"><button className="btn secondary" onClick={() => setPage("bills")}>View all bills</button></Section><BillTable rows={data.bills.slice(0, 8)}/><Section title="Consumption-based order suggestions"><button className="btn secondary" onClick={() => setPage("orderbook")}>Open order book</button></Section><ProductTable rows={data.products.filter(product => product.isActive && product.lowStock).slice(0, 8)} onOpen={id => openModal({ kind: "product-detail", id })}/></>;
  }
  if (page === "products") return <ProductsPage data={data} openModal={openModal} reload={reload}/>;
  if (page === "customers") return <CustomersPage data={data} openModal={openModal}/>;
  if (page === "bills") return <><Section title="Sales and invoices"><button className="btn" onClick={() => setPage("bill-create")}>+ Create bill</button></Section><BillTable rows={data.bills}/></>;
  if (page === "purchases") return <><Section title="Stock receipts"><button className="btn" onClick={() => openModal({ kind: "purchase" })}>+ Receive stock</button></Section><PurchaseTable rows={data.purchases}/></>;
  if (page === "orderbook") return <OrderBook notify={notify} openPurchase={() => setPage("purchases")}/>;
  return <><Section title="Consumption history"><button className="btn" onClick={() => openModal({ kind: "consumption" })}>+ Record consumption</button></Section><p className="muted" style={{ fontSize: 13 }}>Daily totals by product, based on the date entered when consumption is recorded.</p><ConsumptionTable rows={data.consumption}/></>;
}
function Metric({ label, value, note }) { return <div className="card"><div className="label">{label}</div><strong>{value}</strong><small>{note}</small></div>; }
function Section({ title, children }) { return <div className="section-head"><h2>{title}</h2><div className="toolbar">{children}</div></div>; }
function ExpiryTable({ rows, months }) { return <TableShell><thead><tr><th>Product</th><th>Type</th><th>Size</th><th>Batch</th><th>Expiry</th><th>Quantity</th></tr></thead><tbody>{rows.map(b => <tr key={b._id}><td><strong>{b.product.name}</strong></td><td>{b.product.type?.replaceAll("_"," ")||"—"}</td><td>{b.product.size||"—"}</td><td>{b.batchNumber}</td><td>{date(b.expiryDate)}</td><td>{b.quantityOnHand}</td></tr>)}{!rows.length && <EmptyRow columns={6}>No products expire in the next {months} month(s).</EmptyRow>}</tbody></TableShell>; }
function ExpiryPanel({ notify }) { const [months, setMonths] = useState(2); const [rows, setRows] = useState([]); const [showAll, setShowAll] = useState(false); useEffect(() => { request(`/reports/expiring?months=${months}`, sessionStorage.getItem(TOKEN_KEY)).then(x => setRows(x.products || [])).catch(e => notify(e.message)); }, [months,notify]); return <><Section title="Products nearing expiry"><label className="field">Alert window<select className="input" value={months} onChange={e => setMonths(Number(e.target.value))}><option value="1">1 month</option><option value="2">2 months</option><option value="3">3 months</option></select></label><button className="btn secondary" onClick={() => setShowAll(true)}>View full list</button></Section><ExpiryTable rows={rows.slice(0,10)} months={months}/>{showAll&&<div className="modal-back" onMouseDown={e=>e.target===e.currentTarget&&setShowAll(false)}><section className="modal expiry-modal"><h2>All products expiring within {months} month{months===1?"":"s"}</h2><ExpiryTable rows={rows} months={months}/><div className="actions"><button className="btn" onClick={()=>setShowAll(false)}>Close</button></div></section></div>}</>; }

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
function ProductTable({ rows, onOpen }) { const entries=rows.flatMap(product => (product.stockBatches?.length ? product.stockBatches : [null]).map(batch=>({product,batch}))); return <TableShell><thead><tr><th>Product</th><th>Form</th><th>Product status</th><th>Batch</th><th>Expiry</th><th>Batch stock</th><th>MRP</th><th>Sell price</th><th>Reorder at</th><th>Stock status</th></tr></thead><tbody>{entries.length ? entries.map(({product,batch},index) => <tr key={`${product._id}-${batch?._id||index}`} className="product-row" onClick={() => onOpen?.(product._id)}><td><strong>{product.name}</strong><br/><span className="muted">{product.composition || product.size || ""}</span></td><td>{product.type}</td><td><span className={`pill ${product.isActive?"active-badge":"inactive-badge"}`}>{product.isActive?"Active":"Inactive"}</span></td><td>{batch?.batchNumber || "—"}</td><td>{batch ? date(batch.expiryDate) : "—"}</td><td>{batch?.quantityOnHand || 0}</td><td>{batch ? money(batch.mrpPaise) : "—"}</td><td>{batch ? money(batch.sellPricePaise) : "—"}</td><td>{product.reorderLevel || 0}</td><td><span className={`pill ${product.lowStock || (batch && new Date(batch.expiryDate)<new Date()) ? "warn" : ""}`}>{batch && new Date(batch.expiryDate)<new Date() ? "Expired" : product.lowStock ? "Reorder" : batch ? "In stock" : "No stock"}</span></td></tr>) : <EmptyRow columns={10}>No products yet. Add a product, then receive stock to add inventory.</EmptyRow>}</tbody></TableShell>; }
function CustomerTable({ rows }) { return <TableShell><thead><tr><th>Customer</th><th>Phone</th><th>Email</th><th>Location</th><th>Since</th></tr></thead><tbody>{rows.length ? rows.map(customer => <tr key={customer._id} className="product-row" onClick={() => window.dispatchEvent(new CustomEvent("open-customer", { detail: customer._id }))}><td><strong>{customer.name}</strong></td><td>{customer.phone || "—"}</td><td>{customer.email || "—"}</td><td>{customer.address || "—"}</td><td>{date(customer.createdAt)}</td></tr>) : <EmptyRow columns={5}>No customers added yet.</EmptyRow>}</tbody></TableShell>; }
function BillTable({ rows }) { return <TableShell><thead><tr><th>Bill</th><th>Date</th><th>Customer</th><th>Total</th><th>Balance</th><th>Status</th></tr></thead><tbody>{rows.length ? rows.map(bill => <tr key={bill._id} className="product-row" onClick={() => window.dispatchEvent(new CustomEvent("open-bill", { detail: bill._id }))}><td><strong>#{bill.documentNumber}</strong></td><td>{date(bill.issuedAt)}</td><td>{bill.customerSnapshot?.name || "Walk-in"}</td><td>{money(bill.totalPaise)}</td><td>{money(bill.balancePaise)}</td><td><span className={`pill ${bill.status === "void" ? "warn" : ""}`}>{bill.status}</span></td></tr>) : <EmptyRow columns={6}>No bills yet.</EmptyRow>}</tbody></TableShell>; }
function PurchaseTable({ rows }) { return <TableShell><thead><tr><th>Receipt</th><th>Date</th><th>Dealer</th><th>Items</th><th>Cost</th><th>Status</th></tr></thead><tbody>{rows.length ? rows.map(item => <tr key={item._id}><td><strong>#{item.documentNumber}</strong></td><td>{date(item.issuedAt)}</td><td>{item.dealerSnapshot?.name || "—"}</td><td>{item.items.length}</td><td>{money(item.totalPaise)}</td><td><span className="pill">{item.status}</span></td></tr>) : <EmptyRow columns={6}>No purchases recorded yet.</EmptyRow>}</tbody></TableShell>; }
function ConsumptionTable({ rows }) { return <TableShell><thead><tr><th>Date</th><th>Product</th><th>Quantity consumed (all batches)</th></tr></thead><tbody>{rows.length ? rows.map((row, index) => <tr key={`${row.productId || row.productName}-${row.date}-${index}`}><td>{date(`${row.date}T12:00:00`)}</td><td><strong>{row.productName || "Unmatched product"}</strong></td><td>{row.quantity}</td></tr>) : <EmptyRow columns={3}>No consumption recorded in the last 90 days.</EmptyRow>}</tbody></TableShell>; }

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
  if (type.kind === "product-detail") return <ProductDetail id={type.id} token={token} onClose={onClose} onSaved={onSaved} onEdit={id => { onClose(); window.dispatchEvent(new CustomEvent("edit-product", { detail: id })); }} />;
  if (type.kind === "bill-detail") return <BillDetail id={type.id} token={token} onClose={onClose} onSaved={onSaved}/>;
  if (type.kind === "customer-detail") return <CustomerDetail id={type.id} token={token} onClose={onClose}/>;
  if (type.kind === "consumption") return <BulkConsumptionComposer data={data} token={token} onClose={onClose} onSaved={onSaved}/>;
  const save = async form => {
    const values = Object.fromEntries(form);
    if (type.kind === "product") await send("/products/bulk", token, { products: [{ ...values, reorderLevel: Number(values.reorderLevel || 0) }] });
    if (type.kind === "customer") await send("/customers", token, values);
    if (type.kind === "purchase") await send("/purchases", token, { items: [{ productId: values.productId, batchNumber: values.batchNumber, expiryDate: values.expiryDate, quantity: Number(values.quantity), unitCostPaise: Math.round(Number(values.cost) * 100), mrpPaise: Math.round(Number(values.mrp) * 100), sellPricePaise: Math.round(Number(values.sell) * 100) }] });
    if (type.kind === "consumption") await send("/consumptions", token, { productId: values.productId, quantity: Number(values.quantity), occurredAt: new Date(`${values.occurredAt}T12:00:00+05:30`).toISOString(), reason: values.reason });
    await onSaved();
  };
  const products = data.products.filter(p => p.isActive);
  return <Modal title={{ product: "Add product", customer: "Add customer", purchase: "Receive stock", bill: "Create bill", consumption: "Record consumption" }[type.kind]} onClose={onClose} onSubmit={save}>
    {type.kind === "product" && <><Field label="Product name" name="name" required/><label className="field">Form<select className="input" name="type">{productTypes.map(value => <option key={value} value={value}>{value.replaceAll("_", " ")}</option>)}</select></label><Field label="Composition" name="composition"/><Field label="Size / unit" name="size"/><Field label="Strip size (tablets/capsules)" name="stripSize" type="number" min="1"/><Field label="Reorder level" name="reorderLevel" type="number" min="0" defaultValue="0"/></>}
    {type.kind === "customer" && <><Field label="Full name" name="name" required/><Field label="Phone" name="phone" type="tel"/><Field label="Alternate phone" name="alternatePhone" type="tel"/><Field label="Email" name="email" type="email"/><label className="field full">Address<textarea className="input" name="address" rows="2"/></label><Field label="WhatsApp" name="whatsapp" type="tel"/></>}
    {type.kind === "purchase" && <><SelectField label="Product" name="productId" options={products.map(p => [p._id, p.name])} required/><Field label="Batch number" name="batchNumber" required/><Field label="Expiry date" name="expiryDate" type="date" required/><Field label="Quantity" name="quantity" type="number" min="1" required/><Field label="Unit cost (₹)" name="cost" type="number" min="0" step="0.01" required/><Field label="MRP (₹)" name="mrp" type="number" min="0" step="0.01" required/><Field label="Sell price (₹)" name="sell" type="number" min="0" step="0.01" required/></>}
    {type.kind === "consumption" && <><SelectField label="Product" name="productId" options={products.map(p => [p._id, p.name])} required/><Field label="Date consumed" name="occurredAt" type="date" defaultValue={new Date().toISOString().slice(0, 10)} required/><Field label="Quantity" name="quantity" type="number" min="1" required/><label className="field full">Reason<input className="input" name="reason" placeholder="Internal use, damaged, sample…"/></label></>}
  </Modal>;
}

function BillComposer({ data, token, onClose, onSaved }) {
  const products = data.products.filter(p => p.isActive);
  const [customerId, setCustomerId] = useState(""); const [lines, setLines] = useState([{ productId: "", batchId: "", quantity: "1", price: "0" }]); const [discount, setDiscount] = useState("0"); const [paid, setPaid] = useState("0"); const [busy, setBusy] = useState(false);
  const updateLine = (i, changes) => setLines(old => old.map((line, n) => n === i ? { ...line, ...changes } : line));
  const batchFor = (line, batchId = line.batchId) => products.find(p => p._id === line.productId)?.eligibleBatches?.find(b => b._id === batchId);
  const linePrice = (batch, forCustomer = customerId) => (((forCustomer ? batch?.sellPricePaise : batch?.mrpPaise) || 0) / 100).toFixed(2);
  const choose = (i, id) => { const product = products.find(p => p._id === id); const used = new Set(lines.filter((_,n)=>n!==i).map(l=>l.batchId).filter(Boolean)); const batch = product?.eligibleBatches?.find(b=>!used.has(b._id)); updateLine(i, { productId:id, batchId:batch?._id||"", price:linePrice(batch) }); };
  const total = Math.max(0, lines.reduce((sum, l) => sum + quantityValue(l.quantity) * Number(l.price || 0), 0) - Number(discount || 0));
  async function submit(e) { e.preventDefault(); const lineKeys=lines.map(l=>`${l.productId}:${l.batchId}`); if(lines.some(l=>!l.productId||!l.batchId)||new Set(lineKeys).size!==lineKeys.length){window.dispatchEvent(new CustomEvent("app-toast",{detail:"Select a distinct batch for each product line."}));return;} setBusy(true); try { await send("/bills", token, { customerId: customerId || null, items: lines.map(l => ({ productId: l.productId, batchId:l.batchId, quantity: quantityValue(l.quantity), unitPricePaise: Math.round(Number(l.price) * 100) })), discountPaise: Math.round(Number(discount) * 100), paidPaise: Math.round(Number(paid) * 100) }); await onSaved(); } catch (e) { window.dispatchEvent(new CustomEvent("app-toast", { detail: e.message })); } finally { setBusy(false); } }
  return <form className="panel bill-editor" onSubmit={submit}><h2>Create bill</h2><div className="form-grid"><label className="field full">Customer<select className="input" value={customerId} onChange={e => { const next=e.target.value; setCustomerId(next); setLines(ls => ls.map(l => ({ ...l, price: linePrice(batchFor(l),next) }))); }}><option value="">Walk-in customer</option>{data.customers.map(c => <option key={c._id} value={c._id}>{c.name}</option>)}</select></label>
    {lines.map((line, i) => { const product=products.find(p=>p._id===line.productId); const usedElsewhere=new Set(lines.filter((_,n)=>n!==i).map(l=>l.batchId).filter(Boolean)); const batches=product?.eligibleBatches||[]; return <div className="panel full form-grid bill-line" key={i}><label className="field full">Product<select className="input" value={line.productId} required onChange={e => choose(i, e.target.value)}><option value="">Select product</option>{products.map(p => {const free=(p.eligibleBatches||[]).some(b=>!usedElsewhere.has(b._id));return <option key={p._id} value={p._id} disabled={!free}>{p.name} · {p.availableQuantity || 0} stock{p.stripSize ? ` · strip size ${p.stripSize}` : ""}{!free?" · no other batch available":""}</option>;})}</select></label>{product&&<label className="field full">Batch<select className="input" value={line.batchId} required onChange={e=>{const batch=batches.find(b=>b._id===e.target.value);updateLine(i,{batchId:e.target.value,price:linePrice(batch)});}}><option value="">Select batch</option>{batches.map(b=><option key={b._id} value={b._id} disabled={usedElsewhere.has(b._id)}>{b.batchNumber} · expires {date(b.expiryDate)} · {b.quantityOnHand} available</option>)}</select></label>}<Field label="Quantity (fraction allowed, e.g. 10/15)" name={`qty-${i}`} type="text" required value={line.quantity} onChange={e => updateLine(i, {quantity:e.target.value})}/><Field label="Unit price (₹)" name={`price-${i}`} type="number" min="0" step="0.01" required value={line.price} onChange={e => updateLine(i, {price:e.target.value})}/>{lines.length > 1 && <button type="button" className="btn secondary" onClick={() => setLines(ls => ls.filter((_, n) => n !== i))}>Remove line</button>}</div>; })}<div className="full"><button type="button" className="btn secondary" onClick={() => setLines(ls => [...ls, { productId: "", batchId:"", quantity: "1", price: "0" }])}>+ Add product</button></div><Field label="Discount (₹)" name="discount" type="number" min="0" step="0.01" value={discount} onChange={e => setDiscount(e.target.value)}/><Field label="Paid now (₹)" name="paid" type="number" min="0" step="0.01" value={paid} onChange={e => setPaid(e.target.value)}/><div className="full"><strong>Bill total: {money(Math.round(total * 100))}</strong></div></div><div className="actions"><button type="button" className="btn secondary" onClick={onClose}>Cancel</button><button className="btn" disabled={busy}>{busy ? "Saving…" : "Save bill"}</button></div></form>;
}
function BulkConsumptionComposer({data,token,onClose,onSaved}) { const [rows,setRows]=useState([{productId:"",quantity:"1"}]);const [day,setDay]=useState(new Date().toISOString().slice(0,10));const [busy,setBusy]=useState(false);async function submit(e){e.preventDefault();setBusy(true);try{await send("/consumptions/bulk",token,{items:rows.map(x=>({productId:x.productId,quantity:Number(x.quantity)})),occurredAt:new Date(`${day}T12:00:00+05:30`).toISOString(),reason:"Rush-time stock update"});await onSaved();}catch(x){window.dispatchEvent(new CustomEvent("app-toast",{detail:x.message}));}finally{setBusy(false);}}return <div className="modal-back"><form className="modal" onSubmit={submit}><h2>Record consumption</h2><div className="form-grid"><Field label="Date consumed" name="date" type="date" value={day} onChange={e=>setDay(e.target.value)} required/>{rows.map((r,i)=><div className="full form-grid" key={i}><label className="field full">Product<select className="input" required value={r.productId} onChange={e=>setRows(old=>old.map((x,n)=>n===i?{...x,productId:e.target.value}:x))}><option value="">Select product</option>{data.products.filter(p=>p.isActive).map(p=><option key={p._id} value={p._id}>{p.name} · {p.availableQuantity} stock</option>)}</select></label><Field label="Quantity" name={`quantity-${i}`} type="number" min="0.001" step="any" required value={r.quantity} onChange={e=>setRows(old=>old.map((x,n)=>n===i?{...x,quantity:e.target.value}:x))}/>{rows.length>1&&<button type="button" className="btn secondary" onClick={()=>setRows(old=>old.filter((_,n)=>n!==i))}>Remove</button>}</div>)}<button type="button" className="btn secondary" onClick={()=>setRows(old=>[...old,{productId:"",quantity:"1"}])}>+ Add product</button></div><div className="actions"><button className="btn secondary" type="button" onClick={onClose}>Cancel</button><button className="btn" disabled={busy}>{busy?"Saving…":"Save consumption"}</button></div></form></div>; }
function BillDetail({ id, token, onClose, onSaved }) { const [bill, setBill] = useState(null); useEffect(() => { request(`/bills/${id}`, token).then(setBill); }, [id, token]); if (!bill) return <div className="modal-back"><section className="modal">Loading bill…</section></div>; async function remove() { if (!window.confirm(`Delete bill #${bill.documentNumber}? Stock will be restored.`)) return; await send(`/bills/${id}/void`, token, { reason: "Deleted by owner" }); await onSaved(); } return <div className="modal-back"><section className="modal"><h2>Bill #{bill.documentNumber}</h2><p>{date(bill.issuedAt)} · {bill.customerSnapshot?.name || "Walk-in"}</p>{bill.items.map((x,i)=><p key={i}>{x.name} × {x.quantity} · {money(x.lineTotalPaise)}</p>)}<hr/><p>Total {money(bill.totalPaise)} · Paid {money(bill.paidPaise)} · Credit {money(bill.balancePaise)}</p><div className="actions"><button className="btn secondary" onClick={() => window.print()}>Export / Print PDF</button>{bill.status === "posted" && <button className="btn secondary" onClick={remove}>Delete bill</button>}<button className="btn" onClick={onClose}>Done</button></div></section></div>; }
function CustomerDetail({ id, token, onClose }) { const [customer, setCustomer] = useState(null); const load=useCallback(()=>request(`/customers/${id}`, token).then(setCustomer),[id,token]); useEffect(() => { load(); }, [load]); async function edit(){ const name=window.prompt("Customer name",customer.name); if(name===null)return; const phone=window.prompt("Phone",customer.phone||""); if(phone===null)return; await request(`/customers/${id}`,token,{method:"PATCH",body:JSON.stringify({name,phone})}); await load(); } async function remove(){if(!window.confirm(`Deactivate ${customer.name}?`))return; await request(`/customers/${id}`,token,{method:"DELETE"}); onClose();} return <div className="modal-back"><section className="modal"><h2>{customer?.name || "Customer details"}</h2>{customer && <><p>{customer.phone || "No phone"} · {customer.address}</p><p>Credit remaining: <strong>{money(customer.creditBalancePaise)}</strong></p><p>Last visited: {customer.lastVisitedAt ? `${date(customer.lastVisitedAt)} (${customer.daysSinceVisit} days ago)` : "No visits recorded"}</p><h3>Recent bills</h3>{customer.recentBills?.map(b => <p key={b._id}>#{b.documentNumber} · {date(b.issuedAt)} · {money(b.totalPaise)} · due {money(b.balancePaise)}</p>)}</>}<div className="actions">{customer && <><button className="btn secondary" onClick={edit}>Edit customer</button><button className="btn secondary" onClick={remove}>Delete customer</button></>}<button className="btn" onClick={onClose}>Done</button></div></section></div>; }
function SelectField({ label, name, options, required }) { return <label className="field full">{label}<select className="input" name={name} required={required}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select></label>; }

function ProductDetail({ id, token, onClose, onSaved }) {
  const [result, setResult] = useState(null); const [error, setError] = useState(""); const [from, setFrom] = useState(new Date(Date.now()-90*86400000).toISOString().slice(0,10)); const [to, setTo] = useState(new Date().toISOString().slice(0,10));
  const load = useCallback(() => request(`/products/${id}/reports/sales?interval=day&from=${encodeURIComponent(new Date(`${from}T00:00:00`).toISOString())}&to=${encodeURIComponent(new Date(`${to}T23:59:59`).toISOString())}`, token).then(setResult).catch(e => setError(e.message)), [id, token, from, to]); useEffect(() => { load(); }, [load]);
  const rows = result?.series || [], max = Math.max(1, ...rows.map(row => row.quantity)), width = 600, height = 190, gap = 5, barWidth = rows.length ? (width - gap * (rows.length - 1)) / rows.length : width;
  async function changeActive(){await request(`/products/${id}`,token,{method:"PATCH",body:JSON.stringify({isActive:!result.product.isActive})});await onSaved();}
  async function editProduct(){const name=window.prompt("Product name",result.product.name);if(name===null)return;const composition=window.prompt("Composition",result.product.composition||"");if(composition===null)return;const r=await request(`/products/${id}`,token,{method:"PATCH",body:JSON.stringify({name,composition})});setResult(old=>({...old,product:{...old.product,...r}}));}
  async function deleteProduct(){if(!window.confirm("Delete this inactive product?"))return;await request(`/products/${id}`,token,{method:"DELETE"});await onSaved();}
  return <div className="modal-back" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section className="modal"><h2>{result?.product.name || "Product details"}</h2>{error ? <p>{error}</p> : !result ? <p className="muted">Loading…</p> : <><p className="muted">{result.product.composition || result.product.type} · {result.availableQuantity} units currently available · reorder at {result.product.reorderLevel} · {result.product.isActive ? "Active" : "Inactive"}</p><div className="toolbar"><label className="field">From<input className="input" type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label><label className="field">To<input className="input" type="date" value={to} onChange={e=>setTo(e.target.value)}/></label></div><div className="panel" style={{ padding: 12 }}><div className="muted" style={{ fontSize: 12, margin: "4px 0 10px" }}>Units sold per day</div><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Product sales chart" style={{ width: "100%", height: "auto" }}><line x1="0" y1="155" x2="600" y2="155" stroke="#e6e5de"/>{rows.map((row, index) => { const h = Math.max(3, row.quantity / max * 145), x = index * (barWidth + gap); return <rect key={row.date} x={x} y={155 - h} width={Math.max(2, barWidth - 2)} height={h} rx="4" fill="#4b8b68"><title>{date(row.date)}: {row.quantity} units</title></rect>; })}</svg>{!rows.length && <div className="empty">No sales in this period.</div>}</div><div className="actions"><button className="btn secondary" onClick={editProduct}>Edit product</button><button className="btn secondary" onClick={changeActive}>{result.product.isActive?"Mark inactive":"Mark active"}</button>{!result.product.isActive&&<button className="btn secondary" onClick={deleteProduct}>Delete product</button>}</div></>}<div className="actions"><button className="btn" onClick={onClose}>Done</button></div></section></div>;
}
