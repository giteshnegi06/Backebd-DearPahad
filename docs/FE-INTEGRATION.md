# How the website uses the API

All requests and answers: http://localhost:4000/api/docs

The website (`test_dearpahad`) is connected. This page says where to find what.

## 1. Settings

| Variable of the website | Meaning |
|---|---|
| `NEXT_PUBLIC_API_URL` | Address of this API |
| `NEXT_PUBLIC_SITE_URL` | Public address of the website |

The API must run while the website is built, because the build reads the products from it.

## 2. Login

One step for login and sign-up, without a password.

| Step | Request |
|---|---|
| Send a code to a mobile number or email | `POST /auth/code` |
| Check the code | `POST /auth/code/verify` → `accessToken` |
| New code | `POST /auth/resend-otp` |
| New access token | `POST /auth/refresh` |
| Logout | `POST /auth/logout` |
| Change mobile number or email | `POST /account/contact`, then `POST /account/contact/verify` |

- Access token: 1 day, kept in memory only.
- Refresh token: 7 days, in an httpOnly cookie, replaced on every use.
- After a 401 the website renews the token once and repeats the request.

## 3. Codes

The code is 1234 for now, and the login window says so.

| Later | What to set in `.env` |
|---|---|
| Email with Brevo | `OTP_MODE=brevo`, `BREVO_API_KEY`, `EMAIL_FROM` |
| SMS | Write the provider's request in `src/lib/sms.ts`, then change `SMS_MODE` |

## 4. Cart and checkout

- **Not logged in:** the cart is in the browser. After login it moves into the account.
- **Logged in:** the cart is in the account.
- `POST /cart/quote` gives the prices that count.
- `POST /orders` gets `expectedTotal` and an `Idempotency-Key`, so nobody pays an unexpected price or orders twice.

## 5. Live updates

A visible page asks every few seconds. After a change of the shop the API also calls `POST /api/refresh` of the website, which then builds its pages again.

| Asked | Changed | What the website does |
|---|---|---|
| `/shop-version` | `version` | Loads products, prices, stock and settings again |
| `/updates` (signed in) | `orders` | Loads the orders again |
| `/updates` (signed in) | `newest` | Shows a message |
| `/updates` (signed in) | `unread` | Changes the number on the bell |
