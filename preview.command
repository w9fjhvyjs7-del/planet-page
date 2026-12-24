#!/bin/zsh
# 双击即可启动一个只监听本机的静态服务器，并在默认浏览器打开预览。
set -e
cd "$(dirname "$0")"
URL="http://127.0.0.1:4173/"

if ! /usr/bin/curl -fsS --max-time 1 "$URL" >/dev/null 2>&1; then
  nohup /usr/bin/python3 -m http.server 4173 --bind 127.0.0.1 >/tmp/weiguang-planet-preview.log 2>&1 &
  sleep 1
fi

open "$URL"
