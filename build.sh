#!/bin/sh
# Builds the plugin in Docker (no .NET needed on the host). Result: dist/*.zip
set -eu
cd "$(dirname "$0")"
version=$(sed -n 's/.*<ReleaseVersion>\(.*\)<.*/\1/p' src/*.csproj)
rm -rf dist
docker run --rm --memory 2g -u "$(id -u):$(id -g)" -e HOME=/tmp/home -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
    -v "$PWD:/work" -w /work/src mcr.microsoft.com/dotnet/sdk:10.0 \
    sh -c 'mkdir -p $HOME; for f in net9.0 net10.0; do dotnet publish -c Release -f $f -o ../dist/$f || exit 1; done'

package() { # framework, plugin version, minimum Jellyfin version, label
    dir="dist/clip-recorder-$4"
    mkdir "$dir"
    cp "dist/$1/Jellyfin.Plugin.ClipRecorder.dll" LICENSE "$dir/"
    cat > "$dir/meta.json" <<META
{
  "guid": "7c1e9a53-4f0d-4b7e-9a35-2d8f6b1c0e47",
  "name": "Clip Recorder",
  "description": "Record clips in the video player, find them in their own Clips library, change their begin and end later and export them as MP4.",
  "overview": "Record, edit and export clips of your movies",
  "owner": "finn-freitag",
  "category": "General",
  "version": "$2",
  "targetAbi": "$3",
  "timestamp": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "assemblies": ["Jellyfin.Plugin.ClipRecorder.dll"]
}
META
    python3 -c 'import shutil, sys; shutil.make_archive(sys.argv[1], "zip", sys.argv[1])' "$dir"
}
package net9.0 "$version.11" 10.11.0.0 jellyfin-10.11
package net10.0 "$version.12" 12.0.0.0 jellyfin-12
ls -l dist/*.zip
