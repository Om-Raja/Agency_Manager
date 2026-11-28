import { Router } from "express";
import mongoose from "mongoose";
import { Agency, Bill, Batch, Consumption, Customer, Dealer, Payment, Product, Purchase, StockMovement, User } from "./models.js";
import { authenticate, createSession, hashPassword, revokeSession, verifyPassword } from "./auth.js";

const router = Router();
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const agency = req => req.user.agencyId;
const cleanText = v => typeof v === "string" ? v.trim() : "";
const parseDate = v => { const d = new Date(v); if (!v || Number.isNaN(d.getTime())) throw fail(400, "INVALID_DATE", "A valid date is required."); return d; };
const safeLimit = v => Math.min(Math.max(Number.parseInt(v, 10) || 25, 1), 100);
const page = req => ({ limit: safeLimit(req.query.limit), skip: (Math.max(Number.parseInt(req.query.page, 10) || 1, 1) - 1) * safeLimit(req.query.limit) });
const runTransaction = async fn => {
  const session = await mongoose.startSession();
  try { let result; await session.withTransaction(async () => { result = await fn(session); }); return result; }
  finally { await session.endSession(); }
};
const responseList = async (Model, filter, req, sort = { createdAt: -1 }) => {
  const { limit, skip } = page(req);
  const [data, total] = await Promise.all([Model.find(filter).sort(sort).skip(skip).limit(limit).lean(), Model.countDocuments(filter)]);
  return { data, pagination: { page: Math.floor(skip / limit) + 1, limit, total, pages: Math.ceil(total / limit) } };
};
const validObjectId = id => mongoose.isValidObjectId(id);
const amount = (v, label) => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 0) throw fail(400, "INVALID_AMOUNT", `${label} must be a non-negative integer in paise.`); return n; };
const positiveInt = (v, label) => { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) throw fail(400, "INVALID_QUANTITY", `${label} must be a positive whole number.`); return n; };
async function voidPurchase(id, agencyId, reason, session) {
  const purchase = await Purchase.findOne({ _id: id, agencyId, status: "posted" }).session(session); if (!purchase) throw fail(404, "NOT_FOUND", "Posted purchase was not found.");
  for (const item of purchase.items) {
    const batch = await Batch.findOne({ _id: item.batchId, agencyId }).session(session);
    if (!batch || batch.quantityOnHand < item.quantity) throw fail(409, "STOCK_ALREADY_USED", "Purchase cannot be voided because some received stock has already been used.");
    batch.quantityOnHand -= item.quantity; await batch.save({ session });
    await StockMovement.create([{ agencyId, productId: item.productId, batchId: item.batchId, kind: "purchase_return", quantity: -item.quantity, unitCostPaise: item.unitCostPaise, sourceType: "purchase_void", sourceId: purchase._id, notes: reason }], { session });
  }
  purchase.status = "void"; await purchase.save({ session }); return purchase;
}
async function voidBill(id, agencyId, reason, session) {
  const bill = await Bill.findOne({ _id: id, agencyId, status: "posted" }).session(session); if (!bill) throw fail(404, "NOT_FOUND", "Posted bill was not found.");
  for (const item of bill.items) {
    const batch = await Batch.findOne({ _id: item.batchId, agencyId }).session(session); if (!batch) throw fail(409, "BATCH_MISSING", "A bill batch is missing; reconcile stock before voiding.");
    batch.quantityOnHand += item.quantity; await batch.save({ session });
    await StockMovement.create([{ agencyId, productId: item.productId, batchId: item.batchId, kind: "void_reversal", quantity: item.quantity, unitCostPaise: item.unitCostPaise, sourceType: "bill_void", sourceId: bill._id, notes: reason }], { session });
  }
  if (bill.customerId && bill.paidPaise > 0) await Payment.create([{ agencyId, customerId: bill.customerId, billId: bill._id, kind: "refund", amountPaise: bill.paidPaise, method: "other", reference: "Bill void" }], { session });
  await Consumption.deleteMany({ agencyId, sourceType: "bill", sourceId: bill._id }).session(session);
  bill.status = "void"; bill.balancePaise = 0; await bill.save({ session }); return bill;
}

router.get("/health", (req, res) => res.json({ status: "ok" }));

router.post("/auth/signup", async (req, res) => {
  const name = cleanText(req.body.name), email = cleanText(req.body.email).toLowerCase();
  const password = req.body.password, agencyName = cleanText(req.body.agencyName);
  if (!name || !agencyName || !/^\S+@\S+\.\S+$/.test(email) || typeof password !== "string" || password.length < 10 || password.length > 200) throw fail(400, "INVALID_SIGNUP", "Name, agency name, valid email, and a password of 10–200 characters are required.");
  const existing = await User.exists({ email }); if (existing) throw fail(409, "EMAIL_EXISTS", "An account with this email already exists.");
  const created = await runTransaction(async session => {
    const [a] = await Agency.create([{ name: agencyName }], { session });
    const [u] = await User.create([{ agencyId: a._id, name, email, passwordHash: await hashPassword(password), role: "owner" }], { session });
    return { agency: a, user: u };
  });
  const accessToken = await createSession(created.user._id);
  res.status(201).json({ data: { accessToken, tokenType: "Bearer", user: { id: created.user._id, name, email, role: "owner" }, agency: { id: created.agency._id, name: created.agency.name } } });
});

router.post("/auth/login", async (req, res) => {
  const email = cleanText(req.body.email).toLowerCase();
  const user = await User.findOne({ email, isActive: true });
  if (!user || !(await verifyPassword(req.body.password || "", user.passwordHash))) throw fail(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
  const accessToken = await createSession(user._id);
  const a = await Agency.findById(user.agencyId).select("name timezone currency").lean();
  res.json({ data: { accessToken, tokenType: "Bearer", user: { id: user._id, name: user.name, email, role: user.role }, agency: a } });
});

router.use(authenticate);
router.get("/auth/me", async (req, res) => res.json({ data: { user: req.user, agency: await Agency.findById(agency(req)).lean() } }));
router.post("/auth/logout", async (req, res) => { await revokeSession(req); res.status(204).end(); });

// Product catalog and batches
router.post("/products/bulk", async (req, res) => {
  const products = req.body.products;
  if (!Array.isArray(products) || !products.length || products.length > 100) throw fail(400, "INVALID_PRODUCTS", "Provide between 1 and 100 products.");
  const docs = products.map((p, i) => {
    const name = cleanText(p.name); if (!name) throw fail(400, "INVALID_PRODUCT", `Product ${i + 1} requires a name.`);
    return { agencyId: agency(req), name, searchName: name.toLowerCase(), composition: cleanText(p.composition), type: p.type || "other", size: cleanText(p.size), barcode: cleanText(p.barcode), reorderLevel: Math.max(0, Number(p.reorderLevel) || 0) };
  });
  const data = await Product.insertMany(docs, { ordered: false }); res.status(201).json({ data });
});
router.get("/products", async (req, res) => {
  const filter = { agencyId: agency(req) };
  if (req.query.isActive === "true") filter.isActive = true;
  if (req.query.isActive === "false") filter.isActive = false;
  if (req.query.type) filter.type = req.query.type;
  if (req.query.q) filter.searchName = { $regex: `^${String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, $options: "i" };
  const result = await responseList(Product, filter, req, { name: 1 });
  const ids = result.data.map(x => x._id);
  const stocks = await Batch.aggregate([{ $match: { agencyId: agency(req), productId: { $in: ids }, expiryDate: { $gt: new Date() } } }, { $group: { _id: "$productId", available: { $sum: "$quantityOnHand" } } }]);
  const byId = new Map(stocks.map(x => [String(x._id), x.available]));
  const pricing = await Batch.aggregate([{ $match: { agencyId: agency(req), productId: { $in: ids }, expiryDate: { $gt: new Date() }, quantityOnHand: { $gt: 0 } } }, { $sort: { expiryDate: 1 } }, { $group: { _id: "$productId", mrpPaise: { $first: "$mrpPaise" }, sellPricePaise: { $first: "$sellPricePaise" } } }]); const prices = new Map(pricing.map(x => [String(x._id), x]));
  const eligibleBatches = await Batch.find({ agencyId: agency(req), productId: { $in: ids }, expiryDate: { $gt: new Date() }, quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).select("productId batchNumber expiryDate quantityOnHand mrpPaise sellPricePaise").lean(); const batchesByProduct = new Map(); for (const b of eligibleBatches) { const key = String(b.productId); batchesByProduct.set(key, [...(batchesByProduct.get(key) || []), b]); }
  const stockBatches = await Batch.find({ agencyId: agency(req), productId: { $in: ids }, quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).select("productId batchNumber expiryDate quantityOnHand mrpPaise sellPricePaise").lean(); const stockByProduct = new Map(); for (const b of stockBatches) { const key = String(b.productId); stockByProduct.set(key, [...(stockByProduct.get(key) || []), b]); }
  result.data = result.data.map(p => ({ ...p, ...(prices.get(String(p._id)) || {}), eligibleBatches: batchesByProduct.get(String(p._id)) || [], stockBatches: stockByProduct.get(String(p._id)) || [], availableQuantity: byId.get(String(p._id)) || 0, lowStock: (byId.get(String(p._id)) || 0) <= p.reorderLevel }));
  res.json(result);
});
router.get("/products/:id", async (req, res) => {
  if (!validObjectId(req.params.id)) throw fail(400, "INVALID_ID", "Product id is invalid.");
  const product = await Product.findOne({ _id: req.params.id, agencyId: agency(req), isActive: true }).lean();
  if (!product) throw fail(404, "NOT_FOUND", "Product was not found.");
  const batches = await Batch.find({ productId: product._id, agencyId: agency(req), quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).lean();
  res.json({ data: { ...product, batches, availableQuantity: batches.filter(b => b.expiryDate > new Date()).reduce((n, b) => n + b.quantityOnHand, 0) } });
});
router.patch("/products/:id", async (req, res) => {
  const allowed = ["name", "composition", "type", "size", "stripSize", "barcode", "reorderLevel", "isActive"];
  const update = Object.fromEntries(allowed.filter(k => req.body[k] !== undefined).map(k => [k, req.body[k]]));
  if (update.name !== undefined) { update.name = cleanText(update.name); update.searchName = update.name.toLowerCase(); }
  if (update.reorderLevel !== undefined && (!Number.isInteger(Number(update.reorderLevel)) || Number(update.reorderLevel) < 0)) throw fail(400, "INVALID_REORDER_LEVEL", "Reorder level must be a non-negative whole number.");
  const data = await Product.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req) }, { $set: update }, { new: true, runValidators: true });
  if (!data) throw fail(404, "NOT_FOUND", "Product was not found."); res.json({ data });
});
router.post("/products/bulk-archive", async (req, res) => {
  const ids = req.body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !validObjectId(id))) throw fail(400, "INVALID_IDS", "Provide product ids.");
  const result = await Product.updateMany({ _id: { $in: ids }, agencyId: agency(req) }, { $set: { isActive: false } }); res.json({ data: { archived: result.modifiedCount } });
});
router.delete("/products/:id", async (req, res) => { const product = await Product.findOne({ _id: req.params.id, agencyId: agency(req) }); if (!product) throw fail(404, "NOT_FOUND", "Product was not found."); if (product.isActive) throw fail(409, "PRODUCT_ACTIVE", "Deactivate the product before deleting it."); await Product.deleteOne({ _id: product._id, agencyId: agency(req) }); res.status(204).end(); });
router.get("/catalog/suggestions", async (req, res) => {
  const q = cleanText(req.query.q); if (!q) return res.json({ data: [] });
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const data = await Product.find({ agencyId: agency(req), isActive: true, searchName: { $regex: `^${escaped}`, $options: "i" } }).limit(10).select("name type size").lean(); res.json({ data });
});
router.get("/products/:id/batches", async (req, res) => { const data = await Batch.find({ agencyId: agency(req), productId: req.params.id }).sort({ expiryDate: 1 }).lean(); res.json({ data }); });
router.get("/products/:id/reports/sales", async (req, res) => {
  if (!validObjectId(req.params.id)) throw fail(400, "INVALID_ID", "Product id is invalid.");
  const product = await Product.findOne({ _id: req.params.id, agencyId: agency(req) }).select("name reorderLevel composition type isActive").lean(); if (!product) throw fail(404, "NOT_FOUND", "Product was not found.");
  const from = req.query.from ? parseDate(req.query.from) : new Date(Date.now() - 90 * 86400000), to = req.query.to ? parseDate(req.query.to) : new Date();
  const unit = ["day", "week", "month"].includes(req.query.interval) ? req.query.interval : "week";
  const series = await StockMovement.aggregate([{ $match: { agencyId: agency(req), productId: product._id, kind: "sale", occurredAt: { $gte: from, $lte: to } } }, { $group: { _id: { $dateTrunc: { date: "$occurredAt", unit, timezone: "Asia/Kolkata" } }, quantity: { $sum: { $abs: "$quantity" } } } }, { $sort: { _id: 1 } }]);
  const batches = await Batch.find({ agencyId: agency(req), productId: product._id, expiryDate: { $gt: new Date() } }).select("quantityOnHand").lean(); const availableQuantity = batches.reduce((n, b) => n + b.quantityOnHand, 0);
  res.json({ data: { product, from, to, interval: unit, series: series.map(x => ({ date: x._id, quantity: x.quantity })), availableQuantity, requiredQuantity: Math.max(0, product.reorderLevel - availableQuantity) } });
});

// Customers and dealers
router.post("/customers", async (req, res) => {
  const name = cleanText(req.body.name); if (!name) throw fail(400, "INVALID_CUSTOMER", "Customer name is required.");
  const data = await Customer.create({ agencyId: agency(req), name, searchName: name.toLowerCase(), address: cleanText(req.body.address), phone: cleanText(req.body.phone), alternatePhone: cleanText(req.body.alternatePhone), email: cleanText(req.body.email), whatsapp: cleanText(req.body.whatsapp) }); res.status(201).json({ data });
});
router.get("/customers", async (req, res) => {
  const filter = { agencyId: agency(req), isActive: true }; if (req.query.q) filter.searchName = { $regex: `^${String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, $options: "i" };
  res.json(await responseList(Customer, filter, req, { name: 1 }));
});
router.get("/customers/suggestions", async (req, res) => { const q = cleanText(req.query.q); if (!q) return res.json({ data: [] }); const data = await Customer.find({ agencyId: agency(req), isActive: true, searchName: { $regex: `^${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, $options: "i" } }).limit(10).select("name phone").lean(); res.json({ data }); });
router.get("/customers/:id", async (req, res) => { const customer = await Customer.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found."); const [recentBills, totals] = await Promise.all([Bill.find({ agencyId: agency(req), customerId: customer._id, status: "posted" }).sort({ issuedAt: -1 }).limit(10).lean(), Bill.aggregate([{ $match: { agencyId: agency(req), customerId: customer._id, status: "posted" } }, { $group: { _id: null, balancePaise: { $sum: "$balancePaise" } } }])]); res.json({ data: { ...customer, recentBills, creditBalancePaise: totals[0]?.balancePaise || 0, daysSinceVisit: customer.lastVisitedAt ? Math.floor((Date.now() - new Date(customer.lastVisitedAt).getTime()) / 86400000) : null } }); });
router.patch("/customers/:id", async (req, res) => {
  const fields = ["name", "address", "phone", "alternatePhone", "email", "whatsapp"];
  const update = Object.fromEntries(fields.filter(k => req.body[k] !== undefined).map(k => [k, cleanText(req.body[k])])); if (update.name !== undefined) update.searchName = update.name.toLowerCase();
  const data = await Customer.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req), isActive: true }, { $set: update }, { new: true, runValidators: true }); if (!data) throw fail(404, "NOT_FOUND", "Customer was not found."); res.json({ data });
});
router.post("/customers/bulk-archive", async (req, res) => { const ids = req.body.ids; if (!Array.isArray(ids) || !ids.length) throw fail(400, "INVALID_IDS", "Provide customer ids."); const r = await Customer.updateMany({ _id: { $in: ids }, agencyId: agency(req) }, { $set: { isActive: false } }); res.json({ data: { archived: r.modifiedCount } }); });
router.delete("/customers/:id", async (req, res) => { const customer = await Customer.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req), isActive: true }, { $set: { isActive: false } }, { new: true }); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found."); res.json({ data: customer }); });
router.get("/customers/:id/summary", async (req, res) => {
  const customer = await Customer.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found.");
  const from = req.query.from ? parseDate(req.query.from) : new Date(0), to = req.query.to ? parseDate(req.query.to) : new Date();
  const [bills, paymentRows] = await Promise.all([Bill.find({ agencyId: agency(req), customerId: customer._id, status: "posted", issuedAt: { $gte: from, $lte: to } }).select("totalPaise issuedAt").lean(), Payment.aggregate([{ $match: { agencyId: agency(req), customerId: customer._id, occurredAt: { $gte: from, $lte: to } } }, { $group: { _id: "$kind", total: { $sum: "$amountPaise" } } }])]);
  const lifetime = await Bill.aggregate([{ $match: { agencyId: agency(req), customerId: customer._id, status: "posted" } }, { $group: { _id: null, amount: { $sum: "$totalPaise" }, visits: { $sum: 1 }, balance: { $sum: "$balancePaise" } } }]);
  res.json({ data: { customer, period: { bills: bills.length, purchaseTotalPaise: bills.reduce((n, b) => n + b.totalPaise, 0), averagePerVisitPaise: bills.length ? Math.round(bills.reduce((n, b) => n + b.totalPaise, 0) / bills.length) : 0, payments: paymentRows }, lifetime: lifetime[0] || { amount: 0, visits: 0, balance: 0 } } });
});
router.get("/customers/:id/payments", async (req, res) => { const customer = await Customer.exists({ _id: req.params.id, agencyId: agency(req) }); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found."); res.json(await responseList(Payment, { agencyId: agency(req), customerId: req.params.id }, req, { occurredAt: -1 })); });
router.post("/dealers", async (req, res) => { const name = cleanText(req.body.name); if (!name) throw fail(400, "INVALID_DEALER", "Dealer name is required."); const data = await Dealer.create({ agencyId: agency(req), name, address: cleanText(req.body.address), phone: cleanText(req.body.phone) }); res.status(201).json({ data }); });
router.get("/dealers", async (req, res) => res.json(await responseList(Dealer, { agencyId: agency(req), isActive: true }, req, { name: 1 })));

// Purchases receive stock atomically with the purchase record.
router.post("/purchases", async (req, res) => {
  const items = req.body.items; if (!Array.isArray(items) || !items.length) throw fail(400, "INVALID_ITEMS", "At least one purchase line is required.");
  const purchase = await runTransaction(async session => {
    const documentNumber = (await Purchase.findOne({ agencyId: agency(req) }).sort({ documentNumber: -1 }).session(session).select("documentNumber").lean())?.documentNumber + 1 || 1;
    const purchaseId = new mongoose.Types.ObjectId();
    let subtotal = 0; const snapshots = [];
    for (const line of items) {
      const product = await Product.findOne({ _id: line.productId, agencyId: agency(req), isActive: true }).session(session); if (!product) throw fail(400, "INVALID_PRODUCT", "A purchase product is invalid.");
      const quantity = positiveInt(line.quantity, "Quantity"), cost = amount(line.unitCostPaise, "Unit cost"), mrp = amount(line.mrpPaise, "MRP"), sell = amount(line.sellPricePaise, "Sell price"), expiryDate = parseDate(line.expiryDate), batchNumber = cleanText(line.batchNumber);
      if (!batchNumber) throw fail(400, "INVALID_BATCH", "Batch number is required.");
      const batch = await Batch.findOneAndUpdate({ agencyId: agency(req), productId: product._id, batchNumber }, { $setOnInsert: { expiryDate, purchaseUnitCostPaise: cost, mrpPaise: mrp, sellPricePaise: sell }, $inc: { quantityOnHand: quantity } }, { new: true, upsert: true, runValidators: true, session });
      if (batch.expiryDate.getTime() !== expiryDate.getTime()) throw fail(409, "BATCH_EXPIRY_MISMATCH", "Existing batch number has a different expiry date.");
      const lineTotal = quantity * cost; if (!Number.isSafeInteger(lineTotal)) throw fail(400, "AMOUNT_TOO_LARGE", "Purchase total is too large."); subtotal += lineTotal;
      snapshots.push({ productId: product._id, batchId: batch._id, name: product.name, batchNumber, expiryDate, quantity, unitCostPaise: cost, unitPricePaise: sell, mrpPaise: mrp, lineTotalPaise: lineTotal });
      await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "purchase", quantity, unitCostPaise: cost, sourceType: "purchase", sourceId: purchaseId, occurredAt: req.body.purchasedAt ? parseDate(req.body.purchasedAt) : new Date() }], { session });
    }
    const dealer = req.body.dealerId ? await Dealer.findOne({ _id: req.body.dealerId, agencyId: agency(req) }).session(session) : null;
    if (req.body.dealerId && !dealer) throw fail(400, "INVALID_DEALER", "Dealer was not found.");
    const [doc] = await Purchase.create([{ _id: purchaseId, agencyId: agency(req), documentNumber, dealerId: dealer?._id, dealerSnapshot: dealer ? { name: dealer.name, address: dealer.address, phone: dealer.phone } : req.body.dealerSnapshot || {}, status: "posted", items: snapshots, subtotalPaise: subtotal, discountPaise: 0, taxPaise: 0, totalPaise: subtotal, paidPaise: subtotal, balancePaise: 0, issuedAt: req.body.purchasedAt ? parseDate(req.body.purchasedAt) : new Date() }], { session });
    return doc;
  });
  res.status(201).json({ data: purchase });
});
router.get("/purchases", async (req, res) => { const filter = { agencyId: agency(req) }; if (req.query.from || req.query.to) filter.issuedAt = { ...(req.query.from && { $gte: parseDate(req.query.from) }), ...(req.query.to && { $lte: parseDate(req.query.to) }) }; res.json(await responseList(Purchase, filter, req)); });
router.get("/purchases/:id", async (req, res) => { const data = await Purchase.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!data) throw fail(404, "NOT_FOUND", "Purchase was not found."); res.json({ data }); });
router.post("/purchases/:id/void", async (req, res) => { const data = await runTransaction(session => voidPurchase(req.params.id, agency(req), cleanText(req.body.reason), session)); res.json({ data }); });
router.post("/purchases/bulk-void", async (req, res) => {
  const ids = req.body.ids; if (!Array.isArray(ids) || !ids.length || ids.some(id => !validObjectId(id))) throw fail(400, "INVALID_IDS", "Provide purchase ids.");
  const data = await runTransaction(async session => { const result = []; for (const id of ids) result.push(await voidPurchase(id, agency(req), cleanText(req.body.reason), session)); return result; });
  res.json({ data });
});

// Sales consume earliest-expiring eligible stock first. Posted documents are immutable; corrections use voiding.
router.post("/bills", async (req, res) => {
  if (!Array.isArray(req.body.items) || !req.body.items.length) throw fail(400, "INVALID_ITEMS", "At least one bill line is required.");
  const selectedBatches = req.body.items.filter(line => line.batchId).map(line => `${line.productId}:${line.batchId}`); if (new Set(selectedBatches).size !== selectedBatches.length) throw fail(400, "DUPLICATE_BATCH", "A product batch can appear only once on a bill.");
  const bill = await runTransaction(async session => {
    const documentNumber = (await Bill.findOne({ agencyId: agency(req) }).sort({ documentNumber: -1 }).session(session).select("documentNumber").lean())?.documentNumber + 1 || 1;
    const billId = new mongoose.Types.ObjectId();
    const customer = req.body.customerId ? await Customer.findOne({ _id: req.body.customerId, agencyId: agency(req), isActive: true }).session(session) : null;
    if (req.body.customerId && !customer) throw fail(400, "INVALID_CUSTOMER", "Customer was not found.");
    const snapshots = []; let subtotal = 0;
    for (const line of req.body.items) {
      const product = await Product.findOne({ _id: line.productId, agencyId: agency(req), isActive: true }).session(session); if (!product) throw fail(400, "INVALID_PRODUCT", "A bill product is invalid.");
      let remaining = Number(line.quantity); if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 100000) throw fail(400, "INVALID_QUANTITY", "Quantity must be positive.");
      const batchFilter = { agencyId: agency(req), productId: product._id, quantityOnHand: { $gt: 0 }, expiryDate: { $gt: new Date() } }; if (line.batchId) batchFilter._id = line.batchId;
      const batches = await Batch.find(batchFilter).sort({ expiryDate: 1 }).session(session); if (line.batchId && !batches.length) throw fail(400, "INVALID_BATCH", `Selected batch for ${product.name} is unavailable.`);
      const available = batches.reduce((n, b) => n + b.quantityOnHand, 0); if (available < remaining) throw fail(409, "INSUFFICIENT_STOCK", `Insufficient stock for ${product.name}. Available: ${available}.`);
      for (const batch of batches) {
        if (!remaining) break; const qty = Math.min(remaining, batch.quantityOnHand); batch.quantityOnHand -= qty; await batch.save({ session }); remaining -= qty;
        const unitPrice = amount(line.unitPricePaise ?? (customer ? batch.sellPricePaise : batch.mrpPaise), "Unit price"), lineTotal = Math.round(unitPrice * qty); if (!Number.isSafeInteger(lineTotal)) throw fail(400, "AMOUNT_TOO_LARGE", "Bill total is too large."); subtotal += lineTotal;
        snapshots.push({ productId: product._id, batchId: batch._id, name: product.name, batchNumber: batch.batchNumber, expiryDate: batch.expiryDate, quantity: qty, unitPricePaise: unitPrice, unitCostPaise: batch.purchaseUnitCostPaise, mrpPaise: batch.mrpPaise, lineTotalPaise: lineTotal });
        await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "sale", quantity: -qty, unitCostPaise: batch.purchaseUnitCostPaise, sourceType: "bill", sourceId: billId, occurredAt: req.body.issuedAt ? parseDate(req.body.issuedAt) : new Date() }], { session });
      }
    }
    const discount = amount(req.body.discountPaise || 0, "Discount"), tax = amount(req.body.taxPaise || 0, "Tax"); if (discount > subtotal) throw fail(400, "INVALID_DISCOUNT", "Discount cannot exceed subtotal.");
    const total = subtotal - discount + tax, paid = amount(req.body.paidPaise || 0, "Paid amount"); if (paid > total) throw fail(400, "INVALID_PAYMENT", "Paid amount cannot exceed bill total.");
    const [doc] = await Bill.create([{ _id: billId, agencyId: agency(req), documentNumber, customerId: customer?._id, customerSnapshot: customer ? { name: customer.name, phone: customer.phone, address: customer.address } : { name: "Walk-in" }, status: "posted", items: snapshots, subtotalPaise: subtotal, discountPaise: discount, taxPaise: tax, totalPaise: total, paidPaise: paid, balancePaise: total - paid, issuedAt: req.body.issuedAt ? parseDate(req.body.issuedAt) : new Date() }], { session });
    const sold = new Map(); for (const item of snapshots) sold.set(String(item.productId), (sold.get(String(item.productId)) || 0) + item.quantity);
    for (const [productId, quantity] of sold) { const product = await Product.findById(productId).session(session); await Consumption.create([{ agencyId: agency(req), productId: product._id, productName: product.name, quantity, sourceType: "bill", sourceId: billId, reason: `Bill #${documentNumber}`, occurredAt: doc.issuedAt }], { session }); }
    if (customer) { customer.lastVisitedAt = doc.issuedAt; await customer.save({ session }); if (paid) await Payment.create([{ agencyId: agency(req), customerId: customer._id, billId: doc._id, kind: "receipt", amountPaise: paid, method: req.body.paymentMethod || "cash", occurredAt: doc.issuedAt }], { session }); }
    return doc;
  });
  res.status(201).json({ data: bill });
});
router.get("/bills", async (req, res) => { const filter = { agencyId: agency(req) }; if (req.query.customerId) filter.customerId = req.query.customerId; if (req.query.status) filter.status = req.query.status; if (req.query.from || req.query.to) filter.issuedAt = { ...(req.query.from && { $gte: parseDate(req.query.from) }), ...(req.query.to && { $lte: parseDate(req.query.to) }) }; res.json(await responseList(Bill, filter, req)); });
router.get("/bills/:id", async (req, res) => { const data = await Bill.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!data) throw fail(404, "NOT_FOUND", "Bill was not found."); res.json({ data }); });
router.post("/bills/:id/void", async (req, res) => { const data = await runTransaction(session => voidBill(req.params.id, agency(req), cleanText(req.body.reason), session)); res.json({ data }); });
router.post("/bills/bulk-void", async (req, res) => {
  const ids = req.body.ids; if (!Array.isArray(ids) || !ids.length || ids.some(id => !validObjectId(id))) throw fail(400, "INVALID_IDS", "Provide bill ids.");
  const data = await runTransaction(async session => { const result = []; for (const id of ids) result.push(await voidBill(id, agency(req), cleanText(req.body.reason), session)); return result; });
  res.json({ data });
});
router.post("/bills/:id/payments", async (req, res) => {
  const payment = await runTransaction(async session => {
    const bill = await Bill.findOne({ _id: req.params.id, agencyId: agency(req), status: "posted" }).session(session); if (!bill) throw fail(404, "NOT_FOUND", "Bill was not found.");
    const n = amount(req.body.amountPaise, "Payment amount"); if (!n || n > bill.balancePaise) throw fail(400, "INVALID_PAYMENT", "Payment must be positive and no greater than the outstanding balance.");
    bill.paidPaise += n; bill.balancePaise -= n; await bill.save({ session });
    if (bill.customerId) return (await Payment.create([{ agencyId: agency(req), customerId: bill.customerId, billId: bill._id, kind: "receipt", amountPaise: n, method: req.body.method || "cash", reference: cleanText(req.body.reference) }], { session }))[0];
    return { amountPaise: n, billId: bill._id };
  }); res.status(201).json({ data: payment });
});

router.post("/consumptions", async (req, res) => {
  const quantity = positiveInt(req.body.quantity, "Quantity");
  const result = await runTransaction(async session => {
    const product = req.body.productId ? await Product.findOne({ _id: req.body.productId, agencyId: agency(req), isActive: true }).session(session) : null;
    if (req.body.productId && !product) throw fail(400, "INVALID_PRODUCT", "Product was not found.");
    if (!product && !cleanText(req.body.productName)) throw fail(400, "INVALID_PRODUCT", "Provide productId or productName.");
    if (!product) return Consumption.create([{ agencyId: agency(req), productName: cleanText(req.body.productName), quantity, reason: cleanText(req.body.reason), occurredAt: req.body.occurredAt ? parseDate(req.body.occurredAt) : new Date() }], { session }).then(x => x[0]);
    let left = quantity; const batches = await Batch.find({ agencyId: agency(req), productId: product._id, quantityOnHand: { $gt: 0 }, expiryDate: { $gt: new Date() } }).sort({ expiryDate: 1 }).session(session);
    if (batches.reduce((n, b) => n + b.quantityOnHand, 0) < left) throw fail(409, "INSUFFICIENT_STOCK", "Insufficient eligible stock.");
    let firstBatch; const consumptionId = new mongoose.Types.ObjectId();
    for (const batch of batches) { if (!left) break; const qty = Math.min(left, batch.quantityOnHand); batch.quantityOnHand -= qty; await batch.save({ session }); left -= qty; firstBatch ||= batch; await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "consumption", quantity: -qty, sourceType: "consumption", sourceId: consumptionId, occurredAt: req.body.occurredAt ? parseDate(req.body.occurredAt) : new Date(), notes: cleanText(req.body.reason) }], { session }); }
    const [record] = await Consumption.create([{ _id: consumptionId, agencyId: agency(req), productId: product._id, productName: product.name, batchId: firstBatch?._id, quantity, reason: cleanText(req.body.reason), occurredAt: req.body.occurredAt ? parseDate(req.body.occurredAt) : new Date() }], { session }); return record;
  }); res.status(201).json({ data: result });
});
router.post("/consumptions/bulk", async (req, res) => {
  if (!Array.isArray(req.body.items) || !req.body.items.length) throw fail(400, "INVALID_ITEMS", "Add at least one product.");
  const occurredAt = req.body.occurredAt ? parseDate(req.body.occurredAt) : new Date();
  const totals = new Map();
  for (const line of req.body.items) { const key = String(line.productId || ""); const quantity = Number(line.quantity); if (!validObjectId(key)) throw fail(400, "INVALID_PRODUCT", "A selected product was not found."); if (!Number.isFinite(quantity) || quantity <= 0) throw fail(400, "INVALID_QUANTITY", "Quantities must be positive."); totals.set(key, (totals.get(key) || 0) + quantity); }
  const records = await runTransaction(async session => {
    const out = [];
    for (const [productId, totalQuantity] of totals) {
      const product = await Product.findOne({ _id: productId, agencyId: agency(req), isActive: true }).session(session); if (!product) throw fail(400, "INVALID_PRODUCT", "A selected product was not found.");
      let left = totalQuantity; const batches = await Batch.find({ agencyId: agency(req), productId: product._id, quantityOnHand: { $gt: 0 }, expiryDate: { $gt: new Date() } }).sort({ expiryDate: 1 }).session(session); if (batches.reduce((n, b) => n + b.quantityOnHand, 0) < left) throw fail(409, "INSUFFICIENT_STOCK", `Insufficient stock for ${product.name}.`);
      const id = new mongoose.Types.ObjectId(); let firstBatch;
      for (const batch of batches) { if (!left) break; const qty = Math.min(left, batch.quantityOnHand); batch.quantityOnHand -= qty; await batch.save({ session }); left -= qty; firstBatch ||= batch; await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "consumption", quantity: -qty, sourceType: "consumption", sourceId: id, occurredAt }], { session }); }
      const [record] = await Consumption.create([{ _id: id, agencyId: agency(req), productId: product._id, productName: product.name, batchId: firstBatch?._id, quantity: totalQuantity, occurredAt, reason: cleanText(req.body.reason) }], { session }); out.push(record);
    }
    return out;
  });
  res.status(201).json({ data: records });
});
router.get("/reports/consumption", async (req, res) => {
  const match = { agencyId: agency(req), occurredAt: { $gte: req.query.from ? parseDate(req.query.from) : new Date(Date.now() - 90 * 86400000), $lte: req.query.to ? parseDate(req.query.to) : new Date() } };
  if (req.query.productId) match.productId = new mongoose.Types.ObjectId(req.query.productId);
  const rows = await Consumption.aggregate([
    { $match: match },
    { $group: {
      _id: {
        normalizedName: { $toLower: { $trim: { input: { $ifNull: ["$productName", ""] } } } },
        date: { $dateToString: { format: "%Y-%m-%d", date: "$occurredAt", timezone: "Asia/Kolkata" } },
      },
      productId: { $first: "$productId" },
      productName: { $first: "$productName" },
      quantity: { $sum: "$quantity" },
    } },
    { $sort: { "_id.date": -1, productName: 1 } },
  ]);
  res.json({ data: rows.map(row => ({ productId: row.productId, productName: row.productName, date: row._id.date, quantity: row.quantity })) });
});
router.get("/reports/expiring", async (req, res) => { const months = [1, 2, 3].includes(Number(req.query.months)) ? Number(req.query.months) : 2; const now = new Date(), end = new Date(now); end.setMonth(end.getMonth() + months); const batches = await Batch.find({ agencyId: agency(req), quantityOnHand: { $gt: 0 }, expiryDate: { $gte: now, $lte: end } }).sort({ expiryDate: 1 }).lean(); const ids = [...new Set(batches.map(b => String(b.productId)))]; const products = await Product.find({ _id: { $in: ids }, agencyId: agency(req) }).select("name type size isActive").lean(); const byId = new Map(products.map(p => [String(p._id), p])); const data = batches.map(b => ({ ...b, product: byId.get(String(b.productId)) })).filter(b => b.product).sort((a,b) => a.expiryDate - b.expiryDate); res.json({ data: { months, total: data.length, products: data } }); });
const orderBookHandler = async (req, res) => {
  const products = await Product.find({ agencyId: agency(req), isActive: true }).lean();
  const stock = await Batch.aggregate([{ $match: { agencyId: agency(req), expiryDate: { $gt: new Date() } } }, { $group: { _id: "$productId", quantity: { $sum: "$quantityOnHand" } } }]);
  const quantities = new Map(stock.map(x => [String(x._id), x.quantity]));
  const horizonDays = Math.min(Math.max(Number.parseInt(req.query.horizonDays, 10) || 30, 1), 365);
  const lookbackDays = Math.min(Math.max(Number.parseInt(req.query.lookbackDays, 10) || 90, 1), 365);
  const since = new Date(Date.now() - lookbackDays * 86400000);
  const consumption = await Consumption.aggregate([{ $match: { agencyId: agency(req), occurredAt: { $gte: since, $lte: new Date() }, productId: { $in: products.map(p => p._id) } } }, { $group: { _id: "$productId", units: { $sum: "$quantity" } } }]);
  const consumed = new Map(consumption.map(x => [String(x._id), x.units]));
  const data = products.map(p => {
    const availableQuantity = quantities.get(String(p._id)) || 0;
    const consumedInPeriod = consumed.get(String(p._id)) || 0;
    const averageDailyConsumption = consumedInPeriod / lookbackDays;
    const requiredForHorizon = Math.ceil(averageDailyConsumption * horizonDays);
    const quantityToPurchase = Math.max(0, requiredForHorizon - availableQuantity);
    return { productId: p._id, name: p.name, lookbackDays, horizonDays, consumedInPeriod, averageDailyConsumption: Number(averageDailyConsumption.toFixed(3)), requiredForHorizon, availableQuantity, quantityToPurchase };
  }).filter(item => item.quantityToPurchase > 0);
  res.json({ data, parameters: { lookbackDays, horizonDays, calculatedAt: new Date() } });
};
router.get("/reports/order-book", orderBookHandler);
router.get("/reports/reorder", orderBookHandler);
router.post("/stock/adjustments", async (req, res) => {
  const quantity = positiveInt(req.body.quantity, "Adjustment quantity"), direction = req.body.direction;
  if (!cleanText(req.body.reason) || !["increase", "decrease"].includes(direction)) throw fail(400, "INVALID_ADJUSTMENT", "Provide direction (increase/decrease) and a reason.");
  const data = await runTransaction(async session => {
    const batch = await Batch.findOne({ _id: req.body.batchId, agencyId: agency(req) }).session(session); if (!batch) throw fail(404, "BATCH_NOT_FOUND", "Batch was not found.");
    if (direction === "decrease" && batch.quantityOnHand < quantity) throw fail(409, "INSUFFICIENT_STOCK", "Adjustment cannot reduce stock below zero.");
    batch.quantityOnHand += direction === "increase" ? quantity : -quantity; await batch.save({ session });
    const [movement] = await StockMovement.create([{ agencyId: agency(req), productId: batch.productId, batchId: batch._id, kind: "adjustment", quantity: direction === "increase" ? quantity : -quantity, unitCostPaise: batch.purchaseUnitCostPaise, sourceType: "manual_adjustment", notes: cleanText(req.body.reason) }], { session }); return movement;
  }); res.status(201).json({ data });
});
router.get("/stock/movements", async (req, res) => { const filter = { agencyId: agency(req) }; if (req.query.productId) filter.productId = req.query.productId; if (req.query.kind) filter.kind = req.query.kind; if (req.query.from || req.query.to) filter.occurredAt = { ...(req.query.from && { $gte: parseDate(req.query.from) }), ...(req.query.to && { $lte: parseDate(req.query.to) }) }; res.json(await responseList(StockMovement, filter, req)); });

router.use((req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "API route was not found." } }));
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || (err.name === "ValidationError" ? 400 : err.code === 11000 ? 409 : 500);
  const code = err.code && typeof err.code === "string" ? err.code : err.name === "ValidationError" ? "VALIDATION_ERROR" : status === 409 ? "CONFLICT" : "INTERNAL_ERROR";
  if (status >= 500) console.error(err);
  res.status(status).json({ error: { code, message: status >= 500 ? "An unexpected server error occurred." : err.message } });
});

export default router;
