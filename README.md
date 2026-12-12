# ClassClaim

Auto-book group fitness classes on a [SuperSaaS](https://www.supersaas.com) schedule the moment booking opens,
with a clean web app to pick your classes, see schedule changes, and invite friends.

Built for the Monon Community Center Group Fitness schedule, but works with any SuperSaaS
*capacity* schedule (change `SCHEDULE_URL` and `web/config.js`).

- **Schedule**: week view of every class, color-coded, with spots left and waitlists.
- **Book now / auto-book**: book an open class instantly, or have it grabbed the second its window opens.
- **Every week**: pick a class once ("Monday 6:30 AM UpBeat Pilates") and it is booked every week.
- **Changes**: the schedule is re-checked hourly; removed classes, time, instructor and room changes are listed and flagged if they affect you.
- **Invite-only**: you hand out invite links; each person signs in with a one-time email link and can only book for their own email.
- **Runs in the cloud**: nothing has to run on your computer.

Try it without any setup: serve the `web` folder (e.g. `py -m http.server --directory web`) and it opens in
**demo mode** with a real snapshot of the schedule and pretend bookings.

## How it works

```
GitHub Pages (web/)  ──►  Supabase
                           ├─ Postgres: classes, rules, requests, invites (row-level security)
                           ├─ Auth: email sign-in links, invite-only
                           ├─ Edge Function "api": talks to SuperSaaS
                           └─ pg_cron: hourly "sync", every-minute "run"
```

- **sync** (hourly) reads the public schedule page, which contains every class for the next ~5 weeks,
  updates the `classes` table, records changes, and turns weekly rules into individual booking requests.
- **run** (every minute) picks up requests whose booking window opens within the next ~75 seconds,
  signs in to SuperSaaS as that person ahead of time, waits for the exact second, books, then confirms
  the class shows up in their registrations. It retries for 40 seconds if the site isn't open yet.
- Booking windows come from the schedule page itself: 48 hours before the center opens on the class day
  (Mon–Fri classes open at 5:00 AM two days earlier, Sat/Sun classes at 7:00 AM).

SuperSaaS signs people in with just an email, so ClassClaim makes each member prove they own their email
(Supabase sign-in link) before it will book anything for them.

## Setup (about 20 minutes)

### 1. Supabase project
1. Create a free project at [supabase.com](https://supabase.com).
2. **SQL Editor** → paste and run [`supabase/migrations/0001_init.sql`](supabase/migrations/0001_init.sql).
3. **Authentication → Sign In / Providers**: turn **off** "Allow new users to sign up" (invites still work).
4. **Authentication → URL Configuration**: set *Site URL* to where the web app will live,
   e.g. `https://YOUR-GITHUB-NAME.github.io/classclaim/`, and add the same URL under *Redirect URLs*.
5. Optional but recommended: **Authentication → Emails → SMTP** with a provider like Resend.
   Supabase's built-in email sender is limited to a few emails per hour.

### 2. The `api` Edge Function
With the [Supabase CLI](https://supabase.com/docs/guides/cli):
```sh
supabase link --project-ref YOUR-PROJECT-REF
supabase functions deploy api --no-verify-jwt
supabase secrets set APP_URL=https://YOUR-GITHUB-NAME.github.io/classclaim/
```
Or in the dashboard: **Edge Functions → Deploy a new function → Via editor**, name it `api`, paste
[`supabase/functions/api/index.ts`](supabase/functions/api/index.ts), deploy, then turn **off**
"Enforce JWT verification" in its settings, and add the secrets under **Edge Functions → Secrets**.

| Secret | Required | What it is |
|---|---|---|
| `APP_URL` | recommended | The web app's address (used in invite emails). |
| `SCHEDULE_URL` | no | A different SuperSaaS schedule. Defaults to the Monon Group Fitness schedule. |
| `SCHEDULE_TZ` | no | Time zone for email text. Defaults to `America/Indiana/Indianapolis`. |
| `RESEND_API_KEY`, `EMAIL_FROM` | no | Send "you're booked / waitlisted / class removed" emails through [Resend](https://resend.com). |

### 3. Scheduled jobs
Open [`supabase/schedule_jobs.sql`](supabase/schedule_jobs.sql), replace `YOUR-PROJECT-REF`, and run it
in the SQL Editor. It schedules the two jobs and runs a first sync. Check **Table Editor → classes**: it should fill with ~700 rows.

### 4. Make yourself the admin
1. **Authentication → Users → Invite user** → your email (the one you use on SuperSaaS).
2. SQL Editor: `update public.profiles set is_admin = true where email = 'you@example.com';`

### 5. Web app
1. Edit [`web/config.js`](web/config.js): set `supabaseUrl` and `supabaseAnonKey`
   (Project Settings → API; the anon/publishable key is safe to publish).
2. Push this repo to GitHub, then **Settings → Pages → Source: GitHub Actions**. The included
   workflow publishes the `web` folder on every push.
3. Open the site, sign in, and the app connects to your SuperSaaS account automatically.

Invite people from the **Invite** tab. Each link can be limited to a number of uses and an expiry date.

## Notes
- Free Supabase projects pause after a week with no activity; the every-minute job normally keeps it awake.
  If it ever pauses, restore it from the dashboard.
- The SuperSaaS page format isn't an official API and could change. If a sync fails, the app shows
  "Sync problem" in the top bar, and the error is in `site_status.last_sync_error`.
- `tools/make_demo_data.py` refreshes the demo snapshot from the public schedule page.
- Be a good neighbor: only book classes you'll attend, and cancel when you can't make it so the spot goes
  to someone on the waitlist.
