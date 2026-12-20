# NURS DANAT KG

Static GitHub Pages shop with an Express API deployed on Render. The Render blueprint names the service `nurs-danat-kg`, whose expected hostname is `https://nurs-danat-kg.onrender.com`; confirm the assigned URL in the Render dashboard because this repository cannot confirm whether that service is currently deployed.

## Render deployment

- Build: `npm install`
- Start: `npm start`
- Health check: `/health`
- Runtime: Node.js 20+
- PostgreSQL: create or select a persistent PostgreSQL instance and set its connection string as `DATABASE_URL`. Production order endpoints return `503` rather than silently using volatile memory when this variable is missing.

Set the environment variables listed in `.env.example` in Render. Never commit actual API keys, passwords, private keys, or the admin token. `PACKAGES_JSON` accepts either an object keyed by package ID or an array of package objects with `id`, `label`, and `amount`. Use the real package IDs, labels, and prices:

```json
{"diamonds_100":{"label":"100 diamonds","amount":100}}
```

Array format:

```json
[{"id":"diamonds_100","label":"100 diamonds","amount":100}]
```

The package IDs and prices are supplied by the deployment through `PACKAGES_JSON`; this repository does not contain the authoritative 15-package price list. The API rejects missing, empty, or malformed package configuration instead of reporting a successful empty catalog.

Set `MVP_API_URL` to the complete MVP validation endpoint ending in `/players/validate` and `MVP_API_KEY` in Render. Requests use `Authorization: Bearer ...` and send `{"product_id":"ff.cis.dia.110","fields":{"player_id":"1234567890"}}`; the server revalidates the player ID when creating an order and uses the returned MVP nickname instead of trusting browser input.

Use the matching Finik credentials and public key for `FINIK_ENV` (`beta` for testing, `production` only after Finik enables live credentials). The webhook accepts only a valid Finik signature, a fresh timestamp, a matching payment ID, a successful status, and an exact amount match. Redirects and admin actions cannot mark an order paid.

`ALLOWED_ORIGINS` must include the exact GitHub Pages origin `https://nursulton2012nurs-png.github.io`. It is prefilled in `render.yaml`; comma-separated additional origins may be used if required.

## API routes

- `GET /` and `GET /health`
- `GET /api/config` returns a `packages` array
- `POST /api/player/validate` with `{ "playerId": "1234567890" }`
- `POST /api/orders` with `{ "playerId": "...", "packageId": "..." }`
- `GET /api/orders/:id`
- `POST /api/payments/finik/create` with `{ "orderId": "..." }`
- `POST /api/webhooks/finik` (signed Finik callback)
- `GET /api/admin/orders` with `Authorization: Bearer <ADMIN_TOKEN>`
- `POST /api/admin/orders/:id/review` with `{ "decision": "approve" | "reject" }` and the admin bearer token

Only a verified paid order can be approved. The admin token is entered at runtime and is not embedded in `index.html`.

## Existing data and verification boundaries

The previous server kept orders only in process memory, so those records cannot be transferred after that process restarts. Configure PostgreSQL before deploying this version; if the old Render instance still holds active orders, export and reconcile them before its next restart. The app creates its own `shop_orders` table without dropping existing tables or rows.

Automated tests use a local MVP stub and a locally generated signing key. They verify the app's signature-validation flow but do not replace a real signed Finik callback test with the credentials and payload format from the live Finik account.
