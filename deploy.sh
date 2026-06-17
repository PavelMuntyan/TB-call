#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [[ ! -f .dev.vars ]]; then
  echo "Нет файла .dev.vars рядом с deploy.sh."
  exit 1
fi

# npm install подтягивает зависимости по package.json даже если package-lock с сервера старый.
# Сборка без npm run build — напрямую из node_modules, чтобы не зависеть от устаревшего скрипта.
export NODE_ENV=development
npm install

./node_modules/.bin/tsc -b

# Vite очищает dist/ перед сборкой; если dist создавался от root — будет EACCES.
if [[ -d dist ]]; then
  if ! rm -rf dist; then
    echo ""
    echo "Не удалось удалить dist/ (часто: сборка когда-то шла от root, файлы чужие)."
    echo "Один раз от root, затем снова deploy.sh от mfcoin:"
    echo "  sudo chown -R mfcoin:mfcoin $(pwd)"
    echo "или:  sudo rm -rf $(pwd)/dist && sudo chown mfcoin:mfcoin $(pwd)"
    exit 1
  fi
fi

./node_modules/.bin/vite build

if [[ ! -f dist/index.html ]] || [[ ! -d dist/assets ]]; then
  echo "Ошибка: после сборки нет dist."
  exit 1
fi

if command -v npx >/dev/null 2>&1; then
  npx pm2 delete toonbox-call-api 2>/dev/null || true
  npx pm2 start server/server.mjs --name toonbox-call-api
  npx pm2 save
else
  echo "Нужен Node.js с npx."
  exit 1
fi

sleep 2
HTML=$(curl -fsS "http://127.0.0.1:8787/call/" || true)
if echo "$HTML" | grep -q "main.tsx"; then
  echo "Ошибка: ответ Node содержит main.tsx — проверьте dist и server/server.mjs."
  exit 1
fi
if ! echo "$HTML" | grep -q "call/assets"; then
  echo "Ошибка: ответ Node без call/assets — сборка dist не подхватилась."
  exit 1
fi

echo "Готово."
