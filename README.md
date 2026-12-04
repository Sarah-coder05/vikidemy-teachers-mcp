# Vikidemy Teachers connector (MCP server)

Lets a tutor on **Vikidemy Teachers** use their account from Claude or ChatGPT:

> "What classes do I have this week?"
> "Which students are running low on credits?"
> "How much did I earn in November?"
> "Any new class requests? Accept Tolu's."
> "Summarise my recent reviews."
> "Give me my booking link and bundle prices to send a parent."

It's a small Next.js app that runs an MCP server at `/mcp`. Tutors sign in with
their existing Vikidemy Teachers account through **Supabase Auth acting as an
OAuth 2.1 server**. Every query runs as that tutor, so the database's existing
RLS policies decide what they can see. The connector never uses the service role key.

## Tools

| Tool | Reads / writes | Data |
|---|---|---|
| `get_my_schedule` | read | `bookings` (names from `payments.student_name`) |
| `list_my_students` | read | `credit_balances`, upcoming `bookings` |
| `get_earnings` | read | successful `payments`, sum of `teacher_share_kobo`, live and test shown separately |
| `list_class_requests` | read | `class_requests` |
| `respond_to_class_request` | **write** (status only) | `class_requests.status`: new → accepted/declined |
| `get_my_reviews` | read | `class_feedback` |
| `get_booking_link` | read | `teachers.public_slug`, `class_price_ngn`, `teacher_bundles` |

Deliberately left out of v1: cancelling or rescheduling classes and anything
that moves money. Those go through the main app's own rules (notice periods,
credit returns, Paystack). Add them later by calling the main app's API routes
rather than writing to the database directly.

Why student names come from `payments`: tutors can't read the `students` table
(RLS keeps it private to the parent), but each payment stores `student_name`
for the tutor.

## Project layout

```
app/mcp/route.ts                                   MCP endpoint (auth required)
app/.well-known/oauth-protected-resource/...       OAuth metadata (RFC 9728)
lib/tools.ts                                       the seven tools
lib/supabase.ts                                    token check + tutor-scoped client
lib/format.ts                                      naira, dates, timezones
for-main-app/app/oauth/consent/page.tsx            copy into the MAIN app
```

## Setup

### 1. Turn on Supabase's OAuth 2.1 server

In the Supabase dashboard for **vikidemy-teachers**:

1. **Authentication → OAuth Server**: enable it.
2. Set the **authorization path** to `/oauth/consent`. It is relative to your
   **Site URL** (Authentication → URL Configuration), which should be the main
   Vikidemy Teachers app.
3. Enable **dynamic client registration**, so Claude and ChatGPT can register themselves.
4. Recommended: switch the project to **asymmetric JWT signing keys**
   (Settings → JWT Keys). The connector can then verify tokens locally instead
   of calling Supabase on every request.

### 2. Add the consent page to the main app

Copy `for-main-app/app/oauth/consent/page.tsx` into the main Vikidemy Teachers
app at `app/oauth/consent/page.tsx`. Then:

- Set `LOGIN_PATH` to your sign-in route. Your sign-in page must send the user
  back to the `next` parameter after login.
- Replace its `createClient` with your app's existing server Supabase helper if you have one.
- Install `@supabase/ssr` if the app doesn't use it already.
- Deploy the main app.

### 3. Run the connector locally

```bash
cp .env.example .env.local   # fill in the publishable key
npm install
npm run dev                  # http://localhost:3000/mcp
```

`.env.example` documents the variables. `PROFILE_URL_TEMPLATE` must match the
public profile route in the main app, e.g. `https://teachers.vikidemyhub.com/t/{slug}`.

Test it with the MCP Inspector:

```bash
npm run inspect   # then connect to http://localhost:3000/mcp
```

### 4. Deploy to Vercel

Push this folder to its own GitHub repo, import it in Vercel and add the same
environment variables. The connector URL is `https://<your-deployment>/mcp`.

### 5. Connect it

- **Claude**: Settings → Connectors → Add custom connector → paste the `/mcp` URL → Connect.
- **ChatGPT**: turn on developer mode in Settings, then create a connector or app with the `/mcp` URL.

Both send you to the Vikidemy Teachers consent page. Sign in as a tutor,
click Allow, then try the prompts at the top of this file.

Menu names in Claude and ChatGPT change from time to time. If one is missing,
search their help pages for "custom connector" or "MCP".

## Before showing it to anyone

- Use a **test tutor account** and Paystack **test mode** data for demos. Real
  parents' names and emails appear in tool results.
- Record a 1–2 minute demo: connect, ask about the schedule, credits running low
  and earnings, then accept a test class request.
- Keep this repo private, or remove project-specific values before making it public.
