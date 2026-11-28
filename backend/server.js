import "dotenv/config";
import express from "express";
import mongoose from "mongoose";
import path from "node:path";
import { fileURLToPath } from "node:url";
import api from "./routes.js";

const app = express();
const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || "127.0.0.1";

if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required. Add it to backend/.env.");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port.");

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use("/api/v1", api);
const frontendDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../frontend/dist");
app.use(express.static(frontendDist));
app.get("/{*path}", (req, res) => res.sendFile(path.join(frontendDist, "index.html")));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.type === "entity.parse.failed" ? 400 : 500;
  res.status(status).json({ error: { code: status === 400 ? "INVALID_JSON" : "INTERNAL_ERROR", message: status === 400 ? "Request body must be valid JSON." : "An unexpected server error occurred." } });
});

try {
  await mongoose.connect(process.env.MONGO_URI);
} catch (error) {
  console.error("MongoDB connection failed; the API did not start. Check MONGO_URI, Atlas network access, and database credentials.");
  console.error(`${error.name}${error.code ? ` (${error.code})` : ""}`);
  process.exit(1);
}
const server = app.listen(port, host, () => console.log(`Agency Manager API listening on http://${host}:${port}`));

async function shutdown(signal) {
  console.log(`${signal} received; shutting down.`);
  server.close(async () => { await mongoose.disconnect(); process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
