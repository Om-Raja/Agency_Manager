import "dotenv/config";
import express from "express";
import mongoose from "mongoose";
import path from "node:path";
import { fileURLToPath } from "node:url";
import api from "./routes.js";

const app = express();
const localOrigins = ["http://localhost:5173", "http://127.0.0.1:5173"];
const allowedOrigins = new Set((process.env.CORS_ORIGINS || (process.env.VERCEL ? "" : localOrigins.join(",")))
  .split(",").map(origin => origin.trim()).filter(Boolean));
let databaseConnection;

app.disable("x-powered-by");
app.use((req, res, next) => {
  const origin = req.get("origin");
  const allowed = origin && allowedOrigins.has(origin);
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
  }
  if (req.method === "OPTIONS") return res.sendStatus(allowed ? 204 : 403);
  next();
});
app.use(express.json({ limit: "1mb" }));
app.use(async (req, res, next) => {
  try {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    if (mongoose.connection.readyState !== 1) {
      if (!databaseConnection || mongoose.connection.readyState === 0 || mongoose.connection.readyState === 3) {
        databaseConnection = mongoose.connect(process.env.MONGO_URI).catch(error => {
          databaseConnection = null;
          throw error;
        });
      }
      await databaseConnection;
    }
    next();
  } catch (error) {
    next(error);
  }
});
app.use("/api/v1", api);

// Vercel serves static frontend files from the separate frontend project.
// Keep this fallback for the combined local production build.
if (!process.env.VERCEL) {
  const frontendDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../frontend/dist");
  app.use(express.static(frontendDist));
  app.get("/{*path}", (req, res) => res.sendFile(path.join(frontendDist, "index.html")));
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.type === "entity.parse.failed" ? 400 : (err.status || 500);
  res.status(status).json({ error: { code: err.type === "entity.parse.failed" ? "INVALID_JSON" : (err.code || "INTERNAL_ERROR"), message: err.type === "entity.parse.failed" ? "Request body must be valid JSON." : (status < 500 ? err.message : "An unexpected server error occurred.") } });
});

export default app;

if (!process.env.VERCEL) {
  const port = Number(process.env.PORT || 3001);
  const host = process.env.HOST || "127.0.0.1";
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port.");
  app.listen(port, host, async () => {
    try {
      if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required. Add it to backend/.env.");
      databaseConnection ||= mongoose.connect(process.env.MONGO_URI);
      await databaseConnection;
      console.log(`Agency Manager API listening on http://${host}:${port}`);
    } catch (error) {
      console.error("MongoDB connection failed; check MONGO_URI, Atlas network access, and database credentials.");
      console.error(`${error.name}${error.code ? ` (${error.code})` : ""}`);
      process.exit(1);
    }
  });
}
