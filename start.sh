#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
echo "Starting the MoodieFoodie USER app on http://localhost:3000"
node backend.js
