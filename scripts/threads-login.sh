#!/bin/sh
set -eu
umask 077
if [ -z "${DISPLAY:-}" ]; then
  exec timeout 15m xvfb-run -a -s "-screen 0 1280x800x24 -nolisten tcp" sh "$0"
fi
if ! test -t 0; then
  echo '請使用 docker run --rm -it 啟動互動式登入。' >&2
  exit 1
fi
tmp=$(mktemp -d)
cleanup() {
  stty echo 2>/dev/null || :
  for pid in ${browser:-} ${bridge:-} ${vnc:-}; do
    kill "$pid" 2>/dev/null || :
  done
  wait || :
  rm -f "$tmp/pass"
  rmdir "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
printf '請設定本次連線用的 8 位英數字隨機密碼（勿使用帳號密碼）> '
stty -echo
IFS= read -r pass
stty echo
printf '\n'
case "$pass" in
  *[!a-zA-Z0-9]*) exit 1 ;;
esac
test "${#pass}" -eq 8 || exit 1
printf '%s\n' "$pass" > "$tmp/pass"
unset pass
x11vnc -localhost -rfbport 5900 -passwdfile "$tmp/pass" -forever -nevershared -noclipboard -quiet &
vnc=$!
websockify --web /usr/share/novnc 6080 127.0.0.1:5900 &
bridge=$!
node scripts/threads-browser.mjs login &
browser=$!
echo '在本機開啟 http://127.0.0.1:6080/vnc.html ，輸入本次連線密碼。完成登入後關閉遠端 Chromium 視窗。'
wait "$browser"
