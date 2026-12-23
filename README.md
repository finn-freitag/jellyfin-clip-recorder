# Clip Recorder for Jellyfin

Record clips of a movie in the Jellyfin video player and find them in their own **Clips** library.

- **Record:** press `R` or the record button in the player to start, press again to stop.
- **Only time stamps are saved,** no video. A clip needs practically no space and can be changed at any time.
- **Clips library:** next to Movies, Shows and Collections. Clips appear only there, not in the search or in "Recently added".
- **Edit:** open a clip and click *Edit*. Move the begin and end markers on the timeline of the original movie, then save.
- **Export:** every clip can be downloaded as MP4. Select several clips to download all of them as one ZIP.

## Installation

Requires Jellyfin 12.x or 10.11.x.

1. In the Jellyfin dashboard, open *Plugins → Manage Repositories* and add this repository:

   ```
   https://raw.githubusercontent.com/finn-freitag/jellyfin-clip-recorder/main/manifest.json
   ```
2. Install **Clip Recorder** from the plugin catalog.
3. Restart Jellyfin and reload the browser tab.

To install it by hand, download the zip for your Jellyfin version from the
[releases](https://github.com/finn-freitag/jellyfin-clip-recorder/releases), unpack it into a new folder `ClipRecorder` in
the `plugins` folder of your Jellyfin configuration, and restart Jellyfin.

## Good to know

- The clips are saved in `data/clip-recorder.json` in the configuration folder of Jellyfin. Back up this file to back up all clips.
- Exports are created in the cache folder when they are requested and deleted after an hour. They are cut exactly at both
  markers, as H.264/AAC, with the audio track that was playing during the recording and without subtitles. HDR movies are
  converted to SDR. The file name is the time of the recording.
- Clips are shared: everyone who has access to the movie can watch and export them. Only the person who recorded a clip and
  administrators can edit or delete it.
- Watching a clip doesn't change the resume position or the watched state of the movie.
- If a movie is removed from the library, its clips stay in the list, but can't be played or exported until it is back.
- Settings (Dashboard → Plugins → Clip Recorder): shortcut key, maximum clip length, only administrators can record.
- Works in browsers and in apps that load the web client of the server. Native apps (e.g. Android TV, Swiftfin) show neither
  the button nor the library. Live TV, DVD and Blu-ray folders are not supported.

Keys in the clip player: `Space` play/pause, `←` `→` one second, `M` mute, `F` fullscreen, `Esc` back. In the editor also
`I` begin here, `O` end here, `←` `→` on a marker move it by 0.1 seconds (with `Shift` one second), mouse wheel zooms.

## Development

`./build.sh` builds the versions for both Jellyfin releases in Docker and puts the zips into `dist/`. `./release.sh "Changes"`
publishes the version set as `ReleaseVersion` in the project file: it adds it to `manifest.json` and creates the GitHub release.

How the plugin is integrated into the web client, without changing any of its files:
- `WebClientInjector.cs` adds the script to `index.html` and `config.json` while they are served.
- `ClipsViewFilter.cs` adds the library to the list of libraries, only for clients that run the script.
- `Web/client.js` adds the record button, `Web/clips.js` contains the library page, the clip player and the editor.

## License

[GPL-3.0](LICENSE), like Jellyfin itself. [hls.js](https://github.com/video-dev/hls.js) is included under the
[Apache License 2.0](src/Web/hls.js.LICENSE.txt).
