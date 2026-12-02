#!/bin/bash
DIR=$(cd "$(dirname "$0")" && pwd)
cd /root/fanqiexiaoshuo_20260602233156/server || exit 1
URI=$(grep -oP '^MONGODB_URI=\K.*' .env | tr -d '\r' | tr -d '"' | tr -d ' ')
if [ -z "$URI" ]; then echo "URI-EMPTY"; exit 1; fi
mongosh "$URI" --quiet --file "$DIR/hookcheck5.js"
