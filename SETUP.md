# Put the Heha website live on cPanel (Node.js)

This zip holds the finished website (in `site/`) and a small Node.js server (`app.js`) that
serves it with Heha's security headers. Nothing needs to be built on the server, and it
uses no npm packages.

The data, sign-in, chat, payments and uploads all run on Supabase. This zip is only the
website, so your Supabase project must already be set up (see the main `docs/SETUP.md`).

## What you need

- cPanel with **Setup Node.js App** (Node.js 18 or newer; pick the newest offered).
- Your Supabase **Project URL** and **anon** (or **publishable**) key, from
  Supabase > Project Settings > API. Never use the **service_role** or `sb_secret_` key:
  the server refuses to start with it, because that key would give anyone full control
  of your database.

## Steps

1. **Upload the zip.** In cPanel open **File Manager**, go to your home folder (not
   `public_html`), make a folder such as `heha`, upload `heha-cpanel.zip` into it and
   choose **Extract**. You should see `app.js`, `package.json`, `site/` and this file
   inside `heha`. Then delete the zip.
   Keep the app outside `public_html`, so Apache cannot serve the files directly and skip
   the security headers.

2. **Create the app.** Open **Setup Node.js App** and press **Create Application**:
   - Node.js version: the newest offered (18 or newer)
   - Application mode: **Production**
   - Application root: `heha` (the folder from step 1)
   - Application URL: your domain, with the path left empty. The site must sit at the
     root of a domain or subdomain (for example `heha.co.ke` or `app.heha.co.ke`), not in a
     sub-folder like `example.com/heha`.
   - Application startup file: `app.js`

3. **Add the settings.** In the same screen, under **Environment variables**, add:

   | Name | Value |
   | --- | --- |
   | `SUPABASE_URL` | `https://YOUR-PROJECT.supabase.co` |
   | `SUPABASE_ANON_KEY` | your anon or publishable key |
   | `HEHA_MEDIA_URL` | optional: a custom photo and video domain, for example `https://media.heha.co.ke` |

   Press **Create** (or **Save**).

4. **Install.** Press **Run NPM Install**. It finishes at once, because the site needs no
   packages.

5. **Start.** Press **Start App** (or **Restart** after any change). Open your domain.
   `https://your-domain/healthz` should show `ok`.

6. **Tell Supabase about the address.** In Supabase > Authentication > URL Configuration,
   set **Site URL** to `https://your-domain` and add `https://your-domain/auth/callback/`
   to **Redirect URLs**, so sign-in and Google sign-in come back to the right place. If
   your Edge Functions limit browser origins (`ALLOWED_ORIGINS`), add your domain there too.

7. **Turn on HTTPS.** In cPanel > **SSL/TLS Status**, run AutoSSL for the domain, and
   force HTTPS (cPanel > **Domains** > Force HTTPS Redirect). Sign-in, the camera and
   location only work over HTTPS.

## If something goes wrong

- **The app will not start.** Open the app's log (Setup Node.js App shows the log file
  path, usually `heha/stderr.log` or `~/logs`). Lines starting `[heha]` say exactly which
  setting is missing or wrong.
- **The domain shows a Passenger or "app failed to start" page.** Usually `SUPABASE_URL` or
  `SUPABASE_ANON_KEY` is missing, or the service_role key was used. The log says which. Fix
  it in step 3 and press Restart.
- **A changed setting does not show.** Press **Restart** in Setup Node.js App; settings are
  read when the app starts.
- **Sign-in comes back to the wrong page.** Check step 6.

## Updating the site later

Upload the new zip into the same folder, extract it over the old files (keep your
settings, which live in cPanel, not in the files), and press **Restart**.

## Security notes for the host

- Keep cPanel's Node.js and Apache up to date: that covers the HTTP/2 Rapid Reset and
  request-smuggling fixes, which live in the web server in front of this app.
- If you use Cloudflare in front of the site, turn on its rate limiting and WAF; the
  Node.js server already cuts off slow requests and refuses request bodies.
