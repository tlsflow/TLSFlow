#!/bin/sh
set -eu

# Web 容器首次启动时生成自签名证书；证书目录通过 Compose 挂载到宿主机 data 目录。
CERT_DIR=${GCAC_TLS_CERT_DIR:-/etc/nginx/certs}
CERT_FILE="$CERT_DIR/tlsflow.crt"
KEY_FILE="$CERT_DIR/tlsflow.key"

mkdir -p "$CERT_DIR"

if [ ! -s "$CERT_FILE" ] || [ ! -s "$KEY_FILE" ]; then
  umask 077
  temporary_dir=$(mktemp -d "$CERT_DIR/.tlsflow-cert.XXXXXX")
  cleanup() {
    rm -rf "$temporary_dir"
  }
  trap cleanup EXIT

  openssl req -x509 -nodes -newkey rsa:2048 -days 825 \
    -keyout "$temporary_dir/tlsflow.key" \
    -out "$temporary_dir/tlsflow.crt" \
    -subj "/CN=tlsflow.local" \
    -addext "subjectAltName=DNS:localhost,DNS:tlsflow.local,IP:127.0.0.1"

  chmod 600 "$temporary_dir/tlsflow.key"
  chmod 644 "$temporary_dir/tlsflow.crt"
  mv -f "$temporary_dir/tlsflow.key" "$KEY_FILE"
  mv -f "$temporary_dir/tlsflow.crt" "$CERT_FILE"
fi

exec nginx -g 'daemon off;'
