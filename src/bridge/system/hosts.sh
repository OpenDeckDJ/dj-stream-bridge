#!/usr/bin/env bash
# 让内置 TIDAL 入口解析到本机（可逆）
set -euo pipefail
MARK="# dj-music-bridge"
HOSTS=/etc/hosts
RECEIPT="$HOSTS.dj-music-bridge-session"

run_root() {
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

exec_root() {
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    exec "$@"
  else
    exec sudo "$@"
  fi
}

if [[ "${1:-}" != --locked ]]; then
  case "${1:-on}" in on|off) ;; *) echo "用法: $0 [on|off]" >&2; exit 1;; esac
  NODE_BIN="$(command -v node || true)"
  LOCK_FILE="${BRIDGE_HOSTS_LOCK:-/var/run/dj-music-bridge-hosts.lock}"
  LOCKF_BIN="${BRIDGE_HOSTS_LOCKF:-/usr/bin/lockf}"
  PERL_BIN="${BRIDGE_HOSTS_PERL:-/usr/bin/perl}"
  CMD=(/bin/bash "$0" --locked "$NODE_BIN" "${1:-on}")
  if [[ -n "${BRIDGE_HOSTS_DOMAINS+x}" ]]; then
    CMD+=("$BRIDGE_HOSTS_DOMAINS")
  fi
  # Serialise starts and stops. Prefer kernel flock so the OS releases the lock on crash.
  # /usr/bin/lockf was introduced in macOS 15; fall back to /usr/bin/perl flock (all macOS
  # versions, compatible with the Go helper's flock(2)) or an atomic lock directory.
  if [[ -x "$LOCKF_BIN" ]]; then
    exec_root "$LOCKF_BIN" -k "$LOCK_FILE" "${CMD[@]}"
  elif [[ -x "$PERL_BIN" ]]; then
    exec_root "$PERL_BIN" -MFcntl=:flock -e '
      my ($lock, @cmd) = @ARGV;
      open my $fh, "+>>", $lock or die "无法打开锁文件 $lock: $!\n";
      flock($fh, LOCK_EX) or die "无法加锁 $lock: $!\n";
      my $rc = system(@cmd);
      exit($rc == -1 ? 127 : ($rc & 127 ? 128 + ($rc & 127) : ($rc >> 8)));
    ' "$LOCK_FILE" "${CMD[@]}"
  else
    exec_root /bin/bash -c '
      lock_dir="$1"; shift
      waited=0
      while ! mkdir "$lock_dir" 2>/dev/null; do
        if [[ -f "$lock_dir/pid" ]]; then
          holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
          if [[ "$holder" =~ ^[0-9]+$ ]] && ! kill -0 "$holder" 2>/dev/null; then
            rm -rf "$lock_dir" 2>/dev/null || true
            continue
          fi
        fi
        waited=$((waited + 1))
        if (( waited >= 300 )); then
          echo "等待 hosts 锁超时：$lock_dir" >&2
          exit 1
        fi
        sleep 0.1
      done
      trap '\''rm -rf "$lock_dir"'\'' EXIT INT TERM HUP
      printf "%s\n" "$$" > "$lock_dir/pid"
      "$@"
    ' _ "${LOCK_FILE}.d" "${CMD[@]}"
  fi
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
    run_root /usr/bin/dscacheutil -flushcache 2>/dev/null || true
    run_root /usr/bin/killall -HUP mDNSResponder 2>/dev/null || true
    echo "hosts 接管已生效"
    ;;
  off)
    if [[ ! -e "$RECEIPT" ]]; then
      echo "没有本轮写入记录，已保留现有 hosts"
      exit 0
    fi
    [[ -n "$NODE" && -x "$NODE" ]] || { echo "未找到 node 可执行文件，无法还原 hosts" >&2; exit 1; }
    "$NODE" "$(dirname "$0")/rollback-hosts.js" "$HOSTS" "$RECEIPT"
    run_root /usr/bin/dscacheutil -flushcache 2>/dev/null || true
    run_root /usr/bin/killall -HUP mDNSResponder 2>/dev/null || true
    rm "$RECEIPT"
    ;;
  *) echo "用法: $0 [on|off]"; exit 1;;
esac
