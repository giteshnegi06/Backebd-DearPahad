# Dear Pahad backend

Node, Express 5, TypeScript, PostgreSQL (Neon) and Socket.IO.

## Start

Needs Node 22 or newer.

```bash
npm install
npm run dev
```

| Address | What |
|---|---|
| http://localhost:4000/api/v1 | The API |
| http://localhost:4000/api/docs | Documentation for the website |
| http://localhost:4000/api/docs/admin | Documentation for the admin panel |
| http://localhost:4000/health | Is the API up |

On a new database, copy `.env.example` to `.env`, fill it in, then run `npm run seed`. It creates the tables, the products and the first admin.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Start, and restart on every change |
| `npm run build`, then `npm start` | Start for production |
| `npm run migrate` | Apply new files from `migrations/` |
| `npm run seed` | Tables, products and first admin |
| `npm test` | All tests, on a temporary local database |

## Folders

| Folder | Content |
|---|---|
| `migrations` | Database tables |
| `seed` | Products taken from the website |
| `src/modules` | One folder per topic: auth, catalog, inventory, orders, returns, notifications, admin … |
| `src/lib`, `src/middleware` | Shared parts: tokens, email, errors, rate limits |
| `src/realtime` | Socket.IO |
| `src/jobs` | Repeating work, such as cancelling unpaid orders |
| `index.ts`, `src/vercel.ts` | Start on Vercel. Without Socket.IO; repeating work is done after requests |
| `tests` | Tests |

## Stock

| Number | Meaning |
|---|---|
| On hand | Packs in the store room |
| Reserved | Packs that belong to open orders |
| Available | On hand minus reserved; what the shop can sell now |
| Waiting | Packs that are ordered but not here yet |

Each size has one rule for when nothing is left: **stop selling**, **backorder** or **pre-order**. New stock goes to waiting orders first, the oldest first.

## Order steps

`pending_payment` → `confirmed` → `packed` → `on_the_way` → `out_for_delivery` → `delivered`

An order can be cancelled until it leaves. Problems can be reported for 48 hours after delivery.

## Security

- Passwords are stored as Argon2id hashes, codes and refresh tokens as hashes.
- Access token: 1 day. Refresh token: 7 days, in an httpOnly cookie, replaced on every use. Using an old one ends the session.
- Customer and admin sign-ins are separate.
- Sign-in, codes and orders have rate limits. Prices and stock are always taken from the database.
- Every change made by staff is in the activity log.

## Before going live

1. Change the database password in Neon and put the new one into `.env`.
2. Set `NODE_ENV=production` and a new `JWT_SECRET`.
3. Set `OTP_MODE=brevo`, `BREVO_API_KEY` and `EMAIL_FROM`, and connect an SMS service in `src/lib/sms.ts` (`SMS_MODE`). Production does not start with the default code 1234.
4. Set the public addresses: `API_URL`, `STORE_URL`, `STORE_ORIGINS`, `ADMIN_ORIGINS`, and `TRUST_PROXY=1` behind a proxy.
5. Keep shop and API on one domain, such as `dearpahad.com` and `api.dearpahad.com`, so the sign-in cookie works in every browser.
6. Host the API in the same region as the database (us-east-2), or move the database next to the API.
7. Uploaded pictures are in the database (`uploads` table), so its backup covers them.
8. Run one API process. More than one needs a shared store for Socket.IO, the cache and the rate limits.
