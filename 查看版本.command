#!/bin/zsh
# 双击即可查看项目里的每一个 Git 版本：
# 列出全部版本 → 选一个编号 → 生成该版本的独立副本 → 在浏览器里打开那个版本的旧画面。
# 全流程只用系统自带的 git / python3 / curl / open，不需要安装任何东西。
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)" || exit 1
cd "$SCRIPT_DIR" || exit 1

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "当前目录不是 Git 仓库：$(pwd)"
  read "?按回车关闭..."
  exit 1
fi

LIST_LIMIT=50

echo "项目：$(pwd)"
echo "分支：$(git rev-parse --abbrev-ref HEAD)"
echo
echo "所有版本（从新到旧，最多显示 ${LIST_LIMIT} 个）："
echo
git --no-pager log --pretty=format:'%C(auto)%h%d%Creset %s  %C(dim)(%ad)%Creset' --date=short -n "$LIST_LIMIT" 2>/dev/null || git --no-pager log --oneline -n "$LIST_LIMIT"
echo
echo

read "?输入要查看的版本编号（直接回车退出）: " NUM
[[ -z "${NUM}" ]] && exit 0
if ! [[ "${NUM}" == <-> ]] || (( NUM < 1 || NUM > LIST_LIMIT )); then
  echo "编号无效：${NUM}"
  read "?按回车关闭..."
  exit 1
fi

LINE="$(git --no-pager log --oneline -n "$LIST_LIMIT" | sed -n "${NUM}p")"
HASH="$(printf '%s' "$LINE" | awk '{print $1}')"
if [[ -z "${HASH}" ]]; then
  echo "编号 ${NUM} 没有对应的版本。"
  read "?按回车关闭..."
  exit 1
fi

echo
echo "版本 ${HASH} 改动了这些文件："
echo
git --no-pager show --stat --format='提交：%h %s%n作者：%an  时间：%ad' --date=iso "$HASH" | head -n 40
echo
read "?1) 在浏览器预览这个版本的旧画面   2) 看逐行改动明细   其他键) 退出   [默认 1]: " MODE
MODE="${MODE:-1}"

if [[ "${MODE}" == "2" ]]; then
  echo
  git --no-pager show --format=fuller "$HASH" | less -R
  exit 0
elif [[ "${MODE}" != "1" ]]; then
  exit 0
fi

SHORT="$(git rev-parse --short "$HASH")"
WT="/tmp/网页旧版-${SHORT}"
PORT=4174
PIDFILE="/tmp/网页旧版-server.pid"

# 结束上一次可能残留的预览服务
if [[ -f "$PIDFILE" ]]; then
  OLD_PID="$(cat "$PIDFILE" 2>/dev/null)"
  [[ -n "${OLD_PID}" ]] && kill "$OLD_PID" >/dev/null 2>&1
  rm -f "$PIDFILE"
fi

# 把上一次可能残留的旧版副本清掉，避免累积
for stale in /tmp/网页旧版-*(N); do
  git worktree remove --force "$stale" >/dev/null 2>&1
  rm -rf "$stale"
done
git worktree prune >/dev/null 2>&1

if ! git worktree add --force --detach "$WT" "$HASH" >/dev/null 2>&1; then
  echo "生成旧版副本失败：${WT}"
  read "?按回车关闭..."
  exit 1
fi

while /usr/sbin/lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; do
  PORT=$((PORT + 1))
done

URL="http://127.0.0.1:${PORT}/"
echo
echo "版本 ${HASH} 的副本：${WT}"
echo "预览地址：${URL}"
echo "关闭这个终端窗口（或按 Ctrl+C）即结束预览。"
echo

cd "$WT" || exit 1
(
  sleep 1
  open "$URL"
  /usr/sbin/lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1 > "$PIDFILE"
) &
exec /usr/bin/python3 -m http.server "$PORT" --bind 127.0.0.1
