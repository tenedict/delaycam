#!/bin/zsh
# 더블클릭하면 딜레이캠이 켜집니다. 끄려면 이 창을 닫으세요.
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/v22.12.0/bin:$PATH"
if ! command -v node >/dev/null; then
  echo "Node.js를 찾지 못했습니다. https://nodejs.org 에서 설치한 뒤 다시 실행해 주세요."
  read -k 1 "?아무 키나 누르면 닫힙니다."
  exit 1
fi
node server.js
