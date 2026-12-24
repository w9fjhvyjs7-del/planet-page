#!/bin/bash
# 双击生成可直接上传到静态网站的 dist/ 目录（只包含网页运行所需文件）。
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js，请先安装 Node.js 后再双击本脚本；也可以在终端执行：node tools/build-static-site.mjs"
  read -n 1 -s -r -p "按任意键关闭…"
  exit 1
fi
node tools/build-static-site.mjs || {
  echo "打包失败，请查看上面的报错信息。"
  read -n 1 -s -r -p "按任意键关闭…"
  exit 1
}
echo ""
echo "打包完成：把 dist 文件夹里的全部内容上传到静态托管即可。"
echo "本地预览可双击 preview.command，或访问 http://127.0.0.1:4173/"
read -n 1 -s -r -p "按任意键关闭…"
