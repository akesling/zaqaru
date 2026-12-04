#!/bin/sh
# Builds the Doom LAN demo as a static site, for Cloudflare Pages or any
# static host: the page, the iroh bridge with the relay compiled in, and the
# Doom module, split into parts no larger than a Pages file may be.
#
#   ZAQARU_RELAY=https://relay.example.com tools/site/build-site.sh <hubris-doom-net> [site-dir]
#
# <hubris-doom-net> is a checkout of the Hubris fork's doom-net branch. The
# site goes to site/ by default; deploy it with
#
#   npx wrangler pages deploy site --project-name <name>
#
# and open it: Doom alone, with the way into the lobby (web/play.html) on its
# bar. With ZAQARU_MODULE_URL set — the module in an R2
# bucket, say, public and with a CORS rule letting the site GET it — the
# page loads it from there, and the module is left in the site directory's
# parent as doom.wasm, to upload; otherwise it is split into parts the site
# serves itself. Wants docker (zaqaru builds only on Linux x86-64, so
# on any other host it builds in the zaqaru-dev image, as demo/doom/build.sh
# does in its builder), Hubris's toolchain, and the zaqaru-doom-bench image
# that demo/doom/build.sh makes, whose Humility, door and WAD this reuses.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
[ $# -ge 1 ] || { echo "usage: ZAQARU_RELAY=URL tools/site/build-site.sh <hubris-doom-net> [site-dir]" >&2; exit 2; }
hubris=$(cd "$1" && pwd)
site=${2:-$repo/site}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The most a file may be on Cloudflare Pages is 25 MiB: parts of 24.
part=$((24 * 1024 * 1024))
[ -n "${ZAQARU_RELAY:-}" ] || echo "build-site: no ZAQARU_RELAY: n0's public relays, which are for development" >&2

echo "build-site: the firmware, app-doom.toml"
(cd "$hubris" && cargo xtask dist app/demo-stm32h7-nucleo/app-doom.toml) > "$work/firmware.log" 2>&1 || { tail -20 "$work/firmware.log"; exit 1; }
dist="$hubris/target/doom-stm32h753-nucleo/dist/default"

echo "build-site: the bench image"
mkdir -p "$work/bench"
cp "$dist/final.bin" "$work/bench/final.bin"
cp "$dist/build-doom-stm32h753-nucleo-image-default.zip" "$work/bench/hubris.zip"
printf 'FROM --platform=linux/amd64 zaqaru-doom-bench\nCOPY final.bin hubris.zip /hubris/\n' > "$work/bench/Dockerfile"
docker build -q --platform linux/amd64 -t zaqaru-doom-lan "$work/bench" > /dev/null
docker save zaqaru-doom-lan -o "$work/doom.tar"

echo "build-site: zaqaru, and the module"
docker run --rm --platform linux/amd64 -v "$repo:/work" -v "$work:/out" \
  -v zaqaru-dev-target-amd64:/target -v zaqaru-dev-cargo-amd64:/usr/local/cargo/registry -w /work zaqaru-dev \
  sh -euc 'CARGO_TARGET_DIR=/target/lan cargo build --release -q -p zaqaru && /target/lan/release/zaqaru bake /out/doom.tar -o /out/doom.wasm'

echo "build-site: the iroh bridge"
"$repo/tools/lan-iroh/build.sh"

echo "build-site: the site, in $site"
rm -rf "$site"
mkdir -p "$site/web/demo"
# The page and the modules it loads; not the tests, the build tools or the
# other demos' artifacts.
for file in "$repo"/web/*.html "$repo"/web/*.js "$repo"/web/*.mjs; do
  case "$(basename "$file")" in
    *.test.mjs | *-test.mjs | test*.mjs | check-*.mjs | preboot.mjs) continue ;;
  esac
  cp "$file" "$site/web/"
done
# The snapshot decoder, built with the other demos; Doom starts without one.
[ -f "$repo/web/brotli.wasm" ] && cp "$repo/web/brotli.wasm" "$site/web/"
cp -R "$repo/web/lan-iroh" "$site/web/lan-iroh"
rm -f "$site/web/lan-iroh/.gitignore"
# Every script, stylesheet and wasm the pages name by a relative address is
# named with this build's version, so a browser or a CDN that keeps scripts
# for hours (Cloudflare's browser cache TTL, say) never runs last release's
# app.js against this release's page: the pages themselves are revalidated
# on every load, and their new addresses miss any old copy.
version=$(git -C "$repo" rev-parse --short=12 HEAD)
# The iroh bridge's own files (web/lan-iroh/) are left as wasm-bindgen wrote
# them: their glue names the wasm's imports by these same relative strings.
find "$site/web" -maxdepth 1 \( -name '*.html' -o -name '*.js' -o -name '*.mjs' \) -print0 |
  xargs -0 perl -pi -e "s{([\"'])(\\.{1,2}/[\\w./-]+\\.(?:m?js|css|wasm))\\1}{\\1\\2?v=$version\\1}g"
# The module: at ZAQARU_MODULE_URL, uploaded there by whoever deploys; or
# split into parts here, with a manifest the page joins them by.
if [ -n "${ZAQARU_MODULE_URL:-}" ]; then
  cp "$work/doom.wasm" "$(dirname "$site")/doom.wasm"
  module=$ZAQARU_MODULE_URL
  echo "build-site: upload $(dirname "$site")/doom.wasm to $module (public, with CORS allowing GET from the site)"
else
  split -b "$part" -a 2 "$work/doom.wasm" "$site/web/demo/doom.wasm.part-"
  size=$(wc -c < "$work/doom.wasm" | tr -d ' ')
  parts=$(cd "$site/web/demo" && ls doom.wasm.part-* | sed 's/.*/"&"/' | paste -sd, -)
  printf '{"size":%s,"parts":[%s]}\n' "$size" "$parts" > "$site/web/demo/doom.parts.json"
  module=demo/doom.parts.json
fi
# What the site says of itself: its relay and its module. Whoever deploys a
# release may edit it rather than build again.
printf '{"relay":%s,"module":"%s"}\n' "$( [ -n "${ZAQARU_RELAY:-}" ] && printf '"%s"' "$ZAQARU_RELAY" || printf null)" "$module" > "$site/web/site.json"
# The site's front door is Doom alone, whose bar has the way into the lobby
# (and the lobby's, the way back).
printf '<!doctype html><meta http-equiv="refresh" content="0; url=web/?demo=doom"><a href="web/?demo=doom">play</a>\n' > "$site/index.html"
# Modules are big and never change under a name: cache them; the page not.
cat > "$site/_headers" <<'EOF'
/web/demo/*
  Cache-Control: public, max-age=31536000, immutable
/web/lan-iroh/*
  Cache-Control: public, max-age=3600
/web/site.json
  Cache-Control: no-cache
EOF
echo "build-site: done: $(du -sh "$site" | cut -f1) in $site; the largest file is $(find "$site" -type f -exec wc -c {} + | sort -n | tail -2 | head -1 | awk '{print $1}') bytes"
echo "build-site: deploy with: npx wrangler pages deploy $site --project-name <name>"
