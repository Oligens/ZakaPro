/* ============================================================
   ZakaPro — Authentification (Vercel Serverless)
  Actions : register · login · verify · send-verification · me · logout
   · bcrypt (12 rounds) pour les mots de passe
    · Jeton de vérification à usage unique (24 h) envoyé via SMTP Gmail
   · Session JWT HS256 en cookie httpOnly
    · Robustesse : chaque étape (Neon, SMTP) est isolée dans un
     try/catch et retourne { success:false, error } + code HTTP
     approprié — la fonction ne plante jamais en 500 brut.
   ============================================================ */

import crypto from "crypto";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import {
  pool,
  dbReady,
  authReady,
  readBody,
  sendJson,
  setAuthCookie,
  clearAuthCookie,
  getSession,
  appUrl,
  EMAIL_RE,
} from "../_lib.js";

function escapeHtml(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (char) => entities[char]);
}

function verificationEmailHtml(name, code) {
  const safeName = escapeHtml(name);
  const safeCode = escapeHtml(code);
  return `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#090D16;padding:32px 16px;">
    <div style="max-width:520px;margin:0 auto;background:#141923;border:1px solid #1E2632;border-radius:16px;overflow:hidden;">
      <div style="padding:28px 32px;border-bottom:1px solid #1E2632;">
        <span style="display:inline-block;background:#EAB308;color:#090D16;font-weight:800;font-size:20px;border-radius:10px;padding:8px 14px;">Z</span>
        <span style="color:#E9EEF6;font-weight:800;font-size:18px;letter-spacing:1px;margin-left:10px;">ZAKA <span style="color:#EAB308;">PRO</span></span>
      </div>
      <div style="padding:32px;">
        <h1 style="color:#E9EEF6;font-size:22px;margin:0 0 12px;">Bonjou, ${safeName}</h1>
        <p style="color:#8B98AB;font-size:14px;line-height:1.6;">Voici votre code de vérification ZakaPro :</p>
        <div style="margin:24px 0;padding:18px;text-align:center;background:#090D16;border:1px solid #EAB308;border-radius:12px;color:#EAB308;font-size:34px;font-weight:800;letter-spacing:10px;">${safeCode}</div>
        <p style="color:#8B98AB;font-size:13px;line-height:1.6;">Ce code expire dans 10 minutes et ne peut être utilisé qu'une seule fois. Ne le partagez avec personne.</p>
      </div>
      <div style="padding:20px 32px;border-top:1px solid #1E2632;">
        <p style="color:#5C6980;font-size:11px;margin:0;">ZakaPro · Paiements MonCash & Natcash · Haïti</p>
      </div>
    </div>
  </div>`;
}

/** Envoi SMTP Gmail avec un code OTP à 6 chiffres. */
async function sendVerificationEmail(email, name, code) {
  const user = String(process.env.EMAIL_USER || "").trim();
  const password = String(process.env.EMAIL_PASS || "");
  if (!user || !password) {
    throw new Error("Configuration Gmail incomplète : renseignez EMAIL_USER et EMAIL_PASS dans Vercel.");
  }
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass: password },
  });
  await transporter.sendMail({
    from: { name: "ZakaPro", address: user },
    to: email,
    subject: "Votre code de vérification ZakaPro",
    text: `Bonjour ${name}, votre code ZakaPro est : ${code}. Il expire dans 10 minutes.`,
    html: verificationEmailHtml(name, code),
  });
}

function publicUser(row) {
  return { id: row.id, name: row.name, email: row.email, verified: row.is_verified };
}

export default async function handler(req, res) {
  const action = req.query.action;

  try {
    if (action !== "logout" && !authReady()) {
      return sendJson(res, 503, { error: "Authentification indisponible : configurez JWT_SECRET avec au moins 32 caractères aléatoires dans Vercel.", code: "jwt_secret_missing" });
    }

    /* ---------- me ---------- */
    if (action === "me") {
      const session = getSession(req);
      if (!session) return sendJson(res, 401, { error: "Non connecté", code: "unauthorized" });
      if (!dbReady()) return sendJson(res, 503, { error: "Base de données non configurée (DATABASE_URL).", code: "config" });
      try {
        const { rows } = await pool.query("SELECT id, name, email, is_verified FROM users WHERE id = $1", [session.sub]);
        if (!rows.length) {
          clearAuthCookie(res);
          return sendJson(res, 401, { error: "Compte introuvable", code: "unauthorized" });
        }
        return sendJson(res, 200, { user: publicUser(rows[0]) });
      } catch (err) {
        console.error("[zakapro:auth:me]", err.message);
        return sendJson(res, 503, { error: "Base de données momentanément indisponible — réessayez.", code: "db_unavailable" });
      }
    }

    /* ---------- logout ---------- */
    if (action === "logout") {
      clearAuthCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method !== "POST") return sendJson(res, 405, { error: "Méthode non autorisée", code: "method" });

    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { error: "Corps de requête JSON invalide.", code: "invalid_json" });
    }

    /* ============================================================
      REGISTER — INSERT users + email SMTP, entièrement protégé
       ============================================================ */
    if (action === "register") {
      /* Pré-vérification de la configuration (évite tout 500 brut) */
      if (!dbReady()) {
        return sendJson(res, 503, {
          error: "Base de données non configurée : ajoutez DATABASE_URL dans Vercel → Settings → Environment Variables.",
          code: "config",
        });
      }

      const name = String(body.name || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");

      if (name.length < 2) return sendJson(res, 400, { error: "Nom complet requis (2 caractères min).", code: "validation" });
      if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: "Adresse email invalide.", code: "validation" });
      if (password.length < 8) return sendJson(res, 400, { error: "Mot de passe : 8 caractères minimum.", code: "validation" });

      /* 1) Vérification d'unicité + INSERT (erreurs Neon capturées) */
      let created;
      try {
        const existing = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
        if (existing.rows.length) {
          return sendJson(res, 409, { error: "Un compte existe déjà avec cet email.", code: "exists" });
        }

        const passwordHash = await bcrypt.hash(password, 12);
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
        const codeHash = crypto.createHmac("sha256", process.env.JWT_SECRET).update(code).digest("hex");
        const expires = new Date(Date.now() + 10 * 60 * 1000);

        const { rows } = await pool.query(
          `INSERT INTO users (name, email, password_hash, is_verified, verification_token, verification_expires)
           VALUES ($1, $2, $3, false, $4, $5)
           RETURNING id, name, email, is_verified`,
          [name, email, passwordHash, codeHash, expires]
        );
        created = { row: rows[0], code };
      } catch (err) {
        console.error("[zakapro:auth:register:db]", err.message);
        /* Contrainte d'unicité violée entre le SELECT et l'INSERT */
        if (err.code === "23505") {
          return sendJson(res, 409, { error: "Un compte existe déjà avec cet email.", code: "exists" });
        }
        return sendJson(res, 503, {
          error: "Impossible d'enregistrer le compte (base de données indisponible). Réessayez dans un instant.",
          code: "db_error",
        });
      }

      /* 2) Envoi de l'e-mail de confirmation via SMTP.
            En cas d'échec : on supprime le compte créé pour que
            l'utilisateur puisse réessayer proprement. */
      try {
        await sendVerificationEmail(email, name, created.code);
      } catch (err) {
        console.error("[zakapro:auth:register:email]", err.message);
        try {
          await pool.query("DELETE FROM users WHERE id = $1 AND is_verified = false", [created.row.id]);
        } catch {
          /* nettoyage best-effort */
        }
        return sendJson(res, 502, {
          error: `Compte non finalisé : ${err.message} Vérifiez la configuration SMTP sur Vercel, puis réessayez.`,
          code: "email_failed",
        });
      }

      return sendJson(res, 201, { ok: true, user: publicUser(created.row), message: "Email de vérification envoyé" });
    }

    /* ---------- login ---------- */
    if (action === "login") {
      if (!dbReady()) return sendJson(res, 503, { error: "Base de données non configurée (DATABASE_URL).", code: "config" });

      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (!EMAIL_RE.test(email) || !password) {
        return sendJson(res, 400, { error: "Email et mot de passe requis.", code: "validation" });
      }

      let rows;
      try {
        ({ rows } = await pool.query("SELECT id, name, email, password_hash, is_verified FROM users WHERE email = $1", [email]));
      } catch (err) {
        console.error("[zakapro:auth:login:db]", err.message);
        return sendJson(res, 503, { error: "Base de données momentanément indisponible — réessayez.", code: "db_unavailable" });
      }

      if (!rows.length) return sendJson(res, 401, { error: "Identifiants incorrects.", code: "invalid_credentials" });

      const ok = await bcrypt.compare(password, rows[0].password_hash);
      if (!ok) return sendJson(res, 401, { error: "Identifiants incorrects.", code: "invalid_credentials" });

      if (!rows[0].is_verified) {
        return sendJson(res, 403, { error: "Compte non vérifié — consultez votre boîte mail.", code: "unverified", email });
      }

      setAuthCookie(res, rows[0]);
      return sendJson(res, 200, { user: publicUser(rows[0]) });
    }

    /* ---------- verify ---------- */
    if (action === "verify") {
      if (!dbReady()) return sendJson(res, 503, { error: "Base de données non configurée (DATABASE_URL).", code: "config" });

      const token = String(body.token || "");
      const email = String(body.email || "").trim().toLowerCase();
      const code = String(body.code || "").trim();
      if (!token && (!EMAIL_RE.test(email) || !/^\\d{6}$/.test(code))) {
        return sendJson(res, 400, { error: "Adresse email et code à 6 chiffres requis.", code: "invalid_code" });
      }
      const supplied = token || crypto.createHmac("sha256", process.env.JWT_SECRET).update(code).digest("hex");

      try {
        const { rows } = await pool.query(
          `UPDATE users
           SET is_verified = true, verification_token = NULL, verification_expires = NULL
           WHERE verification_token = $1 AND verification_expires > now()
             AND ($2 = '' OR email = $2)
           RETURNING id, name, email, is_verified`,
          [supplied, email]
        );
        if (!rows.length) return sendJson(res, 400, { error: "Code invalide ou expiré. Demandez un nouveau code.", code: "invalid_code" });

        setAuthCookie(res, rows[0]);
        return sendJson(res, 200, { user: publicUser(rows[0]) });
      } catch (err) {
        console.error("[zakapro:auth:verify:db]", err.message);
        return sendJson(res, 503, { error: "Base de données momentanément indisponible — réessayez.", code: "db_unavailable" });
      }
    }

    /* ---------- send-verification ---------- */
    if (action === "send-verification") {
      if (!dbReady()) return sendJson(res, 503, { error: "Base de données non configurée (DATABASE_URL).", code: "config" });

      const email = String(body.email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: "Adresse email invalide.", code: "validation" });

      try {
        const { rows } = await pool.query("SELECT id, name, is_verified FROM users WHERE email = $1", [email]);
        if (!rows.length) return sendJson(res, 200, { ok: true }); // anti-énumération
        if (rows[0].is_verified) return sendJson(res, 200, { ok: true, already: true });

        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
        const codeHash = crypto.createHmac("sha256", process.env.JWT_SECRET).update(code).digest("hex");
        const expires = new Date(Date.now() + 10 * 60 * 1000);
        await pool.query("UPDATE users SET verification_token = $1, verification_expires = $2 WHERE id = $3", [codeHash, expires, rows[0].id]);
        await sendVerificationEmail(email, rows[0].name, code);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        console.error("[zakapro:auth:send-verification]", err.message);
        return sendJson(res, 502, { error: `Envoi impossible : ${err.message}`, code: "email_failed" });
      }
    }

    return sendJson(res, 404, { error: "Action inconnue", code: "not_found" });
  } catch (err) {
    /* Filet de sécurité final : message clair, aucun détail interne. */
    console.error("[zakapro:auth:fatal]", err);
    return sendJson(res, 500, { error: "Erreur serveur inattendue — réessayez.", code: "server" });
  }
}
