#!/bin/sh
# Publishes the version in the project file on GitHub. Usage: ./release.sh "What has changed"
set -eu
cd "$(dirname "$0")"
changelog=${1:?Usage: ./release.sh \"What has changed\"}
repo=finn-freitag/jellyfin-clip-recorder
version=$(sed -n 's/.*<ReleaseVersion>\(.*\)<.*/\1/p' src/*.csproj)
[ -z "$(git status --porcelain)" ] || { echo "Commit your changes first" >&2; exit 1; }

./build.sh
python3 manifest.py "https://github.com/$repo/releases/download/v$version" "$changelog"
git add manifest.json
git commit -q -m "Release $version"
git tag "v$version"
# The zips have to be online before the manifest refers to them.
git push origin "v$version"
gh release create "v$version" dist/*.zip --repo "$repo" --title "$version" --notes "$changelog"
git push origin HEAD
