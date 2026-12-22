#!/usr/bin/env bash
# 让内置 TIDAL 入口解析到本机（可逆）
set -euo pipefail
MARK="# dj-music-bridge"
HOSTS=/etc/hosts
RECEIPT="$HOSTS.dj-music-bridge-session"
if [[ "${1:-}" != --locked ]]; then
  case "${1:-on}" in on|off) ;; *) echo "用法: $0 [on|off]" >&2; exit 1;; esac
  # Serialise starts and stops. The kernel releases the lock if a caller exits.
  exec sudo /usr/bin/lockf -k /var/run/dj-music-bridge-hosts.lock /bin/bash "$0" --locked "$(command -v node)" "${1:-on}" ${BRIDGE_HOSTS_DOMAINS+"$BRIDGE_HOSTS_DOMAINS"}
fi
shift
NODE="$1"
shift
DOMAINS=(api.tidal.com auth.tidal.com login.tidal.com resources.tidal.com listen.tidal.com offer.tidal.com cloud.kuvo.com api.soundcloud.com api-partners.soundcloud.com secure.soundcloud.com)
case "${1:-on}" in
  on)
    if [[ $# -gt 1 || -n "${BRIDGE_HOSTS_DOMAINS+x}" ]]; then
      requested="${2-${BRIDGE_HOSTS_DOMAINS-}}"
      requested="${requested//,/ }"
      read -r -a DOMAINS <<< "$requested"
      [[ -n "${DOMAINS[*]-}" ]] || exit 0
      for i in "${!DOMAINS[@]}"; do
        name="$(printf '%s' "${DOMAINS[$i]}" | tr '[:upper:]' '[:lower:]')"
        DOMAINS[$i]="$name"
        [[ ${#name} -le 253 && "$name" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || { echo "域名不合法：$name" >&2; exit 1; }
        [[ "$name" != "localhost" && "$name" != *.localhost && "$name" != *.local && "$name" != *.internal && "$name" != *.home.arpa ]] || { echo "禁止接管保留域名：$name" >&2; exit 1; }
      done
    fi
    if [[ ! -e "$RECEIPT" ]]; then
      cp -p "$HOSTS" "/etc/hosts.bak-dj-music-bridge"
      (umask 077; /usr/bin/uuidgen | tr '[:upper:]' '[:lower:]' > "$RECEIPT")
    fi
    IFS= read -r session < "$RECEIPT"
    [[ "$session" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || { echo "hosts 写入记录无效" >&2; exit 1; }
    MARK="$MARK $session"
    for d in "${DOMAINS[@]}"; do
      # A pre-existing name (including an alias or another address) belongs to its owner.
      if awk -v name="$d" -v mark="$MARK" '
        index($0, " " mark) == 0 {
          sub(/#.*/, "")
          for (i = 2; i <= NF; i++) {
            host = tolower($i); sub(/\.$/, "", host)
            if (host == name) found = 1
          }
        }
        END { exit !found }' "$HOSTS"; then continue; fi
      for fam in 127.0.0.1 ::1; do
        line="$fam $d $MARK"
        if ! grep -Fxq "$line" "$HOSTS"; then
          printf '%s\n' "$line" >> "$RECEIPT"
          if [[ -s "$HOSTS" && -n "$(tail -c 1 "$HOSTS")" ]]; then printf '\n' >> "$HOSTS"; fi
          printf '%s\n' "$line" >> "$HOSTS"
        fi
      done
    done
    sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder 2>/dev/null || true
    echo "hosts 接管已生效"
    ;;
  off)
    if [[ ! -e "$RECEIPT" ]]; then
      echo "没有本轮写入记录，已保留现有 hosts"
      exit 0
    fi
    "$NODE" "$(dirname "$0")/rollback-hosts.js" "$HOSTS" "$RECEIPT"
    sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder 2>/dev/null || true
    rm "$RECEIPT"
    ;;
  *) echo "用法: $0 [on|off]"; exit 1;;
esac
