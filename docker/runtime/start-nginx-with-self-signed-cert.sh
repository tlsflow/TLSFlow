#!/bin/sh
set -eu

# Web 容器首次启动时生成自签名证书；证书目录通过 Compose 挂载到宿主机 data 目录。
CERT_DIR=${GCAC_TLS_CERT_DIR:-/etc/nginx/certs}
CERT_FILE="$CERT_DIR/tlsflow.crt"
KEY_FILE="$CERT_DIR/tlsflow.key"

extract_public_host() {
  raw_url=${1:-}
  [ -n "$raw_url" ] || return 0
  stripped=${raw_url#*://}
  authority=${stripped%%[/?#]*}
  authority=${authority##*@}
  case "$authority" in
    \[*\]*)
      host=${authority#\[}
      host=${host%%\]*}
      ;;
    *)
      host=${authority%%:*}
      ;;
  esac
  printf '%s' "$host"
}

build_san_and_cn() {
  public_host=$(extract_public_host "${GCAC_PUBLIC_BASE_URL:-}")
  san='DNS:localhost,DNS:tlsflow.local,IP:127.0.0.1'
  cn='tlsflow.local'

  if [ -n "$public_host" ] \
    && [ "$public_host" != localhost ] \
    && [ "$public_host" != tlsflow.local ] \
    && [ "$public_host" != 127.0.0.1 ]; then
    if printf '%s\n' "$public_host" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then
      san="$san,IP:$public_host"
      cn="$public_host"
    elif printf '%s\n' "$public_host" | grep -Eq '^[0-9A-Fa-f:]+$' && printf '%s\n' "$public_host" | grep -q ':'; then
      san="$san,IP:$public_host"
      cn="$public_host"
    elif printf '%s\n' "$public_host" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'; then
      san="$san,DNS:$public_host"
      cn="$public_host"
    fi
  fi

  CERT_CN="$cn"
  CERT_SAN="$san"
}

mkdir -p "$CERT_DIR"

if [ ! -s "$CERT_FILE" ] || [ ! -s "$KEY_FILE" ]; then
  build_san_and_cn
  # 在子 shell 中完成密钥生成与清理，避免 umask 077 泄漏到 nginx 进程且确保 EXIT 钩子在 exec 前执行。
  (
    umask 077
    temporary_dir=$(mktemp -d "$CERT_DIR/.tlsflow-cert.XXXXXX")
    cleanup() {
      rm -rf "$temporary_dir"
    }
    trap cleanup EXIT

    openssl req -x509 -nodes -newkey rsa:2048 -days 825 \
      -keyout "$temporary_dir/tlsflow.key" \
      -out "$temporary_dir/tlsflow.crt" \
      -subj "/CN=$CERT_CN" \
      -addext "subjectAltName=$CERT_SAN"

    chmod 600 "$temporary_dir/tlsflow.key"
    chmod 644 "$temporary_dir/tlsflow.crt"
    mv -f "$temporary_dir/tlsflow.key" "$KEY_FILE"
    mv -f "$temporary_dir/tlsflow.crt" "$CERT_FILE"
  )
fi

exec nginx -g 'daemon off;'
