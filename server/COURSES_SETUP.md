# Courses / Masterclass setup

The public page is at `/courses`. Admins manage it from the **Courses** tab (`/admin/courses`).
Registrations are stored in **Neon Postgres**; the rest of the app stays on MongoDB.
If `NEON_DATABASE_URL` is unset, the courses module is switched off and nothing else changes.

## Flow

1. The visitor fills in name, mobile, email, student/employee and organization, then clicks **Continue to payment**.
2. `POST /api/courses/:id/orders`: the server validates the details, saves a `pending` registration, and creates a
   PayPal order. The price comes from the database, never from the browser.
3. The buyer pays in the PayPal popup. Then `POST /api/courses/orders/:orderId/capture` captures the payment and checks the
   captured amount and currency. If they match, it marks the registration `paid`.
4. The paid person automatically gets one email with a **payment receipt** (receipt number, amount, PayPal transaction ID)
   and the **joining link**. Where the link comes from depends on your Zoom plan:
   - **Free Zoom or Google Meet (current setup):** you paste one meeting link into the masterclass in admin.
     The server emails it only to paid people and shows it on their confirmation page. It never appears on the
     public page. You admit people from the waiting room using **Copy attendee list**.
   - **Paid Zoom + API keys (later):** each paid person is added to the meeting as a registrant and gets a
     **personal join link** from Zoom. This switches on automatically once the 3 Zoom keys are set and the
     masterclass has a Zoom meeting ID.
5. The PayPal webhook catches buyers who close the tab after approving, payments that clear later, and refunds.
   A refund cancels the person's Zoom registration, so their link stops working.

## Environment variables (Render)

| Variable | Notes |
| --- | --- |
| `NEON_DATABASE_URL` | Neon connection string (`postgresql://…?sslmode=require`). Tables are created automatically on startup. |
| `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` | From developer.paypal.com → Apps & Credentials. Use the Sandbox keys while testing. |
| `PAYPAL_ENV` | `sandbox` (default) or `live`. |
| `PAYPAL_WEBHOOK_ID` | The ID of the webhook you create below. Without it, webhooks are rejected. |
| `SMTP_USER` / `SMTP_PASS` | Account that sends the joining-link emails. For Gmail: the address, plus an **App Password** (see below). |
| `SMTP_HOST` / `SMTP_PORT` | Optional. Defaults to `smtp.gmail.com` / `465`. |
| `MAIL_FROM` | Optional, e.g. `"Edleam" <you@gmail.com>`. Defaults to `SMTP_USER`. |
| `MAIL_TIMEZONE` | Optional. Timezone for the class time in emails. Defaults to `America/New_York`. |
| `ZOOM_ACCOUNT_ID` / `ZOOM_CLIENT_ID` / `ZOOM_CLIENT_SECRET` | Optional, **paid Zoom only**. From a Zoom **Server-to-Server OAuth** app. |

The client needs no new variables, because the PayPal client ID is served by `/api/courses/config`.

## PayPal

1. Create an app under **Apps & Credentials**: Sandbox first, then Live.
2. Add a webhook pointing to `https://<your-render-host>/api/courses/paypal/webhook` with these events:
   `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`,
   `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.CAPTURE.REVERSED`.
3. Copy the webhook ID into `PAYPAL_WEBHOOK_ID`.

## Email (Gmail App Password)

1. Turn on **2-Step Verification** on the Gmail account (myaccount.google.com → Security).
2. Open **myaccount.google.com/apppasswords**, create an app password named `Edleam`, and copy the 16 characters.
3. On Render, set `SMTP_USER` to the Gmail address and `SMTP_PASS` to the app password (without spaces).

Gmail allows about 500 emails a day. **Render's free instances block outgoing SMTP ports** (25, 465 and 587). If
emails fail with a connection timeout, use a relay on port 2525. For example, Brevo's free plan (300 emails a day):
`SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=2525`, with Brevo's SMTP login and key.

## Free Zoom plan (current setup)

- **40-minute limit:** free Zoom ends meetings with 3 or more people after **40 minutes**. Google Meet free allows 60.
- **Meeting settings:** schedule the meeting with a **passcode** and the **Waiting room on**. Paste the full invite link
  (including `?pwd=…`) into the masterclass's **Meeting link** field.
- **On the day:** click **Copy attendee list** on the masterclass, and admit only people from the waiting room whose
  names are on the list.
- **Link changes:** if you change the meeting link, edit the masterclass and click **Email link to all paid**.
- **Refunds:** refunded people are marked `refunded` in admin. A shared link can't be cancelled, so just don't admit them.

## Paid Zoom (later): keeping unpaid people out automatically

1. On marketplace.zoom.us, create a **Server-to-Server OAuth** app with the scopes
   `meeting:write:registrant:admin` and `meeting:update:registrant_status:admin`
   (older apps: `meeting:write:admin`). Activate the app.
2. Schedule the masterclass meeting on a **paid (Pro or higher) Zoom account** with these settings:
   - **Registration: Required**
   - Registration options → **Approval: Manually approve**. Anyone who finds the public registration link
     waits in a queue that nobody approves. Paid people are approved automatically by the server.
   - Registration options → **Send confirmation email to registrants: on**. Zoom emails each person their link.
   - Registration options → **Restrict number of devices: 1**. A shared link can't be used by two people at once.
   - Optionally turn on the **Waiting room** as a last check.
3. Paste the meeting ID into the masterclass in the admin Courses tab.

If a Zoom invite fails (wrong meeting ID, Zoom outage), the payment is still recorded. The admin table then shows
**Retry invite**.

### Why not Google Meet?

Meet has no per-person join links. Everyone gets the same `meet.google.com/xxx` link, so a forwarded link
lets anyone ask to join. Restricting entry to invited guests needs Google Workspace, and the attendees must sign in with
the exact Google account that was invited, which often isn't true for work or college emails. With Zoom registration,
each paid person gets their own link, and refunds can be revoked automatically.

## Before going live

- Test the whole flow with PayPal Sandbox buyer accounts, then switch `PAYPAL_ENV=live` with your live keys.
- **Rate limiting behind Render:** `server.js` does not set `app.set("trust proxy", …)`, so Express may see the
  proxy's IP for every visitor. That would make the global limit of 100 requests per 15 minutes shared by
  all users. Check `req.ip` on Render and set `trust proxy` to the right number of hops.
