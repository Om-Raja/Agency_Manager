import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Session, User } from "./models.js";

const scrypt = promisify(scryptCallback);
const digest = value => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `${salt.toString("hex")}:${Buffer.from(key).toString("hex")}`;
}

export function isStrongPassword(password) {
  return typeof password === "string"
    && password.length >= 8
    && /[A-Z]/.test(password)
    && /[a-z]/.test(password)
    && /\d/.test(password);
}

export async function verifyPassword(password, encoded) {
  const [saltHex, keyHex] = (encoded || "").split(":");
  if (!saltHex || !keyHex) return false;
  const actual = Buffer.from(await scrypt(password, Buffer.from(saltHex, "hex"), 64));
  const expected = Buffer.from(keyHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createSession(userId) {
  const raw = token();
  await Session.create({ userId, tokenHash: digest(raw), expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 3) });
  return raw;
}

export async function authenticate(req, res, next) {
  try {
    const raw = req.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (!raw) return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } });
    const session = await Session.findOne({ tokenHash: digest(raw), expiresAt: { $gt: new Date() } });
    if (!session) return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Session is invalid or expired." } });
    await Session.updateOne({ _id: session._id }, { $set: { expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 3) } });
    const user = await User.findOne({ _id: session.userId, isActive: true }).select("_id agencyId name email role isGuest");
    if (!user) return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Account is inactive." } });
    req.user = user;
    req.session = session;
    next();
  } catch (error) { next(error); }
}

export async function revokeSession(req) {
  const raw = req.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (raw) await Session.deleteOne({ tokenHash: digest(raw) });
}
