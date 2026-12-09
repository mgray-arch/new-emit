# EMIT Load Order Portal

Customer portal for EMIT Technologies, a shipper of Select Transport Partners. It replaces the old Lovable app. Put it on a new domain. Do not reuse the old site's hostname unless that is the name you want.

EMIT admins, regular EMIT users, and Select staff sign in with email and password. Select adds each EMIT email on Users, marks them as an EMIT admin or a regular user, and gives them one permission: view only, add loads, see pricing, or full access. A regular EMIT user never sees the price EMIT pays Select. An EMIT admin with see pricing or full access does, and so does Select. They never show carrier pay. Carrier pay stays hidden from every EMIT user, in every role and permission, including when Select is viewing as that person. The portal is the order confirmation: submitting an order does not send email. There is no SAM API. The Load Builder bot builds the load from the Slack note that says Ready to Ship. A new order posts a Being Prepared request first, and that note is not the build. Select can still type the SAM load number. Until a number is stored, EMIT sees **Pending**. The portal does not invent a load number. When SAM assigns or changes a carrier, the bot records the carrier name and MC number. The portal shows that on the load, with a badge until each person opens the order. It does not send email or a push notification, and it has no carrier pay.

The public hostname is not hardcoded. Set `PORTAL_PUBLIC_URL` to the domain this portal should use. `emit-select.com` in this file is only an example of a previous plan. `goselect.com` is Select's email domain, not the portal's address.

Orders, users, and the document review queue live in Turso. Document and photo bytes live in Vercel Blob. Locally, with those unset, the app uses a SQLite file and `data/blobs`.

## What EMIT can do

- Broker dashboard with status counts, ship-date range, search, and pagination. A load can have any number of pickups and drops.
- Submit a load. The order appears in the portal immediately. That screen is the confirmation. Submitting does not send email.
- See the Select load number once a Select admin has entered it. Before that, the column says Pending.
- Open a Track button when a Select admin has pasted the SAM or MacroPoint share link.
- Status timeline, latest ETA, and the portal's own status page.
- Carrier photo gallery. Rate-confirmation images stay with Select admins.
- Ask about an SO. Answers come from the customer-safe shipment view. A regular EMIT user does not get pricing in that answer. An EMIT admin with see pricing or full access does. The answer never includes carrier pay.

Select staff also get the document review queue, ship-from sites, receiver companies, and the EMIT user list. On Users they choose EMIT admin or regular user, plus view only, add loads, see pricing, or full access. EMIT cannot open that page. A **View as** switch lets Select look at the portal as an EMIT admin or a regular EMIT user, at any of those permissions. The preview is read-only. Every role, including view only, sees a read-only build status on the list and the load page. Nobody in the portal clicks a button to build the load in SAM.

## Security boundary

Customer responses are an allowlist. Carrier pay is not stored. The serializer drops a carrier-pay field if one is posted, and the assistant reads that same view. Questions about carrier pay, margins, or rate confirmations are refused before any shipment data is attached. A regular EMIT user has `customerCost` and `rateReason` removed from that allowlist, including list, detail, export, and assistant responses, whatever their permission is. An EMIT admin with see pricing or full access receives EMIT's cost, and so does Select. Those responses still have no carrier pay. A regular user cannot change a stored cost by saving a load. A Select view-as preview of a regular user uses that same allowlist, and view-as of an EMIT admin follows the admin rule. The preview cannot write. The old SAM build controls (building, failed, and the SAM link) stay Select-only and are omitted from every EMIT response and from view-as. The read-only build status is different: **Sent to Slack**, or **Built in SAM:** plus the load number. View only can see it and cannot change it.

Every upload is split into pages and screened, including OCR of images and of PDF pages that have no text layer. A rate confirmation stays in a Select-only quarantine and cannot be released to EMIT. A file OCR could not read stays there until a Select admin approves it or deletes it.

Unauthenticated routes are the portal status page (`/track/[token]`) and a receiver's private link (`/r/[token]`). The status page returns cities, status, timeline, and ETA. It does not return cost, comments, documents, street address, or carrier data. A receiver link shows load number, status, lane, dates, and the Track link. It does not show photos, BOLs, PODs, or any other file. When a tracking link is set, both show a Track button to the public SAM or MacroPoint page.

## Run locally

```bash
npm ci
cp .env.example .env.local
```

For a local demo, set `DEMO_SEED=true` and `NEXT_PUBLIC_DEMO_HINT=true` in `.env.local`, and set `AUTH_SECRET` to any long string. The first start creates demo users and clearly fake shipments.

| Who | Email | Password | How they sign in for real |
| --- | --- | --- | --- |
| EMIT regular, add loads | m.gray@emit.example | Emit-Demo-2026 | Email and password |
| EMIT regular, view only | viewer@emit.example | Emit-Demo-2026 | Email and password |
| EMIT regular, see pricing | pricing@emit.example | Emit-Demo-2026 | Email and password |
| EMIT admin, full access | lead@emit.example | Emit-Demo-2026 | Email and password |
| Select | mgray@goselect.com | Emit-Demo-2026 | Email and password |
| Select | dmartin@goselect.com | Emit-Demo-2026 | Email and password |

Those passwords exist only when the demo seed runs. Production with `DEMO_SEED=false` creates nobody.

```bash
npm test
npm run typecheck
npm run dev
```

Open http://localhost:3000.

## Production environment variables

Set these on the Vercel project for **Production**. Preview can keep `DEMO_SEED=true` until you are done clicking around. Do not point the custom domain at a deployment that still has the demo seed.

| Variable | Production value |
| --- | --- |
| `AUTH_SECRET` | A long random string, at least 16 characters. Generate a new one. |
| `PORTAL_PUBLIC_URL` | The portal's public origin, with no trailing slash. Example: `https://portal.example.com`. This is the only hostname the app uses for links and the Google callback. |
| `TURSO_DATABASE_URL` | The `libsql://` URL for the production database. |
| `TURSO_AUTH_TOKEN` | A full-access token for that database. |
| `BLOB_READ_WRITE_TOKEN` | Filled in when the Blob store is connected. |
| `DEMO_SEED` | `false` |
| `NEXT_PUBLIC_DEMO_HINT` | `false` |
| `SELECT_ADMIN_EMAILS` | `mgray@goselect.com,dmartin@goselect.com`. Add every other Select admin, including Ainsley, before creating that account. |
| `EMIT_EMAIL_DOMAINS` | `emit.com,emittechnologies.com` |

## Preview environment variables

Vercel Preview builds with `NODE_ENV=production`. An unset `DEMO_SEED` does **not** create `m.gray@emit.example`. Variables checked only for Production are invisible to the preview, so email sign-in fails and the page cannot open a database. That part is expected.

Sign-in does not use Blob. A missing `BLOB_READ_WRITE_TOKEN` only blocks file uploads, and the upload error names that variable.

Use a **second Turso database** for Preview. If Preview points at the production database and `DEMO_SEED=true`, a preview deploy writes the demo company into production when that database has no users yet.

1. Open the Vercel project [new-emit](https://vercel.com/mgray-arch/new-emit) → **Settings** → **Environment Variables**.
2. Add each row below with **Preview** checked. Leave **Production** alone. If a name already exists for Production only, add a separate Preview value. Do not flip the Production `DEMO_SEED=false` onto Preview.
3. `AUTH_SECRET` — any new random string, at least 16 characters. Preview can use its own.
4. In the Turso dashboard, create a database named `emit-preview`. Copy its `libsql://` URL and a full-access token.
5. `TURSO_DATABASE_URL` — that preview URL. Not the production URL.
6. `TURSO_AUTH_TOKEN` — the token for that same preview database.
7. `DEMO_SEED` — `true` for Preview. Production stays `false`.
8. `NEXT_PUBLIC_DEMO_HINT` — `true` for Preview, so the sign-in page shows the test password. Production stays `false`.
9. Leave `PORTAL_PUBLIC_URL` unset on Preview so links use the preview host. Production is the new hostname.
10. `BLOB_READ_WRITE_TOKEN` — required on Preview if you want the sample BOL and POD files (or any upload) to be stored. Connect the Blob store to Preview, or paste a token and check Preview. Tracking links do not need it.
11. **Deployments** → the latest Preview deployment → **Redeploy**. Environment changes do not apply to a deployment that is already built. A push to the preview branch also starts a new deployment.
12. Open the preview URL. Sign in as `m.gray@emit.example` / `Emit-Demo-2026`.

A preview updates its own Turso database when its server starts. Accounts and loads stay. No wipe is required. With `DEMO_SEED=true`, that start also fills sample paperwork and fake tracking links onto the existing demo loads:

- Watermarked `TEST / SAMPLE` bills of lading and proofs of delivery on Active, Delivered, and History loads (SO4429, so-003108_T16, SO4422, SO-002722, SO4418, SO4540). EMIT can open those. They are not rate confirmations and they have no carrier pay.
- One extra page on SO4526 held for Select review, so **Files in review** shows. EMIT does not see that file.
- Fake public links `https://example.com/track/TEST-1` through `TEST-5` on so-003108_T16, SO4422, SO4570, SO4520, and SO4547, so **Track** shows. SO2196 is left blank so **Missing tracking** still shows.

Production never runs this, even if `DEMO_SEED=true` is copied onto Production. A link someone already saved is left alone. Refresh Loads after the deployment is Ready. Signing out is not required.

If the sample PDFs are missing and the Track buttons are there, Preview has no Blob token. Set `BLOB_READ_WRITE_TOKEN` for Preview and redeploy. The next server start stores the PDFs. The sign-in page still works without that token.

If a name is still missing, the sign-in page lists it. Redeploy after you save the variable.

View-as and EMIT permissions do not add environment variables. The portal no longer posts a load to a build webhook, and it does not email a carrier assignment. The variables for the Slack note and the status callback are in the table below.

Leave these blank unless you are turning that feature on:

| Variable | When |
| --- | --- |
| `EMIT_ALLOWED_EMAILS` | An EMIT person whose email is not on `EMIT_EMAIL_DOMAINS`. |
| `AZURE_AD_TENANT_ID`, `AZURE_AD_CLIENT_ID`, `AZURE_AD_CLIENT_SECRET` | Only if EMIT later wants Microsoft sign-in. Not required. |
| `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL` | Optional assistant. Blank uses the built-in answers. |
| `CARRIER_PHOTO_INGEST_TOKEN` | Bearer token for the photo ingest API. Admins can upload without it. |
| `BOT_UPLOAD_KEY` | Bearer token for the Select bot. At least 16 characters. Same key for `POST /api/integrations/documents`, `POST /api/integrations/tracking-link`, and `POST /api/integrations/loads/import`. |
| `LOAD_BUILDER_WEBHOOK_URL` | Leave blank. The portal does not call it. The Load Builder bot reads the Slack note instead. |
| `LOAD_BUILDER_SECRET` | Shared bearer secret, at least 16 characters. The bot sends it on `POST /api/integrations/sam-load` and on `GET /api/integrations/sam-load`. A session cookie is not accepted. |
| `LOAD_STATUS_WEBHOOK_SECRET` | Optional second bearer secret for that same callback, at least 16 characters. Either this or `LOAD_BUILDER_SECRET` is enough. The delivery-event path accepts the same two secrets. |
| `CRON_SECRET` | Set this on the Vercel project (Production and Preview). The route `GET /api/cron/deliver-loads` reads `CRON_SECRET` and accepts only `Authorization: Bearer` plus that value. At least 16 characters. Vercel attaches the header when the variable is set. Unset or short: the job answers 401 and no load moves. |
| `SAM_LOAD_URL_TEMPLATE` | Link for a stored SAM number. Must contain `{loadNumber}`. Example: `https://sam.example.com/loads/{loadNumber}`. Unset: the number shows and is not a link. |
| `SAM_API_BASE_URL`, `SAM_API_TOKEN`, `SAM_CUSTOMER_ID` | Leave blank. The portal does not call the SAM API. |
| `SLACK_NEW_LOADS_WEBHOOK_URL` | Slack incoming webhook for a new-load note. Unset: no Slack message is sent. The note names every stop, the owner, and who entered the load. It does not include a price, EMIT's cost, carrier pay, or SAM. A missing equipment type or destination adds a line that the owner needs a human check. |
| `SLACK_USER_ID_DREW`, `SLACK_USER_ID_AINSLEY` | Optional Slack member ids (like `U012ABCDEF`) so that note @mentions Drew or Ainsley. Unset: the note uses the plain name. Drew owns every load into Price, UT, plus flatbed and hot shot loads into Texas. Ainsley owns every other load. |
| `SLACK_MESSAGES_WEBHOOK_URL` | Slack incoming webhook when an EMIT user posts in Messages. Unset: no Slack message is sent. The note has the load number (when one is attached), a short preview, and a link. It does not include the full message or carrier pay. |
| `MESSAGE_NOTIFY_EMAILS` | Optional comma-separated addresses for that Slack-style note. This list is not emailed. People who can open Messages get their own email when message email is configured. Setting this does not block the message. |
| `INBOUND_EMAIL_WEBHOOK_SECRET` | Signing secret for BOL email received at the portal. See **Inbound BOL email**. Unsigned requests are rejected. |
| `RESEND_API_KEY` | Resend API key. Downloads BOL attachments, sends Messages email, and reads a reply. Unset: Messages still saves and no email goes out. |
| `RESEND_WEBHOOK_SECRET` | Signing secret for replies to a portal message. See **Message email**. Not the BOL secret. Unsigned requests are rejected. |
| `MESSAGE_EMAIL_FROM` | From address on the reply domain, for example `EMIT Portal <messages@reply.emit-shipping.app>`. Unset: no message email is sent. |
| `MESSAGE_REPLY_DOMAIN` | Optional. Defaults to the domain of `MESSAGE_EMAIL_FROM`. Set it only when replies should use a different domain. |
| `INBOUND_EMAIL_ALLOWED_SENDERS` | Who may file a BOL. Unset means `goselect.com` only. |

Do not set `DEMO_USER_PASSWORD` in production. Do not set a Gmail client. Order mail has been removed.

## In Transit and Delivered

The loads list has four tabs: Being Prepared, Ready to Ship, In Transit, and Delivered. EMIT and Select see the same tabs. The selected tab keeps its own color. Each tab shows a count. In Transit and Delivered keep the search, date, site, receiver, and status filters, and both export CSV. Cancelled loads stay in the database and are left off every tab, every count, and the loads search.

Marking a load with the old Shipped action stores **In Transit**. That action still advances tracking to In Transit and still writes the stage line. It does not post to Slack, so Load Builder does not hear it. The same is true of Delivered and of moving a load back to In Transit. Load Builder only hears the Being Prepared note and the Ready to Ship note, the same as before those two stages. A tracking link or a position does not move a load onto In Transit.

**Delivered** happens in two ways:

- Select, or an EMIT admin, chooses **Mark Delivered**. No proof of delivery is required, and the button is not held back when the load has no files. **Back to In Transit** puts it back. A manual return stays until someone marks it delivered again, or until a newer delivery event is posted. A regular EMIT user cannot do either.
- A Vercel cron calls `GET /api/cron/deliver-loads` every day at 12:00 UTC. That is 5:00 AM in Boise. Boise stays on Mountain Standard Time (UTC−7) all year, so the clock does not shift in the summer. Set `CRON_SECRET` on Vercel; the route reads that variable and rejects any other caller. The job moves an **In Transit** load to Delivered when any one of these is already stored. A proof of delivery can be that signal. It is not required. The others are a drop stop with a recorded arrival or departure, tracking stage Delivered from a status import, or a delivery event posted to the integration below. It does not use GPS. It does not touch Being Prepared, Ready to Ship, Cancelled, or a deleted load. It does not post to Slack.

On deploy, opening the database runs the migration that sets every stored `shipped` row to `in_transit`. Nothing else is rewritten. The first 5:00 AM run then sorts those loads into Delivered where a signal is already on file. The migration is part of server startup. It is not a script to run against production by hand.

An integration records a delivery event without waiting on the portal status. Same bearer secret as the load-status callback (`LOAD_BUILDER_SECRET` or `LOAD_STATUS_WEBHOOK_SECRET`). A session cookie is not accepted. Send JSON:

```http
POST /api/integrations/delivery
Authorization: Bearer <secret>
Content-Type: application/json

{"loadNumber":"458934-1","event":"departure"}
```

`event` is `delivered`, `departure`, or `arrival_completed`. Identify the load with `orderId`, `salesOrderNumber`, or `loadNumber`. The response records the event and leaves `portalStatus` unchanged. The morning job applies it. Latitude, a tracking URL, and a rate field are not a delivery signal. A rate, pay, or rate-confirmation field is rejected.

`ALLOW_PASSWORD_LOGIN` is not a variable anymore. Email and password is how EMIT signs in.

## Go-live checklist

1. Create a Turso database for production (not the preview database) and copy its URL and token into the Production env.
2. Connect a Vercel Blob store to the project so `BLOB_READ_WRITE_TOKEN` is set for Production.
3. Set `AUTH_SECRET`, `DEMO_SEED=false`, and `NEXT_PUBLIC_DEMO_HINT=false`.
4. Set `PORTAL_PUBLIC_URL` to `https://` plus the new hostname, with no trailing slash.
5. Set `EMIT_EMAIL_DOMAINS` to the real EMIT domains. Drop `emit.example`.
6. Attach the new domain (steps below) and redeploy Production. Leave the old Lovable hostname where it is.
7. Set the first Select password, then sign in. See **Select passwords** below. There is no Google sign-in.
8. Open **Users**. Under **Select staff**, add Drew and any other address on `SELECT_ADMIN_EMAILS`. Set or generate a temporary password and give it to them yourself. The portal does not email it. Then add each EMIT person. Choose **EMIT admin** or **Regular EMIT user**, and one permission: **View only**, **Add loads**, **See pricing**, or **Full access**. A regular user never sees the price EMIT pays Select. An EMIT admin with see pricing or full access does. An email that is not on this list cannot sign in as EMIT. **Chat enabled** stays off until you check it for that person. Select staff always have Messages.
9. Ask one EMIT person to sign in and change the password under **Password**.
10. Submit a test order. Confirm the Select load says Pending, and that the build status says **Sent to Slack** once `SLACK_NEW_LOADS_WEBHOOK_URL` is set. There is no **Build load in SAM** button. After the bot stores the SAM number (for example `458934-1`), the status says **Built in SAM: 458934-1**. Paste the public tracking link. Confirm EMIT sees that number and a Track button. Sign in as a view-only user and confirm the status is visible and there is nothing to click that builds or edits the load. Sign in as a regular user and confirm the cost line is gone. Sign in as an EMIT admin with full access and confirm the cost is there. Use **View as** a regular user and confirm the cost line is gone, then **View as** an EMIT admin and confirm it is there, without signing out.
11. Add receiver companies under Settings only when a receiver should have a private link.

Microsoft sign-in can stay unconfigured. The login page hides that button until the Azure variables are set.

## Custom domain

Use a new domain for this portal. Do not point the old Lovable site's name at this app unless that name is the one you actually want. Nothing in the running code hardcodes `emit-select.com`. Links come from `PORTAL_PUBLIC_URL`. If that is blank in production, links fall back to `VERCEL_PROJECT_PRODUCTION_URL` (the domain attached to the Vercel project). Set `PORTAL_PUBLIC_URL` anyway so a preview deployment cannot mint a production link.

These are the only domain-shaped settings:

| What | Tied to |
| --- | --- |
| Portal links, tracking links, receiver links | `PORTAL_PUBLIC_URL` |
| Who may be a Select admin | `SELECT_ADMIN_EMAILS` |
| Who may be added as EMIT | `EMIT_EMAIL_DOMAINS` and `EMIT_ALLOWED_EMAILS` |
| SAM load link | `SAM_LOAD_URL_TEMPLATE` |

1. In the Vercel project, open **Settings → Domains** and add the new hostname. Add `www` only if you want it.
2. At the registrar for that new name, add the records Vercel shows. For an apex name that is usually an **A** record:
   - Host: `@` (or the apex)
   - Value: `76.76.21.21`
   If the DNS host supports ALIAS or ANAME, `cname.vercel-dns.com` is the other form Vercel accepts. For `www`, add a **CNAME** to `cname.vercel-dns.com`.
3. Wait until Vercel marks the domain Valid. Vercel requests the certificate. Do not turn on a proxy that rewrites the host.
4. Set `PORTAL_PUBLIC_URL` to `https://` plus that hostname, with no trailing slash.
5. Redeploy Production. Open the new hostname and sign in with email and password. A preview URL (`*.vercel.app`) is not the production site.

## Select passwords

Select staff use the same sign-in form as EMIT. The account is an admin only when the email is on `SELECT_ADMIN_EMAILS`. Capital letters and spaces around each address are ignored. If that address was saved earlier as an EMIT user, the next successful sign-in stores it as a Select admin. An EMIT address that is not on the list stays an EMIT user. Passwords are stored as hashes. The portal does not email them.

The first Select password, before anyone can sign in as Select:

1. In Vercel, open the project, then **Settings**, then **Environment Variables**. Add `SELECT_SETUP_KEY` for **Production**. The value is a random string you create, at least 16 characters. Do not put it in git.
2. Add any missing Select address, including Ainsley's, to `SELECT_ADMIN_EMAILS`. The default already includes `mgray@goselect.com` and `dmartin@goselect.com`.
3. Redeploy Production. Environment changes do not apply to a deployment that is already built.
4. Open the production site and the sign-in page. A **Set a Select password** section is there because the setup key is set.
5. Enter the setup key, the Select email, and a new password of at least 10 characters. Save it.
6. Sign in with that email and password.
7. Open **Users**. Under **Select staff**, add the other people and set or generate a password for each. Give them the password yourself.
8. Delete `SELECT_SETUP_KEY` and redeploy. The setup section disappears. Later password resets are done on **Users** by a signed-in Select admin.

`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_HOSTED_DOMAIN` are not used. Remove them from Vercel.

## Select load numbers

Submitting an order stores it with no load number. EMIT, the tracking page, and receiver links show Pending. A Select admin enters the number from SAM on the order. The shape is the SAM load number, loosely `458934-1` (digits, a dash, digits). A duplicate number is rejected. Clearing the field returns the order to Pending.

When a SAM API exists, call `syncSelectLoadNumberFromSam` in `lib/select-load.ts` with the TMS payload. That writes the same column with source `sam`. It does not invent a number when SAM has not assigned one, and it does not copy carrier cost. Call `syncTrackingLinkFromSam` in the same file with that payload to store `tracking.shareUrl` as the Track link. It does not clear a link when SAM has not published one.

## EMIT passwords

Select admins create users on **Users**. They can type a temporary password or generate one. The generated password is shown once. Deactivate stops sign-in immediately, including a cookie that was already issued. A user changes their own password on **Password**. Five failed attempts on one email, or thirty from one IP, lock that bucket for 15 minutes. Resetting the password clears the email lock.

There is no self-service signup and no password email. Azure is not involved.

## EMIT permissions and pricing

Select staff (`admin`) sign in with email and password and can open Review, Users, and Settings. Every Select account can use **View as**. Building a load in SAM is not a portal action. EMIT people are added only on the Select Users page. Each person has an access and a permission:

| Access | What it changes |
| --- | --- |
| EMIT admin | Stored as `emit_admin`. Can manage saved delivery locations unless the permission is view only. |
| Regular EMIT user | Stored as `customer`. Cannot manage locations. |

| Permission | EMIT's price | Add loads |
| --- | --- | --- |
| View only | Hidden | No |
| Add loads | Hidden | Yes |
| See pricing | EMIT admin only | No |
| Full access | EMIT admin only | Yes |

See pricing means the customer price EMIT pays. It is not carrier pay. Carrier pay is hidden from every access and every permission, including full access and including Select while viewing as EMIT. An email that is not on the list cannot sign in, including through Microsoft.

EMIT's cost and the rate reason are included only for Select, and for an EMIT admin with see pricing or full access. A regular EMIT user does not receive those fields from the list, the load detail, a document upload, the CSV export, or the assistant, including when the permission is see pricing or full access. A save from a regular user leaves the stored cost alone.

Pages held for Select review are hidden from every EMIT user, including full access, and from Select while **View as** is on. The list and the load page do not include the review count, and an upload just says it was uploaded.

**View as** is a cookie on top of a Select session. It does not change the Select account. Select picks EMIT admin or regular user, and a permission. The server applies that combination. A regular-user preview never receives EMIT's cost. An EMIT-admin preview receives it only for see pricing or full access. The preview is read-only: creating a load, editing, uploading, changing a password, and editing locations are rejected. EMIT cannot set that cookie. Leaving the preview, or signing out, clears it. Admin pages are closed during the preview. The switch is not rendered for an EMIT session.

## Locations

Delivery stops search a saved list of drops. One field matches company, city, or street, with the most-used docks first. Picking a result fills the stop. Add new location opens the address on that same stop, and saving the load adds it to the list.

A likely duplicate (same dock with different capitalization, St/Street, a suite line, or a ZIP+4, or a close company name) asks you to use the existing location or save it as new. The server applies the same check. An exact address is reused instead of creating a second row.

Pickup stops keep the EMIT yards as large one-tap choices. Other pickup location is for that load only. It is not added to the yard list. Select edits the yards on Settings. An EMIT admin who is not view only can list, edit, merge, and deactivate drops on Locations. A regular EMIT user cannot. They see the yards but cannot change them.

A drop is linked to a receiver when the company name matches, so the receiver page still finds the load.

## Load lists

Select staff see four lists: **Needs Attention** (no Select load number, files in review, an in-transit load with no tracking link, or a past-due delivery), **Active**, **Delivered** for the last 7 days, and **History**. A delivered historical import is not flagged Missing tracking or Past due. An import that is still in transit can be. EMIT admins, regular EMIT users, and Select **View as** do not get that list, its count, or the Needs Attention badge. Those loads stay on Active or Delivered, so nothing is hidden from them. A delivered load moves to History on its own after those 7 days. Cancelled loads are in History too.

Each load is a card: the lane in bold, pickup and delivery dates, a colored status, and Track when there is a link. **Entered by** is on the card and the load page for Select and every EMIT user: the name and email, the email alone when the name is missing, or Unknown on older loads. That line is only the person. It is not carrier pay, and view only or add loads still do not see EMIT's cost. Long notes stay on two lines until you expand them. Open a card for the four-step timeline (Confirmed, Booked, Picked up, Delivered) and the stops, documents, tracking, and notes. A PDF opens with **View PDF**, and a PNG or JPEG opens with **View**, both in a new tab. **Download** saves the file. Anything else only downloads. Light mode is in the header. EMIT users see a short tip the first time.

One search box looks through every list for a Select load number, an EMIT order number, a city, or a receiver. Date range, pickup site, receiver, and status narrow whichever list you are in. Loads are grouped by pickup date. The page loads 25 at a time.

History can be exported as CSV. The file never includes carrier pay. A regular EMIT user does not get EMIT's cost or the rate reason in that file. Select, and an EMIT admin with see pricing or full access, do. A Select preview uses the same rule.

## Tracking links

Each load has a tracking link, separate from the portal status page. A Select admin pastes the public SAM or MacroPoint URL on the load. EMIT users and receivers get a Track button when it is set. The link has to be http or https. Clearing the field removes the button.

The email bot can set the same link. See the bot section below. An empty bot value does not clear a link.

## Bot document upload, tracking links, and historical loads

One key covers all three. There is no second secret.

Send `Authorization: Bearer <BOT_UPLOAD_KEY>`. The key is at least 16 characters and compared in constant time. A missing, short, or wrong key is 401. A session cookie is not accepted. These paths skip the session-cookie check so the bot does not sign in. They share a limit of 60 requests a minute per IP.

Name the load with `loadNumber` (a Select load number such as `458934-1`; `load_number` is accepted too), `salesOrderNumber` (`sales_order_number` too), or both. Both have to be the same load. No match is 404. More than one match, or a pair that points at different loads, is 409 and does not guess.

`POST /api/integrations/documents` uploads a file. The body is multipart: `file`, the load fields above, and optional `doc_type` (`bol`, `pod`, or `photo`). Omitted `doc_type` means `bol`. The file has to be a PDF, PNG, or JPEG, 8 MB or smaller. Anything else is 415. It is screened with the same page rules as an upload from the portal. A rate confirmation or a page with no readable text stays in Select review, so EMIT does not see it. The uploader is stored as Select bot. A BOL is filed as a BOL. The same file bytes on the same load are stored once; a retry returns the first result. This path cannot list, read, or delete documents.

`POST /api/integrations/tracking-link` sets the public share link. The body is JSON:

```json
{ "loadNumber": "458934-1", "trackingLink": "https://macropoint.example/share/abc" }
```

`salesOrderNumber` can stand in for the load number, or be sent with it. `tracking_link` is accepted too. The URL has to be http or https. A blank value, or `javascript:`, is 400 and leaves the current link in place. Sending the same URL again is 200 with `duplicate: true` and does not write a second row. A new URL is 201 and the source is `bot-email`. The response is the order id, sales order number, load number, link, and duplicate flag. It does not include cost or carrier pay.

### Historical load import

`POST /api/integrations/loads/import` backfills EMIT loads the portal does not have yet. The portal still does not call SAM. The bot reads SAM and posts this allowlist. Documents are not imported. There is no new secret: the same `BOT_UPLOAD_KEY` and the same 60-requests-a-minute limit as the two paths above.

`dryRun` is required and has to be a boolean. `"true"` is 400, so a string cannot write. `loads` is 1 to 200 objects. More than 200 is 400. A bad load does not fail the batch. The response is 200 and each item is `created`, `updated`, `linked`, or `error`. A dry run uses `would create`, `would update`, `would link`, or `error`, and writes nothing. `summary` counts those actions.

```json
{
  "dryRun": true,
  "loads": [
    {
      "selectLoadNumber": "460117-1",
      "salesOrderNumber": "so-1276_1277_2496_2497",
      "status": "Completed",
      "equipment": "Flatbed, Hotshot",
      "customerRate": 4150,
      "trackingShareUrl": "https://customer.goselect.com/tracking/example",
      "createdAt": "2026-10-22T13:53:14.407Z",
      "stops": [
        {
          "sequence": 1,
          "type": "Pickup",
          "locationName": "EMIT TECHNOLOGIES",
          "address1": "2571 North Main Street",
          "city": "Sheridan",
          "state": "WY",
          "postalCode": "82801",
          "date": "2026-10-22T12:00:00.000Z",
          "time": "16:30",
          "arrivalTime": "2026-10-22T19:07:09.000Z",
          "departureTime": "2026-10-23T07:20:40.000Z"
        },
        {
          "sequence": 2,
          "type": "Delivery",
          "locationName": "INTERMOUNTAIN ELECTRONICS - PRICE",
          "address": "1676 East Declaration Drive, Price, UT, 84501",
          "city": "Price",
          "state": "UT",
          "postalCode": "84501",
          "date": "2026-10-23",
          "time": "0800 - 1700"
        }
      ]
    }
  ]
}
```

`loadNumber` is accepted for `selectLoadNumber`. `transitStatus`, `truckType`, `customer_rate`, `trackingLink`, and `created_at` are accepted under those names. Stops can use `kind` of `pickup` or `drop` instead of `type`. `sequence` orders the stops. Without it, array order is kept. A combined `address` is split when `address1` is omitted and `city` is set. `time` can be `16:30`, `1600`, `0800 - 1700`, or `0600 MDT`. An `appointment` object with `earliest` and `latest` is the same window. `date` may be `YYYY-MM-DD` or a SAM date-only value at `12:00Z`. The calendar date is the date in that string. It is not shifted to Denver. Arrival and departure are stored as sent when they are timestamps.

`customerRate` is EMIT's total charge in dollars. It is stored as the existing customer cost. See pricing and full access can see it. View only and add loads cannot. There is no carrier-pay fallback.

Sales orders are stored trimmed, including the original letters and separators. A missing sales order stays blank. The import does not invent one from the load number. `SO-68458`, `SO68458`, and `68458` match each other when linking. `so-1276_1277_2496_2497` is one value. It matches that string aside from case and spaces, and it does not match `1276`.

The upsert key is `selectLoadNumber`. Sending it again updates the imported row and does not add a second one. A load EMIT created in the portal has no import source. That row is not overwritten. When its sales order matches, the import sets the Select load number if it is still blank, and fills a tracking link only when the portal load does not have one. Stops, price, status, dates, and Entered by stay as EMIT saved them. If that sales order is already on a different Select number, or it matches more than one portal load, the item is `error` and nothing is written. If the Select number is already on a portal load with a different sales order, that is an error too.

Imported rows are `source` `sam-import`. **Entered by** is `Imported from SAM`. SAM comments and paperwork are not copied. Carrier pay, carrier name, MC number, and rate confirmation fields are ignored wherever they appear. They are not stored and they are not returned.

Status is the SAM transit status:

| SAM status | Portal status | Tracking stage |
| --- | --- | --- |
| Open, and the words pending, submitted, being prepared | Being Prepared | Confirmed |
| Covered, and the words booked, ready to ship | Ready to Ship | Confirmed |
| Dispatched | Ready to Ship | Confirmed |
| At Shipper, At Pickup, Loaded | Shipped | At Pickup |
| In Transit, and the word active | Shipped | In Transit |
| At Receiver, Out for Delivery | Shipped | In Transit |
| Delivered, Completed | Shipped | Delivered |
| Cancelled, voided | Cancelled | Confirmed |

Delivered and Completed land on Delivered in the list, then History after 7 days. They are not Missing tracking and they are not Past due, even with no share link and an old delivery date. In Transit with no link is still Missing tracking. A delivery date before today on a load that is not delivered is still Past due.

Equipment maps onto the portal truck list when the name is one of those types. `Flatbed, Hotshot` is Hot Shot. `Sprinter` is Sprinter Van. `F53` and `53' Flatbed` are 53' Flatbed. `Straight Box Truck`, `Power Only`, `Step Deck`, `Flatbed or Stepdeck`, `Straight Van`, and `53' Van` stay as that text, because the portal list has no length or type for them. Any other name is kept as sent, up to 80 characters.

Delivery stops link to a saved location only on an exact dock: the same normalized street, city, state, and ZIP. `East`/`E`, `Drive`/`Dr`, and a ZIP+4 are the same street the location page already uses. A likely match (same street, different ZIP or only a similar company) is reported and not linked, because the portal otherwise asks a person. The import does not create location rows, and it does not change how often a dock has been used. Pickups are stored on the load only.

## Inbound BOL email

SAM generates a bill of lading and emails it. The portal receives that message at `bol@bol.emit-shipping.app` and files the PDF itself. There is no mailbox bot and no Gmail client. Filing that BOL does not send mail. A reply to a portal message that lands on this same webhook is posted into Messages instead of being filed. See **Message email**.

Resend is the receiver. The webhook is `POST /api/integrations/inbound-email`. Resend signs the body (Svix). A missing secret, a missing signature, a stale timestamp, or a bad signature is 401 and nothing is stored. After the signature checks out, the portal downloads PDF and image attachments with `RESEND_API_KEY`. That key is not used to send mail.

The subject and filename are matched to a Select load number such as `467862-1`. A date like `2026-11-09` is not a load number. If that number is not on an order, sales orders in the PDF are tried, including `SO-2582, S0-2583` (the letter O and the digit 0, any case, more than one SO). Several matching orders is not a guess: the mail stays on the Select review queue. A recognizable bill of lading that passes the same page screening as a portal upload is stored as a BOL. A rate confirmation, carrier-pay language, a dollar amount tied to carrier language, or a page that is not a clear BOL is held. EMIT does not see held files. Receiver links do not show documents. The same file bytes on the same order are stored once.

Select sees each message on Review, under Inbound mail: sender, subject, matched order, and outcome. The log does not include the message body or carrier pay. Mail from any other domain is logged as not allowed and its files are not stored.

### What Mike sets up

Use a subdomain so this does not take over mail for `emit-shipping.app` if that name ever has a mailbox. The website DNS (the Vercel A or CNAME record) stays as it is.

1. In Resend, open Domains and add `bol.emit-shipping.app`. Enable Receiving. Add every TXT record Resend shows for that domain so Resend can verify it. Those TXT records are not the website.
2. On the domain page, copy the receiving MX record. Resend does not use one fixed host. The screen may show `receive.forge.rmta.net`, a regional name such as `receive-euw1.forge.rmta.net`, or `inbound-smtp.<region>.amazonaws.com`. Use the value on the screen.
3. At the DNS host for `emit-shipping.app` (the registrar, or Vercel → Domains → the domain → DNS, if Vercel is the DNS host):
   - Type: `MX`
   - Name / host: `bol`
   - Value: the host Resend shows
   - Priority: `10`
   This must be the only MX on `bol.emit-shipping.app`, and it must be the lowest priority number on that name. Do not add this MX on `@`. An apex MX would take all mail for the website's domain.
4. In Resend, confirm the MX and wait until Receiving is verified.
5. Tell SAM, or whoever sends "Select Transport Bill of Lading" mail, to deliver it to `bol@bol.emit-shipping.app`. Resend accepts any local part on that domain. This is the address to use.
6. In Resend, open Webhooks → Add.
   - Endpoint: `https://emit-shipping.app/api/integrations/inbound-email` (the same host as `PORTAL_PUBLIC_URL`).
   - Event: `email.received` only.
   - Open the saved webhook and copy the signing secret. It starts with `whsec_`.
7. In the Vercel project, Settings → Environment Variables, for Production (and Preview if you want to try it there):

| Variable | Value |
| --- | --- |
| `INBOUND_EMAIL_WEBHOOK_SECRET` | The webhook signing secret from step 6. At least 16 characters. |
| `RESEND_API_KEY` | A Resend API key that can read received mail. The BOL path uses it to download attachments after the signature checks out. The same key sends Messages email when that feature is turned on. |
| `INBOUND_EMAIL_ALLOWED_SENDERS` | `goselect.com`. If SAM's From address is not on `goselect.com`, add it, comma-separated: `goselect.com,notifications@sam.example`. A domain allows that domain and its subdomains. A full address allows only that mailbox. Unset means `goselect.com` only. |

Do not commit the secret or the API key. Do not put them in the webhook URL.

8. Redeploy Production. A deployment that is already built does not see new variables.
9. Send one bill of lading from an allowed address to `bol@bol.emit-shipping.app`. Sign in as Select, open Review, and confirm the inbound mail line. A clear BOL is on the order. Anything that is not a clear BOL, or that does not match one order, is in the queue and is not on a receiver link.

## Message email

When someone posts in Messages, each other person who can open that thread gets one email. The email has the full note, the sender's name, the load when one is attached, and a link back to Messages. Reply to the email and the reply is posted in that same thread as you. Quoted history and a phone signature are left off. Out-of-office and other automatic replies are ignored. The person who wrote the note does not get a copy of their own note.

Each person can turn this off on Account. It is on until they turn it off. An EMIT user whose chat is off does not get the email, because they cannot open Messages. Select staff do. Submitting an order still does not send email. A carrier assignment still does not send email.

Use a new subdomain, `reply.emit-shipping.app`. Do not put this mail on `emit-shipping.app` (that would take over the website's mail if that name ever has a mailbox) and do not put it on `bol.emit-shipping.app` (that mailbox is only for bills of lading). One Resend domain both sends the note and receives the reply. The portal puts a private address on each email, so a reply comes back to the right person. You do not create a mailbox for each person.

Resend sends every received email to every `email.received` webhook on the account. Leave the BOL webhook as it is. Add a second webhook for replies. If a reply also hits the BOL webhook, the portal posts it to Messages and does not file it as a bill of lading.

### What Mike sets up

1. In Resend, open Domains and add `reply.emit-shipping.app`. Turn Sending on and Receiving on. Leave open tracking and click tracking off, so the link in the email is not rewritten.
2. Resend shows DNS records for that domain. At the DNS host for `emit-shipping.app` (the registrar, or Vercel → Domains → the domain → DNS, if Vercel is the DNS host), add every record on that screen. Copy the type, the name, and the value. Do not change the website A or CNAME record. Do not change the `bol` MX record.
3. The receiving record is an MX, and Resend does not use one fixed host. The screen may show `receive.forge.rmta.net`, a regional name such as `receive-euw1.forge.rmta.net`, or `inbound-smtp.<region>.amazonaws.com`. Use the value on the screen.
   - Type: `MX`
   - Name / host: `reply`
   - Value: the host Resend shows
   - Priority: `10`
   This must be the only MX on `reply.emit-shipping.app`. Do not add this MX on `@`.
4. Add the sending records Resend shows on the same page. Those are TXT records (DKIM, and SPF when Resend shows one). The name and the value are on the screen. They are not the website.
5. In Resend, confirm the records and wait until the domain is verified for sending and for receiving.
6. In Resend, open Webhooks → Add. Do not edit the BOL webhook.
   - Endpoint: `https://emit-shipping.app/api/integrations/message-reply`
   - Event: `email.received` only.
   - Open the saved webhook and copy the signing secret. It starts with `whsec_`. This is a different secret from the BOL webhook.
7. In the Vercel project [new-emit](https://vercel.com/mgray-arch/new-emit) → Settings → Environment Variables, for Production (and Preview if you want to try it there):

| Variable | Value |
| --- | --- |
| `RESEND_API_KEY` | A Resend API key that can send mail and read received mail. If this is already set for BOL downloads, leave it when that key is a full-access key. |
| `RESEND_WEBHOOK_SECRET` | The signing secret from step 6. Not `INBOUND_EMAIL_WEBHOOK_SECRET`. |
| `MESSAGE_EMAIL_FROM` | `EMIT Portal <messages@reply.emit-shipping.app>` |

Do not commit the secret or the API key. Do not put them in the webhook URL. Leave `MESSAGE_REPLY_DOMAIN` unset. The portal uses the domain in `MESSAGE_EMAIL_FROM`.

8. Redeploy Production. A deployment that is already built does not see new variables. Until these are set, Messages still works and no email is sent.
9. Sign in, open Account, and confirm **Email me when someone posts in Messages** is checked. Have someone else post in Messages. The email should arrive with the full note. Reply to it. The reply should show in Messages under your name. Turn the Account checkbox off and the next note should not email you.

## Load status

The list and the load page show a read-only build status. **Sent to Slack** appears after Slack accepts a note. **Built in SAM: 458934-1** appears when a SAM load number is stored, including when Select types it. A load that has neither stays blank. View only, add loads, see pricing, full access, Select, and view-as all see the same words. None of them can start a SAM build from the portal.

Creating a load posts an **Order received - Being Prepared** note. That note does not say New load request. Moving it to **Ready to Ship** posts a second note whose first line is `Ready to Ship`. Load Builder should build from that second note only. Both notes name the SO in capitals, then the origin and destination as the company, street, and zip (`EMIT TECHNOLOGIES — 2437 Allen Avenue, Sheridan, WY 82801, USA`). Origin is still the first pickup. Destination is still the last drop, so a parser that reads `SO:`, `Origin:`, and `Destination:` keeps working. After those lines every stop is listed: `Stops: 5 (1 pickup, 4 drops)`, then one numbered line per stop in order, such as `Drop 2 of 4: KODIAK GAS SERVICES — 827 Allison Crane Drive, Pecos, TX 79772, USA | SO: SO-3402, SO-3561`. A drop names the sales orders that deliver there. A pickup has no SO suffix. Extra pickups are listed the same way (`Pickup 2 of 2`). A stop with an appointment adds `Schedule:` on that line. The zip is the value stored on the stop, including a short zip such as `8133`. Order comments are a `Notes:` line when any remain after a price, EMIT's cost, carrier pay, and SAM are removed. The equipment, the ship date, and the owner follow. A ship time is added to the ship date when the form has one (`2026-11-05 at 14:00`). A must-deliver date is a `Delivery date` line when the form has one. They have no price and no carrier pay. The Ready to Ship note is sent once per order. People who can add loads can change the stage. View only and see pricing cannot. Each change is on History.

The Load Builder bot, or any bot with the secret, records the SAM number and the carrier on `POST /api/integrations/sam-load`. The same secret reads the load on `GET /api/integrations/sam-load?salesOrderNumber=SO-3402` (`sales_order_number` and `orderId` work too). The GET response is the load-builder payload: every stop in order, with the sales orders on each drop, the address, and the zip. Send `Authorization: Bearer` with `LOAD_BUILDER_SECRET` or `LOAD_STATUS_WEBHOOK_SECRET`. The secret is at least 16 characters and compared in constant time. A missing, short, or wrong secret is 401. A session cookie is not accepted. A missing match is 404. More than one sales order match is 409. POST and GET share a limit of 60 requests a minute per IP.

Name the load with `orderId` (the portal id) or `salesOrderNumber` (`sales_order_number` too). The sales order match ignores capital letters and surrounding spaces, so SAM can send the SO in all capitals. `loadNumber` (`load_number` too) is the SAM number, such as `458934-1`. The same number again is a no-op. A different number on a load that already has one is 409. A missing match is 404. More than one sales order match is 409. The same call can be load number only, then a later call can add the carrier, the tracking link, or both.

`tracking_url` (`trackingUrl` too) is optional. It must be `https` and the host and path must be `customer.goselect.com/tracking/` (for example `https://customer.goselect.com/tracking/abc`). Anything else is 400 and nothing from that request is written. The same URL again does not add another History line. A new URL is stored on the order, History says Tracking started (or Tracking link updated), and the load shows Track shipment.

`carrierName` (`carrier_name` too) and `mcNumber` (`mc_number` or `mc` too) are the assigned carrier. The portal stores that name and MC so it can tell a first assignment from a change. It does not store carrier pay. A blank name or MC leaves the stored value as it is. `MC 445566` and `445566` are the same MC.

The first time a carrier is stored, and again when the name or MC changes, the portal writes a **History** line and marks the order updated. It does not send email and it does not send a push notification. No mail environment variables are required. Sending the same carrier again does not add another History line. The line names the company and MC, and on a change it names the previous company. It has no price, no carrier pay, and no rate confirmation.

Each person sees a **Carrier assigned** or **Carrier changed** badge on that order until they open it. Opening it clears the badge for that person only. After sign-in, a banner says how many orders were updated since their last visit. Tapping it filters the list to those orders. The load page highlights the company and MC.

A rate, pay, cost, price, or rate-confirmation field anywhere in the JSON, including inside a stop, is 400. Nothing is written. The response without a carrier change is `{ orderId, salesOrderNumber, loadNumber }`. A carrier call also includes `notice`: `assigned`, `changed`, or `unchanged`.

```json
{ "salesOrderNumber": "SO4429", "loadNumber": "458934-1", "carrierName": "Northline Freight", "mcNumber": "445566", "tracking_url": "https://customer.goselect.com/tracking/abc" }
```

Select still sees a SAM link on the load when `SAM_LOAD_URL_TEMPLATE` is set. EMIT does not see that link. EMIT does see the load number and the read-only build status.

## Carrier pay

Carrier pay is not a column, not a form field, and not in the assistant's context. Held rate confirmations stay on the admin review queue. That rule applies to full access and see pricing as well as view only and add loads, to EMIT admins and regular users, and to Select while viewing as any of those.

See [docs/REPORT.md](docs/REPORT.md) for the screening rules, receiver links, and the SAM client that is still not wired up.
