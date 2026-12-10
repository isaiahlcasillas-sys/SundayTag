#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  SundayTag needs Node.js, which isn't installed on this Mac yet."
  echo "  Your browser will open the download page: choose the \"LTS\" version,"
  echo "  run the installer, then double-click this file again."
  open "https://nodejs.org/en/download"
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi
if ! node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"; then
  echo
  echo "  This Mac's Node.js is too old for SundayTag (22.13 or newer is needed)."
  echo "  Install the current \"LTS\" version from the page that opens, then try again."
  open "https://nodejs.org/en/download"
  read -n 1 -s -r -p "Press any key to close."
  exit 1
fi
(sleep 3; open "http://localhost:3000") &
node --disable-warning=ExperimentalWarning server/index.js
