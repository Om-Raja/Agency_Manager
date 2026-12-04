import { Router } from "express";
import mongoose from "mongoose";
import { Agency, Bill, Batch, Consumption, Customer, Dealer, PasswordReset, Payment, Product, Purchase, Session, StockMovement, User, productTypes } from "./models.js";
import { authenticate, createSession, hashPassword, isStrongPassword, revokeSession, verifyPassword } from "./auth.js";
import { createHash, randomBytes } from "node:crypto";

const router = Router();
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const agency = req => req.user.agencyId;
const cleanText = v => typeof v === "string" ? v.trim() : "";
const parseDate = v => { const d = new Date(v); if (!v || Number.isNaN(d.getTime())) throw fail(400, "INVALID_DATE", "A valid date is required."); return d; };
const safeLimit = v => Math.min(Math.max(Number.parseInt(v, 10) || 25, 1), 50);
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
const guestSeedCounts = { products: 3, customers: 2, dealers: 1, bills: 1, purchases: 1, consumption: 0 };
async function guestLimits(req) {
  const agencyId = agency(req);
  const counts = await Promise.all([Product, Customer, Dealer, Bill, Purchase, Consumption].map((Model, index) => Model.countDocuments({ agencyId }).then(value => Math.max(0, value - Object.values(guestSeedCounts)[index]))));
  return Object.fromEntries(Object.keys(guestSeedCounts).map((key, index) => [key, { used: counts[index], max: 5, remaining: Math.max(0, 5 - counts[index]) }]));
}
async function enforceGuestLimit(req, kind, amount = 1) {
  if (!req.user.isGuest) return;
  const limits = await guestLimits(req);
  if (!limits[kind] || limits[kind].used + amount > limits[kind].max) throw fail(403, "GUEST_LIMIT_REACHED", `Guest accounts can create up to 5 ${kind} entries. Create an account to continue.`);
}
const validObjectId = id => mongoose.isValidObjectId(id);
const liveBillStatuses = ["success", "posted"];
const displayBillStatus = status => status === "posted" ? "success" : status === "void" ? "cancelled" : status;
const presentBill = bill => { if (!bill) return bill; const plain = typeof bill.toObject === "function" ? bill.toObject() : bill; return { ...plain, status: displayBillStatus(plain.status) }; };
const amount = (v, label) => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 0) throw fail(400, "INVALID_AMOUNT", `${label} must be a non-negative integer in paise.`); return n; };
const positiveInt = (v, label) => { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) throw fail(400, "INVALID_QUANTITY", `${label} must be a positive whole number.`); return n; };
const marginPercentage = (sellPricePaise, costPaise) => { const sell = Number(sellPricePaise), cost = Number(costPaise); return Number.isFinite(sell) && Number.isFinite(cost) && cost > 0 ? Number(((sell - cost) / cost * 100).toFixed(2)) : null; };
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
  const bill = await Bill.findOne({ _id: id, agencyId, status: { $in: liveBillStatuses } }).session(session); if (!bill) throw fail(404, "NOT_FOUND", "Active bill was not found.");
  for (const item of bill.items) {
    const batch = await Batch.findOne({ _id: item.batchId, agencyId }).session(session); if (!batch) throw fail(409, "BATCH_MISSING", "A bill batch is missing; reconcile stock before voiding.");
    batch.quantityOnHand += item.quantity; await batch.save({ session });
    await StockMovement.create([{ agencyId, productId: item.productId, batchId: item.batchId, kind: "void_reversal", quantity: item.quantity, unitCostPaise: item.unitCostPaise, sourceType: "bill_void", sourceId: bill._id, notes: reason }], { session });
  }
  if (bill.customerId && bill.paidPaise > 0) await Payment.create([{ agencyId, customerId: bill.customerId, billId: bill._id, kind: "refund", amountPaise: bill.paidPaise, method: "other", reference: "Bill void" }], { session });
  await Consumption.deleteMany({ agencyId, sourceType: "bill", sourceId: bill._id }).session(session);
  bill.status = "cancelled"; bill.balancePaise = 0; await bill.save({ session }); return bill;
}

router.get("/health", (req, res) => res.json({ status: "ok" }));

router.post("/auth/forgot-password", async (req, res) => {
  const email = cleanText(req.body.email).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw fail(400, "INVALID_EMAIL", "Enter a valid email address.");
  if (!process.env.RESEND_API_KEY || !process.env.PASSWORD_RESET_FROM || !process.env.FRONTEND_URL) {
    throw fail(503, "PASSWORD_RESET_UNAVAILABLE", "Password reset email is not configured yet. Contact the app administrator.");
  }
  const user = await User.findOne({ email, isActive: true }).select("_id email");
  if (!user) return res.json({ data: { message: "If an account exists for that email, a reset link will be sent." } });
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  await PasswordReset.deleteMany({ userId: user._id });
  await PasswordReset.create({ userId: user._id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
  const resetUrl = new URL("/", process.env.FRONTEND_URL);
  resetUrl.searchParams.set("resetToken", rawToken);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.PASSWORD_RESET_FROM,
      to: [user.email],
      subject: "Reset your Agency Manager password",
      text: `Use this link to reset your Agency Manager password. It expires in one hour.\n\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`,
    }),
  });
  if (!response.ok) {
    await PasswordReset.deleteOne({ tokenHash });
    console.error("Password reset email delivery failed with status", response.status);
    throw fail(502, "PASSWORD_RESET_EMAIL_FAILED", "We could not send the reset email. Please try again later.");
  }
  res.json({ data: { message: "If an account exists for that email, a reset link will be sent." } });
});

router.post("/auth/reset-password", async (req, res) => {
  const rawToken = typeof req.body.token === "string" ? req.body.token : "";
  const password = req.body.password;
  if (!rawToken) throw fail(400, "INVALID_RESET_LINK", "This password reset link is invalid or expired.");
  if (!isStrongPassword(password)) throw fail(400, "WEAK_PASSWORD", "Use at least 8 characters with an uppercase letter, a lowercase letter, and a number.");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const reset = await PasswordReset.findOneAndDelete({ tokenHash, expiresAt: { $gt: new Date() } });
  if (!reset) throw fail(400, "INVALID_RESET_LINK", "This password reset link is invalid or expired.");
  const user = await User.findOne({ _id: reset.userId, isActive: true });
  if (!user) throw fail(400, "INVALID_RESET_LINK", "This password reset link is invalid or expired.");
  user.passwordHash = await hashPassword(password);
  await user.save();
  await Session.deleteMany({ userId: user._id });
  await PasswordReset.deleteMany({ userId: user._id });
  res.json({ data: { message: "Password changed. Sign in with your new password." } });
});

router.post("/auth/signup", async (req, res) => {
  const name = cleanText(req.body.name), email = cleanText(req.body.email).toLowerCase();
  const password = req.body.password, agencyName = cleanText(req.body.agencyName);
  if (!name || !agencyName || !/^\S+@\S+\.\S+$/.test(email) || typeof password !== "string" || password.length > 200 || !isStrongPassword(password)) throw fail(400, "INVALID_SIGNUP", "Enter your name, agency name, a valid email, and a password with at least 8 characters, an uppercase letter, a lowercase letter, and a number.");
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

router.post("/auth/guest", async (req, res) => {
  const created = await runTransaction(async session => {
    const [a] = await Agency.create([{ name: "Demo Agency" }], { session });
    const suffix = randomBytes(18).toString("hex");
    const [u] = await User.create([{ agencyId: a._id, name: "Guest user", email: `guest-${suffix}@guest.invalid`, passwordHash: `guest:${suffix}`, role: "owner", isGuest: true }], { session });
    const products = await Product.create([
        { agencyId: a._id, name: "Paracetamol 500 mg", searchName: "paracetamol 500 mg", brand: "MediCare", composition: "Paracetamol", type: "tablet", stripSize: 10, reorderLevel: 20 },
        { agencyId: a._id, name: "Vitamin C Syrup", searchName: "vitamin c syrup", brand: "Wellness", composition: "Ascorbic acid", type: "syrup", size: "100 ml", reorderLevel: 5 },
        { agencyId: a._id, name: "Antiseptic Cream", searchName: "antiseptic cream", brand: "CarePlus", composition: "Antiseptic", type: "tube", size: "25 g", reorderLevel: 5 },
      ], { session });
    const customers = await Customer.create([
        { agencyId: a._id, name: "Ananya Medical Store", searchName: "ananya medical store", phone: "9876543210", address: "12 MG Road" },
        { agencyId: a._id, name: "City Health Pharmacy", searchName: "city health pharmacy", phone: "9876501234", address: "4 Station Road" },
      ], { session });
    const dealers = await Dealer.create([{ agencyId: a._id, name: "Northstar Distributors", searchName: "northstar distributors", contactPerson: "Ravi Kumar", phone: "9812345670", address: "Bengaluru" }], { session });
    const expiryDate = new Date(); expiryDate.setFullYear(expiryDate.getFullYear() + 2);
    const [batch1, batch2, batch3] = await Batch.create([
      { agencyId: a._id, productId: products[0]._id, batchNumber: "DEMO-PAR-01", expiryDate, purchaseUnitCostPaise: 120, mrpPaise: 200, sellPricePaise: 180, quantityOnHand: 240 },
      { agencyId: a._id, productId: products[1]._id, batchNumber: "DEMO-VIT-01", expiryDate, purchaseUnitCostPaise: 4500, mrpPaise: 6500, sellPricePaise: 6000, quantityOnHand: 35 },
      { agencyId: a._id, productId: products[2]._id, batchNumber: "DEMO-ANT-01", expiryDate, purchaseUnitCostPaise: 3000, mrpPaise: 5000, sellPricePaise: 4600, quantityOnHand: 18 },
    ], { session });
    const issuedAt = new Date(); issuedAt.setDate(issuedAt.getDate() - 2);
    await Bill.create([{ agencyId: a._id, documentNumber: 1, customerId: customers[0]._id, customerSnapshot: { name: customers[0].name, phone: customers[0].phone, address: customers[0].address }, status: "success", items: [{ productId: products[0]._id, batchId: batch1._id, name: products[0].name, sizeLabel: "10/strip", batchNumber: batch1.batchNumber, expiryDate, quantity: 2, unitPricePaise: 180, unitCostPaise: 120, mrpPaise: 200, lineTotalPaise: 360 }], subtotalPaise: 360, discountPaise: 0, taxPaise: 0, totalPaise: 360, paidPaise: 360, balancePaise: 0, issuedAt }], { session });
    await Purchase.create([{ agencyId: a._id, documentNumber: 1, dealerId: dealers[0]._id, dealerSnapshot: { name: dealers[0].name, phone: dealers[0].phone, address: dealers[0].address }, supplierInvoiceNumber: "DEMO-INV-01", status: "posted", items: [{ productId: products[1]._id, batchId: batch2._id, name: products[1].name, batchNumber: batch2.batchNumber, expiryDate, quantity: 35, unitPricePaise: 4500, unitCostPaise: 4500, mrpPaise: 6500, lineTotalPaise: 157500 }], subtotalPaise: 157500, discountPaise: 0, taxPaise: 0, totalPaise: 157500, paidPaise: 157500, balancePaise: 0, issuedAt }], { session });
    return { agency: a, user: u };
  });
  const accessToken = await createSession(created.user._id);
  res.status(201).json({ data: { accessToken, tokenType: "Bearer", user: { id: created.user._id, name: created.user.name, role: "owner", isGuest: true }, agency: { id: created.agency._id, name: created.agency.name } } });
});

router.use(authenticate);
router.get("/auth/me", async (req, res) => res.json({ data: { user: req.user, agency: await Agency.findById(agency(req)).lean(), guestLimits: req.user.isGuest ? await guestLimits(req) : null } }));
router.get("/product-types", async (req, res) => { const current = await Agency.findById(agency(req)).select("customProductTypes").lean(); res.json({ data: [...new Set([...productTypes, ...(current?.customProductTypes || [])])] }); });
router.post("/product-types", async (req, res) => {
  const label = cleanText(req.body.name);
  const value = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!value || value.length > 60) throw fail(400, "INVALID_PRODUCT_TYPE", "Enter a product type using letters or numbers (up to 60 characters).");
  const existing = await Agency.findById(agency(req)).select("customProductTypes").lean();
  const allTypes = [...new Set([...productTypes, ...(existing?.customProductTypes || [])])];
  if (allTypes.includes(value)) return res.json({ data: { value, productTypes: allTypes } });
  const updated = await Agency.findByIdAndUpdate(agency(req), { $addToSet: { customProductTypes: value } }, { returnDocument: "after" }).select("customProductTypes").lean();
  res.status(201).json({ data: { value, productTypes: [...new Set([...productTypes, ...(updated?.customProductTypes || [])])] } });
});
router.get("/dashboard/summary", async (req, res) => {
  const agencyId = agency(req), now = new Date();
  const [products, customers, balances, recentBills, stockValue] = await Promise.all([
    Product.find({ agencyId, isActive: true }).select("name reorderLevel isActive").sort({ name: 1 }).lean(),
    Customer.countDocuments({ agencyId, isActive: true }),
    Bill.aggregate([{ $match: { agencyId, status: { $in: liveBillStatuses } } }, { $group: { _id: null, balancePaise: { $sum: "$balancePaise" } } }]),
    Bill.find({ agencyId }).sort({ issuedAt: -1 }).limit(8).lean(),
    Batch.aggregate([{ $match: { agencyId, expiryDate: { $gt: now }, quantityOnHand: { $gt: 0 } } }, { $group: { _id: null, inventoryCostPaise: { $sum: { $multiply: ["$quantityOnHand", "$purchaseUnitCostPaise"] } } } }]),
  ]);
  const stockRows = await Batch.aggregate([{ $match: { agencyId, productId: { $in: products.map(p => p._id) }, expiryDate: { $gt: now } } }, { $group: { _id: "$productId", quantity: { $sum: "$quantityOnHand" } } }]);
  const stockByProduct = new Map(stockRows.map(row => [String(row._id), row.quantity]));
  const productsWithStock = products.map(product => ({ ...product, availableQuantity: stockByProduct.get(String(product._id)) || 0 }));
  res.json({ data: { activeProducts: products.length, inventoryCostPaise: stockValue[0]?.inventoryCostPaise || 0, customers, balancePaise: balances[0]?.balancePaise || 0, recentBills: recentBills.map(presentBill), lowStockProducts: productsWithStock.filter(p => p.availableQuantity <= p.reorderLevel).slice(0, 8) } });
});
router.post("/auth/logout", async (req, res) => { await revokeSession(req); res.status(204).end(); });

// Product catalog and batches
router.post("/products/bulk", async (req, res) => {
  const products = req.body.products;
  if (!Array.isArray(products) || !products.length || products.length > 100) throw fail(400, "INVALID_PRODUCTS", "Provide between 1 and 100 products.");
  await enforceGuestLimit(req, "products", products.length);
  const docs = products.map((p, i) => {
    const name = cleanText(p.name); if (!name) throw fail(400, "INVALID_PRODUCT", `Product ${i + 1} requires a name.`);
    return { agencyId: agency(req), name, searchName: name.toLowerCase(), brand: cleanText(p.brand), composition: cleanText(p.composition), type: p.type || "other", size: cleanText(p.size), stripSize: ["tablet", "capsule"].includes(p.type) && p.stripSize ? Number(p.stripSize) : undefined, barcode: cleanText(p.barcode) || undefined, reorderLevel: Math.max(0, Number(p.reorderLevel) || 0) };
  });
  const barcodes = docs.map(product => product.barcode).filter(Boolean);
  if (new Set(barcodes).size !== barcodes.length) throw fail(409, "BARCODE_EXISTS", "Each barcode can only be assigned to one product in this agency.");
  if (barcodes.length && await Product.exists({ agencyId: agency(req), barcode: { $in: barcodes } })) throw fail(409, "BARCODE_EXISTS", "A product already uses one of these barcodes in this agency.");
  const data = await Product.insertMany(docs, { ordered: false }); res.status(201).json({ data });
});
router.get("/products", async (req, res) => {
  const filter = { agencyId: agency(req) };
  if (req.query.isActive === "true") filter.isActive = true;
  if (req.query.isActive === "false") filter.isActive = false;
  if (req.query.type) filter.type = req.query.type;
  if (req.query.q) {
    const query = cleanText(req.query.q);
    const searchName = { $regex: `${req.query.contains === "true" ? "" : "^"}${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, $options: "i" };
    filter.$or = [{ searchName }, { barcode: query }];
  }
  const result = await responseList(Product, filter, req, { name: 1 });
  const ids = result.data.map(x => x._id);
  const stocks = await Batch.aggregate([{ $match: { agencyId: agency(req), productId: { $in: ids }, expiryDate: { $gt: new Date() } } }, { $group: { _id: "$productId", available: { $sum: "$quantityOnHand" } } }]);
  const byId = new Map(stocks.map(x => [String(x._id), x.available]));
  const pricing = await Batch.aggregate([{ $match: { agencyId: agency(req), productId: { $in: ids }, expiryDate: { $gt: new Date() }, quantityOnHand: { $gt: 0 } } }, { $sort: { expiryDate: 1 } }, { $group: { _id: "$productId", mrpPaise: { $first: "$mrpPaise" }, sellPricePaise: { $first: "$sellPricePaise" } } }]); const prices = new Map(pricing.map(x => [String(x._id), x]));
  const eligibleBatches = await Batch.find({ agencyId: agency(req), productId: { $in: ids }, expiryDate: { $gt: new Date() }, quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).select("productId batchNumber expiryDate quantityOnHand mrpPaise sellPricePaise purchaseUnitCostPaise").lean(); const batchesByProduct = new Map(); for (const b of eligibleBatches) { const key = String(b.productId); batchesByProduct.set(key, [...(batchesByProduct.get(key) || []), b]); }
  const stockBatches = await Batch.find({ agencyId: agency(req), productId: { $in: ids }, quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).select("productId batchNumber expiryDate quantityOnHand mrpPaise sellPricePaise purchaseUnitCostPaise").lean(); const stockByProduct = new Map(); for (const b of stockBatches) { const key = String(b.productId); stockByProduct.set(key, [...(stockByProduct.get(key) || []), b]); }
  result.data = result.data.map(p => ({ ...p, ...(prices.get(String(p._id)) || {}), eligibleBatches: batchesByProduct.get(String(p._id)) || [], stockBatches: stockByProduct.get(String(p._id)) || [], availableQuantity: byId.get(String(p._id)) || 0, lowStock: (byId.get(String(p._id)) || 0) <= p.reorderLevel }));
  res.json(result);
});
router.get("/products/by-barcode", async (req, res) => {
  const barcode = cleanText(req.query.code);
  if (!barcode || barcode.length > 100) throw fail(400, "INVALID_BARCODE", "Enter a valid product barcode.");
  const matches = await Product.find({ agencyId: agency(req), barcode, isActive: true }).limit(2).lean();
  if (!matches.length) throw fail(404, "BARCODE_NOT_FOUND", "No active product matches this barcode. Add the barcode to the product or choose it manually.");
  if (matches.length > 1) throw fail(409, "BARCODE_AMBIGUOUS", "More than one product uses this barcode. Correct the duplicate barcode before scanning.");
  const product = matches[0];
  const eligibleBatches = await Batch.find({ agencyId: agency(req), productId: product._id, expiryDate: { $gt: new Date() }, quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).select("productId batchNumber expiryDate quantityOnHand mrpPaise sellPricePaise purchaseUnitCostPaise").lean();
  res.json({ data: { ...product, eligibleBatches, availableQuantity: eligibleBatches.reduce((sum, batch) => sum + batch.quantityOnHand, 0) } });
});
router.get("/products/:id", async (req, res) => {
  if (!validObjectId(req.params.id)) throw fail(400, "INVALID_ID", "Product id is invalid.");
  const product = await Product.findOne({ _id: req.params.id, agencyId: agency(req), isActive: true }).lean();
  if (!product) throw fail(404, "NOT_FOUND", "Product was not found.");
  const batches = await Batch.find({ productId: product._id, agencyId: agency(req), quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).lean();
  res.json({ data: { ...product, batches, availableQuantity: batches.filter(b => b.expiryDate > new Date()).reduce((n, b) => n + b.quantityOnHand, 0) } });
});
router.patch("/products/:id", async (req, res) => {
  const allowed = ["name", "brand", "composition", "type", "size", "stripSize", "barcode", "reorderLevel", "isActive"];
  const update = Object.fromEntries(allowed.filter(k => req.body[k] !== undefined).map(k => [k, req.body[k]]));
  const unset = {};
  if (req.body.stripSize === null || (req.body.type !== undefined && !["tablet", "capsule"].includes(req.body.type))) { delete update.stripSize; unset.stripSize = 1; }
  if (update.name !== undefined) { update.name = cleanText(update.name); update.searchName = update.name.toLowerCase(); }
  if (update.barcode !== undefined) {
    update.barcode = cleanText(update.barcode);
    if (update.barcode && await Product.exists({ agencyId: agency(req), _id: { $ne: req.params.id }, barcode: update.barcode })) throw fail(409, "BARCODE_EXISTS", "Another product already uses this barcode in this agency.");
    if (!update.barcode) { delete update.barcode; unset.barcode = 1; }
  }
  if (update.reorderLevel !== undefined && (!Number.isInteger(Number(update.reorderLevel)) || Number(update.reorderLevel) < 0)) throw fail(400, "INVALID_REORDER_LEVEL", "Reorder level must be a non-negative whole number.");
  const changes = { ...(Object.keys(update).length ? { $set: update } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) };
  const data = await Product.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req) }, changes, { returnDocument: "after", runValidators: true });
  if (!data) throw fail(404, "NOT_FOUND", "Product was not found."); res.json({ data });
});
router.patch("/products/:id/batches/:batchId", async (req, res) => {
  const allowed = ["batchNumber", "expiryDate", "quantityOnHand", "purchaseUnitCostPaise", "mrpPaise", "sellPricePaise"];
  const update = Object.fromEntries(allowed.filter(k => req.body[k] !== undefined).map(k => [k, req.body[k]]));
  const product = await Product.findOne({ _id: req.params.id, agencyId: agency(req) }).select("type").lean(); if (!product) throw fail(404, "NOT_FOUND", "Product was not found.");
  if (update.batchNumber !== undefined) { update.batchNumber = cleanText(update.batchNumber); if (!update.batchNumber) throw fail(400, "INVALID_BATCH", "Batch number is required."); }
  if (update.expiryDate !== undefined) update.expiryDate = parseDate(update.expiryDate);
  if (update.quantityOnHand !== undefined && (!Number.isFinite(Number(update.quantityOnHand)) || Number(update.quantityOnHand) < 0 || (!["tablet", "capsule"].includes(product.type) && !Number.isSafeInteger(Number(update.quantityOnHand))))) throw fail(400, "INVALID_QUANTITY", "Batch stock must be non-negative and whole for this product.");
  for (const key of ["purchaseUnitCostPaise", "mrpPaise", "sellPricePaise"]) if (update[key] !== undefined) update[key] = amount(update[key], key);
  const data = await runTransaction(async session => {
    const batch = await Batch.findOne({ _id: req.params.batchId, productId: req.params.id, agencyId: agency(req) }).session(session);
    if (!batch) throw fail(404, "NOT_FOUND", "Product batch was not found.");
    const oldQuantity = batch.quantityOnHand;
    batch.set(update); batch.margin_percentage = marginPercentage(batch.sellPricePaise, batch.purchaseUnitCostPaise); await batch.save({ session });
    const delta = batch.quantityOnHand - oldQuantity;
    if (delta) await StockMovement.create([{ agencyId: agency(req), productId: batch.productId, batchId: batch._id, kind: "adjustment", quantity: delta, sourceType: "batch_update", sourceId: batch._id, occurredAt: new Date(), notes: "Stock changed while editing batch" }], { session });
    return batch;
  });
  res.json({ data });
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
  const product = await Product.findOne({ _id: req.params.id, agencyId: agency(req) }).select("name brand reorderLevel composition type size stripSize isActive").lean(); if (!product) throw fail(404, "NOT_FOUND", "Product was not found.");
  const from = req.query.from ? parseDate(req.query.from) : new Date(Date.now() - 90 * 86400000), to = req.query.to ? parseDate(req.query.to) : new Date();
  const unit = ["day", "week", "month"].includes(req.query.interval) ? req.query.interval : "week";
  const series = await StockMovement.aggregate([{ $match: { agencyId: agency(req), productId: product._id, kind: "sale", occurredAt: { $gte: from, $lte: to } } }, { $group: { _id: { $dateTrunc: { date: "$occurredAt", unit, timezone: "Asia/Kolkata" } }, quantity: { $sum: { $abs: "$quantity" } } } }, { $sort: { _id: 1 } }]);
  const now = new Date();
  const batches = await Batch.find({ agencyId: agency(req), productId: product._id, expiryDate: { $gt: now } }).select("quantityOnHand").lean(); const availableQuantity = batches.reduce((n, b) => n + b.quantityOnHand, 0);
  const currentBatch = await Batch.findOne({ agencyId: agency(req), productId: product._id, expiryDate: { $gt: now }, quantityOnHand: { $gt: 0 } }).sort({ expiryDate: 1 }).select("mrpPaise purchaseUnitCostPaise sellPricePaise margin_percentage").lean() || await Batch.findOne({ agencyId: agency(req), productId: product._id }).sort({ createdAt: -1 }).select("mrpPaise purchaseUnitCostPaise sellPricePaise margin_percentage").lean();
  const productDetails = { ...product, availableQuantity, mrpPaise: currentBatch?.mrpPaise, purchaseUnitCostPaise: currentBatch?.purchaseUnitCostPaise, sellPricePaise: currentBatch?.sellPricePaise, margin_percentage: currentBatch?.margin_percentage };
  res.json({ data: { product: productDetails, from, to, interval: unit, series: series.map(x => ({ date: x._id, quantity: x.quantity })), availableQuantity, requiredQuantity: Math.max(0, product.reorderLevel - availableQuantity) } });
});

// Customers and dealers
router.post("/customers", async (req, res) => {
  await enforceGuestLimit(req, "customers");
  const name = cleanText(req.body.name); if (!name) throw fail(400, "INVALID_CUSTOMER", "Customer name is required.");
  const data = await Customer.create({ agencyId: agency(req), name, searchName: name.toLowerCase(), address: cleanText(req.body.address), phone: cleanText(req.body.phone), alternatePhone: cleanText(req.body.alternatePhone), email: cleanText(req.body.email), whatsapp: cleanText(req.body.whatsapp) }); res.status(201).json({ data });
});
router.get("/customers", async (req, res) => {
  const filter = { agencyId: agency(req), isActive: true }; if (req.query.q) { const escaped = String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), regex = { $regex: `${req.query.contains === "true" ? "" : "^"}${escaped}`, $options: "i" }; filter.$or = [{ searchName: regex }, { phone: regex }]; }
  const result = await responseList(Customer, filter, req, { name: 1 });
  const ids = result.data.map(customer => customer._id);
  const balances = await Bill.aggregate([{ $match: { agencyId: agency(req), customerId: { $in: ids }, status: { $in: liveBillStatuses } } }, { $group: { _id: "$customerId", balancePaise: { $sum: "$balancePaise" } } }]);
  const balanceByCustomer = new Map(balances.map(row => [String(row._id), row.balancePaise]));
  result.data = result.data.map(customer => ({ ...customer, creditBalancePaise: balanceByCustomer.get(String(customer._id)) || 0 }));
  res.json(result);
});
router.get("/customers/suggestions", async (req, res) => { const q = cleanText(req.query.q); if (!q) return res.json({ data: [] }); const data = await Customer.find({ agencyId: agency(req), isActive: true, searchName: { $regex: `^${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, $options: "i" } }).limit(10).select("name phone").lean(); res.json({ data }); });
router.get("/customers/:id", async (req, res) => { const customer = await Customer.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found."); const [recentBills, totals] = await Promise.all([Bill.find({ agencyId: agency(req), customerId: customer._id, status: { $in: liveBillStatuses } }).sort({ issuedAt: -1 }).limit(10).lean(), Bill.aggregate([{ $match: { agencyId: agency(req), customerId: customer._id, status: { $in: liveBillStatuses } } }, { $group: { _id: null, balancePaise: { $sum: "$balancePaise" } } }])]); res.json({ data: { ...customer, recentBills: recentBills.map(presentBill), creditBalancePaise: totals[0]?.balancePaise || 0, daysSinceVisit: customer.lastVisitedAt ? Math.floor((Date.now() - new Date(customer.lastVisitedAt).getTime()) / 86400000) : null } }); });
router.patch("/customers/:id", async (req, res) => {
  const fields = ["name", "address", "phone", "alternatePhone", "email", "whatsapp"];
  const update = Object.fromEntries(fields.filter(k => req.body[k] !== undefined).map(k => [k, cleanText(req.body[k])])); if (update.name !== undefined) update.searchName = update.name.toLowerCase();
  const data = await Customer.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req), isActive: true }, { $set: update }, { returnDocument: "after", runValidators: true }); if (!data) throw fail(404, "NOT_FOUND", "Customer was not found."); res.json({ data });
});
router.post("/customers/bulk-archive", async (req, res) => { const ids = req.body.ids; if (!Array.isArray(ids) || !ids.length) throw fail(400, "INVALID_IDS", "Provide customer ids."); const r = await Customer.updateMany({ _id: { $in: ids }, agencyId: agency(req) }, { $set: { isActive: false } }); res.json({ data: { archived: r.modifiedCount } }); });
router.delete("/customers/:id", async (req, res) => { const customer = await Customer.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req), isActive: true }, { $set: { isActive: false } }, { returnDocument: "after" }); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found."); res.json({ data: customer }); });
router.get("/customers/:id/summary", async (req, res) => {
  const customer = await Customer.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found.");
  const from = req.query.from ? parseDate(req.query.from) : new Date(0), to = req.query.to ? parseDate(req.query.to) : new Date();
  const [bills, paymentRows] = await Promise.all([Bill.find({ agencyId: agency(req), customerId: customer._id, status: { $in: liveBillStatuses }, issuedAt: { $gte: from, $lte: to } }).select("totalPaise issuedAt").lean(), Payment.aggregate([{ $match: { agencyId: agency(req), customerId: customer._id, occurredAt: { $gte: from, $lte: to } } }, { $group: { _id: "$kind", total: { $sum: "$amountPaise" } } }])]);
  const lifetime = await Bill.aggregate([{ $match: { agencyId: agency(req), customerId: customer._id, status: { $in: liveBillStatuses } } }, { $group: { _id: null, amount: { $sum: "$totalPaise" }, visits: { $sum: 1 }, balance: { $sum: "$balancePaise" } } }]);
  res.json({ data: { customer, period: { bills: bills.length, purchaseTotalPaise: bills.reduce((n, b) => n + b.totalPaise, 0), averagePerVisitPaise: bills.length ? Math.round(bills.reduce((n, b) => n + b.totalPaise, 0) / bills.length) : 0, payments: paymentRows }, lifetime: lifetime[0] || { amount: 0, visits: 0, balance: 0 } } });
});
router.get("/customers/:id/payments", async (req, res) => { const customer = await Customer.exists({ _id: req.params.id, agencyId: agency(req) }); if (!customer) throw fail(404, "NOT_FOUND", "Customer was not found."); res.json(await responseList(Payment, { agencyId: agency(req), customerId: req.params.id }, req, { occurredAt: -1 })); });
router.post("/dealers", async (req, res) => {
  await enforceGuestLimit(req, "dealers");
  const name = cleanText(req.body.name); if (!name) throw fail(400, "INVALID_DEALER", "Dealer name is required.");
  const searchName = name.toLowerCase();
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const existing = await Dealer.findOne({ agencyId: agency(req), $or: [{ searchName }, { name: { $regex: `^${escapedName}$`, $options: "i" } }] }); if (existing) throw fail(409, "DEALER_EXISTS", "A dealer with this name already exists.");
  const data = await Dealer.create({ agencyId: agency(req), name, searchName, contactPerson: cleanText(req.body.contactPerson), address: cleanText(req.body.address), phone: cleanText(req.body.phone), alternatePhone: cleanText(req.body.alternatePhone), email: cleanText(req.body.email), notes: cleanText(req.body.notes) });
  res.status(201).json({ data });
});
router.get("/dealers", async (req, res) => {
  const filter = { agencyId: agency(req) };
  if (req.query.isActive !== "false") filter.isActive = true;
  if (req.query.q) { const escaped = String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), regex = { $regex: escaped, $options: "i" }; filter.$or = [{ searchName: regex }, { name: regex }, { contactPerson: regex }, { phone: regex }, { alternatePhone: regex }, { email: regex }]; }
  res.json(await responseList(Dealer, filter, req, { name: 1 }));
});
router.get("/dealers/:id", async (req, res) => {
  if (!validObjectId(req.params.id)) throw fail(400, "INVALID_ID", "Dealer id is invalid.");
  const dealer = await Dealer.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!dealer) throw fail(404, "NOT_FOUND", "Dealer was not found.");
  const [purchases, totals] = await Promise.all([
    responseList(Purchase, { agencyId: agency(req), dealerId: dealer._id }, req, { issuedAt: -1, documentNumber: -1 }),
    Purchase.aggregate([{ $match: { agencyId: agency(req), dealerId: dealer._id } }, { $group: { _id: null, count: { $sum: 1 }, postedTotalPaise: { $sum: { $cond: [{ $eq: ["$status", "posted"] }, "$totalPaise", 0] } } } }]),
  ]);
  res.json({ data: { dealer, purchases: purchases.data, purchasePagination: purchases.pagination, purchaseCount: totals[0]?.count || 0, postedTotalPaise: totals[0]?.postedTotalPaise || 0 } });
});
router.patch("/dealers/:id", async (req, res) => {
  const fields = ["name", "contactPerson", "address", "phone", "alternatePhone", "email", "notes"];
  const update = Object.fromEntries(fields.filter(key => req.body[key] !== undefined).map(key => [key, cleanText(req.body[key])]));
  if (update.name !== undefined) { if (!update.name) throw fail(400, "INVALID_DEALER", "Dealer name is required."); update.searchName = update.name.toLowerCase(); }
  if (req.body.isActive !== undefined) update.isActive = Boolean(req.body.isActive);
  if (update.searchName) { const escapedName = update.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); const duplicate = await Dealer.exists({ agencyId: agency(req), _id: { $ne: req.params.id }, $or: [{ searchName: update.searchName }, { name: { $regex: `^${escapedName}$`, $options: "i" } }] }); if (duplicate) throw fail(409, "DEALER_EXISTS", "A dealer with this name already exists."); }
  const data = await Dealer.findOneAndUpdate({ _id: req.params.id, agencyId: agency(req) }, { $set: update }, { returnDocument: "after", runValidators: true });
  if (!data) throw fail(404, "NOT_FOUND", "Dealer was not found."); res.json({ data });
});

// Purchases receive stock atomically with the purchase record.
router.post("/purchases", async (req, res) => {
  await enforceGuestLimit(req, "purchases");
  const items = req.body.items; if (!Array.isArray(items) || !items.length) throw fail(400, "INVALID_ITEMS", "At least one purchase line is required.");
  if (!validObjectId(req.body.dealerId)) throw fail(400, "INVALID_DEALER", "Select a saved dealer for this purchase.");
  const purchasedAt = req.body.purchasedAt ? parseDate(req.body.purchasedAt) : new Date();
  const supplierInvoiceNumber = cleanText(req.body.supplierInvoiceNumber); if (supplierInvoiceNumber.length > 100) throw fail(400, "INVALID_INVOICE_NUMBER", "Supplier invoice number must be 100 characters or fewer.");
  const notes = cleanText(req.body.notes);
  const purchase = await runTransaction(async session => {
    const documentNumber = (await Purchase.findOne({ agencyId: agency(req) }).sort({ documentNumber: -1 }).session(session).select("documentNumber").lean())?.documentNumber + 1 || 1;
    const purchaseId = new mongoose.Types.ObjectId();
    const dealer = await Dealer.findOne({ _id: req.body.dealerId, agencyId: agency(req), isActive: true }).session(session);
    if (!dealer) throw fail(400, "INVALID_DEALER", "Select an active dealer.");
    let subtotal = 0; const snapshots = [], seenBatches = new Set();
    for (const line of items) {
      if (!validObjectId(line.productId)) throw fail(400, "INVALID_PRODUCT", "A purchase product is invalid.");
      const product = await Product.findOne({ _id: line.productId, agencyId: agency(req), isActive: true }).session(session); if (!product) throw fail(400, "INVALID_PRODUCT", "A purchase product is invalid.");
      const quantity = positiveInt(line.quantity, "Quantity"), cost = amount(line.unitCostPaise, "Unit cost"), mrp = amount(line.mrpPaise, "MRP"), sell = amount(line.sellPricePaise, "Sell price"), expiryDate = parseDate(line.expiryDate), batchNumber = cleanText(line.batchNumber);
      if (!batchNumber) throw fail(400, "INVALID_BATCH", "Batch number is required.");
      const batchKey = `${product._id}:${batchNumber.toLowerCase()}`; if (seenBatches.has(batchKey)) throw fail(400, "DUPLICATE_BATCH", "Each product and batch may appear only once in a purchase."); seenBatches.add(batchKey);
      const batch = await Batch.findOneAndUpdate({ agencyId: agency(req), productId: product._id, batchNumber }, { $setOnInsert: { expiryDate, purchaseUnitCostPaise: cost, mrpPaise: mrp, sellPricePaise: sell }, $inc: { quantityOnHand: quantity } }, { returnDocument: "after", upsert: true, runValidators: true, session });
      if (batch.expiryDate.getTime() !== expiryDate.getTime()) throw fail(409, "BATCH_EXPIRY_MISMATCH", "Existing batch number has a different expiry date.");
      batch.margin_percentage = marginPercentage(batch.sellPricePaise, batch.purchaseUnitCostPaise); await batch.save({ session });
      const lineTotal = quantity * cost; if (!Number.isSafeInteger(lineTotal) || !Number.isSafeInteger(subtotal + lineTotal)) throw fail(400, "AMOUNT_TOO_LARGE", "Purchase total is too large."); subtotal += lineTotal;
      snapshots.push({ productId: product._id, batchId: batch._id, name: product.name, batchNumber, expiryDate, quantity, unitCostPaise: cost, unitPricePaise: sell, mrpPaise: mrp, lineTotalPaise: lineTotal });
      await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "purchase", quantity, unitCostPaise: cost, sourceType: "purchase", sourceId: purchaseId, occurredAt: purchasedAt }], { session });
    }
    const [doc] = await Purchase.create([{ _id: purchaseId, agencyId: agency(req), documentNumber, dealerId: dealer._id, dealerSnapshot: { name: dealer.name, address: dealer.address, phone: dealer.phone, alternatePhone: dealer.alternatePhone, email: dealer.email, contactPerson: dealer.contactPerson }, supplierInvoiceNumber, notes, status: "posted", items: snapshots, subtotalPaise: subtotal, discountPaise: 0, taxPaise: 0, totalPaise: subtotal, paidPaise: subtotal, balancePaise: 0, issuedAt: purchasedAt }], { session });
    return doc;
  });
  res.status(201).json({ data: purchase });
});
router.patch("/purchases/:id", async (req, res) => {
  if (!validObjectId(req.params.id)) throw fail(400, "INVALID_ID", "Purchase id is invalid.");
  const items = req.body.items; if (!Array.isArray(items) || !items.length) throw fail(400, "INVALID_ITEMS", "At least one purchase line is required.");
  if (!validObjectId(req.body.dealerId)) throw fail(400, "INVALID_DEALER", "Select a saved dealer for this purchase.");
  const purchasedAt = req.body.purchasedAt ? parseDate(req.body.purchasedAt) : new Date();
  const supplierInvoiceNumber = cleanText(req.body.supplierInvoiceNumber); if (supplierInvoiceNumber.length > 100) throw fail(400, "INVALID_INVOICE_NUMBER", "Supplier invoice number must be 100 characters or fewer.");
  const notes = cleanText(req.body.notes);
  const updated = await runTransaction(async session => {
    const purchase = await Purchase.findOne({ _id: req.params.id, agencyId: agency(req), status: "posted" }).session(session);
    if (!purchase) throw fail(404, "NOT_FOUND", "Posted purchase was not found.");
    const dealer = await Dealer.findOne({ _id: req.body.dealerId, agencyId: agency(req) }).session(session);
    if (!dealer) throw fail(400, "INVALID_DEALER", "Dealer was not found.");
    const oldItems = purchase.items.map(item => item.toObject ? item.toObject() : item);
    const oldQuantityByBatch = new Map(), newQuantityByBatch = new Map(), batchesById = new Map(), snapshots = [], seenBatches = new Set();
    for (const item of oldItems) oldQuantityByBatch.set(String(item.batchId), (oldQuantityByBatch.get(String(item.batchId)) || 0) + Number(item.quantity));
    let subtotal = 0;
    for (const line of items) {
      if (!validObjectId(line.productId)) throw fail(400, "INVALID_PRODUCT", "A purchase product is invalid.");
      const product = await Product.findOne({ _id: line.productId, agencyId: agency(req) }).session(session); if (!product) throw fail(400, "INVALID_PRODUCT", "A purchase product is invalid.");
      const quantity = positiveInt(line.quantity, "Quantity"), cost = amount(line.unitCostPaise, "Unit cost"), mrp = amount(line.mrpPaise, "MRP"), sell = amount(line.sellPricePaise, "Sell price"), expiryDate = parseDate(line.expiryDate), batchNumber = cleanText(line.batchNumber);
      if (!batchNumber) throw fail(400, "INVALID_BATCH", "Batch number is required.");
      const batchKey = `${product._id}:${batchNumber.toLowerCase()}`; if (seenBatches.has(batchKey)) throw fail(400, "DUPLICATE_BATCH", "Each product and batch may appear only once in a purchase."); seenBatches.add(batchKey);
      let batch = await Batch.findOne({ agencyId: agency(req), productId: product._id, batchNumber }).session(session);
      if (batch && batch.expiryDate.getTime() !== expiryDate.getTime()) throw fail(409, "BATCH_EXPIRY_MISMATCH", "Existing batch number has a different expiry date.");
      if (!batch) batch = new Batch({ agencyId: agency(req), productId: product._id, batchNumber, expiryDate, purchaseUnitCostPaise: cost, mrpPaise: mrp, sellPricePaise: sell, quantityOnHand: 0 });
      batch.purchaseUnitCostPaise = cost; batch.mrpPaise = mrp; batch.sellPricePaise = sell; batch.margin_percentage = marginPercentage(sell, cost);
      batchesById.set(String(batch._id), batch); newQuantityByBatch.set(String(batch._id), (newQuantityByBatch.get(String(batch._id)) || 0) + quantity);
      const lineTotalPaise = quantity * cost; if (!Number.isSafeInteger(lineTotalPaise) || !Number.isSafeInteger(subtotal + lineTotalPaise)) throw fail(400, "AMOUNT_TOO_LARGE", "Purchase total is too large."); subtotal += lineTotalPaise;
      snapshots.push({ productId: product._id, batchId: batch._id, name: product.name, batchNumber, expiryDate, quantity, unitCostPaise: cost, unitPricePaise: sell, mrpPaise: mrp, lineTotalPaise });
    }
    for (const item of oldItems) {
      const key = String(item.batchId);
      if (!batchesById.has(key)) {
        const batch = await Batch.findOne({ _id: item.batchId, agencyId: agency(req) }).session(session);
        if (!batch) throw fail(409, "BATCH_MISSING", "An original purchase batch is missing; reconcile stock before editing.");
        batchesById.set(key, batch);
      }
    }
    for (const [batchId, batch] of batchesById) {
      const delta = (newQuantityByBatch.get(batchId) || 0) - (oldQuantityByBatch.get(batchId) || 0);
      if (batch.quantityOnHand + delta < 0) throw fail(409, "STOCK_ALREADY_USED", "This purchase cannot be edited because some received stock has already been used.");
      batch.quantityOnHand += delta; await batch.save({ session });
    }
    for (const item of oldItems) await StockMovement.create([{ agencyId: agency(req), productId: item.productId, batchId: item.batchId, kind: "purchase_return", quantity: -item.quantity, unitCostPaise: item.unitCostPaise, sourceType: "purchase_edit_reversal", sourceId: purchase._id, occurredAt: new Date(), notes: `Purchase #${purchase.documentNumber} edited` }], { session });
    for (const item of snapshots) await StockMovement.create([{ agencyId: agency(req), productId: item.productId, batchId: item.batchId, kind: "purchase", quantity: item.quantity, unitCostPaise: item.unitCostPaise, sourceType: "purchase", sourceId: purchase._id, occurredAt: purchasedAt, notes: `Purchase #${purchase.documentNumber} updated` }], { session });
    purchase.dealerId = dealer._id; purchase.dealerSnapshot = { name: dealer.name, address: dealer.address, phone: dealer.phone, alternatePhone: dealer.alternatePhone, email: dealer.email, contactPerson: dealer.contactPerson };
    purchase.supplierInvoiceNumber = supplierInvoiceNumber; purchase.notes = notes; purchase.issuedAt = purchasedAt; purchase.items = snapshots; purchase.subtotalPaise = subtotal; purchase.totalPaise = subtotal; purchase.paidPaise = subtotal; purchase.balancePaise = 0;
    await purchase.save({ session }); return purchase;
  });
  res.json({ data: updated });
});
router.get("/purchases", async (req, res) => { const filter = { agencyId: agency(req) }; if (req.query.from || req.query.to) filter.issuedAt = { ...(req.query.from && { $gte: parseDate(req.query.from) }), ...(req.query.to && { $lte: parseDate(req.query.to) }) }; res.json(await responseList(Purchase, filter, req)); });
router.get("/purchases/:id", async (req, res) => { const data = await Purchase.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!data) throw fail(404, "NOT_FOUND", "Purchase was not found."); res.json({ data }); });
router.post("/purchases/:id/void", async (req, res) => { const data = await runTransaction(session => voidPurchase(req.params.id, agency(req), cleanText(req.body.reason), session)); res.json({ data }); });
router.delete("/purchases/:id", async (req, res) => { const data = await runTransaction(session => voidPurchase(req.params.id, agency(req), "Purchase deleted by owner", session)); res.json({ data }); });
router.post("/purchases/bulk-void", async (req, res) => {
  const ids = req.body.ids; if (!Array.isArray(ids) || !ids.length || ids.some(id => !validObjectId(id))) throw fail(400, "INVALID_IDS", "Provide purchase ids.");
  const data = await runTransaction(async session => { const result = []; for (const id of ids) result.push(await voidPurchase(id, agency(req), cleanText(req.body.reason), session)); return result; });
  res.json({ data });
});

// Sales consume earliest-expiring eligible stock first. Posted documents are immutable; corrections use voiding.
router.post("/bills", async (req, res) => {
  await enforceGuestLimit(req, "bills");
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
      let remaining = Number(line.quantity); const allowsFraction = ["tablet", "capsule"].includes(product.type); if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 100000 || (!allowsFraction && !Number.isSafeInteger(remaining))) throw fail(400, "INVALID_QUANTITY", allowsFraction ? "Quantity must be positive." : "Quantity must be a positive whole number for this product.");
      const batchFilter = { agencyId: agency(req), productId: product._id, quantityOnHand: { $gt: 0 }, expiryDate: { $gt: new Date() } }; if (line.batchId) batchFilter._id = line.batchId;
      const batches = await Batch.find(batchFilter).sort({ expiryDate: 1 }).session(session); if (line.batchId && !batches.length) throw fail(400, "INVALID_BATCH", `Selected batch for ${product.name} is unavailable.`);
      const available = batches.reduce((n, b) => n + b.quantityOnHand, 0); if (available < remaining) throw fail(409, "INSUFFICIENT_STOCK", `Insufficient stock for ${product.name}. Available: ${available}.`);
      for (const batch of batches) {
        if (!remaining) break; const qty = Math.min(remaining, batch.quantityOnHand); batch.quantityOnHand -= qty; await batch.save({ session }); remaining -= qty;
        const unitPrice = amount(line.unitPricePaise ?? (customer ? batch.sellPricePaise : batch.mrpPaise), "Unit price"), lineTotal = Math.round(unitPrice * qty); if (!Number.isSafeInteger(lineTotal)) throw fail(400, "AMOUNT_TOO_LARGE", "Bill total is too large."); subtotal += lineTotal;
        snapshots.push({ productId: product._id, batchId: batch._id, name: product.name, sizeLabel: product.stripSize ? `${product.stripSize}/strip` : product.size || "", batchNumber: batch.batchNumber, expiryDate: batch.expiryDate, quantity: qty, unitPricePaise: unitPrice, unitCostPaise: batch.purchaseUnitCostPaise, mrpPaise: batch.mrpPaise, lineTotalPaise: lineTotal });
        await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "sale", quantity: -qty, unitCostPaise: batch.purchaseUnitCostPaise, sourceType: "bill", sourceId: billId, occurredAt: req.body.issuedAt ? parseDate(req.body.issuedAt) : new Date() }], { session });
      }
    }
    const discount = amount(req.body.discountPaise || 0, "Discount"), tax = amount(req.body.taxPaise || 0, "Tax"); if (discount > subtotal) throw fail(400, "INVALID_DISCOUNT", "Discount cannot exceed subtotal.");
    const total = subtotal - discount + tax, paid = amount(req.body.paidPaise || 0, "Paid amount"); if (paid > total) throw fail(400, "INVALID_PAYMENT", "Paid amount cannot exceed bill total."); if (discount + paid > subtotal + tax) throw fail(400, "INVALID_PAYMENT", "Discount and paid amount together cannot exceed the bill amount.");
    const [doc] = await Bill.create([{ _id: billId, agencyId: agency(req), documentNumber, customerId: customer?._id, customerSnapshot: customer ? { name: customer.name, phone: customer.phone, address: customer.address } : { name: "Walk-in" }, status: "success", items: snapshots, subtotalPaise: subtotal, discountPaise: discount, taxPaise: tax, totalPaise: total, paidPaise: paid, balancePaise: total - paid, issuedAt: req.body.issuedAt ? parseDate(req.body.issuedAt) : new Date() }], { session });
    const sold = new Map(); for (const item of snapshots) sold.set(String(item.productId), (sold.get(String(item.productId)) || 0) + item.quantity);
    for (const [productId, quantity] of sold) { const product = await Product.findById(productId).session(session); await Consumption.create([{ agencyId: agency(req), productId: product._id, productName: product.name, quantity, sourceType: "bill", sourceId: billId, reason: `Bill #${documentNumber}`, occurredAt: doc.issuedAt }], { session }); }
    if (customer) { customer.lastVisitedAt = doc.issuedAt; await customer.save({ session }); if (paid) await Payment.create([{ agencyId: agency(req), customerId: customer._id, billId: doc._id, kind: "receipt", amountPaise: paid, method: req.body.paymentMethod || "cash", occurredAt: doc.issuedAt }], { session }); }
    return doc;
  });
  res.status(201).json({ data: bill });
});
router.get("/bills", async (req, res) => { const filter = { agencyId: agency(req) }; if (req.query.customerId) filter.customerId = req.query.customerId; if (req.query.status === "success") filter.status = { $in: ["success", "posted"] }; else if (req.query.status === "cancelled") filter.status = { $in: ["cancelled", "void"] }; else if (req.query.status) filter.status = req.query.status; if (req.query.from || req.query.to) filter.issuedAt = { ...(req.query.from && { $gte: parseDate(req.query.from) }), ...(req.query.to && { $lte: parseDate(req.query.to) }) }; if (req.query.minCreditPaise !== undefined && Number.isSafeInteger(Number(req.query.minCreditPaise)) && Number(req.query.minCreditPaise) >= 0) filter.balancePaise = { $gte: Number(req.query.minCreditPaise) }; if (req.query.minTotalPaise !== undefined && Number.isSafeInteger(Number(req.query.minTotalPaise)) && Number(req.query.minTotalPaise) >= 0) filter.totalPaise = { $gte: Number(req.query.minTotalPaise) }; const result=await responseList(Bill, filter, req); result.data=result.data.map(presentBill); res.json(result); });
router.get("/bills/:id", async (req, res) => { const data = await Bill.findOne({ _id: req.params.id, agencyId: agency(req) }).lean(); if (!data) throw fail(404, "NOT_FOUND", "Bill was not found."); res.json({ data:presentBill(data) }); });
router.patch("/bills/:id", async (req, res) => {
  if (!Array.isArray(req.body.items) || !req.body.items.length) throw fail(400, "INVALID_ITEMS", "At least one bill line is required.");
  const batchKeys = req.body.items.filter(line => line.batchId).map(line => `${line.productId}:${line.batchId}`); if (new Set(batchKeys).size !== batchKeys.length) throw fail(400, "DUPLICATE_BATCH", "A product batch can appear only once on a bill.");
  const updated = await runTransaction(async session => {
    const bill = await Bill.findOne({ _id: req.params.id, agencyId: agency(req), status: { $in: liveBillStatuses } }).session(session); if (!bill) throw fail(404, "NOT_FOUND", "Active bill was not found.");
    const previousCustomerId = bill.customerId;
    const previouslyBilledProductIds = new Set(bill.items.map(item => String(item.productId)));
    for (const item of bill.items) { const batch = await Batch.findOne({ _id: item.batchId, agencyId: agency(req) }).session(session); if (!batch) throw fail(409, "BATCH_MISSING", "A bill batch is missing; reconcile stock before editing."); batch.quantityOnHand += item.quantity; await batch.save({ session }); }
    await StockMovement.deleteMany({ agencyId: agency(req), sourceType: "bill", sourceId: bill._id, kind: "sale" }).session(session);
    await Consumption.deleteMany({ agencyId: agency(req), sourceType: "bill", sourceId: bill._id }).session(session);
    const customer = req.body.customerId ? await Customer.findOne({ _id: req.body.customerId, agencyId: agency(req), isActive: true }).session(session) : null; if (req.body.customerId && !customer) throw fail(400, "INVALID_CUSTOMER", "Customer was not found.");
    let subtotal = 0; const snapshots = []; const sold = new Map();
    for (const line of req.body.items) {
      const product = await Product.findOne({ _id: line.productId, agencyId: agency(req) }).session(session); if (!product || (!product.isActive && !previouslyBilledProductIds.has(String(product._id)))) throw fail(400, "INVALID_PRODUCT", "A bill product is invalid or inactive.");
      const quantity = Number(line.quantity), fractional = ["tablet", "capsule"].includes(product.type); if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100000 || (!fractional && !Number.isSafeInteger(quantity))) throw fail(400, "INVALID_QUANTITY", fractional ? "Quantity must be positive." : "Quantity must be a positive whole number for this product.");
      if (!validObjectId(line.batchId)) throw fail(400, "INVALID_BATCH", `Select a batch for ${product.name}.`);
      const batch = await Batch.findOne({ _id: line.batchId, agencyId: agency(req), productId: product._id, expiryDate: { $gt: new Date() } }).session(session); if (!batch) throw fail(400, "INVALID_BATCH", `Selected batch for ${product.name} is unavailable or expired.`);
      if (batch.quantityOnHand < quantity) throw fail(409, "INSUFFICIENT_STOCK", `Insufficient stock in batch ${batch.batchNumber}. Available: ${batch.quantityOnHand}.`);
      const unitPrice = amount(line.unitPricePaise ?? (customer ? batch.sellPricePaise : batch.mrpPaise), "Unit price"), lineTotalPaise = Math.round(unitPrice * quantity); if (!Number.isSafeInteger(lineTotalPaise)) throw fail(400, "AMOUNT_TOO_LARGE", "Bill total is too large.");
      subtotal += lineTotalPaise; batch.quantityOnHand -= quantity; await batch.save({ session });
      snapshots.push({ productId: product._id, batchId: batch._id, name: product.name, sizeLabel: product.stripSize ? `${product.stripSize}/strip` : product.size || "", batchNumber: batch.batchNumber, expiryDate: batch.expiryDate, quantity, unitPricePaise: unitPrice, unitCostPaise: batch.purchaseUnitCostPaise, mrpPaise: batch.mrpPaise, lineTotalPaise });
      sold.set(String(product._id), (sold.get(String(product._id)) || 0) + quantity);
      await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "sale", quantity: -quantity, unitCostPaise: batch.purchaseUnitCostPaise, sourceType: "bill", sourceId: bill._id, occurredAt: bill.issuedAt }], { session });
    }
    const discount = amount(req.body.discountPaise || 0, "Discount"), tax = amount(req.body.taxPaise ?? bill.taxPaise ?? 0, "Tax"); if (discount > subtotal) throw fail(400, "INVALID_DISCOUNT", "Discount cannot exceed subtotal."); const total = subtotal - discount + tax; const paid = amount(req.body.paidPaise ?? bill.paidPaise, "Paid amount"); if (paid > total) throw fail(400, "INVALID_PAYMENT", "Paid amount cannot exceed bill total."); if (discount + paid > subtotal + tax) throw fail(400, "INVALID_PAYMENT", "Discount and paid amount together cannot exceed the bill amount.");
    const previousPaid = bill.paidPaise || 0;
    if (previousCustomerId && String(previousCustomerId) !== String(customer?._id || "")) await Payment.updateMany({ agencyId: agency(req), customerId: previousCustomerId, billId: bill._id }, { $set: { customerId: customer?._id || previousCustomerId } }, { session });
    const paymentCustomer = customer || (previousCustomerId ? await Customer.findOne({ _id: previousCustomerId, agencyId: agency(req) }).session(session) : null); const deltaPaid = paid - previousPaid;
    if (paymentCustomer && deltaPaid > 0) await Payment.create([{ agencyId: agency(req), customerId: paymentCustomer._id, billId: bill._id, kind: "receipt", amountPaise: deltaPaid, method: req.body.paymentMethod || "cash", reference: "Bill updated" }], { session });
    if (paymentCustomer && deltaPaid < 0) await Payment.create([{ agencyId: agency(req), customerId: paymentCustomer._id, billId: bill._id, kind: "refund", amountPaise: -deltaPaid, method: "other", reference: "Bill updated" }], { session });
    bill.customerId = customer?._id; bill.customerSnapshot = customer ? { name: customer.name, phone: customer.phone, address: customer.address } : { name: "Walk-in" }; bill.items = snapshots; bill.subtotalPaise = subtotal; bill.discountPaise = discount; bill.taxPaise = tax; bill.totalPaise = total; bill.paidPaise = paid; bill.balancePaise = total - paid; bill.status="success"; await bill.save({ session });
    for (const [productId, quantity] of sold) { const product = await Product.findById(productId).session(session); await Consumption.create([{ agencyId: agency(req), productId: product._id, productName: product.name, quantity, sourceType: "bill", sourceId: bill._id, reason: `Bill #${bill.documentNumber}`, occurredAt: bill.issuedAt }], { session }); }
    const visitCustomerIds = [...new Set([previousCustomerId, customer?._id].filter(Boolean).map(String))];
    for (const customerId of visitCustomerIds) { const visitCustomer = await Customer.findOne({ _id: customerId, agencyId: agency(req) }).session(session); if (!visitCustomer) continue; const latest = await Bill.findOne({ agencyId: agency(req), customerId: visitCustomer._id, status: { $in: liveBillStatuses } }).sort({ issuedAt: -1 }).session(session); visitCustomer.lastVisitedAt = latest?.issuedAt; await visitCustomer.save({ session }); }
    return bill;
  });
  res.json({ data: presentBill(updated) });
});
router.post("/bills/:id/void", async (req, res) => { const data = await runTransaction(session => voidBill(req.params.id, agency(req), cleanText(req.body.reason), session)); res.json({ data }); });
router.post("/bills/bulk-void", async (req, res) => {
  const ids = req.body.ids; if (!Array.isArray(ids) || !ids.length || ids.some(id => !validObjectId(id))) throw fail(400, "INVALID_IDS", "Provide bill ids.");
  const data = await runTransaction(async session => { const result = []; for (const id of ids) result.push(await voidBill(id, agency(req), cleanText(req.body.reason), session)); return result; });
  res.json({ data });
});
router.post("/bills/:id/payments", async (req, res) => {
  const payment = await runTransaction(async session => {
    const bill = await Bill.findOne({ _id: req.params.id, agencyId: agency(req), status: { $in: liveBillStatuses } }).session(session); if (!bill) throw fail(404, "NOT_FOUND", "Bill was not found.");
    const n = amount(req.body.amountPaise, "Payment amount"); if (!n || n > bill.balancePaise) throw fail(400, "INVALID_PAYMENT", "Payment must be positive and no greater than the outstanding balance.");
    bill.paidPaise += n; bill.balancePaise -= n; await bill.save({ session });
    if (bill.customerId) return (await Payment.create([{ agencyId: agency(req), customerId: bill.customerId, billId: bill._id, kind: "receipt", amountPaise: n, method: req.body.method || "cash", reference: cleanText(req.body.reference) }], { session }))[0];
    return { amountPaise: n, billId: bill._id };
  }); res.status(201).json({ data: payment });
});

router.post("/consumptions", async (req, res) => {
  await enforceGuestLimit(req, "consumption");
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
  for (const line of req.body.items) {
    const productId = String(line.productId || ""), batchId = String(line.batchId || ""), quantity = Number(line.quantity);
    if (!validObjectId(productId)) throw fail(400, "INVALID_PRODUCT", "A selected product was not found.");
    if (!validObjectId(batchId)) throw fail(400, "INVALID_BATCH", "Select a batch for every consumption line.");
    if (!Number.isFinite(quantity) || quantity <= 0) throw fail(400, "INVALID_QUANTITY", "Quantities must be positive.");
    const product = totals.get(productId) || { quantity: 0, batches: new Map() };
    product.quantity += quantity; product.batches.set(batchId, (product.batches.get(batchId) || 0) + quantity); totals.set(productId, product);
  }
  const records = await runTransaction(async session => {
    const out = [];
    for (const [productId, allocation] of totals) {
      const product = await Product.findOne({ _id: productId, agencyId: agency(req), isActive: true }).session(session); if (!product) throw fail(400, "INVALID_PRODUCT", "A selected product was not found.");
      const requestedBatchIds = [...allocation.batches.keys()];
      const batches = await Batch.find({ _id: { $in: requestedBatchIds }, agencyId: agency(req), productId: product._id, quantityOnHand: { $gt: 0 }, expiryDate: { $gt: new Date() } }).session(session);
      const batchesById = new Map(batches.map(batch => [String(batch._id), batch]));
      for (const [batchId, quantity] of allocation.batches) {
        const batch = batchesById.get(batchId);
        if (!batch) throw fail(400, "INVALID_BATCH", `A selected batch for ${product.name} is unavailable or expired.`);
        if (quantity > batch.quantityOnHand) throw fail(409, "INSUFFICIENT_STOCK", `Batch ${batch.batchNumber} has only ${batch.quantityOnHand} units available.`);
      }
      const id = new mongoose.Types.ObjectId();
      for (const [batchId, quantity] of allocation.batches) {
        const batch = batchesById.get(batchId); batch.quantityOnHand -= quantity; await batch.save({ session });
        await StockMovement.create([{ agencyId: agency(req), productId: product._id, batchId: batch._id, kind: "consumption", quantity: -quantity, sourceType: "consumption", sourceId: id, occurredAt }], { session });
      }
      const [record] = await Consumption.create([{ _id: id, agencyId: agency(req), productId: product._id, productName: product.name, batchId: requestedBatchIds[0], quantity: allocation.quantity, occurredAt, reason: cleanText(req.body.reason) }], { session }); out.push(record);
    }
    return out;
  });
  res.status(201).json({ data: records });
});
router.get("/reports/consumption", async (req, res) => {
  const match = { agencyId: agency(req), occurredAt: { $gte: req.query.from ? parseDate(req.query.from) : new Date(Date.now() - 90 * 86400000), $lte: req.query.to ? parseDate(req.query.to) : new Date() } };
  if (req.query.productId) match.productId = new mongoose.Types.ObjectId(req.query.productId);
  const { limit, skip } = page(req);
  const [result] = await Consumption.aggregate([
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
    { $facet: { data: [{ $sort: { "_id.date": -1, productName: 1 } }, { $skip: skip }, { $limit: limit }], total: [{ $count: "value" }] } },
  ]);
  const total = result.total[0]?.value || 0;
  res.json({ data: result.data.map(row => ({ productId: row.productId, productName: row.productName, date: row._id.date, quantity: row.quantity })), pagination: { page: Math.floor(skip / limit) + 1, limit, total, pages: Math.ceil(total / limit) } });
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
    const requiredForHorizon = Number((averageDailyConsumption * horizonDays).toFixed(3));
    const quantityToPurchase = Math.ceil(Math.max(0, requiredForHorizon - availableQuantity));
    return { productId: p._id, name: p.name, lookbackDays, horizonDays, consumedInPeriod, averageDailyConsumption: Number(averageDailyConsumption.toFixed(3)), requiredForHorizon, availableQuantity, quantityToPurchase };
  }).filter(item => item.quantityToPurchase > 0);
  const { limit, skip } = page(req), total = data.length;
  res.json({ data: data.slice(skip, skip + limit), pagination: { page: Math.floor(skip / limit) + 1, limit, total, pages: Math.ceil(total / limit) }, parameters: { lookbackDays, horizonDays, calculatedAt: new Date() } });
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
