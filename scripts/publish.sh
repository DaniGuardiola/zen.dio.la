#!/bin/sh
# Publishes what scripts/release.sh built: GitHub release and Homebrew cask.
# (The page deploys itself from main, via Cloudflare Workers Builds.)
#   scripts/publish.sh "release notes"
set -eu
cd "$(dirname "$0")/.."
version=$(bun -e 'console.log(require("./companion/package.json").version)')
notes=${1:-"zen $version"}
sha=$(awk '$2 == "zen.dmg" { print $1 }' dist/SHA256SUMS)
[ -n "$sha" ] || { echo "dist/ has no zen.dmg; run scripts/release.sh first" >&2; exit 1; }

# zens update themselves to whatever the latest release holds: it must be this version.
built=$(plutil -extract CFBundleShortVersionString raw dist/zen.dio.la.app/Contents/Info.plist)
[ "$built" = "$version" ] || { echo "dist/ holds zen $built, not $version; run scripts/release.sh first" >&2; exit 1; }

# (gh makes it a draft until both files are up, then publishes it.)
gh release create "v$version" dist/zen.dmg dist/SHA256SUMS \
  --repo DaniGuardiola/zen.dio.la --title "zen $version" \
  --notes "$notes

**Download:** [zen.dmg](https://github.com/DaniGuardiola/zen.dio.la/releases/download/v$version/zen.dmg) · **Homebrew:** \`brew install --cask daniguardiola/tap/zen-dio-la\`"

# The cask, here and in the tap. The tap also keeps the deprecated formula as packaging/zen.rb
# has it (frozen at the last tarball), so formula installs are told to move to the cask.
sed -i '' -e "s|^  version \".*\"|  version \"$version\"|" -e "s|^  sha256 \".*\"|  sha256 \"$sha\"|" packaging/zen-cask.rb
tap=$(mktemp -d)
git clone -q git@github.com:DaniGuardiola/homebrew-tap.git "$tap"
mkdir -p "$tap/Casks"
# Without the header comments, which are about this repo.
sed -n '/^cask /,$p' packaging/zen-cask.rb > "$tap/Casks/zen-dio-la.rb"
sed -n '/^class /,$p' packaging/zen.rb > "$tap/Formula/zen.rb"
git -C "$tap" add Casks/zen-dio-la.rb Formula/zen.rb
git -C "$tap" commit -qm "zen-dio-la $version" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" && git -C "$tap" push -q
rm -rf "$tap"
git commit -qm "packaging: cask at $version" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" packaging/zen-cask.rb || true
git push -q
