/**
 * Zoom Server-to-Server OAuth client, used to register PAID attendees on a meeting.
 * Env: ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET
 *
 * How this keeps unpaid people out:
 *  - The Zoom meeting must have "Registration: Required" and approval "Manually approve".
 *    Anyone who finds the public registration link lands in a pending queue that nobody approves.
 *  - We add each paid attendee via the API with auto_approve=true, so Zoom issues them a
 *    personal join link (and emails it, when "send confirmation email" is on).
 *  - With "Restrict number of devices" (one device per link) on, a personal link that gets shared
 *    cannot be used by two people at the same time.
 *  - On refund we cancel the registrant, which stops their link from working.
 */

const ZOOM_API = "https://api.zoom.us/v2";

export function isZoomConfigured() {
  return Boolean(process.env.ZOOM_ACCOUNT_ID && process.env.ZOOM_CLIENT_ID && process.env.ZOOM_CLIENT_SECRET);
}

let cachedToken = null; // { value, expiresAt }

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const credentials = Buffer.from(`${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`).toString("base64");
  const url = `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(process.env.ZOOM_ACCOUNT_ID)}`;
  const res = await fetch(url, { method: "POST", headers: { Authorization: `Basic ${credentials}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Zoom authentication failed (${res.status})`);
  }
  cachedToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.value;
}

async function zoomRequest(method, path, body) {
  const token = await getAccessToken();
  const res = await fetch(`${ZOOM_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Zoom API ${res.status}: ${data.message || "request failed"}`);
  }
  return data;
}

function splitName(fullName) {
  const parts = fullName.trim().split(/\s+/);
  const first = parts.shift() || fullName;
  return { first_name: first.substring(0, 64), last_name: (parts.join(" ") || "-").substring(0, 64) };
}

/** Register a paid attendee. Returns { registrantId, joinUrl }. */
export async function addMeetingRegistrant(meetingId, { fullName, email, phone, organization }) {
  const data = await zoomRequest("POST", `/meetings/${encodeURIComponent(meetingId)}/registrants`, {
    email,
    ...splitName(fullName),
    phone,
    org: organization.substring(0, 128),
    auto_approve: true, // approves this registrant even though the meeting is set to manual approval
  });
  if (!data.join_url) throw new Error("Zoom did not return a join link");
  return { registrantId: data.registrant_id || data.id?.toString() || null, joinUrl: data.join_url };
}

/** Cancel a registrant (e.g. after a refund) so their personal link stops working. */
export function cancelMeetingRegistrant(meetingId, { registrantId, email }) {
  return zoomRequest("PUT", `/meetings/${encodeURIComponent(meetingId)}/registrants/status`, {
    action: "cancel",
    registrants: [{ id: registrantId, email }],
  });
}
