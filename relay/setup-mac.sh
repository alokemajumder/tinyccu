#!/bin/sh
# Run the Tiny CCU relay on this Mac, now and at every login.
#
#   sh relay/setup-mac.sh            install (or update) and start
#   sh relay/setup-mac.sh uninstall  stop and remove
#
# What it does:
#   1. Creates a random shared token in ~/Library/Application Support/tinyccu-relay/token
#      (readable only by you), unless one is there already.
#   2. Gives the same token to the Worker as the secret RELAY_TOKEN (needs `npx wrangler login`).
#   3. Installs a LaunchAgent that runs relay/relay.mjs with Node and restarts it if it stops.
# Logs: ~/Library/Logs/tinyccu-relay.log
set -eu

LABEL=com.tinyccu.relay
DIR="$HOME/Library/Application Support/tinyccu-relay"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/tinyccu-relay.log"
REPO="$(cd "$(dirname "$0")/.." && pwd)"

if [ "${1:-}" = "uninstall" ]; then
	launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
	rm -f "$PLIST"
	echo "Relay stopped and removed. The token is still in $DIR (delete it if you like)."
	exit 0
fi

NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node is not on PATH. Install Node 18+ (e.g. with fnm) and run this again."; exit 1; }
# fnm and similar put a temporary link on PATH; record the real binary so it survives a restart.
NODE="$("$NODE" -e 'process.stdout.write(process.execPath)')"

mkdir -p "$DIR"
chmod 700 "$DIR"
if [ ! -s "$DIR/token" ]; then
	(umask 077 && openssl rand -hex 32 > "$DIR/token")
	echo "Created a new relay token."
fi

echo "Giving the token to the Worker (secret RELAY_TOKEN)..."
(cd "$REPO" && npx wrangler secret put RELAY_TOKEN < "$DIR/token" >/dev/null)

# A tiny launcher reads the token from the file, so it never sits in the plist.
cat > "$DIR/run.sh" <<EOF
#!/bin/sh
RELAY_TOKEN="\$(cat "$DIR/token")" exec "$NODE" "$REPO/relay/relay.mjs"
EOF
chmod 700 "$DIR/run.sh"

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key><array><string>/bin/sh</string><string>$DIR/run.sh</string></array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>30</integer>
	<key>StandardOutPath</key><string>$LOG</string>
	<key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Relay running. Watch it with: tail -f \"$LOG\""
