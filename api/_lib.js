/* ============================================================
   ZakaPro — Bibliothèque partagée des fonctions serverless
   · Pool PostgreSQL Neon (DATABASE_URL), URL assainie pour le
     driver serverless (channel_binding retiré — géré par TLS)
   · JWT HS256 en cookie httpOnly (zakapro_token)
   · Réponses JSON unifiées { success, ... } — plus de 500 brut
   Sécurité : aucune clé n'est exposée au client.
   ============================================================ */

import { Pool } from "@neondatabase/serverless";
import ws from "ws";
import jwt from "jsonwebtoken";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";

const JWT_SECRET = String(process.env.JWT_SECRET || "").trim();
const JWT_SECRET_MIN_LENGTH = 32;
const COOKIE_NAME = "zakapro_token";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 7; // 7 jours

function cleanDbUrl(url) {
  return String(url || "")
    .replace(/([?&])channel_binding=require(&|$)/g, (_m, p1, p2) => (p2 ? p1 : ""))
    .replace(/[?&]$/, "");
}

const DB_URL = cleanDbUrl(process.env.DATABASE_URL);

export const pool = DB_URL
  ? new Pool({
      connectionString: DB_URL,
      max: 3,
      webSocketConstructor: ws,
    })
  : null;

export function dbReady() {
  return pool !== null;
}

// Aucune clé de session de secours : une configuration absente ou trop courte
// doit désactiver explicitement l’authentification plutôt que signer des JWT prévisibles.
export function authReady() {
  return JWT_SECRET.length >= JWT_SECRET_MIN_LENGTH;
}

function cookieAttributes() {
  const secure = process.env.VERCEL || process.env.NODE_ENV === "production" ? "Secure;" : "";
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}; ${secure}`;
}

export function signToken(user) {
  if (!authReady()) throw new Error("JWT_SECRET absent ou trop court : configurez une clé aléatoire d’au moins 32 caractères.");
  return jwt.sign({ sub: user.id, email: user.email, name: user.name }, JWT_SECRET, { expiresIn: "7d" });
}

export function setAuthCookie(res, user) {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=${signToken(user)}; ${cookieAttributes()}`);
}

export function clearAuthCookie(res) {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function getSession(req) {
  try {
    const token = parseCookies(req)[COOKIE_NAME];
    if (!authReady() || !token) return null;
    return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    return null;
  }
}

export function requireAuth(req, res) {
  const session = getSession(req);
  if (!session) {
    sendJson(res, 401, { error: "Authentification requise", code: "unauthorized" });
    return null;
  }
  return session;
}

export function sendJson(res, status, body) {
  res.status(status);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  // Les endpoints API sont sessionnés : aucune réponse ne doit être servie
  // depuis un cache avec l'état d'authentification d'une autre requête.
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Vary", "Cookie");
  res.end(JSON.stringify({ success: status < 400, ...body }));
}

export function readBody(req, maxBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers?.["content-length"] || 0);
    if (declaredLength > maxBytes) {
      reject(new Error("Corps de requête trop volumineux"));
      return;
    }

    let data = "";
    let receivedBytes = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      receivedBytes += Buffer.byteLength(text, "utf8");
      if (receivedBytes > maxBytes) {
        settled = true;
        reject(new Error("Corps de requête trop volumineux"));
        return;
      }
      data += text;
    });
    req.on("end", () => {
      if (settled) return;
      try {
        const parsed = data ? JSON.parse(data) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Corps JSON invalide"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error("JSON invalide"));
      }
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}


function isPrivateIp(address) {
  const version = isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168 || (b === 0 && c === 2))) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113);
  }
  if (version === 6) {
    const ip = address.toLowerCase().split("%")[0];
    if (ip === "::" || ip === "::1" || ip.startsWith("::ffff:")) return true;
    const first = Number.parseInt(ip.split(":")[0] || "0", 16);
    // Autoriser uniquement l'espace global unicast 2000::/3, en excluant
    // documentation, transition 6to4 et Teredo.
    return first < 0x2000 || first > 0x3fff ||
      ip.startsWith("2001:db8:") || ip.startsWith("2002:") ||
      ip.startsWith("2001:0000:") || ip.startsWith("2001:0:");
  }
  return true;
}

function normalizeWebhookUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.length > 2048) throw new Error("URL de webhook trop longue.");
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error("URL de webhook invalide."); }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("Le webhook doit utiliser HTTP ou HTTPS.");
  }
  if (parsed.username || parsed.password) throw new Error("Les identifiants intégrés dans l'URL du webhook sont interdits.");
  const hostname = parsed.hostname.replaceAll("[", "").replaceAll("]", "").replace(/\.$/, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") || hostname.endsWith(".internal") ||
      hostname === "metadata.google.internal") {
    throw new Error("Les adresses réseau privées ne sont pas autorisées pour les webhooks.");
  }
  if (isIP(hostname) && isPrivateIp(hostname)) {
    throw new Error("Les adresses réseau privées ne sont pas autorisées pour les webhooks.");
  }
  parsed.hash = "";
  return parsed;
}

/**
 * Résout le DNS une seule fois par requête sortante et épingle la connexion
 * à l'une des IP publiques vérifiées. Le client HTTP ne peut donc pas refaire
 * une résolution DNS différente entre validation et connexion (DNS rebinding).
 */
export async function resolveWebhookDestination(value, resolver = lookup) {
  const parsed = normalizeWebhookUrl(value);
  if (!parsed) return null;
  const hostname = parsed.hostname.replaceAll("[", "").replaceAll("]", "").replace(/\.$/, "").toLowerCase();
  let address;
  let family;
  if (isIP(hostname)) {
    address = hostname;
    family = isIP(hostname);
  } else {
    let addresses;
    try { addresses = await resolver(hostname, { all: true, verbatim: true }); }
    catch { throw new Error("Le domaine du webhook ne peut pas être résolu."); }
    if (!addresses.length || addresses.some(({ address: ip }) => isPrivateIp(ip))) {
      throw new Error("Le domaine du webhook doit pointer uniquement vers des adresses IP publiques.");
    }
    // Épingler une adresse issue de cette résolution vérifiée.
    ({ address, family } = addresses[0]);
  }
  if (isPrivateIp(address)) throw new Error("Les adresses réseau privées ne sont pas autorisées pour les webhooks.");
  return { url: parsed, hostname, address, family };
}

export async function validateWebhookUrl(value) {
  const destination = await resolveWebhookDestination(value);
  return destination ? destination.url.toString() : "";
}

export async function postWebhook(value, body, headers = {}, timeoutMs = 8000) {
  const destination = await resolveWebhookDestination(value);
  if (!destination) return null;
  const transport = destination.url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(destination.url, {
      method: "POST",
      headers,
      agent: false,
      // Force la socket vers l'IP vérifiée, tout en conservant hostname/SNI
      // de l'URL pour la validation du certificat TLS.
      lookup: (_host, _options, callback) => callback(null, destination.address, destination.family),
    }, (response) => {
      response.resume();
      response.on("end", () => resolve({
        code: response.statusCode || 0,
        delivered: (response.statusCode || 0) >= 200 && (response.statusCode || 0) < 300,
      }));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error("Délai webhook dépassé.")));
    request.on("error", reject);
    request.end(body);
  });
}

export function appUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `https://${req.headers.host || "localhost"}`;
}

export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
