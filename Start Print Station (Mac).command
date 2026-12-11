#!/bin/bash
# Opens the SundayTag print station in its own Chrome (or Edge) window that prints name tags
# straight to this Mac's DEFAULT printer, without showing the print window each time.
# Start SundayTag first (Start SundayTag (Mac).command), then double-click this file.
URL="http://localhost:3000/#/print-station"
PROFILE="$HOME/Library/Application Support/SundayTag/PrintStation"

if ! curl -s -o /dev/null http://localhost:3000/api/me; then
  echo
  echo "  SundayTag isn't running yet. Double-click \"Start SundayTag (Mac).command\" first,"
  echo "  wait for it to say it is running, then double-click this file again."
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi

if [ -d "/Applications/Google Chrome.app" ]; then APP="Google Chrome"
elif [ -d "/Applications/Microsoft Edge.app" ]; then APP="Microsoft Edge"
else
  echo
  echo "  The print station needs Google Chrome (or Microsoft Edge), and neither was found."
  echo "  Install Chrome from the page that opens, then double-click this file again."
  open "https://www.google.com/chrome/"
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi

# A separate browser profile, so the silent-printing setting applies even if Chrome is already open.
open -na "$APP" --args --user-data-dir="$PROFILE" --kiosk-printing --no-first-run --no-default-browser-check \
  --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
  --app="$URL"
