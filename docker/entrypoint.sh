#!/bin/sh
# Start the XBTC (Bitcoin Knots Cash) daemon. P2P 8555, JSON-RPC 8556.
# RPC binds on the app's private Docker network only (never published to the host).
set -e
exec xbtcd \
  -datadir=/data \
  -printtoconsole \
  -server=1 \
  -listen=1 \
  -listenonion=0 \
  -port=8555 \
  -rpcport=8556 \
  -rpcbind=0.0.0.0 \
  -rpcallowip=0.0.0.0/0 \
  -rpcuser="${RPC_USER:-xbtc}" \
  -rpcpassword="${RPC_PASS:-xbtc_internal_rpc}" \
  -dbcache=300 \
  -maxconnections=40 \
  "$@"
