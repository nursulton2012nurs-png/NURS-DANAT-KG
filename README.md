# NURS SHOP server (Finik Web SDK starter)

## Deploy
1. Upload this folder to a private GitHub repository.
2. In Render, create a Blueprint from the repository (it reads `render.yaml`).
3. In Render Environment, set the variables from `.env.example`.
4. Use `FINIK_ENV=beta` for testing first. Switch to `prod` only after Finik confirms production credentials and setup.
5. Keep `FINIK_PRIVATE_PEM`, `FINIK_API_KEY`, and `ADMIN_TOKEN` only in Render Environment. Never commit them to GitHub or put them in browser JavaScript.

## Finik details
- This uses the official Web SDK endpoint `POST /v1/payment`, not `/payment`.
- Each request is signed with RSA-SHA256 using the private PEM and `@mancho.devs/authorizer`.
- A successful request returns a 302 with the payment URL in the `Location` header.
- The API key alone is not enough: Finik's Web SDK also requires the private key, Finik account ID, QR display name, redirect URL, and webhook URL.

## Important before real payments
- The webhook route is intentionally a placeholder. It does NOT verify Finik webhook signatures and does NOT mark orders paid.
- Add the official webhook signature verification and payload handling before treating a payment as successful.
- Orders currently live in memory and disappear after restart. Add persistent database storage before production.
- The current admin review is manual and should only be used after checking the payment in the Finik merchant account.
- The browser-supplied amount is not yet validated against a server-side package catalogue. Add a trusted catalogue before production.
