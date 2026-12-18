# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is below
1.0, a minor release may change behaviour.

Each release is published as a container image:
`ghcr.io/m8-t/navidrome-wiim-bridge:<version>`.

## [0.18.0] - 2026-12-18

### Added

- "Even out volume" in the settings sheet (on by default) for the browser output: a slow automatic gain with a limiter that evens out loud and quiet albums, measured from the audio that is playing. The gain found for a track is remembered in the browser. It does not apply to the WiiM.

## [0.17.0] - 2026-12-18

### Added

- The remote page can play through the browser instead of the WiiM: an Output setting (WiiM or This browser) in the settings sheet. The browser keeps its own queue, plays the original file through Navidrome's stream call with the next track preloaded, and sends play history to Navidrome. The page's Content-Security-Policy now allows same-origin audio (`media-src 'self' blob:`).

### Changed

- A missing radio settings file is logged as info, not as a warning: it only means no radio setting has been saved yet.

## [0.16.1] - 2026-12-18

### Added

- The Instrumental chip in the remote page's mix now draws from tracks tagged `GROUPING=Instrumental` (through the new `GET /remote/grouped-songs`, which needs the same login as the page), and shows up even when no genre is called instrumental. `/remote/config.json` reports the tag value as `instrumentalGrouping`.

### Changed

- In the mix, the skip-instrumentals switch no longer skips grouped tracks while the Instrumental chip is selected. With other chips it skips them by grouping as well as by title.
- When grouped tracks exist, they replace the raw instrumental genres as the source of the Instrumental chip.

## [0.16.0] - 2026-12-18

### Added

- The Instrumental radio bucket now also plays tracks tagged `GROUPING=Instrumental`, not only those with an instrumental genre. `BRIDGE_RADIO_INSTRUMENTAL_GROUPING` changes the tag value; empty turns this off.

### Changed

- With the Instrumental bucket selected, the skip-instrumentals switch no longer skips grouped tracks. With other buckets selected it skips them by grouping as well as by title.
- When grouped tracks exist, they replace the raw instrumental genres as the source of the Instrumental bucket, so a handful of genre-tagged tracks no longer fill half of every round.

## [0.15.3] - 2026-12-16

### Changed

- `jukeboxControl` responses carry an extra `starting` field: true from a track change until the amplifier really plays the new track.

### Fixed

- The seek bar stays at 0:00 after a track change until the amplifier plays the new track, which takes about 2 seconds. It used to count up in that time and then fall back to 0:00.
- A reading that still names the old track right after a skip no longer switches the remote page back to it.

## [0.15.2] - 2026-12-16

### Fixed

- The seek bar no longer jumps ahead and back to the start when you switch tracks. Right after a track change the amplifier can still report the old track's position; the bridge now ignores it for up to 3 seconds.

## [0.15.1] - 2026-12-16

### Changed

- The example `radio.liq` crossfades between tracks and normalizes their loudness.

### Fixed

- The amplifier no longer plays a different track than the one picked after its own shuffle was switched on outside the bridge. The bridge set the device's loop mode only at the first queue after a start; it now sets it at every new queue.

## [0.15.0] - 2026-11-17

### Added

- Optional radio: with `BRIDGE_RADIO=true` the bridge picks an endless shuffled mix from Navidrome for a stream encoder such as Liquidsoap, which plays it to Icecast. `GET /radio/next` hands out the next track in Liquidsoap's annotate format and `GET /radio/track/<id>` streams it; both need `BRIDGE_RADIO_TOKEN`, and only tracks the radio handed out in the last 6 hours can be streamed. New settings: `BRIDGE_RADIO_TOKEN` (required with the radio), `BRIDGE_RADIO_STATE_PATH`, `BRIDGE_RADIO_STREAM_URL` and `BRIDGE_RADIO_FORMAT`. The radio is off by default.
- The radio follows the same mix rules as the random mix on the remote page: genre buckets, round-robin between genres, and the switches that skip intros, skits, acapellas and instrumentals. A change takes effect from the next track.
- A Radio section in the remote page's settings sheet, shown only when the radio is on: genre chips (none picked means the whole library), the two skip switches, the track now playing and the stream URL with a Copy button.
- Example Icecast and Liquidsoap manifests as an optional kustomize component in `deploy/kubernetes/radio/`, with notes on adding the stream to Euro Truck Simulator 2.

### Changed

- New unauthenticated `GET /remote/config.json` tells the remote page which optional features are on.

### Known limitations

- The radio's "now playing" on the remote page can run one track ahead of what is audible, because Liquidsoap fetches the next track in advance. The title inside the stream is correct.

## [0.14.0] - 2026-11-10

### Added

- A finished play that cannot be reported to Navidrome is retried after 5 seconds, 30 seconds, 2 minutes and 10 minutes before it is given up. A play Navidrome refuses is not retried.
- The remote page is served with a Content-Security-Policy that allows scripts and styles only from the bridge itself, plus `X-Content-Type-Options` and `Referrer-Policy` headers. Embedding the page in another site's frame keeps working.

### Changed

- Requests passed on to Navidrome are streamed and no longer limited to 1 MiB.
- The bridge shows up in Navidrome's player list as `wiim-bridge` (was `wiim-bridge-poc`) and reports its real version in jukebox replies.
- Error messages sent to clients have URL query strings removed, as the log already did.

### Removed

- The JSON log of the amplifier's audio requests and the checksum computed for it on every track: the `--log` option and `BRIDGE_REQUEST_LOG` are gone. A `BRIDGE_REQUEST_LOG` left in the environment is ignored.
- The unused `norange` audio profile and the proof-of-concept tool `tools/poc_proxy.py`.

## [0.13.0] - 2026-11-10

### Changed

- The bridge reads the amplifier's state with two requests, down from four: the queue position and the status API. The status API also says which source is active and whether a track is loading, so the two UPnP transport and media requests are no longer needed.
- A track change now counts as playing because the amplifier reports it as loading. The transport state used before flickered to "stopped" in that phase.
- The log line for an amplifier that left the bridge queue names the source mode and status.

### Fixed

- A position slightly below zero, which the amplifier reports right after a skip, is shown as 0:00.

## [0.12.1] - 2026-11-10

### Fixed

- Skipping quickly through tracks no longer fails with "701 Transition not allowed". For 3 seconds after the bridge starts a track it keeps treating the amplifier as playing, so a reading taken in the middle of a track change cannot trigger a pause.
- A device request that times out no longer makes the bridge give up the queue or report position 0:00. The last known state is kept until the next good reading.

### Changed

- While nothing is playing, the bridge reads the amplifier every 30 seconds for play reporting, not every 5.
- When the amplifier really leaves the bridge queue, the log now says what it switched to.

## [0.12.0] - 2026-11-04

### Added

- The random mix sheet has a new "Skip instrumentals" switch that drops tracks with "Instrumental" in the title.

### Changed

- The mix skip option now also drops any track under 1 minute, and intros, outros, skits, interludes, preludes, postludes, intermissions, commercials and interviews only when they are shorter than 90 seconds, so full-length songs such as "Prelude to a Kiss" stay in. Acapellas are skipped at any length.
- The "short mix" message now reads "some tracks skipped".

## [0.11.0] - 2026-10-21

### Changed

- The random mix sheet now shows about a dozen genre buckets (Hip Hop, Gangsta, Deutschrap, R&B / Soul, Rock, Electronic and so on) instead of one chip per raw Navidrome tag. Spelling variants such as "Hip-Hop", "Hip Hop" and "Rap/Hip Hop" share one chip, and numeric or placeholder tags ("7", "Divers") are hidden. A picked bucket draws from its eight largest raw genres.
- A mix across several genres now takes songs from each of them in turn, so one large genre no longer crowds out the others. Genres saved by earlier versions are ignored.

## [0.10.2] - 2026-10-21

### Added

- The random mix's skip option now also drops acapella tracks ("Acapella", "A Cappella"), next to intros, outros, skits and interludes.

## [0.10.1] - 2026-10-21

### Changed

- Frappe theme is a step brighter (background #3f4459, lighter text), still a dimmed palette.

## [0.10.0] - 2026-10-21

### Added

- Color themes for the remote page: Dark (unchanged, the default), Macchiato and Frappe
  (dimmer Catppuccin palettes with a lighter background) and High contrast (black,
  white and yellow with visible borders). Pick one under Appearance in the settings; it
  is stored in the browser and applied before the first paint.
- When the page runs inside an iframe, the parent page can set the theme with
  `postMessage({type: "kiosk-theme", theme})`, where `theme` is
  `dark`, `macchiato`, `frappe` or `contrast`. Only messages from the parent window are
  accepted. The choice is not stored, wins over the stored theme and hides the
  Appearance row.

## [0.9.0] - 2026-10-17

### Added

- `BRIDGE_DEVICE_PORT` (`--device-port`): a second port that serves only the audio URLs
  and `/healthz`, and the port the WiiM is told to fetch from. The example manifests
  point the LoadBalancer at it (8099), so the plain-HTTP LAN address no longer exposes
  the remote page, `jukeboxControl` or the Navidrome pass-through.

### Changed

- When Navidrome cannot be reached, `jukeboxControl` answers code 0 "Navidrome is
  unreachable, try again shortly" instead of code 40 "Wrong username or password", so
  the remote page no longer signs out and forgets its login when Navidrome restarts. A
  login that passed within the last hour keeps working during the outage.
- At start the bridge only exits when Navidrome rejects its login; when Navidrome cannot
  be reached it logs a warning and starts.
- Song lookups for `set`, `add` and `insert` run before the jukebox lock, eight at a
  time, so skip, pause and volume no longer wait while a long mix is being added. Queue
  edits still apply in the order they arrived.
- `status` and `get` reuse a device reading younger than one second, so several open
  pages no longer each query the WiiM.
- The WiiM's occasional "701 Transition not allowed" on play, pause, skip and seek is
  retried once after 0.3 seconds.
- The `get` reply (the whole queue) is gzip-compressed for clients that accept it.
- At most 500 song ids per call and 1000 tracks in the queue.

### Security

- The Navidrome pass-through answers 400 to request targets that do not start with a
  single `/` and no longer forwards a client's `Remote-User` header.
- The login cache keeps at most 256 entries and drops entries older than an hour.

## [0.8.1] - 2026-10-16

### Fixed

- Play reporting no longer sends a second "now playing" for the track that just ended.
  At a track change the WiiM briefly reports position 0 on the old track; the bridge now
  treats that as a replay only when repeat is set to one track.

## [0.8.0] - 2026-10-16

### Added

- Shuffle and repeat buttons on the remote page's player. Shuffle reorders only the
  tracks after the playing one, so the music does not stop, and switching it off puts
  them back in the order they were added. Repeat cycles through off, all and one and uses
  the WiiM's own loop mode, so the physical remote follows it.
- "Play next" for albums, playlists and songs, next to "Add to queue".
- Drag handles in the Queue tab to reorder the queue.
- Playlists: a Playlists row in the library, a playlist view with Play, Play next and
  Add to queue, and a button on the player to add the playing song to one of your
  playlists or to a new one.
- Artist pages with all albums by year, opened from the artist name on the player and
  in the album view, or from the new Artists section in search.
- A "Recently played" row at the top of the library.
- Optional play reporting (`BRIDGE_SCROBBLE`, off by default): the bridge reports
  finished tracks to Navidrome, so play counts and "recently played" include plays
  started from the page or the physical remote. Switch scrobbling off in Feishin when
  using it, or plays count twice.
- `jukeboxControl` extensions `insert`, `move`, `setShuffle` and `setRepeat`; answers
  carry `shuffle` and `repeat`.

### Changed

- The bridge sets the WiiM's loop mode itself (4, play through once, unless repeat is
  on). The factory setting 3 is one of the device's shuffle modes.
- The queue list keeps its scroll position when it is refreshed.

## [0.7.0] - 2026-10-15

### Added

- The Random mix sheet has a switch to leave out intros, outros, skits and interludes. It
  fetches extra random songs when the filter leaves the mix short.

### Fixed

- Skipping, play/pause, seek and volume on the remote page no longer wait until a long
  random mix or album has finished appending its tracks.
- The elapsed time no longer jumps back for a moment right after a seek while the WiiM
  is still applying it.

### Changed

- The remote page polls with `action=status` and fetches the full queue only when it has
  changed, instead of downloading the whole queue (about 270 KiB at 500 tracks) every
  1.5 s. Status replies carry an extra `queueVersion` field for this.

## [0.6.3] - 2026-10-15

### Fixed

- The elapsed time on the remote page no longer hangs for a moment and then jumps ahead
  (or briefly steps back). The page keeps its own clock between polls, snaps only on a
  track change, play/pause, a command or a drift above 1.5 s, and redraws on whole
  seconds.

### Added

- `jukeboxControl` responses carry an extra `positionMs` field: the position in
  milliseconds, advanced to the moment the response is built. `position` stays whole
  seconds as the Subsonic API defines it.

## [0.6.2] - 2026-10-15

### Fixed

- The page now shows a new random mix or large album queue right away (the first batch
  of tracks) instead of keeping the old queue and covers until all tracks are appended.

## [0.6.1] - 2026-10-15

### Fixed

- Songs added to a queue that is already playing (random mix beyond the first 50, "Add
  to queue", Feishin adds) were inserted right after the playing track in reverse batch
  order on the WiiM, so the page showed and skipped to different songs than the device
  played. They are now appended at the end of the queue.

## [0.6.0] - 2026-10-15

### Added

- Phone page: a "Random mix" button next to the library search opens a sheet like
  Feishin's "shuffle all". Pick 100, 250 or 500 songs, optionally a first and last
  year, and any number of genres (loaded from the server, biggest first). The page asks
  Navidrome for random songs once per genre, merges and shuffles them without
  duplicates and starts playing after the first 50 songs, while the rest is added in
  the background. The last choices are remembered on the device. If nothing matches,
  the sheet stays open with a message.
- Phone page: the library is endless. "Recently added" loads 40 albums at a time and
  fetches the next 40 as you scroll towards the end, until the whole library is listed.
  The scroll position is kept when you open an album and go back. On wide screens the
  grid shows five columns.
- The Kubernetes manifests in `deploy/kubernetes/` now deploy the whole stack, not the
  bridge alone: Navidrome (ConfigMap, Deployment, Service and a volume claim for its
  database, with the music library as a read-only NFS volume) and the patched Feishin
  web UI (ConfigMap, Deployment, Service). The Ingress and Gateway API examples have a
  host for each of the three. One `kubectl apply -k` brings up everything. The
  folder's README has the steps and says how to use a Navidrome you already run and
  how to leave the web UI out. The bridge itself is unchanged.

### Changed

- Phone page: on tablets (touch screens wider than 700 px, or landscape screens taller
  than 520 px and wider than 1000 px) the seek and volume bars are thicker, with a
  larger handle, and the transport buttons are a little bigger. Phone sizes are
  unchanged.
- Phone page: the queue list no longer rebuilds every row when only the current track
  changes, which keeps a 500-song queue responsive.
- Player page: the single cover with its carousel swipe is replaced by a coverflow over
  the whole queue. The current track sits in the middle at full size, up to three
  tracks on each side are tilted and overlap behind it, one tile per queue entry even
  when all tracks share one cover. The flow follows the finger one to one, title,
  artist and album switch with the tile nearest the middle, and a fast fling can pass
  several tracks. Letting go sends a single skip to the track you land on. Dragging
  right always goes to the previous track, a short or slow drag springs back, and
  tapping a side tile jumps to it. Only transform and opacity are animated, so it stays
  smooth on slow tablets. On a tablet in landscape the flow spans the full width above
  centred controls; on a phone the neighbours peek in from the edges.
- `BRIDGE_NAVIDROME_URL` in the example ConfigMap now points at the Navidrome Service
  from the same folder (`http://navidrome:4533`).

## [0.5.1] - 2026-10-11

### Changed

- Phone page: swiping the cover is now animated like a carousel. The cover follows the
  finger at the same speed, and the cover of the next or previous track slides in
  beside it. On release both glide into place, or back if the swipe was too short.
  On the first and last track the cover only gives a little and springs back.
- A slow drag counts too once the cover has been moved by 40% of its width. Before,
  only a quick flick changed the track.
- Title, artist and seek bar switch together with the cover, without waiting for the
  WiiM to confirm the change. If the change fails, the page returns to the real state.
- With "reduce motion" switched on in the phone's settings, a swipe changes the track
  without any animation.

### Fixed

- Two quick swipes in a row moved one track only, because the second swipe still
  started from the old track. Each swipe now starts from the track the page shows.
- A touch that ended without the page noticing could leave swiping dead until the
  page was reloaded.

## [0.5.0] - 2026-10-11

### Added

- Phone page: swiping the album cover on the Player tab changes the track. A swipe to
  the left plays the next track in the queue, a swipe to the right the previous one.
  The cover follows the finger and slides back. Unlike the Previous button, a swipe to
  the right always goes to the track before and never restarts the current one. On the
  first track a swipe to the right does nothing, on the last track a swipe to the left
  does nothing. Tested in a desktop browser with simulated touches only so far.

## [0.4.2] - 2026-10-11

### Changed

- Phone page: the settings button moved from the Library search row to the top right
  corner of the Player tab and is now a gear. It used to disappear while an album was
  open. The search field uses the full width of its row.

## [0.4.1] - 2026-10-11

### Fixed

- Phone page on Safari: the play/pause icon in the player and in the mini player, and
  the mute icon, were invisible. The buttons worked, they just showed nothing. When the
  page swapped such an icon it dropped the wrapper that gives the icon its size; other
  browsers drew the icon anyway, Safari did not.
- Lock screen controls on iPhone showed "10 seconds back" and "10 seconds forward" in
  place of previous and next track. The phone shows only one of the two pairs and
  prefers the jumps when both are offered, so the page no longer offers the jumps.
  Seeking with the lock screen's progress bar still works.

## [0.4.0] - 2026-10-11

### Added

- Lock screen controls for the phone page: play, pause, next, previous and seeking,
  with title, artist and cover, through the browser's media session. A phone only
  shows such controls for a page that plays sound itself, so the page plays silence on
  the phone while this is on. That means other audio on the phone pauses. It is a
  switch in the page's new settings sheet and is off by default. Tested in a desktop
  browser only so far; behaviour on a locked phone depends on the phone's browser.
- A mini player on the Queue and Library tabs of the phone page.
- The queue shows its number of tracks and total playing time.

### Changed

- The phone page has a new look: cover with a blurred backdrop, icon buttons, a slim
  seek bar, cover thumbnails in the queue, album covers in a grid in the library, an
  album header with artist and playing time, and a settings sheet that holds "Sign
  out". Functions and addresses are unchanged.
- The log names tracks. The lines for audio the device fetches now read
  `device fetches "Artist - Title" from "Album"` and
  `sent "Artist - Title": 28.3 MB, complete`. The jukebox command lines for `skip`,
  `start`, `set` and `add` carry the track name too. The song id and request details
  remain in the optional JSON request log.
- Track names are cleaned before they are logged, so a title cannot break a log line
  in two.

## [0.3.0] - 2026-10-11

### Changed (breaking)

- The WiiM's address and the address the WiiM uses to reach the bridge no longer have
  built-in defaults. They must be set, with `BRIDGE_DEVICE_HOST` and
  `BRIDGE_ADVERTISE_HOST` or the matching options. The old defaults were the author's
  own network addresses. A missing setting is named in the error and the bridge exits.
- The request log file is off by default (`/dev/null`), and the helper file with the
  base address is only written when `--info-file` is given. The container image no
  longer passes any arguments by default.

### Added

- Every setting can be given as an environment variable. The command line wins over
  the environment, the environment over the default.
- `BRIDGE_DEVICE_HOST` / `--device-host`: the WiiM's address in one value. The two
  device addresses are derived from it and can still be set one by one.
- Kubernetes manifests in `deploy/kubernetes/`: ConfigMap, Deployment, two Services,
  a `kustomization.yaml`, and examples for a Secret, an Ingress and a Gateway API route.
- README: one table of all settings and where each comes from.

### Fixed

- Resuming at a position after a queue reload could still start at 0:00 now and then.
  Right after a reload the WiiM can report its old state for a moment, including the
  old position. The bridge took that for the new track, jumped too early, and then read
  the old position as proof that the jump had worked. It now waits until it has seen
  the new track near its beginning before it jumps. A position within the first three
  seconds is not jumped to at all.
- At `info` level the bridge logs one line for each resume, with the number of jumps
  it took.

### Removed

- `tools/ma_skip_baseline.py`, a measuring tool for another music server that had
  nothing to do with the bridge.

### Upgrading from 0.2

Set `BRIDGE_DEVICE_HOST` and `BRIDGE_ADVERTISE_HOST` (or `--device-host` and
`--advertise-host`). Arguments that were passed before keep working.

## [0.2.1] - 2026-10-11

### Fixed

- A queue that is loaded with a position to resume at now really resumes there. The
  bridge used to send the jump to the WiiM in the same instant it loaded the queue, and
  the device dropped it, so playback started at 0:00. The bridge now waits until the
  device plays the right track, jumps, checks that the position moved, and tries again
  if it did not. It gives up after about eight seconds and logs a warning.

  Seen in practice when a client reloads the queue mid-song, for example when shuffle
  is switched on in Feishin: the song restarted from the beginning. It now continues
  where it was.
- The same applies to a skip to another track with a position.

## [0.2.0] - 2026-10-11

### Added

- Logging with a level: `--log-level` or `BRIDGE_LOG_LEVEL`, with `debug`, `info`,
  `warn` or `error`. The default is `info`.
- New log lines: every jukebox command at `info` (status polls at `debug`), a failed
  command, a lost device queue, a failed pass-through to Navidrome and a rejected audio
  request at `warn`.
- Web addresses in logged error messages lose everything after the `?`, so no login
  value can reach the log.
- A build workflow: tests on every push, and an image for amd64 and arm64 on a version
  tag.
- README.

### Changed

- All output now goes through the logger to standard output, with time, level and
  source on each line. The startup lines and the line per fetched track are logged at
  `info`, so they no longer appear at `warn`.

## [0.1.0] - 2026-10-11

First version. Published as an image only; there is no git tag for it.

### Added

- Subsonic `jukeboxControl` endpoint that keeps the play queue inside the WiiM:
  `get`, `status`, `set`, `add`, `start`, `stop`, `skip`, `remove`, `clear`, `setGain`.
- Audio proxy that hands the original file from Navidrome to the device unchanged,
  with a path secret instead of a login.
- Pass-through of every other request to Navidrome, so a Subsonic client can use the
  bridge as its server.
- Volume mapped one to one, with an optional ceiling (`--max-volume`).
- Mute as an extension to the jukebox protocol: a `muted` field in the status and a
  `setMute` action.
- Phone remote page at `/remote/`: player, queue and library with search.
- The device queue is cleared when the bridge starts (`--keep-queue-on-start` turns
  that off).
- Container support: credentials and path secret from environment variables,
  `/healthz`, a Dockerfile.

[0.5.1]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.5.1
[0.5.0]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.5.0
[0.4.2]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.4.2
[0.4.1]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.4.1
[0.4.0]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.4.0
[0.3.0]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.3.0
[0.2.1]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.2.1
[0.2.0]: https://github.com/m8-t/navidrome-wiim-bridge/releases/tag/v0.2.0
