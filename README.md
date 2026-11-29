# Faux Pilot

Personal money app (Copilot-style, hence the name) for one household.

- `index.html` – the whole app (hosted on GitHub Pages). Sign in with your Supabase login.
- `supabase/functions/plaid` – connect banks, sync, remove (needs a signed-in user).
- `supabase/functions/plaid-webhook` – Plaid notifications + the daily backup sync.
- `supabase/functions/_shared/money.ts` – shared sync code: matches bank transactions to imported Copilot history, then sorts new ones with your rules, your merchant habits, then Plaid's category.

Data lives in the Supabase project "Race Inventory" in tables starting with `money_`, each locked to its owner with row level security. Bank access tokens are in `money_plaid_items`, which the browser can't read.

Secrets (Supabase → Edge Functions → Secrets): `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` (`sandbox` or `production`).

The Supabase key in `index.html` is the public anon key; it can only reach data your login allows.
