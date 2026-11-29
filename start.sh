#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

NAME="alice-helper"
PORT=2020

if ! command -v docker >/dev/null 2>&1; then
  echo "Instale o Docker para subir o alice-helper." >&2
  exit 1
fi

echo "Limpando containers e imagens anteriores do ${NAME}…"

old_containers="$(
  {
    docker ps -aq --filter "label=project=alice-helper" || true
    docker ps -aq --filter "name=${NAME}" || true
    docker ps -aq --filter "ancestor=${NAME}" || true
  } | awk 'NF && !seen[$0]++'
)"
if [ -n "$old_containers" ]; then
  echo "$old_containers" | xargs docker rm -f
fi

old_images="$(
  {
    docker images -q --filter "label=project=alice-helper" || true
    docker images -q "${NAME}" || true
  } | awk 'NF && !seen[$0]++'
)"
if [ -n "$old_images" ]; then
  echo "$old_images" | xargs docker rmi -f
fi
docker image prune -f --filter "label=project=alice-helper" >/dev/null 2>&1 || true

echo "Construindo a imagem ${NAME}…"
docker build -t "$NAME" --label project=alice-helper "$ROOT"

mkdir -p "$ROOT/prints" "$ROOT/.ig-session"

run_args=(
  --name "$NAME"
  --label project=alice-helper
  --restart unless-stopped
  -p "${PORT}:${PORT}"
  -e HOST=0.0.0.0
  -e PORT="$PORT"
  -e HEADLESS=1
  -e NO_OPEN=1
  -v "$ROOT/prints:/app/prints"
  -v "$ROOT/.ig-session:/app/.ig-session"
)

if [ -f "$ROOT/.env" ]; then
  run_args+=(--env-file "$ROOT/.env" -e PORT="$PORT")
fi

echo "Subindo em http://127.0.0.1:${PORT}"
docker run -d "${run_args[@]}" "$NAME"
sleep 1
docker logs "$NAME" || true
echo "Rodando em segundo plano. Para acompanhar: docker logs -f ${NAME}"
