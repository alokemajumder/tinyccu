#!/bin/sh
# Make a new relay token, give it to the Worker as the secret RELAY_TOKEN, and copy it to the
# clipboard so you can paste it as RELAY_TOKEN in the relay's host (Vercel, Netlify or Railway).
# The token is never printed. Needs `npx wrangler login`.
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
(umask 077 && openssl rand -hex 32 | tr -d '\n' > "$TMP")
(cd "$REPO" && npx wrangler secret put RELAY_TOKEN < "$TMP" >/dev/null)
pbcopy < "$TMP"
echo "Done: the Worker has the new RELAY_TOKEN, and the same value is on your clipboard."
echo "Paste it as RELAY_TOKEN in your host's environment variables (Vercel, Netlify or Railway), then redeploy there."
