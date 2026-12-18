require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const { timingSafeEqual, randomBytes } = require("node:crypto");
const express = require("express");
const session = require("express-session");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const dummyCredentialHash = bcrypt.hashSync(randomBytes(24).toString("hex"), 12);

const root = __dirname;
const dataDirectory = path.join(root, "data");
fs.mkdirSync(dataDirectory, { recursive: true });

const sessionSecret = process.env.SESSION_SECRET || "";
const managerId = (process.env.MANAGER_ID || "").trim().toUpperCase();
const managerPassword = process.env.MANAGER_PASSWORD || "";
if (sessionSecret.length < 32) throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(managerId)) throw new Error("Set MANAGER_ID to a valid employee-style ID.");
if (managerPassword.length < 12) throw new Error("Set MANAGER_PASSWORD to a unique password of at least 12 characters.");

const databaseFile = process.env.DB_FILE
  ? path.resolve(process.env.DB_FILE)
  : path.join(dataDirectory, "zero-plus.sqlite");
fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
const database = new Database(databaseFile);
database.pragma("journal_mode = WAL");
database.pragma("foreign_keys = ON");
database.exec(`
  CREATE TABLE IF NOT EXISTS staff (
    employee_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    credential_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('manager', 'staff')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id TEXT NOT NULL REFERENCES staff(employee_id),
    date TEXT NOT NULL,
    check_in TEXT NOT NULL,
    check_out TEXT,
    UNIQUE(employee_id, date)
  );
  CREATE INDEX IF NOT EXISTS attendance_by_date ON attendance(date);
  CREATE TABLE IF NOT EXISTS shifts (
    id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL REFERENCES staff(employee_id),
    date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(employee_id, date)
  );
  CREATE INDEX IF NOT EXISTS shifts_by_date ON shifts(date);
  CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at);
  CREATE TABLE IF NOT EXISTS reservations (
    id TEXT PRIMARY KEY,
    room TEXT NOT NULL,
    check_in TEXT NOT NULL,
    check_out TEXT NOT NULL,
    guests INTEGER NOT NULL,
    guest_name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    payment_method TEXT NOT NULL,
    payment_reference TEXT,
    payment_status TEXT NOT NULL,
    provider TEXT,
    total INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reservations_dates ON reservations(room, check_in, check_out);
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    guest_name TEXT NOT NULL,
    location TEXT NOT NULL,
    delivery_time TEXT NOT NULL,
    items TEXT NOT NULL,
    total INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inquiries (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT,
    subject TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.getStatement = db.prepare("SELECT payload, expires_at FROM auth_sessions WHERE session_id = ?");
    this.setStatement = db.prepare(`
      INSERT INTO auth_sessions(session_id, payload, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at
    `);
    this.deleteStatement = db.prepare("DELETE FROM auth_sessions WHERE session_id = ?");
    this.touchStatement = db.prepare("UPDATE auth_sessions SET expires_at = ? WHERE session_id = ?");
  }

  get(id, callback) {
    try {
      const row = this.getStatement.get(id);
      if (!row) return callback(null, null);
      if (row.expires_at <= Date.now()) {
        this.deleteStatement.run(id);
        return callback(null, null);
      }
      callback(null, JSON.parse(row.payload));
    } catch (error) {
      callback(error);
    }
  }

  set(id, value, callback) {
    try {
      const expiry = value.cookie && value.cookie.expires
        ? new Date(value.cookie.expires).getTime()
        : Date.now() + 8 * 60 * 60 * 1000;
      this.setStatement.run(id, JSON.stringify(value), expiry);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  destroy(id, callback) {
    try {
      this.deleteStatement.run(id);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  touch(id, value, callback) {
    try {
      const expiry = value.cookie && value.cookie.expires
        ? new Date(value.cookie.expires).getTime()
        : Date.now() + 8 * 60 * 60 * 1000;
      this.touchStatement.run(expiry, id);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }
}

database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now());
const removeExpiredSessions = setInterval(() => {
  database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now());
}, 60 * 60 * 1000);
removeExpiredSessions.unref();

const manager = database.prepare("SELECT employee_id, role FROM staff WHERE employee_id = ?").get(managerId);
if (manager && manager.role !== "manager") {
  throw new Error("MANAGER_ID is already assigned to a staff account in the database.");
}
if (!manager) {
  const passwordHash = bcrypt.hashSync(managerPassword, 12);
  database.prepare(`
    INSERT INTO staff(employee_id, name, credential_hash, role, status, created_at)
    VALUES (?, 'Manager', ?, 'manager', 'approved', ?)
  `).run(managerId, passwordHash, new Date().toISOString());
}

const app = express();
app.disable("x-powered-by");
if (process.env.TRUST_PROXY === "true") app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "https:", "data:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: null
    }
  }
}));
app.use(express.json({ limit: "10kb" }));
app.use(session({
  name: "zero-plus.sid",
  secret: sessionSecret,
  store: new SQLiteSessionStore(database),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: 8 * 60 * 60 * 1000
  }
}));
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.path.startsWith("/api/") || !["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();

  const origin = req.get("origin");
  const expectedOrigin = `${req.protocol}://${req.get("host")}`;
  if (!origin || origin !== expectedOrigin) return res.status(403).json({ error: "Request origin was not accepted." });
  next();
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Try again in 15 minutes." }
});
const requestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many access requests. Try again later." }
});

function localDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function validEmployeeId(value) {
  return typeof value === "string" && /^[A-Z0-9][A-Z0-9-]{1,19}$/.test(value.trim().toUpperCase());
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function requireUser(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Sign in to continue." });
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: "Sign in to continue." });
    if (req.session.user.role !== role) return res.status(403).json({ error: "You do not have permission to do that." });
    next();
  };
}

function requireCsrf(req, res, next) {
  const supplied = req.get("x-csrf-token") || "";
  const expected = req.session.csrfToken || "";
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  if (!expected || suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) {
    return res.status(403).json({ error: "Your session token expired. Refresh the page and try again." });
  }
  next();
}

function sendSession(req, res) {
  if (!req.session.user) return res.json({ user: null, csrfToken: null });
  res.json({ user: req.session.user, csrfToken: req.session.csrfToken });
}

function formatAttendanceRows(rows) {
  return rows.map(row => ({
    employeeId: row.employee_id,
    name: row.name,
    date: row.date,
    checkIn: row.check_in,
    checkOut: row.check_out
  }));
}

app.get("/healthz", (req, res) => res.json({ status: "ok" }));

function canonicalSiteUrl(req) {
  const configuredUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  const siteUrl = new URL(configuredUrl || `${req.protocol}://${req.get("host")}`);
  if (!["http:", "https:"].includes(siteUrl.protocol)) {
    throw new Error("PUBLIC_URL must use HTTP or HTTPS.");
  }
  if (process.env.NODE_ENV === "production" && siteUrl.protocol !== "https:") {
    throw new Error("PUBLIC_URL must use HTTPS in production.");
  }
  return siteUrl.origin;
}

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send([
    "User-agent: *",
    "Disallow: /api/",
    `Sitemap: ${canonicalSiteUrl(req)}/sitemap.xml`,
    ""
  ].join("\n"));
});

app.get("/sitemap.xml", (req, res) => {
  const homeUrl = canonicalSiteUrl(req);
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
    `<url><loc>${homeUrl}/</loc></url>` +
    `<url><loc>${homeUrl}/thika-college/</loc></url>` +
    `</urlset>`
  );
});

const rooms = {
  "Zero Studio": { price: 14500, capacity: 2 },
  "Twin Room": { price: 11800, capacity: 2 },
  "Garden Suite": { price: 19200, capacity: 4 }
};
const menu = {
  "Zero breakfast toast": 950,
  "Honey pancakes": 780,
  "Roasted garden bowl": 1450,
  "Zero Plus burger": 1650,
  "Tomato basil pasta": 1250,
  "Fresh passion cooler": 550,
  "House red wine": 1800,
  "Zero gin & tonic": 1200,
  "Classic whiskey": 1500,
  "Tusker Lager": 400,
  "Guinness Stout": 450,
  "House white wine": 1800,
  "Smirnoff Red": 1200,
  "Classic mojito": 1100,
  "Tequila shot": 1200
};

function nightsBetween(checkIn, checkOut) {
  if (!validDate(checkIn) || !validDate(checkOut)) return 0;
  const nights = (Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000;
  return Number.isInteger(nights) && nights > 0 ? nights : 0;
}

function reservationAvailable(room, checkIn, checkOut) {
  if (!rooms[room] || !nightsBetween(checkIn, checkOut) || checkIn < localDate()) return false;
  const conflict = database.prepare(`
    SELECT id FROM reservations
    WHERE room = ? AND status != 'cancelled'
      AND check_in < ? AND check_out > ?
    LIMIT 1
  `).get(room, checkOut, checkIn);
  return !conflict;
}

function reservationRow(row) {
  return {
    id: row.id,
    room: row.room,
    checkIn: row.check_in,
    checkOut: row.check_out,
    guests: row.guests,
    guestName: row.guest_name,
    email: row.email,
    phone: row.phone,
    paymentMethod: row.payment_method,
    paymentReference: row.payment_reference,
    paymentStatus: row.payment_status,
    provider: row.provider,
    total: row.total,
    status: row.status,
    createdAt: row.created_at
  };
}

function orderRow(row) {
  return {
    id: row.id,
    guestName: row.guest_name,
    location: row.location,
    deliveryTime: row.delivery_time,
    items: JSON.parse(row.items),
    total: row.total,
    status: row.status,
    createdAt: row.created_at
  };
}

async function mpesaStkPush(reservation, phone) {
  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
  const shortcode = process.env.MPESA_SHORTCODE;
  const passkey = process.env.MPESA_PASSKEY;
  if (!consumerKey || !consumerSecret || !shortcode || !passkey) {
    return { error: "M-Pesa is not configured on this server." };
  }
  const environment = process.env.MPESA_ENVIRONMENT === "production" ? "production" : "sandbox";
  const baseUrl = environment === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";
  const credentials = Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");
  const tokenResponse = await fetch(`${baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${credentials}` }
  });
  if (!tokenResponse.ok) return { error: "M-Pesa authentication failed." };
  const token = await tokenResponse.json();
  const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, "").slice(0, 14);
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
  const publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (!publicUrl) return { error: "PUBLIC_URL is required for M-Pesa callbacks." };
  const normalizedPhone = phone.replace(/\D/g, "").replace(/^0/, "254");
  if (!/^254\d{9}$/.test(normalizedPhone)) return { error: "Enter a valid Kenyan M-Pesa phone number." };
  const pushResponse = await fetch(`${baseUrl}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: "CustomerPayBillOnline",
      Amount: reservation.total,
      PartyA: normalizedPhone,
      PartyB: shortcode,
      PhoneNumber: normalizedPhone,
      CallBackURL: `${new URL(publicUrl).origin}/api/payments/mpesa/callback`,
      AccountReference: reservation.id,
      TransactionDesc: "Zero Plus reservation"
    })
  });
  if (!pushResponse.ok) return { error: "M-Pesa could not send the payment prompt." };
  const push = await pushResponse.json();
  return push.ResponseCode === "0"
    ? { provider: "mpesa", checkoutRequestId: push.CheckoutRequestID }
    : { error: push.errorMessage || "M-Pesa rejected the payment request." };
}

async function createStripeCheckout(reservation, req) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) return { error: "Card payments are not configured on this server." };
  const origin = new URL(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`).origin;
  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set("success_url", `${origin}/?reservation=${encodeURIComponent(reservation.id)}&payment=success`);
  body.set("cancel_url", `${origin}/?reservation=${encodeURIComponent(reservation.id)}&payment=cancelled`);
  body.set("client_reference_id", reservation.id);
  body.set("line_items[0][quantity]", "1");
  body.set("line_items[0][price_data][currency]", "kes");
  body.set("line_items[0][price_data][unit_amount]", String(reservation.total * 100));
  body.set("line_items[0][price_data][product_data][name]", `Zero Plus - ${reservation.room}`);
  body.set("payment_intent_data[metadata][reservationId]", reservation.id);
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });
  if (!response.ok) return { error: "Stripe checkout could not be created." };
  const session = await response.json();
  return { provider: "stripe", checkoutUrl: session.url, checkoutSessionId: session.id };
}

app.get("/api/auth/session", sendSession);

app.get("/api/reservations/availability", (req, res) => {
  const room = typeof req.query.room === "string" ? req.query.room : "";
  const checkIn = typeof req.query.checkIn === "string" ? req.query.checkIn : "";
  const checkOut = typeof req.query.checkOut === "string" ? req.query.checkOut : "";
  res.json({ available: reservationAvailable(room, checkIn, checkOut) });
});

app.post("/api/reservations", async (req, res, next) => {
  try {
    const room = typeof req.body.room === "string" ? req.body.room : "";
    const checkIn = typeof req.body.checkIn === "string" ? req.body.checkIn : "";
    const checkOut = typeof req.body.checkOut === "string" ? req.body.checkOut : "";
    const guests = Number(req.body.guests);
    const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
    const payment = typeof req.body.payment === "string" ? req.body.payment : "";
    const reference = typeof req.body.reference === "string" ? req.body.reference.trim() : "";
    if (!reservationAvailable(room, checkIn, checkOut)) {
      return res.status(409).json({ error: "This room is unavailable for the selected dates." });
    }
    if (!Number.isInteger(guests) || guests < 1 || guests > rooms[room].capacity) {
      return res.status(400).json({ error: "Choose a valid number of guests." });
    }
    if (name.length < 2 || name.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.length < 7 || phone.length > 24) {
      return res.status(400).json({ error: "Enter valid guest name, email, and phone details." });
    }
    if (!["M-Pesa", "Card", "Pay at hotel"].includes(payment)) {
      return res.status(400).json({ error: "Choose a valid payment method." });
    }
    if (payment === "M-Pesa" && !reference) {
      return res.status(400).json({ error: "Enter the M-Pesa phone number." });
    }

    const nights = nightsBetween(checkIn, checkOut);
    const total = rooms[room].price * nights;
    const id = `ZP-${randomBytes(5).toString("hex").toUpperCase()}`;
    const paymentStatus = payment === "Pay at hotel" ? "pay_at_hotel" : "pending";
    const provider = payment === "M-Pesa" ? "mpesa" : payment === "Card" ? "stripe" : null;
    database.prepare(`
      INSERT INTO reservations(
        id, room, check_in, check_out, guests, guest_name, email, phone,
        payment_method, payment_reference, payment_status, provider, total, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, room, checkIn, checkOut, guests, name, email, phone, payment,
      reference || null, paymentStatus, provider, total, new Date().toISOString());
    const reservation = reservationRow(database.prepare("SELECT * FROM reservations WHERE id = ?").get(id));

    let paymentResult = {};
    if (payment === "M-Pesa") paymentResult = await mpesaStkPush(reservation, reference);
    if (payment === "Card") paymentResult = await createStripeCheckout(reservation, req);
    if (paymentResult.error) {
      database.prepare("UPDATE reservations SET payment_status = 'failed' WHERE id = ?").run(id);
      return res.status(503).json({ error: paymentResult.error });
    }
    if (paymentResult.checkoutRequestId) {
      database.prepare("UPDATE reservations SET payment_reference = ? WHERE id = ?")
        .run(paymentResult.checkoutRequestId, id);
    }
    if (paymentResult.checkoutSessionId) {
      database.prepare("UPDATE reservations SET payment_reference = ? WHERE id = ?")
        .run(paymentResult.checkoutSessionId, id);
    }
    if (paymentResult.provider) reservation.provider = paymentResult.provider;
    res.status(201).json({ reservation, payment: paymentResult });
  } catch (error) {
    next(error);
  }
});

app.get("/api/reservations/:id/payment", async (req, res, next) => {
  try {
  const row = database.prepare("SELECT * FROM reservations WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Reservation not found." });
  if (row.provider === "stripe" && row.payment_status === "pending" && row.payment_reference && process.env.STRIPE_SECRET_KEY) {
    const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(row.payment_reference)}`, {
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` }
    });
    if (response.ok) {
      const session = await response.json();
      if (session.payment_status === "paid") {
        database.prepare("UPDATE reservations SET payment_status = 'paid', status = 'confirmed' WHERE id = ?").run(row.id);
        return res.json({ paymentStatus: "paid", status: "confirmed" });
      }
      if (session.status === "expired") {
        database.prepare("UPDATE reservations SET payment_status = 'cancelled' WHERE id = ?").run(row.id);
        return res.json({ paymentStatus: "cancelled", status: row.status });
      }
    }
  }
  res.json({ paymentStatus: row.payment_status, status: row.status });
  } catch (error) {
    next(error);
  }
});

app.post("/api/payments/mpesa/callback", (req, res) => {
  const callbackToken = process.env.MPESA_CALLBACK_TOKEN;
  if (callbackToken && req.get("x-callback-token") !== callbackToken) {
    return res.status(401).json({ error: "Invalid callback token." });
  }
  const body = req.body || {};
  const callback = body.Body && body.Body.stkCallback;
  if (!callback) return res.status(400).json({ error: "Invalid M-Pesa callback." });
  const row = database.prepare(
    "SELECT * FROM reservations WHERE payment_reference = ?"
  ).get(callback.CheckoutRequestID);
  if (!row) return res.status(404).json({ error: "Reservation not found." });
  if (callback.ResultCode === 0) {
    database.prepare("UPDATE reservations SET payment_status = 'paid', status = 'confirmed' WHERE id = ?").run(row.id);
  } else {
    database.prepare("UPDATE reservations SET payment_status = 'failed' WHERE id = ?").run(row.id);
  }
  res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});

app.post("/api/inquiries", (req, res, next) => {
  try {
    const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
    const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";

    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Enter a valid name." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
      return res.status(400).json({ error: "Enter a valid email address." });
    }
    if (phone && (phone.length < 7 || phone.length > 24)) {
      return res.status(400).json({ error: "Enter a valid phone number." });
    }
    if (subject.length < 2 || subject.length > 120) return res.status(400).json({ error: "Enter a subject." });
    if (message.length < 10 || message.length > 2000) {
      return res.status(400).json({ error: "Your message must be between 10 and 2000 characters." });
    }

    const id = `INQ-${randomBytes(5).toString("hex").toUpperCase()}`;
    database.prepare(`
      INSERT INTO inquiries(id, name, email, phone, subject, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'new', ?)
    `).run(id, name, email, phone || null, subject, message, new Date().toISOString());
    res.status(201).json({ inquiry: { id, name, email, subject, status: "new" } });
  } catch (error) {
    next(error);
  }
});

app.post("/api/orders", (req, res, next) => {
  try {
    const guestName = typeof req.body.guestName === "string" ? req.body.guestName.trim() : "";
    const location = typeof req.body.location === "string" ? req.body.location.trim() : "";
    const deliveryTime = typeof req.body.deliveryTime === "string" ? req.body.deliveryTime : "";
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (guestName.length < 2 || guestName.length > 80 || location.length < 1 || location.length > 80) {
      return res.status(400).json({ error: "Enter valid guest and room details." });
    }
    if (!["Now", "In 30 minutes", "In 1 hour"].includes(deliveryTime)) {
      return res.status(400).json({ error: "Choose a valid delivery time." });
    }
    const normalized = [];
    for (const item of items) {
      if (!item || typeof item.name !== "string") continue;
      const quantity = Number(item.quantity);
      if (!menu[item.name] || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        return res.status(400).json({ error: "The order contains an invalid item." });
      }
      normalized.push({ name: item.name, quantity, price: menu[item.name] });
    }
    if (!normalized.length) return res.status(400).json({ error: "Add at least one item." });
    const total = normalized.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const id = `ORD-${randomBytes(5).toString("hex").toUpperCase()}`;
    database.prepare(`
      INSERT INTO orders(id, guest_name, location, delivery_time, items, total, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, guestName, location, deliveryTime, JSON.stringify(normalized), total, new Date().toISOString());
    res.status(201).json({ order: orderRow(database.prepare("SELECT * FROM orders WHERE id = ?").get(id)) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/request-access", requestLimiter, async (req, res, next) => {
  try {
    const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
    const employeeId = typeof req.body.employeeId === "string" ? req.body.employeeId.trim().toUpperCase() : "";
    const pin = typeof req.body.pin === "string" ? req.body.pin.trim() : "";
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Enter your full name." });
    if (!validEmployeeId(employeeId)) return res.status(400).json({ error: "Enter a valid employee ID." });
    if (!/^\d{4,6}$/.test(pin)) return res.status(400).json({ error: "Your staff PIN must be 4 to 6 digits." });
    if (database.prepare("SELECT employee_id FROM staff WHERE employee_id = ?").get(employeeId)) {
      return res.status(409).json({ error: "That employee ID already has an account or access request." });
    }

    const credentialHash = await bcrypt.hash(pin, 12);
    database.prepare(`
      INSERT INTO staff(employee_id, name, credential_hash, role, status, created_at)
      VALUES (?, ?, ?, 'staff', 'pending', ?)
    `).run(employeeId, name, credentialHash, new Date().toISOString());
    res.status(201).json({ message: "Request sent. A manager must approve your account before you can sign in." });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/login", loginLimiter, async (req, res, next) => {
  try {
    const role = req.body.role;
    const employeeId = typeof req.body.employeeId === "string" ? req.body.employeeId.trim().toUpperCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!["staff", "manager"].includes(role) || !validEmployeeId(employeeId) || !password) {
      return res.status(400).json({ error: "Enter a valid ID and password." });
    }

    const account = database.prepare("SELECT * FROM staff WHERE employee_id = ?").get(employeeId);
    const passwordMatches = account
      ? await bcrypt.compare(password, account.credential_hash)
      : await bcrypt.compare(password, dummyCredentialHash);
    if (!account || !passwordMatches || account.role !== role) {
      return res.status(401).json({ error: "ID or password is incorrect." });
    }
    if (role === "staff" && account.status !== "approved") {
      return res.status(403).json({
        code: account.status === "rejected" ? "ACCESS_DECLINED" : "ACCESS_PENDING",
        error: account.status === "rejected"
          ? "Your access request was declined. Please contact your manager."
          : "Your account is waiting for manager approval."
      });
    }

    req.session.regenerate(error => {
      if (error) return next(error);
      req.session.user = {
        employeeId: account.employee_id,
        name: account.name,
        role: account.role
      };
      req.session.csrfToken = randomBytes(32).toString("hex");
      req.session.save(saveError => {
        if (saveError) return next(saveError);
        sendSession(req, res);
      });
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/logout", requireUser, requireCsrf, (req, res, next) => {
  req.session.destroy(error => {
    if (error) return next(error);
    res.clearCookie("zero-plus.sid", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict"
    });
    res.status(204).end();
  });
});

app.get("/api/attendance", requireUser, (req, res) => {
  const user = req.session.user;
  const rows = user.role === "manager"
    ? database.prepare(`
        SELECT a.employee_id, s.name, a.date, a.check_in, a.check_out
        FROM attendance a JOIN staff s ON s.employee_id = a.employee_id
        ORDER BY a.date DESC, a.check_in DESC LIMIT 2000
      `).all()
    : database.prepare(`
        SELECT a.employee_id, s.name, a.date, a.check_in, a.check_out
        FROM attendance a JOIN staff s ON s.employee_id = a.employee_id
        WHERE a.employee_id = ? ORDER BY a.date DESC, a.check_in DESC LIMIT 366
      `).all(user.employeeId);
  res.json({ attendance: formatAttendanceRows(rows) });
});

app.post("/api/attendance/check-in", requireRole("staff"), requireCsrf, (req, res, next) => {
  try {
    const date = localDate();
    const checkIn = new Date().toISOString();
    database.prepare(`
      INSERT INTO attendance(employee_id, date, check_in)
      VALUES (?, ?, ?)
    `).run(req.session.user.employeeId, date, checkIn);
    res.status(201).json({ message: "Checked in.", date, checkIn, checkOut: null });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "Attendance is already recorded for today." });
    }
    next(error);
  }
});

app.post("/api/attendance/check-out", requireRole("staff"), requireCsrf, (req, res) => {
  const date = localDate();
  const checkOut = new Date().toISOString();
  const result = database.prepare(`
    UPDATE attendance SET check_out = ?
    WHERE employee_id = ? AND date = ? AND check_out IS NULL
  `).run(checkOut, req.session.user.employeeId, date);
  if (!result.changes) return res.status(409).json({ error: "No open check-in was found for today." });
  res.json({ message: "Checked out.", date, checkOut });
});

app.get("/api/manager/access-requests", requireRole("manager"), (req, res) => {
  const requests = database.prepare(`
    SELECT employee_id AS employeeId, name, created_at AS createdAt
    FROM staff WHERE role = 'staff' AND status = 'pending'
    ORDER BY created_at ASC
  `).all();
  res.json({ requests });
});

app.post("/api/manager/access-requests/:employeeId", requireRole("manager"), requireCsrf, (req, res) => {
  const employeeId = req.params.employeeId.toUpperCase();
  const status = req.body.status;
  if (!validEmployeeId(employeeId) || !["approved", "rejected"].includes(status)) {
    return res.status(400).json({ error: "Invalid access decision." });
  }
  const result = database.prepare(`
    UPDATE staff SET status = ?
    WHERE employee_id = ? AND role = 'staff' AND status = 'pending'
  `).run(status, employeeId);
  if (!result.changes) return res.status(404).json({ error: "Pending access request not found." });
  res.json({ employeeId, status });
});

app.get("/api/manager/reports", requireRole("manager"), (req, res) => {
  const month = req.query.month;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: "Choose a valid report month." });
  }

  const entries = database.prepare(`
    SELECT a.employee_id, s.name, a.date, a.check_in, a.check_out
    FROM attendance a JOIN staff s ON s.employee_id = a.employee_id
    WHERE a.date >= ? AND a.date < ?
    ORDER BY s.name COLLATE NOCASE, a.date
  `).all(`${month}-01`, `${month}-32`);
  const staff = database.prepare(`
    SELECT employee_id, name FROM staff
    WHERE role = 'staff' AND status = 'approved'
    ORDER BY name COLLATE NOCASE
  `).all();
  const byEmployee = new Map();
  staff.forEach(person => byEmployee.set(person.employee_id, {
    employeeId: person.employee_id,
    name: person.name,
    daysAttended: 0,
    loggedHours: 0
  }));
  entries.forEach(entry => {
    if (!byEmployee.has(entry.employee_id)) {
      byEmployee.set(entry.employee_id, {
        employeeId: entry.employee_id,
        name: entry.name,
        daysAttended: 0,
        loggedHours: 0
      });
    }
    const summary = byEmployee.get(entry.employee_id);
    summary.daysAttended += 1;
    if (entry.check_out) {
      const hours = (new Date(entry.check_out) - new Date(entry.check_in)) / 3600000;
      if (hours > 0) summary.loggedHours += hours;
    }
  });

  const summaries = [...byEmployee.values()].map(item => ({
    ...item,
    loggedHours: Number(item.loggedHours.toFixed(2))
  }));
  res.json({
    month,
    staff: summaries,
    totalDays: summaries.reduce((sum, item) => sum + item.daysAttended, 0),
    totalHours: Number(summaries.reduce((sum, item) => sum + item.loggedHours, 0).toFixed(2))
  });
});

app.get("/api/shifts", requireUser, (req, res) => {
  const user = req.session.user;
  const today = localDate();
  const shifts = user.role === "manager"
    ? database.prepare(`
        SELECT sh.id, sh.employee_id AS employeeId, s.name, sh.date,
          sh.start_time AS start, sh.end_time AS end
        FROM shifts sh JOIN staff s ON s.employee_id = sh.employee_id
        WHERE sh.date >= ? ORDER BY sh.date, sh.start_time LIMIT 500
      `).all(today)
    : database.prepare(`
        SELECT sh.id, sh.employee_id AS employeeId, s.name, sh.date,
          sh.start_time AS start, sh.end_time AS end
        FROM shifts sh JOIN staff s ON s.employee_id = sh.employee_id
        WHERE sh.employee_id = ? AND sh.date >= ? ORDER BY sh.date, sh.start_time LIMIT 200
      `).all(user.employeeId, today);
  res.json({ shifts });
});

app.post("/api/manager/shifts", requireRole("manager"), requireCsrf, (req, res, next) => {
  try {
    const employeeId = typeof req.body.employeeId === "string" ? req.body.employeeId.trim().toUpperCase() : "";
    const date = req.body.date;
    const start = req.body.start;
    const end = req.body.end;
    if (!validEmployeeId(employeeId)) return res.status(400).json({ error: "Choose a valid staff member." });
    if (!validDate(date) || date < localDate()) {
      return res.status(400).json({ error: "Choose today or a future date." });
    }
    if (typeof start !== "string" || typeof end !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(end) || end <= start) {
      return res.status(400).json({ error: "The shift end time must be later than its start time." });
    }
    const staff = database.prepare(`
      SELECT employee_id, name FROM staff
      WHERE employee_id = ? AND role = 'staff' AND status = 'approved'
    `).get(employeeId);
    if (!staff) return res.status(404).json({ error: "Approved staff member not found." });

    const id = randomBytes(16).toString("hex");
    database.prepare(`
      INSERT INTO shifts(id, employee_id, date, start_time, end_time, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, staff.employee_id, date, start, end, new Date().toISOString());
    res.status(201).json({
      shift: { id, employeeId: staff.employee_id, name: staff.name, date, start, end }
    });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "This staff member already has a shift scheduled for that date." });
    }
    next(error);
  }
});

app.delete("/api/manager/shifts/:id", requireRole("manager"), requireCsrf, (req, res) => {
  const result = database.prepare("DELETE FROM shifts WHERE id = ? AND date >= ?")
    .run(req.params.id, localDate());
  if (!result.changes) return res.status(404).json({ error: "Upcoming shift not found." });
  res.status(204).end();
});

app.get("/api/manager/reservations", requireRole("manager"), (req, res) => {
  const reservations = database.prepare(
    "SELECT * FROM reservations ORDER BY created_at DESC LIMIT 1000"
  ).all().map(reservationRow);
  res.json({ reservations });
});

app.post("/api/manager/reservations/:id/status", requireRole("manager"), requireCsrf, (req, res) => {
  const status = req.body.status;
  if (!["pending", "confirmed", "completed", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "Choose a valid reservation status." });
  }
  const result = database.prepare(
    "UPDATE reservations SET status = ? WHERE id = ?"
  ).run(status, req.params.id);
  if (!result.changes) return res.status(404).json({ error: "Reservation not found." });
  res.json({ id: req.params.id, status });
});

app.get("/api/manager/orders", requireRole("manager"), (req, res) => {
  const orders = database.prepare(
    "SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000"
  ).all().map(orderRow);
  res.json({ orders });
});

app.post("/api/manager/orders/:id/status", requireRole("manager"), requireCsrf, (req, res) => {
  const status = req.body.status;
  if (!["pending", "confirmed", "preparing", "ready", "completed", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "Choose a valid order status." });
  }
  const result = database.prepare("UPDATE orders SET status = ? WHERE id = ?")
    .run(status, req.params.id);
  if (!result.changes) return res.status(404).json({ error: "Order not found." });
  res.json({ id: req.params.id, status });
});

app.get("/", (req, res) => res.sendFile(path.join(root, "index.html")));
app.get("/index.html", (req, res) => res.sendFile(path.join(root, "index.html")));
app.get("/staff.html", (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(path.join(root, "staff.html"));
});
app.get(["/about.html", "/faq.html", "/terms.html", "/privacy.html", "/information.css"], (req, res, next) => {
  const fileName = path.basename(req.path);
  res.sendFile(path.join(root, fileName), error => {
    if (error) next(error);
  });
});
app.get(["/thika-college", "/thika-college/", "/thika-college/index.html"], (req, res) => {
  res.sendFile(path.join(root, "thika-college", "index.html"));
});

const allowedImages = new Set([
  "Zero Plus Gardens Entrance.png",
  "images.jpg",
  "images (1).jpg",
  "images (2).jpg"
]);
app.get("/:image", (req, res, next) => {
  if (!allowedImages.has(req.params.image)) return next();
  res.sendFile(path.join(root, req.params.image));
});

app.use("/api", (req, res) => res.status(404).json({ error: "API route not found." }));
app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "An unexpected server error occurred." });
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Zero Plus portal listening on http://localhost:${port}`);
});
