#!/bin/sh
# Builds the Doom LAN site (build-site.sh) and publishes it as a GitHub
# release of this repository: the site as a tarball, ready for any static
# host, the module whole for a bucket (R2), and their checksums.
#
#   tools/site/release.sh <hubris-doom-net> <tag> [--draft]
#
# Refuses a working tree with changes, or a commit or a Hubris commit not
# on its remote, so that the notes name sources anyone can fetch. The site
# is built without a relay compiled in: whoever deploys it names theirs in
# web/site.json, as the notes say. Wants what build-site.sh wants, and gh.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
[ $# -ge 2 ] || { echo "usage: tools/site/release.sh <hubris-doom-net> <tag> [--draft]" >&2; exit 2; }
hubris=$(cd "$1" && pwd)
tag=$2
draft=${3:-}
remote=${ZAQARU_RELEASE_REMOTE:-fork}
slug=$(git -C "$repo" remote get-url "$remote" | sed -E 's#^(git@github.com:|https://github.com/)##; s#\.git$##')

# Sources anyone can fetch, or no release.
[ -z "$(git -C "$repo" status --porcelain)" ] || { echo "release: $repo has changes; commit them" >&2; exit 1; }
[ -z "$(git -C "$hubris" status --porcelain)" ] || { echo "release: $hubris has changes; commit them" >&2; exit 1; }
commit=$(git -C "$repo" rev-parse HEAD)
branch=$(git -C "$repo" rev-parse --abbrev-ref HEAD)
git -C "$repo" fetch -q "$remote"
git -C "$repo" merge-base --is-ancestor "$commit" "$remote/$branch" || { echo "release: $commit is not on $remote/$branch; push it" >&2; exit 1; }
hubris_commit=$(git -C "$hubris" rev-parse HEAD)
hubris_url=git@github.com:akesling/hubris.git
git ls-remote "$hubris_url" | grep -q "^$hubris_commit" || git -C "$hubris" branch -r --contains "$hubris_commit" | grep -q . || { echo "release: Hubris $hubris_commit is not on $hubris_url; push it" >&2; exit 1; }

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
echo "release: building the site"
env -u ZAQARU_RELAY -u ZAQARU_MODULE_URL "$here/build-site.sh" "$hubris" "$out/site"

# Assets named by the version, whether or not the tag says doom-lan too.
name=zaqaru-doom-lan-${tag#doom-lan-}
(cd "$out/site" && tar -czf "$out/$name-site.tar.gz" .)
cat "$out"/site/web/demo/doom.wasm.part-* > "$out/$name-doom.wasm"
(cd "$out" && shasum -a 256 "$name-site.tar.gz" "$name-doom.wasm" > "$name-SHA256SUMS")

cat > "$out/notes.md" <<EOF
Doom on a LAN of emulated boards, as a static site.

Each player's tab runs Hubris's Doom on an emulated STM32H753, inside an x86-64 Linux container, inside one WebAssembly module. The boards' Ethernet meets over iroh, as if on one switch. A lobby puts players into one-life deathmatches of up to four: tick **ready** to join the next round, or start a party and invite people to it.

## Deploying

1. Unpack \`$name-site.tar.gz\` and serve the folder from any static host, e.g. \`npx wrangler pages deploy . --project-name <name>\` for Cloudflare Pages. No special headers are needed.
2. Name your iroh relay in \`web/site.json\`: \`{"relay": "https://relay.example.com", ...}\`. With \`null\`, pages use n0's public relays, which are for development only. Every player must reach the same relay.
3. To serve the module from a bucket (R2) rather than the site, upload \`$name-doom.wasm\` and set \`"module"\` in \`web/site.json\` to its URL. The bucket must allow \`GET\` from the site's origin (CORS). Otherwise leave it: the site serves the module itself, in parts of at most 24 MiB.

Players open \`/\` and are playing Doom on its own; "multiplayer: join the LAN" on its bar takes them to the lobby, where they pick a name and are in with everyone else there, peer to peer: no page hosts it. They tick ready for the next round, which the lobby counts down to, or start a party and share its link.

## Sources

- zaqaru: https://github.com/$slug/tree/$commit (\`docs/virtual-lan.md\`; built with \`tools/site/build-site.sh\`)
- Hubris firmware: https://github.com/akesling/hubris/tree/$hubris_commit (branch \`doom-net\`)

The module contains Doom (doomgeneric) and Chocolate Doom's network code, under the GNU GPL v2, whose source is at the Hubris commit above. It also contains the shareware DOOM1.WAD, which id Software lets anyone pass on unmodified, Hubris (MPL-2.0), and zaqaru (MIT or Apache-2.0).

SHA-256: see \`$name-SHA256SUMS\`.
EOF

# A draft first, its assets uploaded one at a time with retries — an upload
# of tens of megabytes can time out — and published only once all are up.
echo "release: a draft of $tag on $slug"
gh release create "$tag" -R "$slug" --target "$commit" --title "Doom LAN lobby $tag" --notes-file "$out/notes.md" --prerelease --draft > /dev/null
for asset in "$out/$name-site.tar.gz" "$out/$name-doom.wasm" "$out/$name-SHA256SUMS"; do
  for attempt in 1 2 3 4; do
    echo "release: uploading $(basename "$asset"), attempt $attempt"
    gh release upload "$tag" -R "$slug" --clobber "$asset" && break
    [ "$attempt" = 4 ] && { echo "release: $(basename "$asset") would not upload; the draft is left to retry or delete" >&2; exit 1; }
    sleep $((attempt * 10))
  done
done
[ -n "$draft" ] || gh release edit "$tag" -R "$slug" --draft=false > /dev/null
gh release view "$tag" -R "$slug" --json url -q .url
