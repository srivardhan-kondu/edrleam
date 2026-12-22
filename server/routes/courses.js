import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { sql, ensureCourseSchema } from "../neon.js";
import { authenticate, adminOnly } from "../middleware/auth.js";
import { isValidEmail, isValidPhone, sanitizeString, safeError } from "../middleware/validate.js";
import {
  isPayPalConfigured,
  createOrder,
  captureOrder,
  getOrder,
  verifyWebhookSignature,
  PayPalError,
} from "../services/paypal.js";
import { isZoomConfigured, addMeetingRegistrant, cancelMeetingRegistrant } from "../services/zoom.js";
import { isEmailConfigured, sendConfirmationEmail } from "../services/mailer.js";

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYPAL_ORDER_RE = /^[A-Z0-9]{10,30}$/;
const PARTICIPANT_TYPES = ["student", "employee"];
const REG_STATUSES = ["pending", "paid", "failed", "refunded", "duplicate"];

function log(...args) {
  if (process.env.NODE_ENV !== "production") console.log("[courses]", ...args);
  else console.log("[courses]", args.map((a) => (a instanceof Error ? a.message : a)).join(" "));
}

const limitHandler = (req, res) => res.status(429).json({ error: "Too many attempts. Please try again later." });
// Keyed by IP + email / IP + order rather than IP alone: many buyers can share one IP
// (campus NAT, or every client looking like the proxy if "trust proxy" isn't set), and a
// plain per-IP limit would then lock out everyone. The global /api limiter still caps volume.
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, handler: limitHandler,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip || "")}|${String(req.body?.email || "").trim().toLowerCase().substring(0, 254)}`,
});
const captureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, handler: limitHandler,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip || "")}|${String(req.params.orderId || "").substring(0, 30)}`,
});

// ─── Ensure Neon is configured and schema exists ───
async function requireCourses(req, res, next) {
  if (!sql) return res.status(503).json({ error: "Courses are not available right now" });
  try {
    await ensureCourseSchema();
    next();
  } catch (error) {
    safeError(res, error);
  }
}
router.use(requireCourses);

// ─── Row mappers (snake_case DB → camelCase API) ───
function toPublicMasterclass(row) {
  const seatsTaken = Number(row.seats_taken || 0);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    startsAt: row.starts_at,
    durationMinutes: row.duration_minutes,
    priceCents: row.price_cents,
    currency: row.currency,
    seatsLeft: row.capacity ? Math.max(row.capacity - seatsTaken, 0) : null,
  };
}

function toAdminMasterclass(row) {
  return {
    ...toPublicMasterclass(row),
    capacity: row.capacity,
    zoomMeetingId: row.zoom_meeting_id,
    meetingLink: row.meeting_link,
    inviteMode: inviteMode(row),
    isActive: row.is_active,
    paidCount: Number(row.seats_taken || 0),
    pendingCount: Number(row.pending_count || 0),
    revenueCents: Number(row.revenue_cents || 0),
    createdAt: row.created_at,
  };
}

function toRegistration(row) {
  return {
    id: row.id,
    masterclassId: row.masterclass_id,
    masterclassTitle: row.masterclass_title,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    participantType: row.participant_type,
    organization: row.organization,
    status: row.status,
    amountCents: row.amount_cents,
    currency: row.currency,
    paypalOrderId: row.paypal_order_id,
    paypalCaptureId: row.paypal_capture_id,
    payerEmail: row.payer_email,
    paidAt: row.paid_at,
    inviteStatus: row.invite_status,
    inviteError: row.invite_error,
    joinUrl: row.join_url,
    invitedAt: row.invited_at,
    createdAt: row.created_at,
  };
}

// ═══════════════════════════════════════════════════════════════════
//  Fulfilment: settle a PayPal order → mark paid → send Zoom invite
//  Shared by the browser capture call and the PayPal webhook; every step
//  is idempotent so both may run for the same order.
// ═══════════════════════════════════════════════════════════════════

/**
 * How a masterclass delivers joining links:
 *  - "zoom_registrant": paid Zoom + API keys → each paid person gets a personal Zoom link (Zoom emails it)
 *  - "shared_link":     free plan → one meeting link, emailed by us only to paid people; host admits from waiting room
 */
function inviteMode(mc) {
  if (isZoomConfigured() && mc?.zoom_meeting_id) return "zoom_registrant";
  if (mc?.meeting_link) return "shared_link";
  return null;
}

async function setInviteResult(id, { status, joinUrl = null, registrantId = null, error = null }) {
  const [row] = await sql`
    UPDATE masterclass_registrations
    SET invite_status = ${status},
        join_url = COALESCE(${joinUrl}, join_url),
        zoom_registrant_id = COALESCE(${registrantId}, zoom_registrant_id),
        invite_error = ${error ? String(error).substring(0, 300) : null},
        invited_at = CASE WHEN ${status} = 'sent' THEN now() ELSE invited_at END,
        updated_at = now()
    WHERE id = ${id} RETURNING *`;
  return row;
}

/**
 * Deliver the joining link to a paid attendee:
 *  1. get the link (personal Zoom registrant link, or the masterclass's shared link)
 *  2. email receipt + link (if email is configured)
 */
async function sendInvite(registration) {
  const [mc] = await sql`
    SELECT title, starts_at, duration_minutes, zoom_meeting_id, meeting_link
    FROM masterclasses WHERE id = ${registration.masterclass_id}`;
  const mode = inviteMode(mc);

  if (!mode) {
    return setInviteResult(registration.id, {
      status: "not_sent",
      error: "No meeting link set for this masterclass. Add one in Admin → Courses, then send invites.",
    });
  }

  let joinUrl = mc.meeting_link;
  let registrantId = null;
  if (mode === "zoom_registrant") {
    try {
      ({ registrantId, joinUrl } = await addMeetingRegistrant(mc.zoom_meeting_id, {
        fullName: registration.full_name,
        email: registration.email,
        phone: registration.phone,
        organization: registration.organization,
      }));
    } catch (error) {
      log("Zoom invite failed for", registration.id, error);
      return setInviteResult(registration.id, { status: "failed", error: error.message });
    }
  }

  if (!isEmailConfigured()) {
    // Paid Zoom emails its own link; with a shared link the attendee only saw it on screen
    return mode === "zoom_registrant"
      ? setInviteResult(registration.id, { status: "sent", joinUrl, registrantId })
      : setInviteResult(registration.id, {
          status: "not_sent", joinUrl,
          error: "Email is not configured on the server. The attendee only saw the link on the confirmation page.",
        });
  }

  try {
    await sendConfirmationEmail({
      registration,
      masterclass: mc,
      joinUrl,
      linkType: mode === "zoom_registrant" ? "personal" : "shared",
    });
    return setInviteResult(registration.id, { status: "sent", joinUrl, registrantId });
  } catch (error) {
    log("Confirmation email failed for", registration.id, error);
    return setInviteResult(registration.id, { status: "failed", joinUrl, registrantId, error: `Email failed: ${error.message}` });
  }
}

async function markFailed(registrationId, reason) {
  const [row] = await sql`
    UPDATE masterclass_registrations SET status = 'failed', invite_error = ${reason}, updated_at = now()
    WHERE id = ${registrationId} AND status = 'pending' RETURNING *`;
  return row;
}

/**
 * Given a PayPal order (from capture or GET), bring our registration in line with it.
 * Returns { outcome: "paid" | "processing" | "failed" | "duplicate" | "refunded" | "unknown", registration }
 */
async function settleOrder(order) {
  const [reg] = await sql`SELECT * FROM masterclass_registrations WHERE paypal_order_id = ${order.id}`;
  if (!reg) return { outcome: "unknown" };
  if (reg.status !== "pending") return { outcome: reg.status, registration: reg };

  const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
  if (!capture || capture.status === "PENDING") return { outcome: "processing", registration: reg };

  if (capture.status !== "COMPLETED") {
    const row = await markFailed(reg.id, `PayPal capture status: ${capture.status}`);
    return { outcome: "failed", registration: row || reg };
  }

  // Never trust the client: the captured amount must equal what we priced server-side
  const paidCents = Math.round(Number.parseFloat(capture.amount?.value) * 100);
  if (capture.amount?.currency_code !== reg.currency || paidCents !== reg.amount_cents) {
    const row = await markFailed(reg.id, `Amount mismatch: paid ${capture.amount?.value} ${capture.amount?.currency_code}`);
    log("Amount mismatch on order", order.id);
    return { outcome: "failed", registration: row || reg };
  }

  let paidRow;
  try {
    [paidRow] = await sql`
      UPDATE masterclass_registrations
      SET status = 'paid', paypal_capture_id = ${capture.id},
          payer_email = ${order.payer?.email_address || null}, paid_at = now(), updated_at = now()
      WHERE id = ${reg.id} AND status = 'pending' RETURNING *`;
  } catch (error) {
    if (error?.code === "23505") {
      // Same email already has a paid seat for this class (e.g. paid twice in two tabs)
      const [row] = await sql`
        UPDATE masterclass_registrations
        SET status = 'duplicate', paypal_capture_id = ${capture.id}, paid_at = now(), updated_at = now(),
            invite_error = 'Duplicate payment: this email already has a paid seat. Refund this capture in PayPal.'
        WHERE id = ${reg.id} RETURNING *`;
      return { outcome: "duplicate", registration: row };
    }
    throw error;
  }

  if (!paidRow) {
    // Another request (capture vs webhook) settled it first
    const [current] = await sql`SELECT * FROM masterclass_registrations WHERE id = ${reg.id}`;
    return { outcome: current.status === "paid" ? "paid" : current.status, registration: current };
  }

  const invited = await sendInvite(paidRow);
  return { outcome: "paid", registration: invited || paidRow };
}

async function revokeByCapture(captureId, status) {
  const [row] = await sql`
    UPDATE masterclass_registrations SET status = ${status}, updated_at = now()
    WHERE paypal_capture_id = ${captureId} AND status IN ('paid', 'duplicate') RETURNING *`;
  if (!row || !row.zoom_registrant_id) return;

  const [mc] = await sql`SELECT zoom_meeting_id FROM masterclasses WHERE id = ${row.masterclass_id}`;
  if (!mc?.zoom_meeting_id || !isZoomConfigured()) return;
  try {
    await cancelMeetingRegistrant(mc.zoom_meeting_id, { registrantId: row.zoom_registrant_id, email: row.email });
    await sql`UPDATE masterclass_registrations SET invite_status = 'cancelled', updated_at = now() WHERE id = ${row.id}`;
  } catch (error) {
    log("Zoom cancel failed for", row.id, error);
    await sql`UPDATE masterclass_registrations SET invite_error = ${"Refunded, but Zoom cancel failed: " + String(error.message).substring(0, 200)}, updated_at = now() WHERE id = ${row.id}`;
  }
}

// ═══════════════════════════════════════════════════════════════════
//  PUBLIC ROUTES
// ═══════════════════════════════════════════════════════════════════

const PUBLIC_LIST_SQL = `
  SELECT m.*,
    (SELECT count(*) FROM masterclass_registrations r WHERE r.masterclass_id = m.id AND r.status = 'paid') AS seats_taken
  FROM masterclasses m`;

router.get("/config", (req, res) => {
  res.json({
    paymentsEnabled: isPayPalConfigured(),
    paypalClientId: process.env.PAYPAL_CLIENT_ID || null,
    currency: "USD",
  });
});

// Upcoming, active masterclasses
router.get("/", async (req, res) => {
  try {
    const rows = await sql.query(`${PUBLIC_LIST_SQL} WHERE m.is_active AND m.starts_at > now() ORDER BY m.starts_at ASC LIMIT 50`);
    res.json(rows.map(toPublicMasterclass));
  } catch (error) {
    safeError(res, error);
  }
});

// Step 1: validate details, create a pending registration + PayPal order
router.post("/:id/orders", checkoutLimiter, async (req, res) => {
  try {
    if (!isPayPalConfigured()) return res.status(503).json({ error: "Payments are not available right now" });

    const masterclassId = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(masterclassId) || masterclassId <= 0 || String(masterclassId) !== req.params.id) {
      return res.status(400).json({ error: "Invalid masterclass" });
    }

    const { fullName, email, phone, participantType, organization } = req.body || {};
    const cleanName = sanitizeString(String(fullName || "")).substring(0, 100);
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanPhone = String(phone || "").trim().substring(0, 20);
    const cleanOrg = sanitizeString(String(organization || "")).substring(0, 150);
    const cleanType = String(participantType || "");

    if (cleanName.length < 2) return res.status(400).json({ error: "Please enter your full name" });
    if (!isValidEmail(cleanEmail)) return res.status(400).json({ error: "Please enter a valid email address" });
    if (!cleanPhone || !isValidPhone(cleanPhone)) return res.status(400).json({ error: "Please enter a valid mobile number" });
    if (!PARTICIPANT_TYPES.includes(cleanType)) return res.status(400).json({ error: "Please choose Student or Employee" });
    if (cleanOrg.length < 2) return res.status(400).json({ error: "Please enter your organization / institution" });

    const [mc] = await sql.query(`${PUBLIC_LIST_SQL} WHERE m.id = $1`, [masterclassId]);
    if (!mc || !mc.is_active) return res.status(404).json({ error: "Masterclass not found" });
    if (new Date(mc.starts_at) <= new Date()) return res.status(400).json({ error: "Registration for this masterclass has closed" });
    if (mc.capacity && Number(mc.seats_taken) >= mc.capacity) return res.status(409).json({ error: "This masterclass is full" });

    const [alreadyPaid] = await sql`
      SELECT 1 FROM masterclass_registrations
      WHERE masterclass_id = ${masterclassId} AND lower(email) = ${cleanEmail} AND status = 'paid' LIMIT 1`;
    if (alreadyPaid) {
      return res.status(409).json({ error: "This email is already registered for this masterclass. Check your inbox for the joining link." });
    }

    // Price comes from the DB, never from the client
    const [reg] = await sql`
      INSERT INTO masterclass_registrations
        (masterclass_id, full_name, email, phone, participant_type, organization, amount_cents, currency)
      VALUES (${masterclassId}, ${cleanName}, ${cleanEmail}, ${cleanPhone}, ${cleanType}, ${cleanOrg}, ${mc.price_cents}, ${mc.currency})
      RETURNING id, amount_cents, currency`;

    let order;
    try {
      order = await createOrder({
        registrationId: reg.id,
        amountCents: reg.amount_cents,
        currency: reg.currency,
        description: `Masterclass: ${mc.title}`,
      });
    } catch (error) {
      await markFailed(reg.id, "Could not create PayPal order");
      throw error;
    }

    await sql`UPDATE masterclass_registrations SET paypal_order_id = ${order.id}, updated_at = now() WHERE id = ${reg.id}`;
    res.status(201).json({ orderId: order.id });
  } catch (error) {
    if (error instanceof PayPalError) {
      log("PayPal create order failed", error.message, error.status);
      return res.status(502).json({ error: "Could not start the payment. Please try again." });
    }
    safeError(res, error);
  }
});

// Step 2: buyer approved in the PayPal popup → capture and fulfil
router.post("/orders/:orderId/capture", captureLimiter, async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!PAYPAL_ORDER_RE.test(orderId)) return res.status(400).json({ error: "Invalid order" });

    const [reg] = await sql`SELECT id FROM masterclass_registrations WHERE paypal_order_id = ${orderId}`;
    if (!reg) return res.status(404).json({ error: "Order not found" });

    const order = await captureOrder(orderId);
    const { outcome, registration } = await settleOrder(order);

    if (outcome === "paid") {
      const [mc] = await sql`SELECT title, starts_at, duration_minutes FROM masterclasses WHERE id = ${registration.masterclass_id}`;
      return res.json({
        status: "paid",
        registration: {
          fullName: registration.full_name,
          email: registration.email,
          masterclassTitle: mc?.title,
          startsAt: mc?.starts_at,
          durationMinutes: mc?.duration_minutes,
          inviteStatus: registration.invite_status,
          joinUrl: registration.join_url,
          linkType: registration.zoom_registrant_id ? "personal" : "shared",
        },
      });
    }
    if (outcome === "processing") return res.json({ status: "processing" });
    if (outcome === "duplicate") {
      return res.status(409).json({ error: "This email was already registered. Your duplicate payment will be refunded." });
    }
    return res.status(402).json({ error: "Payment could not be completed. You have not been charged." });
  } catch (error) {
    if (error instanceof PayPalError) {
      log("PayPal capture failed", error.message, error.status);
      if (error.message === "INSTRUMENT_DECLINED") {
        return res.status(402).json({ error: "Your payment method was declined. Please try another.", retry: true });
      }
      return res.status(502).json({ error: "Payment could not be completed. Please try again." });
    }
    safeError(res, error);
  }
});

// ═══════════════════════════════════════════════════════════════════
//  PAYPAL WEBHOOK — mounted in server.js before CORS/JSON parsing
//  (needs the raw body for signature verification; PayPal sends no Origin)
// ═══════════════════════════════════════════════════════════════════

function captureIdFromRefund(resource) {
  const up = resource?.links?.find((l) => l.rel === "up")?.href || "";
  const match = up.match(/\/captures\/([A-Z0-9]+)/);
  return match?.[1] || null;
}

export async function paypalWebhook(req, res) {
  if (!sql || !isPayPalConfigured()) return res.sendStatus(503);
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  if (!raw) return res.sendStatus(400);

  let verified = false;
  try {
    verified = await verifyWebhookSignature(req.headers, raw);
  } catch (error) {
    log("Webhook verification error", error);
  }
  if (!verified) return res.sendStatus(400);

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return res.sendStatus(400);
  }

  try {
    await ensureCourseSchema();
    const resource = event.resource || {};

    switch (event.event_type) {
      // Buyer approved but the browser never called capture (closed tab, lost network)
      case "CHECKOUT.ORDER.APPROVED": {
        const [reg] = await sql`SELECT status FROM masterclass_registrations WHERE paypal_order_id = ${resource.id || ""}`;
        if (reg?.status === "pending") await settleOrder(await captureOrder(resource.id));
        break;
      }
      // Capture finished (also covers captures that were PENDING at first)
      case "PAYMENT.CAPTURE.COMPLETED":
      case "PAYMENT.CAPTURE.DENIED": {
        const orderId = resource.supplementary_data?.related_ids?.order_id;
        if (orderId) await settleOrder(await getOrder(orderId));
        break;
      }
      case "PAYMENT.CAPTURE.REFUNDED": {
        const captureId = captureIdFromRefund(resource);
        if (captureId) await revokeByCapture(captureId, "refunded");
        break;
      }
      case "PAYMENT.CAPTURE.REVERSED": {
        if (resource.id) await revokeByCapture(resource.id, "refunded");
        break;
      }
      default:
        break;
    }
    res.sendStatus(200);
  } catch (error) {
    log("Webhook handling failed", event.event_type, error);
    res.sendStatus(500); // PayPal retries on non-2xx
  }
}

// ═══════════════════════════════════════════════════════════════════
//  ADMIN ROUTES
// ═══════════════════════════════════════════════════════════════════

router.use("/admin", authenticate, adminOnly);

const ADMIN_LIST_SQL = `
  SELECT m.*,
    count(r.*) FILTER (WHERE r.status = 'paid')                       AS seats_taken,
    count(r.*) FILTER (WHERE r.status = 'pending')                    AS pending_count,
    COALESCE(sum(r.amount_cents) FILTER (WHERE r.status = 'paid'), 0) AS revenue_cents
  FROM masterclasses m
  LEFT JOIN masterclass_registrations r ON r.masterclass_id = m.id
  GROUP BY m.id`;

function parseMasterclassInput(body) {
  const title = sanitizeString(String(body.title || "")).substring(0, 150);
  const description = sanitizeString(String(body.description || "")).substring(0, 2000);
  const startsAt = new Date(body.startsAt);
  const durationMinutes = Number(body.durationMinutes);
  const priceUsd = Number(body.priceUsd);
  const capacity = body.capacity === null || body.capacity === "" || body.capacity === undefined ? null : Number(body.capacity);
  const zoomMeetingId = String(body.zoomMeetingId || "").replace(/[\s-]/g, "");
  const meetingLink = String(body.meetingLink || "").trim();
  const isActive = body.isActive !== false;

  if (title.length < 3) return { error: "Title must be at least 3 characters" };
  if (Number.isNaN(startsAt.getTime())) return { error: "Please provide a valid start date and time" };
  if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 600) return { error: "Duration must be 15–600 minutes" };
  if (!Number.isFinite(priceUsd) || priceUsd < 1 || priceUsd > 10000) return { error: "Price must be between $1 and $10,000" };
  if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000)) return { error: "Capacity must be a positive whole number" };
  if (zoomMeetingId && !/^\d{9,12}$/.test(zoomMeetingId)) return { error: "Zoom meeting ID must be 9–12 digits" };
  if (meetingLink) {
    let url;
    try { url = new URL(meetingLink); } catch { /* invalid */ }
    if (!url || url.protocol !== "https:" || meetingLink.length > 500) return { error: "Meeting link must be a valid https:// link" };
  }

  return {
    value: {
      title,
      description,
      startsAt: startsAt.toISOString(),
      durationMinutes,
      priceCents: Math.round(priceUsd * 100),
      capacity,
      zoomMeetingId: zoomMeetingId || null,
      meetingLink: meetingLink || null,
      isActive,
    },
  };
}

router.get("/admin/masterclasses", async (req, res) => {
  try {
    const rows = await sql.query(`${ADMIN_LIST_SQL} ORDER BY m.starts_at DESC LIMIT 200`);
    res.json({
      masterclasses: rows.map(toAdminMasterclass),
      integrations: {
        paypal: isPayPalConfigured(),
        paypalWebhook: Boolean(process.env.PAYPAL_WEBHOOK_ID),
        zoom: isZoomConfigured(),
        email: isEmailConfigured(),
      },
    });
  } catch (error) {
    safeError(res, error);
  }
});

router.post("/admin/masterclasses", async (req, res) => {
  try {
    const { value: v, error } = parseMasterclassInput(req.body || {});
    if (error) return res.status(400).json({ error });
    const [row] = await sql`
      INSERT INTO masterclasses (title, description, starts_at, duration_minutes, price_cents, capacity, zoom_meeting_id, meeting_link, is_active)
      VALUES (${v.title}, ${v.description}, ${v.startsAt}, ${v.durationMinutes}, ${v.priceCents}, ${v.capacity}, ${v.zoomMeetingId}, ${v.meetingLink}, ${v.isActive})
      RETURNING id`;
    res.status(201).json({ id: row.id });
  } catch (error) {
    safeError(res, error);
  }
});

router.put("/admin/masterclasses/:id", async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid ID" });
    const { value: v, error } = parseMasterclassInput(req.body || {});
    if (error) return res.status(400).json({ error });
    const [row] = await sql`
      UPDATE masterclasses
      SET title = ${v.title}, description = ${v.description}, starts_at = ${v.startsAt},
          duration_minutes = ${v.durationMinutes}, price_cents = ${v.priceCents}, capacity = ${v.capacity},
          zoom_meeting_id = ${v.zoomMeetingId}, meeting_link = ${v.meetingLink}, is_active = ${v.isActive}, updated_at = now()
      WHERE id = ${id} RETURNING id`;
    if (!row) return res.status(404).json({ error: "Masterclass not found" });
    res.json({ id: row.id });
  } catch (error) {
    safeError(res, error);
  }
});

// Email the joining link to every paid attendee of a masterclass (after a link change, or as a reminder)
router.post("/admin/masterclasses/:id/send-links", async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid ID" });
    const [mc] = await sql`SELECT zoom_meeting_id, meeting_link FROM masterclasses WHERE id = ${id}`;
    if (!mc) return res.status(404).json({ error: "Masterclass not found" });
    if (!inviteMode(mc)) return res.status(400).json({ error: "Add a meeting link to this masterclass first" });
    if (inviteMode(mc) === "shared_link" && !isEmailConfigured()) {
      return res.status(400).json({ error: "Email is not configured on the server (SMTP_USER / SMTP_PASS)" });
    }

    const regs = await sql`
      SELECT * FROM masterclass_registrations
      WHERE masterclass_id = ${id} AND status = 'paid' ORDER BY created_at LIMIT 1000`;
    const results = { sent: 0, failed: 0 };
    const CONCURRENCY = 5;
    for (let i = 0; i < regs.length; i += CONCURRENCY) {
      const batch = await Promise.all(regs.slice(i, i + CONCURRENCY).map((r) => sendInvite(r)));
      for (const row of batch) row.invite_status === "sent" ? results.sent++ : results.failed++;
    }
    res.json(results);
  } catch (error) {
    safeError(res, error);
  }
});

function buildRegistrationFilter(query) {
  const where = [];
  const params = [];
  const masterclassId = Number.parseInt(query.masterclassId, 10);
  if (Number.isInteger(masterclassId) && masterclassId > 0) {
    params.push(masterclassId);
    where.push(`r.masterclass_id = $${params.length}`);
  }
  if (REG_STATUSES.includes(query.status)) {
    params.push(query.status);
    where.push(`r.status = $${params.length}`);
  }
  if (PARTICIPANT_TYPES.includes(query.participantType)) {
    params.push(query.participantType);
    where.push(`r.participant_type = $${params.length}`);
  }
  const q = typeof query.q === "string" ? query.q.trim().substring(0, 100) : "";
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const p = `$${params.length}`;
    where.push(`(r.full_name ILIKE ${p} OR r.email ILIKE ${p} OR r.phone ILIKE ${p} OR r.organization ILIKE ${p})`);
  }
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

const REG_SELECT = `
  SELECT r.*, m.title AS masterclass_title
  FROM masterclass_registrations r JOIN masterclasses m ON m.id = r.masterclass_id`;

router.get("/admin/registrations", async (req, res) => {
  try {
    const { whereSql, params } = buildRegistrationFilter(req.query);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const offset = (page - 1) * limit;

    const [rows, countRows] = await Promise.all([
      sql.query(`${REG_SELECT} ${whereSql} ORDER BY r.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params),
      sql.query(`SELECT count(*)::int AS total FROM masterclass_registrations r ${whereSql}`, params),
    ]);
    res.json({ items: rows.map(toRegistration), total: countRows[0]?.total || 0, page, limit });
  } catch (error) {
    safeError(res, error);
  }
});

function csvCell(value) {
  let s = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  // Guard against spreadsheet formula injection (but keep phone numbers like +91…)
  if (/^[=@\t\r]/.test(s) || /^[+-][^\d\s]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

router.get("/admin/registrations/export", async (req, res) => {
  try {
    const { whereSql, params } = buildRegistrationFilter(req.query);
    const rows = await sql.query(`${REG_SELECT} ${whereSql} ORDER BY r.created_at DESC LIMIT 10000`, params);
    const header = ["Registered At", "Masterclass", "Name", "Email", "Mobile", "Type", "Organization", "Payment Status",
      "Amount", "Currency", "Paid At", "PayPal Order", "PayPal Capture", "Invite Status", "Join URL"];
    const lines = rows.map((r) => [
      r.created_at, r.masterclass_title, r.full_name, r.email, r.phone, r.participant_type, r.organization, r.status,
      (r.amount_cents / 100).toFixed(2), r.currency, r.paid_at, r.paypal_order_id, r.paypal_capture_id, r.invite_status, r.join_url,
    ].map(csvCell).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="masterclass-registrations.csv"');
    res.send([header.map(csvCell).join(","), ...lines].join("\r\n"));
  } catch (error) {
    safeError(res, error);
  }
});

// Retry / send the Zoom invite for a paid registration
router.post("/admin/registrations/:id/invite", async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid ID" });
    const [reg] = await sql`SELECT * FROM masterclass_registrations WHERE id = ${req.params.id}`;
    if (!reg) return res.status(404).json({ error: "Registration not found" });
    if (reg.status !== "paid") return res.status(400).json({ error: "Invites can only be sent to paid registrations" });

    const row = await sendInvite(reg);
    if (row.invite_status !== "sent") return res.status(502).json({ error: row.invite_error || "Invite failed" });
    res.json({ inviteStatus: row.invite_status, joinUrl: row.join_url });
  } catch (error) {
    safeError(res, error);
  }
});

export default router;
