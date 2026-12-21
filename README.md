# MoodieFoodie USER app

The app people use. It owns ALL the data (accounts, devices, payments, Premium). The separate **ADMIN app** reads and controls that data through a private API protected by a shared secret (`ADMIN_API_KEY`).

Deploy this folder as its own GitHub repo and its own Vercel project. Deploy the admin app as a second repo / second Vercel project.

## Deploy on Vercel (GitHub + Vercel + free MongoDB Atlas)

**1. MongoDB Atlas (free)**
- Create a free cluster and a database user (username + password).
- Network Access -> Add IP Address -> **Allow access from anywhere (0.0.0.0/0)**. Vercel has no fixed IP, so without this the app cannot connect.
- Connect -> Drivers -> copy the connection string and put your database user's password in it. It starts with `mongodb+srv://`.

**2. Make a secret.** 16+ random characters. This is your `ADMIN_API_KEY`. The admin app needs the exact same value.

**3. GitHub.** Create a PRIVATE repo and upload the contents of this folder so that `package.json`, `backend.js`, `index.html` and the `api` folder are at the TOP of the repo (not inside another folder). `settings.env` and `data.json` are ignored on purpose.

**4. Vercel.** Add New -> Project -> import the repo. Framework Preset: **Other**. Root Directory: the top of the repo. Before clicking Deploy, open Environment Variables and add:
- `MONGODB_URI` = your connection string
- `ADMIN_API_KEY` = your secret
- `WEBHOOK_SECRET` = only if you use a payment gateway

**5.** Deploy, then open the address Vercel gives you. That is the app. Give this address to the admin app as `USER_API_URL`.

If something is wrong, the page itself says what is missing. After changing environment variables you must **Redeploy** (Deployments -> ... -> Redeploy).

## Run on your own computer
Run `start.bat` (Windows) or `./start.sh`, then open http://localhost:3000. No settings are needed locally (data is kept in `data.json`). For the admin app to connect locally, leave `ADMIN_API_KEY` empty in both apps.

If you already have a `data.json` and later set `MONGODB_URI`, it is imported into MongoDB automatically the first time (only when the database is empty).

## Good to know
- Every account, device, payment and login session is stored as its own record in MongoDB, and saved before the app replies. Several Vercel servers can run at once without overwriting each other.
- Good for a few thousand users. For much larger numbers, move to a normal always-on host and a proper per-collection database design.
- The sign-up / login rate limits are kept per server instance (best effort on Vercel).
- Free-plan limits and Premium unlocks are checked inside the app (recipes are generated in the browser).


## Recipes and logo update

This build includes the updated MoodieFoodie logo and Premium cook profiles. The backend defines the authenticated `POST /recipes` route and the Premium-only `GET /people/:id/recipes` route. Deploy the entire project folder (not only `index.html`) to Vercel so `api/index.js`, `backend.js`, and `vercel.json` are deployed together. The Vercel rewrite sends app/API requests to the backend function. Configure the same required environment variables as the existing deployment, then redeploy.


## If the admin app says it is not connected
Open the admin page: its banner names the cause. Most often `ADMIN_API_KEY` in this project is missing or different from the admin project's value, or one of the projects was not redeployed after the variable was changed. The key must be set in BOTH projects. Test: opening `https://YOUR-USER-APP/internal/health` in a browser should answer `{"error": "Admin key mismatch..."}` (that is the correct, protected answer). An HTML page or a 404 instead means this address is not the user app.

## How recipes are stored
Every recipe a user generates (free or Premium) is saved in their account on the device and sent to the server; if the network is down it is retried automatically at the next check-in, and the server ignores duplicates. Only Premium users can VIEW another cook's recipes (the server enforces this). Recipes generated before this feature existed were never stored and cannot be recovered. The admin app shows "Recipes stored" and a per-user "stored" count so you can see whether saving works.


## Cook profiles (replaces the old Recipes tab)
There is no separate Recipes tab any more. A Premium user opens **People**, taps a cook, and sees that cook's profile with every recipe they generated (newest first), each with its **date and time**, ingredients and a View method button. Free users can open a profile but see a Premium prompt instead of the recipes. The server keeps the latest 20 recipes per cook (`MAX_RECIPES_PER_USER`). A cook's email or phone number is never sent, only their name and @username. The old combined `GET /recipes` feed was removed.


## Email verification
Email accounts must confirm their address with a 6-digit code (valid 10 minutes, 5 tries, resend every 45 s).
- **New sign-up:** account is created, code is emailed, and the person is only logged in after entering it.
- **Existing accounts:** at their next login (after the right password) they are asked for a code once; after that they log in normally.
- Set `VERIFY_EVERY_LOGIN=1` to ask for a fresh code at every login.
- Phone-number accounts have no email, so they are not affected.
- An email sign-up that was never confirmed does not "own" the address: the real owner can sign up again.

**Required on Vercel:** add `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` (and optionally `MAIL_FROM`) in Environment Variables, then Redeploy. Without them, email accounts cannot sign up or log in online (the app says so instead of letting anyone in unverified). See `settings.env` for a Gmail example. Locally, with no SMTP settings, the code is printed in the server window.
