#!/usr/bin/env sh
set -eu

REPO_URL="${DEEP_CREATOR_REPO:-https://github.com/hanhylee/deep-creator-sprite.git}"
SPRITE_NAME="${1:-deep-creator-sprite}"

if [ -x "/.sprite/bin/sprite-env" ]; then
  echo "==> Running inside a Fly.io Sprite — installing locally to /home/sprite/app"
  sudo apt-get update -qq
  sudo apt-get install -y -qq ffmpeg fonts-liberation fonts-dejavu-core fonts-noto-color-emoji ca-certificates
  if [ -d /home/sprite/app/.git ]; then
    git -C /home/sprite/app pull --ff-only
  else
    git clone "$REPO_URL" /home/sprite/app
  fi
  cd /home/sprite/app
  bun install
  npx playwright install chromium
  sudo npx playwright install-deps chromium
  sprite-env services delete studio 2>/dev/null || true
  sprite-env services create studio --cmd /opt/s2-default/bin/bun --args run,src/server/index.ts --dir /home/sprite/app --http-port 8080
  sprite-env checkpoint create >/dev/null 2>&1 || true
  echo "==> Deep Creator Sprite is running on port 8080!"
  exit 0
fi

if ! command -v fly >/dev/null 2>&1; then
  echo "Installing flyctl..."
  curl -L https://fly.io/install.sh | sh
fi

echo "==> Creating Fly.io Sprite: $SPRITE_NAME"
fly sprites create "$SPRITE_NAME"
fly sprites labels add creator-agent "$SPRITE_NAME"
fly sprites exec -s "$SPRITE_NAME" -- sh -c "curl -fsSL https://raw.githubusercontent.com/hanhylee/deep-creator-sprite/main/install.sh | sh"
echo "==> Done! Open your agent chat with:"
echo "    fly sprites proxy 8080 -s $SPRITE_NAME"
echo "    http://localhost:8080"
