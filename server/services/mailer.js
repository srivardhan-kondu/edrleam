import nodemailer from "nodemailer";

/**
 * Outgoing email for masterclass joining links.
 * Env: SMTP_USER, SMTP_PASS (required)
 *      SMTP_HOST (default smtp.gmail.com), SMTP_PORT (default 465), MAIL_FROM (default SMTP_USER)
 *      MAIL_TIMEZONE (default America/New_York): timezone used for the class time in emails
 *
 * Gmail: turn on 2-Step Verification, then create an App Password (myaccount.google.com/apppasswords)
 * and use it as SMTP_PASS. If your host blocks SMTP ports 465/587, use a relay that listens on
 * port 2525 (e.g. Brevo: smtp-relay.brevo.com:2525).
 */

export function isEmailConfigured() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

let transporter = null;
function getTransporter() {
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT) || 465;
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }
  return transporter;
}

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function formatClassTime(date) {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    timeZone: process.env.MAIL_TIMEZONE || "America/New_York", timeZoneName: "short",
  }).format(new Date(date));
}

const fmtMoney = (cents, currency) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);

const fmtDate = (date) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    timeZone: process.env.MAIL_TIMEZONE || "America/New_York", timeZoneName: "short",
  }).format(new Date(date));

/** Short, human-friendly receipt number derived from the registration ID. */
export function receiptNumber(registrationId) {
  return `EDL-${String(registrationId).replace(/-/g, "").substring(0, 8).toUpperCase()}`;
}

/**
 * One email per paid attendee: payment receipt + joining link.
 * linkType "personal" = their own Zoom registrant link; "shared" = one meeting link, host admits from the waiting room.
 */
export async function sendConfirmationEmail({ registration: r, masterclass: mc, joinUrl, linkType }) {
  const firstName = String(r.full_name).trim().split(/\s+/)[0];
  const when = formatClassTime(mc.starts_at);
  const amount = fmtMoney(r.amount_cents, r.currency);
  const receiptNo = receiptNumber(r.id);
  const paidOn = fmtDate(r.paid_at || new Date());
  const type = r.participant_type === "student" ? "Student" : "Employee";

  const joinNotes = linkType === "personal"
    ? ["This link is unique to you and works on one device at a time.", "Please don't share it."]
    : [`Join with the name you registered with: ${r.full_name}.`,
       "You'll wait in the waiting room until the host lets you in. Only paid attendees are admitted.",
       "Please don't share this link."];

  const subject = `Payment receipt & joining link: ${mc.title}`;

  const text = [
    `Hi ${firstName},`,
    ``,
    `Thanks for your payment. Your seat for "${mc.title}" is confirmed.`,
    ``,
    `JOINING DETAILS`,
    `When: ${when} (${mc.duration_minutes} minutes)`,
    `Join here: ${joinUrl}`,
    ...joinNotes.map((n) => `- ${n}`),
    ``,
    `RECEIPT ${receiptNo}`,
    `Paid on: ${paidOn}`,
    `Billed to: ${r.full_name} (${r.email})`,
    `Organization: ${r.organization} (${type})`,
    `Item: ${mc.title} (live masterclass) x 1 .... ${amount}`,
    `Total paid: ${amount} ${r.currency}`,
    `Payment method: PayPal`,
    `PayPal transaction ID: ${r.paypal_capture_id || "-"}`,
    ``,
    `Keep this email for your records. PayPal also sends its own receipt to your PayPal email address.`,
    ``,
    `See you there,`,
    `Edleam`,
  ].join("\n");

  const row = (label, value, bold = false) =>
    `<tr><td style="padding:6px 0;color:#6b7280;font-size:13px">${escapeHtml(label)}</td>` +
    `<td style="padding:6px 0;text-align:right;font-size:13px;${bold ? "font-weight:bold;color:#111827" : "color:#111827"}">${escapeHtml(value)}</td></tr>`;

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:Arial,Helvetica,sans-serif;color:#111827">
  <div style="max-width:540px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:28px">
    <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#4f46e5;font-weight:bold">Edleam masterclass</p>
    <h1 style="margin:0 0 12px;font-size:20px">${escapeHtml(mc.title)}</h1>
    <p style="margin:0 0 20px;font-size:15px">Hi ${escapeHtml(firstName)}, thanks for your payment. Your seat is confirmed.</p>

    <div style="background:#eef2ff;border-radius:10px;padding:16px 18px;margin:0 0 24px">
      <p style="margin:0 0 12px;font-size:14px"><strong>When:</strong> ${escapeHtml(when)} &middot; ${Number(mc.duration_minutes)} minutes</p>
      <p style="margin:0 0 12px"><a href="${escapeHtml(joinUrl)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:bold;padding:11px 20px;border-radius:8px">Join the masterclass</a></p>
      ${joinNotes.map((n) => `<p style="margin:0 0 4px;font-size:13px;color:#374151">${escapeHtml(n)}</p>`).join("")}
      <p style="margin:10px 0 0;font-size:11px;color:#6b7280;word-break:break-all">${escapeHtml(joinUrl)}</p>
    </div>

    <p style="margin:0 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280;font-weight:bold">Receipt ${escapeHtml(receiptNo)}</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;border-top:1px solid #e5e7eb">
      ${row("Paid on", paidOn)}
      ${row("Billed to", `${r.full_name} (${r.email})`)}
      ${row("Organization", `${r.organization} (${type})`)}
      ${row(`${mc.title} (live masterclass) × 1`, amount)}
      <tr><td colspan="2" style="border-top:1px solid #e5e7eb"></td></tr>
      ${row("Total paid", `${amount} ${r.currency}`, true)}
      ${row("Payment method", "PayPal")}
      ${row("PayPal transaction ID", r.paypal_capture_id || "-")}
    </table>
    <p style="margin:20px 0 0;font-size:12px;color:#9ca3af">Keep this email for your records. PayPal also sends its own receipt to your PayPal email address.</p>
  </div></body></html>`;

  await getTransporter().sendMail({
    from: process.env.MAIL_FROM || `"Edleam" <${process.env.SMTP_USER}>`,
    to: r.email,
    subject,
    text,
    html,
  });
}
