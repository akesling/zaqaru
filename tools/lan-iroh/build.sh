#!/bin/sh
# Builds the iroh bridge to web/lan-iroh/: an ES module, lan_iroh.js, and
# the wasm it loads, for the browser and for Node 22+.
#
#   ZAQARU_RELAY=https://relay.example.com tools/lan-iroh/build.sh
#
# ZAQARU_RELAY compiles in the relay every page connects to: a deployment's
# own. Without it the build uses n0's public relays, which are for
# development. A page's &relay=URL overrides it.
#
# Needs the wasm32-unknown-unknown target, wasm-bindgen-cli at the version
# Cargo.toml pins, and a clang that can target wasm32: ring compiles C,
# and Apple's clang has no wasm backend. wasm-opt is used when present.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out="$here/../../web/lan-iroh"

want=$(sed -n 's/^wasm-bindgen = "=\(.*\)"/\1/p' "$here/Cargo.toml")
have=$(wasm-bindgen --version 2>/dev/null | cut -d' ' -f2 || true)
if [ "$have" != "$want" ]; then
  echo "wasm-bindgen-cli $want is needed (found ${have:-none}):" >&2
  echo "  cargo install wasm-bindgen-cli --version $want --locked" >&2
  exit 1
fi

if [ -z "${CC_wasm32_unknown_unknown:-}" ]; then
  for llvm in "$(brew --prefix llvm 2>/dev/null || true)" /opt/homebrew/opt/llvm /usr/local/opt/llvm; do
    if [ -x "$llvm/bin/clang" ]; then
      export CC_wasm32_unknown_unknown="$llvm/bin/clang"
      export AR_wasm32_unknown_unknown="$llvm/bin/llvm-ar"
      break
    fi
  done
fi

rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true
echo "lan-iroh: relay ${ZAQARU_RELAY:-n0 public relays (development)}"
(cd "$here" && cargo build --release --target wasm32-unknown-unknown)

rm -rf "$out"
wasm-bindgen "$here/target/wasm32-unknown-unknown/release/lan_iroh.wasm" \
  --out-dir "$out" --target web --weak-refs
if command -v wasm-opt >/dev/null; then
  wasm-opt -Oz --enable-bulk-memory --enable-nontrapping-float-to-int \
    -o "$out/lan_iroh_bg.wasm" "$out/lan_iroh_bg.wasm"
fi
# A build output, not a source: keep it out of git.
echo '*' > "$out/.gitignore"
ls -l "$out/lan_iroh_bg.wasm"
