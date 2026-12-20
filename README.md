# NURS SHOP API

Node.js/Express backend for the NURS SHOP GitHub Pages frontend.

## Deploy to Render

1. Upload these files to a new or existing backend repository.
2. Create a Render Web Service from that repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Health check path: `/health`
6. Add the environment variables listed in `.env.example` in Render.
7. Set `PUBLIC_SERVER_URL` to the actual Render service URL.
8. Keep API keys and private keys in Render Environment only. Never put them in frontend files.

## Important configuration

- `ALLOWED_ORIGINS` must be exactly `https://rozaisaeva17071994-collab.github.io` for this GitHub Pages site (no `/nurs-shop/` suffix).
- `PACKAGES_JSON` is a JSON object keyed by package ID. Set the real package IDs, labels and prices before enabling orders.
- `ADMIN_TOKEN` must be a long random secret. Use it as a Bearer token for admin API calls.
- `DATABASE_URL` should point to a persistent PostgreSQL database. Production order routes are disabled if it is missing.
- `GROQ_API_KEY` is server-side only. `/api/chat` is rate-limited.
- MVP player validation currently sends `{ "playerId": "..." }` to `MVP_API_URL`. Confirm the exact reseller API request/response format against the current MVP documentation before live use.
- Finik request and webhook signing follow the logic supplied in the original project code. Verify request fields, signature canonicalization and webhook payload against Finik's current merchant documentation before accepting real payments.

## API routes

- `GET /health`
- `GET /api/config`
- `POST /api/chat`
- `POST /api/player/validate`
- `POST /api/orders`
- `GET /api/orders/:id`
- `POST /api/payments/finik/create`
- `POST /api/webhooks/finik`
- `GET /api/admin/orders`
- `POST /api/admin/orders/:id/review`

This package preserves the provided MVP/Finik order flow and adds a server-side Groq chat endpoint. It has not been connected to a live merchant account or tested against your live credentials.
