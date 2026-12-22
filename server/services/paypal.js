/**
 * PayPal REST (Orders v2) client — server side only.
 * Env: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_ENV ("sandbox" | "live"), PAYPAL_WEBHOOK_ID
 */

const API_BASE =
  process.env.PAYPAL_ENV === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";

export function isPayPalConfigured() {
  return Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);
}

export class PayPalError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

let cachedToken = null; // { value, expiresAt }

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const credentials = Buffer.from(
    `${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`
  ).toString("base64");

  const res = await fetch(`${API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new PayPalError("PayPal authentication failed", res.status, data);
  }
  cachedToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.value;
}

async function paypalRequest(method, path, { body, rawBody, requestId } = {}) {
  const token = await getAccessToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
  if (requestId) headers["PayPal-Request-Id"] = requestId; // idempotency key

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: rawBody ?? (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const issue = data?.details?.[0]?.issue || data?.name || "PAYPAL_ERROR";
    throw new PayPalError(issue, res.status, data);
  }
  return data;
}

export function centsToValue(cents) {
  return (cents / 100).toFixed(2);
}

export function createOrder({ registrationId, amountCents, currency, description }) {
  return paypalRequest("POST", "/v2/checkout/orders", {
    requestId: `order-${registrationId}`,
    body: {
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: registrationId,
          custom_id: registrationId,
          description: description.substring(0, 127),
          amount: { currency_code: currency, value: centsToValue(amountCents) },
        },
      ],
      payment_source: {
        paypal: {
          experience_context: {
            brand_name: "Edleam",
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
          },
        },
      },
    },
  });
}

export function getOrder(orderId) {
  return paypalRequest("GET", `/v2/checkout/orders/${encodeURIComponent(orderId)}`);
}

/** Capture an approved order. Idempotent: a repeat call returns the same capture. */
export async function captureOrder(orderId) {
  try {
    return await paypalRequest("POST", `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      requestId: `capture-${orderId}`,
    });
  } catch (err) {
    // Captured already (e.g. the webhook got there first): return the current order state
    if (err instanceof PayPalError && err.message === "ORDER_ALREADY_CAPTURED") {
      return getOrder(orderId);
    }
    throw err;
  }
}

/**
 * Verify a webhook really came from PayPal. The raw request body is embedded verbatim
 * (not re-serialized) so the signature check sees exactly what PayPal signed.
 */
export async function verifyWebhookSignature(headers, rawBody) {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) return false;

  const fields = {
    auth_algo: headers["paypal-auth-algo"],
    cert_url: headers["paypal-cert-url"],
    transmission_id: headers["paypal-transmission-id"],
    transmission_sig: headers["paypal-transmission-sig"],
    transmission_time: headers["paypal-transmission-time"],
    webhook_id: webhookId,
  };
  if (Object.values(fields).some((v) => !v)) return false;

  const payload = `${JSON.stringify(fields).slice(0, -1)},"webhook_event":${rawBody}}`;
  const result = await paypalRequest("POST", "/v1/notifications/verify-webhook-signature", {
    rawBody: payload,
  });
  return result.verification_status === "SUCCESS";
}
