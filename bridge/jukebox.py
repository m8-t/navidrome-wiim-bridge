"""Subsonic jukeboxControl endpoint driving the bridge Player."""

import asyncio
import logging
import math
import random
import secrets
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any

from aiohttp import web

from bridge import __version__
from bridge.log import clean, redact, song_label
from bridge.player import (
    LOOP_MODES,
    Player,
    PlayerError,
    PlayerStatus,
    QueueDesyncError,
    Track,
)
from bridge.scrobble import PlayTracker, Scrobbler
from bridge.soap import UpnpError
from bridge.subsonic import AuthResult
from bridge.wiim import REQUEST_ERRORS

logger = logging.getLogger("bridge.jukebox")

SongLookup = Callable[[str], Awaitable[Mapping[str, Any] | None]]
Authenticator = Callable[[Mapping[str, str]], Awaitable[AuthResult]]

ENVELOPE_BASE = {
    "version": "1.16.1",
    "type": "wiim-bridge",
    "serverVersion": __version__,
    "openSubsonic": True,
}
WRONG_LOGIN = 40
UNREACHABLE_MESSAGE = "Navidrome is unreachable, try again shortly"
QUIET_ACTIONS = frozenset({"get", "status"})
POLL_ACTIONS = frozenset({"get", "status"})
SYNC_REUSE_S = 1.0
SONG_ACTIONS = frozenset({"set", "add", "insert"})
EDIT_ACTIONS = frozenset({"set", "add", "insert", "remove", "move", "clear", "setShuffle"})
MAX_IDS_PER_CALL = 500
MAX_QUEUE = 1000
LOOKUP_CONCURRENCY = 8
PATHS = ("/rest/jukeboxControl", "/rest/jukeboxControl.view")
MEMORY_SIZE = 500
SEEK_WAIT_STEP = 0.25
SEEK_WAIT_TIMEOUT = 8.0
SEEK_FRESH_TIMEOUT = 4.0
SEEK_ATTEMPTS = 4
SEEK_VERIFY_CHECKS = 4
SEEK_TOLERANCE = 3
SEEK_HOLD_S = 3.0
SEEK_HOLD_TOLERANCE = 2.0
TRACK_HOLD_S = 6.0
TRACK_START_TOLERANCE = 0.5
STARTING_REUSE_S = 0.3
PLAY_HOLD_S = 3.0
CORS_ORIGIN = {"Access-Control-Allow-Origin": "*"}
CORS_PREFLIGHT = {
    **CORS_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
}


class JukeboxError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _check_room(kept: int, incoming: int) -> None:
    if kept + incoming > MAX_QUEUE:
        raise JukeboxError(0, f"queue is full (max {MAX_QUEUE} tracks)")


def _finish(turn: asyncio.Future[None]) -> None:
    if not turn.done():
        turn.set_result(None)


def _release(turn: asyncio.Future[None], previous: asyncio.Future[None] | None) -> None:
    """End a turn, but not before the turn ahead of it has ended: later edits must not overtake."""
    if previous is None or previous.done():
        _finish(turn)
    else:
        previous.add_done_callback(lambda _: _finish(turn))


def track_from_song(song: Mapping[str, Any]) -> Track:
    return Track(
        song_id=str(song["id"]),
        title=str(song.get("title") or ""),
        artist=str(song.get("artist") or ""),
        album=str(song.get("album") or ""),
        duration_s=int(song.get("duration") or 0),
    )


def ok_envelope(payload: Mapping[str, Any]) -> dict[str, Any]:
    return {"subsonic-response": {"status": "ok", **ENVELOPE_BASE, **payload}}


def error_envelope(code: int, message: str) -> dict[str, Any]:
    error = {"code": code, "message": message}
    return {"subsonic-response": {"status": "failed", **ENVELOPE_BASE, "error": error}}


class Jukebox:
    def __init__(
        self,
        player: Player,
        lookup: SongLookup,
        *,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
        rng: random.Random | None = None,
        scrobbler: Scrobbler | None = None,
    ) -> None:
        self._player = player
        self._lookup = lookup
        self._sleep = sleep
        self._clock = clock
        self._wall = wall
        self._rng = rng if rng is not None else random.Random()
        self._scrobbler = scrobbler
        self._plays = PlayTracker() if scrobbler is not None else None
        self.lock = asyncio.Lock()
        self._turn: asyncio.Future[None] | None = None
        self._synced_at = float("-inf")
        self._queue_id = 0
        self.songs: list[Mapping[str, Any]] = []
        self._keys: list[int] = []
        self._next_key = 0
        self.shuffle = False
        self.repeat = "off"
        self._seen: dict[str, Mapping[str, Any]] = {}
        self.current = 0
        self.gain = 0.5
        self.muted = False
        self.loaded = False
        self.playing = False
        self.position = 0
        self._position_ms = 0
        self._position_at = 0.0
        self._seek_hold: tuple[int, float, float] | None = None
        self._track_hold: tuple[int, float, int | None] | None = None
        self._play_hold_until = float("-inf")
        self._boot_id = secrets.token_hex(4)
        self._queue_version = 0
        self._actions: dict[str, Callable[..., Awaitable[None]]] = {
            "get": self._noop,
            "status": self._noop,
            "set": self._set,
            "start": self._start,
            "stop": self._stop,
            "skip": self._skip,
            "add": self._add,
            "insert": self._insert,
            "move": self._noop,
            "setShuffle": self._noop,
            "setRepeat": self._noop,
            "clear": self._clear,
            "remove": self._remove,
            "shuffle": self._shuffle,
            "setGain": self._set_gain,
            "setMute": self._noop,
        }

    async def handle(
        self,
        action: str,
        ids: Sequence[str],
        index: int | None,
        offset: int | None,
        gain: float | None,
        mute: bool | None = None,
        to_index: int | None = None,
        shuffle: bool | None = None,
        repeat: str | None = None,
        *,
        songs: Sequence[Mapping[str, Any]] | None = None,
    ) -> dict[str, Any]:
        if action not in self._actions:
            raise JukeboxError(0, "unknown action")
        try:
            if self._needs_sync(action):
                await self._sync()
            if action == "setMute":
                await self._set_mute(mute)
            elif action == "move":
                await self._move(index, to_index)
            elif action == "setShuffle":
                await self._set_shuffle(shuffle)
            elif action == "setRepeat":
                await self._set_repeat(repeat)
            elif action in SONG_ACTIONS:
                await self._actions[action](await self._songs_for(ids, songs), index, offset, gain)
            else:
                await self._actions[action](ids, index, offset, gain)
        except JukeboxError:
            raise
        except (UpnpError, PlayerError, ValueError, *REQUEST_ERRORS) as exc:
            raise JukeboxError(0, str(exc) or type(exc).__name__) from exc
        return self._payload(action)

    async def execute(
        self,
        action: str,
        ids: Sequence[str],
        index: int | None,
        offset: int | None,
        gain: float | None,
        mute: bool | None = None,
        to_index: int | None = None,
        shuffle: bool | None = None,
        repeat: str | None = None,
    ) -> dict[str, Any]:
        """Run one request. Queue edits apply in arrival order; their song lookups run
        beforehand and outside the lock, so other actions are not held up by them."""
        args = (action, ids, index, offset, gain, mute, to_index, shuffle, repeat)
        if action not in EDIT_ACTIONS:
            async with self.lock:
                return await self.handle(*args)
        previous, turn = self._take_turn()
        try:
            songs = await self.resolve(ids) if action in SONG_ACTIONS else None
            if previous is not None:
                await asyncio.wait([previous])
            async with self.lock:
                return await self.handle(*args, songs=songs)
        finally:
            _release(turn, previous)

    def _take_turn(self) -> tuple[asyncio.Future[None] | None, asyncio.Future[None]]:
        previous = self._turn if self._turn is not None and not self._turn.done() else None
        turn = asyncio.get_running_loop().create_future()
        self._turn = turn
        return previous, turn

    async def resolve(self, ids: Sequence[str]) -> list[Mapping[str, Any]]:
        if not ids:
            raise JukeboxError(10, "Required parameter is missing: id")
        if len(ids) > MAX_IDS_PER_CALL:
            raise JukeboxError(0, f"too many ids in one call (max {MAX_IDS_PER_CALL})")
        found: dict[str, Mapping[str, Any] | Exception | None] = {
            song_id: self._seen[song_id] for song_id in ids if song_id in self._seen
        }
        missing = [song_id for song_id in dict.fromkeys(ids) if song_id not in found]
        pending = iter(missing)

        async def work() -> None:
            for song_id in pending:
                try:
                    found[song_id] = await self._lookup(song_id)
                except (ValueError, *REQUEST_ERRORS) as exc:
                    found[song_id] = exc

        workers = (work() for _ in range(min(LOOKUP_CONCURRENCY, len(missing))))
        for outcome in await asyncio.gather(*workers, return_exceptions=True):
            if isinstance(outcome, BaseException):
                raise outcome
        songs: list[Mapping[str, Any]] = []
        for song_id in ids:
            result = found[song_id]
            if isinstance(result, Exception):
                raise JukeboxError(0, str(result) or type(result).__name__) from result
            if result is None:
                raise JukeboxError(70, f"song not found: {song_id}")
            songs.append(result)
        return songs

    async def _songs_for(
        self, ids: Sequence[str], songs: Sequence[Mapping[str, Any]] | None
    ) -> list[Mapping[str, Any]]:
        if songs is None:
            return await self.resolve(ids)
        if not songs:
            raise JukeboxError(10, "Required parameter is missing: id")
        return list(songs)

    def _needs_sync(self, action: str) -> bool:
        if action in ("set", "clear", "add"):
            return False
        if action in POLL_ACTIONS:
            reuse = min(SYNC_REUSE_S, STARTING_REUSE_S) if self._starting() else SYNC_REUSE_S
            return self._clock() - self._synced_at >= reuse
        return True

    def _remember(self, songs: Sequence[Mapping[str, Any]]) -> None:
        for song in songs:
            key = str(song["id"])
            self._seen.pop(key, None)
            self._seen[key] = song
        while len(self._seen) > MEMORY_SIZE:
            del self._seen[next(iter(self._seen))]

    def describe(self, song_id: str) -> tuple[str, str] | None:
        song = next((s for s in self.songs if str(s["id"]) == song_id), None)
        if song is None:
            song = self._seen.get(song_id)
        if song is None:
            return None
        return song_label(song), clean(str(song.get("album") or ""))

    def current_label(self) -> str | None:
        if 0 <= self.current < len(self.songs):
            return song_label(self.songs[self.current])
        return None

    def _set_position(self, seconds: int) -> None:
        self.position = seconds
        self._position_ms = seconds * 1000
        self._position_at = self._wall()

    def _position_now_ms(self) -> int:
        if not self.playing or self._starting():
            return self._position_ms
        return self._position_ms + round(max(self._wall() - self._position_at, 0.0) * 1000)

    def _songs_changed(self) -> None:
        self._queue_version += 1

    def _status(self) -> dict[str, Any]:
        return {
            "currentIndex": self.current,
            "playing": self.playing,
            "gain": self.gain,
            "position": self.position,
            "positionMs": self._position_now_ms(),
            "starting": self._starting(),
            "muted": self.muted,
            "shuffle": self.shuffle,
            "repeat": self.repeat,
            "queueVersion": f"{self._boot_id}:{self._queue_version}",
        }

    def _payload(self, action: str) -> dict[str, Any]:
        if action == "get":
            return {"jukeboxPlaylist": {**self._status(), "entry": list(self.songs)}}
        return {"jukeboxStatus": self._status()}

    def _tracks(self) -> list[Track]:
        return [track_from_song(song) for song in self.songs]

    def _new_keys(self, count: int) -> list[int]:
        keys = list(range(self._next_key, self._next_key + count))
        self._next_key += count
        return keys

    def _replace_queue(self, songs: list[Mapping[str, Any]]) -> None:
        self._queue_id += 1
        self.songs = songs
        self._next_key = 0
        self._keys = self._new_keys(len(songs))
        self.shuffle = False

    async def poll(self, max_age: float, idle_max_age: float | None = None) -> bool:
        """Sync with the device unless a request did so less than max_age seconds ago
        (idle_max_age while nothing is playing)."""
        async with self.lock:
            if not self.playing and idle_max_age is not None:
                max_age = max(max_age, idle_max_age)
            if not self.loaded or self._clock() - self._synced_at < max_age:
                return False
            await self._sync()
            return True

    def _feed_plays(self, position_s: float | None) -> None:
        if self._plays is None or self._scrobbler is None:
            return
        try:
            if position_s is None or not 0 <= self.current < len(self.songs):
                events = self._plays.feed(None, None, False, 0.0, self._wall())
            else:
                entry = (self._queue_id, self._keys[self.current])
                song = self.songs[self.current]
                events = self._plays.feed(
                    entry, song, self.playing, position_s, self._wall(), self.repeat == "one"
                )
            self._scrobbler.submit(events)
        except Exception as exc:  # noqa: BLE001
            logger.warning("play tracking failed: %s", type(exc).__name__)

    def _end_play(self) -> None:
        if self._plays is None or self._scrobbler is None:
            return
        try:
            self._scrobbler.submit(self._plays.end(self._wall()))
        except Exception as exc:  # noqa: BLE001
            logger.warning("play tracking failed: %s", type(exc).__name__)

    async def _sync(self) -> None:
        status = await self._player.refresh()
        self._synced_at = self._clock()
        if status.volume is not None:
            self.gain = status.volume / 100
        if status.muted is not None:
            self.muted = status.muted
        if not self.loaded:
            self._feed_plays(None)
            return
        if not status.in_control:
            logger.warning("lost control of the device queue")
            self.loaded = False
            self.playing = False
            self._seek_hold = None
            self._track_hold = None
            self._play_hold_until = float("-inf")
            self._set_position(0)
            self._feed_plays(None)
            return
        previous = self.current
        self.playing = status.playing
        if not self.playing and self._clock() < self._play_hold_until:
            self.playing = True
        if self._reports_old_track(status):
            self._set_position(0)
            self._feed_plays(0.0)
            return
        if status.index is not None:
            self.current = status.index
        if status.position_s is None:
            self._feed_plays(self._position_now_ms() / 1000)
        else:
            self.position = int(status.position_s)
            self._position_ms = round(status.position_s * 1000)
            self._position_at = status.sampled_at
            self._feed_plays(status.position_s)
        self._apply_seek_hold(previous)
        if status.position_s is not None:
            self._apply_track_hold(status)

    def _apply_seek_hold(self, previous_index: int) -> None:
        hold = self._seek_hold
        if hold is None:
            return
        index, target_s, set_at = hold
        elapsed = self._wall() - set_at
        if (
            self.current != index
            or previous_index != index
            or not self.playing
            or not 0 <= elapsed < SEEK_HOLD_S
        ):
            self._seek_hold = None
            return
        expected = target_s + elapsed
        if abs(self._position_ms / 1000 - expected) <= SEEK_HOLD_TOLERANCE:
            self._seek_hold = None
            return
        self.position = int(expected)
        self._position_ms = round(expected * 1000)
        self._position_at = self._wall()

    def _starting(self) -> bool:
        hold = self._track_hold
        return (
            hold is not None and self.playing and 0 <= self._wall() - hold[1] < TRACK_HOLD_S
        )

    def _reports_old_track(self, status: PlayerStatus) -> bool:
        hold = self._track_hold
        return (
            hold is not None
            and hold[2] is not None
            and status.index == hold[2]
            and self._starting()
        )

    def _apply_track_hold(self, status: PlayerStatus) -> None:
        hold = self._track_hold
        if hold is None:
            return
        if self.current != hold[0] or not self._starting():
            self._track_hold = None
            return
        position_s = status.position_s
        if position_s is None:
            return
        elapsed = status.sampled_at - hold[1]
        if status.status != "load" and 0 < position_s <= elapsed + TRACK_START_TOLERANCE:
            self._track_hold = None
            return
        self._set_position(0)

    async def _seek_when_playing(self, index: int, seconds: int) -> bool:
        if seconds <= SEEK_TOLERANCE:
            logger.debug("seek to %ds skipped: within %ds of the start", seconds, SEEK_TOLERANCE)
            return True
        started = self._clock()
        deadline = started + SEEK_WAIT_TIMEOUT
        fresh_deadline = started + min(SEEK_FRESH_TIMEOUT, SEEK_WAIT_TIMEOUT)
        target = seconds - SEEK_TOLERANCE
        saw_at_target = False
        while True:
            status = await self._player.refresh()
            on_track = status.in_control and status.playing and status.index == index
            reading = status.position_s
            if on_track and reading is not None and reading < target:
                break
            if on_track and reading is not None:
                saw_at_target = True
            if self._clock() >= fresh_deadline:
                if saw_at_target and on_track:
                    logger.info("resume at %ds: device already there", seconds)
                    return True
                logger.warning(
                    "seek to %ds skipped: device did not start track %d in time", seconds, index
                )
                return False
            await self._sleep(SEEK_WAIT_STEP)
        for attempt in range(1, SEEK_ATTEMPTS + 1):
            await self._player.seek(seconds)
            for _ in range(SEEK_VERIFY_CHECKS):
                await self._sleep(SEEK_WAIT_STEP)
                status = await self._player.refresh()
                if status.position_s is not None and status.position_s >= target:
                    logger.info("resumed at %ds after %d seek(s)", seconds, attempt)
                    return True
                if self._clock() >= deadline:
                    break
            else:
                continue
            break
        logger.warning("seek to %ds not confirmed by the device", seconds)
        return False

    def _require_index(self, index: int | None) -> int:
        if index is None:
            raise JukeboxError(10, "Required parameter is missing: index")
        if not 0 <= index < len(self.songs):
            raise JukeboxError(0, "index out of range")
        return index

    async def _noop(self, ids: Sequence[str], index: Any, offset: Any, gain: Any) -> None:
        return None

    async def _set(
        self, songs: list[Mapping[str, Any]], index: Any, offset: Any, gain: Any
    ) -> None:
        _check_room(0, len(songs))
        self._remember(songs)
        if self.loaded:
            await self._player.clear()
        self._end_play()
        self._replace_queue(songs)
        self._songs_changed()
        self._seek_hold = None
        self._track_hold = None
        self._play_hold_until = float("-inf")
        self.current = 0
        self.loaded = False
        self.playing = False
        self._set_position(0)

    async def _add(
        self, songs: list[Mapping[str, Any]], index: Any, offset: Any, gain: Any
    ) -> None:
        _check_room(len(self.songs), len(songs))
        self._remember(songs)
        await self._append_songs(songs)

    async def _append_songs(self, songs: list[Mapping[str, Any]]) -> None:
        if self.loaded:
            await self._player.append([track_from_song(song) for song in songs])
        self.songs.extend(songs)
        self._keys.extend(self._new_keys(len(songs)))
        self._songs_changed()

    async def _insert(
        self, songs: list[Mapping[str, Any]], index: Any, offset: Any, gain: Any
    ) -> None:
        _check_room(len(self.songs), len(songs))
        self._remember(songs)
        if not self.songs:
            await self._append_songs(songs)
            return
        after = self.current + 1
        if self.loaded:
            await self._player.insert_next([track_from_song(song) for song in songs])
        self.songs[after:after] = songs
        self._keys[after:after] = self._new_keys(len(songs))
        self._songs_changed()

    async def _start(self, ids: Sequence[str], index: Any, offset: Any, gain: Any) -> None:
        if not self.songs:
            return
        fresh = False
        if self.loaded:
            await self._player.resume()
        else:
            await self._player.load(self._tracks(), start=self.current, play=True)
            self.loaded = True
            if self.position > 0:
                await self._seek_when_playing(self.current, self.position)
            fresh = self.position <= SEEK_TOLERANCE
        self._position_at = self._wall()
        self.playing = True
        self._play_hold_until = self._clock() + PLAY_HOLD_S
        if fresh:
            self._track_hold = (self.current, self._wall(), None)
            self._set_position(0)

    async def _stop(self, ids: Sequence[str], index: Any, offset: Any, gain: Any) -> None:
        self._seek_hold = None
        self._track_hold = None
        self._play_hold_until = float("-inf")
        if self.loaded:
            await self._player.pause()
        self.playing = False

    async def _skip(
        self, ids: Sequence[str], index: int | None, offset: int | None, gain: Any
    ) -> None:
        target = self._require_index(index)
        seconds = offset or 0
        self._seek_hold = None
        self._track_hold = None
        if self.loaded:
            if target != self.current:
                await self._player.play_index(target)
                if seconds > 0:
                    await self._seek_when_playing(target, seconds)
                if self.playing:
                    self._play_hold_until = self._clock() + PLAY_HOLD_S
                    if seconds <= SEEK_TOLERANCE:
                        self._track_hold = (target, self._wall(), self.current)
                else:
                    await self._player.pause()
            else:
                await self._player.seek(seconds)
                if self.playing:
                    self._seek_hold = (target, float(seconds), self._wall())
        self.current = target
        self._set_position(0 if self._track_hold else seconds)

    async def _remove(self, ids: Sequence[str], index: int | None, offset: Any, gain: Any) -> None:
        target = self._require_index(index)
        if self.loaded and target == self.current:
            await self._player.clear()
            self._end_play()
            self.loaded = False
            self.playing = False
            self._seek_hold = None
            self._track_hold = None
            self._play_hold_until = float("-inf")
            self._set_position(0)
        elif self.loaded:
            await self._player.remove(target)
        del self.songs[target]
        del self._keys[target]
        self._songs_changed()
        if target < self.current:
            self.current -= 1
        self.current = min(self.current, max(len(self.songs) - 1, 0))

    async def _clear(self, ids: Sequence[str], index: Any, offset: Any, gain: Any) -> None:
        if self.loaded:
            await self._player.clear()
        self._end_play()
        self._replace_queue([])
        self._songs_changed()
        self._seek_hold = None
        self._track_hold = None
        self._play_hold_until = float("-inf")
        self.current = 0
        self.loaded = False
        self.playing = False
        self._set_position(0)

    async def _move(self, index: int | None, to_index: int | None) -> None:
        if index is None:
            raise JukeboxError(10, "Required parameter is missing: index")
        if to_index is None:
            raise JukeboxError(10, "Required parameter is missing: toIndex")
        source = self._require_index(index)
        target = self._require_index(to_index)
        if source == target:
            return
        if source == self.current:
            raise JukeboxError(0, "cannot move the playing track")
        playing_key = self._keys[self.current]
        if self.loaded:
            await self._player.move(source, target)
        self.songs.insert(target, self.songs.pop(source))
        self._keys.insert(target, self._keys.pop(source))
        self.current = self._keys.index(playing_key)
        self._songs_changed()

    async def _set_shuffle(self, enabled: bool | None) -> None:
        if enabled is None:
            raise JukeboxError(10, "Required parameter is missing: shuffle")
        if not enabled and not self.shuffle:
            return
        first = self.current + 1
        upcoming = list(range(first, len(self.songs)))
        order = list(upcoming)
        if enabled:
            self._rng.shuffle(order)
        else:
            order.sort(key=self._keys.__getitem__)
        if order == upcoming:
            self.shuffle = enabled
            return
        songs = [self.songs[i] for i in order]
        keys = [self._keys[i] for i in order]
        desynced = False
        if self.loaded:
            try:
                await self._player.replace_upcoming([track_from_song(song) for song in songs])
            except QueueDesyncError as exc:
                logger.warning(
                    "reorder left the device queue out of step, reloading it: %s",
                    redact(str(exc.__cause__ or exc)),
                )
                desynced = True
        self.songs[first:] = songs
        self._keys[first:] = keys
        self.shuffle = enabled
        self._songs_changed()
        if desynced:
            await self._reload_queue()

    async def _set_repeat(self, repeat: str | None) -> None:
        if repeat is None:
            raise JukeboxError(10, "Required parameter is missing: repeat")
        if repeat not in LOOP_MODES:
            raise JukeboxError(10, "Invalid parameter: repeat")
        await self._player.set_repeat(repeat)
        self.repeat = repeat

    async def _reload_queue(self) -> None:
        try:
            await self._player.load(self._tracks(), start=self.current, play=self.playing)
            if self.playing and self.position > 0:
                await self._seek_when_playing(self.current, self.position)
        except (UpnpError, PlayerError, ValueError, *REQUEST_ERRORS):
            self.loaded = False
            self.playing = False
            self._seek_hold = None
            self._track_hold = None
            self._play_hold_until = float("-inf")
            raise

    async def _shuffle(self, ids: Sequence[str], index: Any, offset: Any, gain: Any) -> None:
        raise JukeboxError(0, "shuffle is not supported")

    async def _set_mute(self, mute: bool | None) -> None:
        if mute is None:
            raise JukeboxError(10, "Required parameter is missing: mute")
        await self._player.set_mute(mute)
        self.muted = mute

    async def _set_gain(
        self, ids: Sequence[str], index: Any, offset: Any, gain: float | None
    ) -> None:
        if gain is None:
            raise JukeboxError(10, "Required parameter is missing: gain")
        clamped = min(max(gain, 0.0), 1.0)
        self.gain = await self._player.set_volume(round(clamped * 100)) / 100


def _parse_int(params: Mapping[str, str], name: str) -> int | None:
    if name not in params:
        return None
    try:
        return int(params[name])
    except ValueError:
        raise JukeboxError(10, f"Invalid parameter: {name}") from None


def _parse_bool(params: Mapping[str, str], name: str) -> bool | None:
    if name not in params:
        return None
    value = params[name].strip().lower()
    if value in ("true", "1"):
        return True
    if value in ("false", "0"):
        return False
    raise JukeboxError(10, f"Invalid parameter: {name}")


def _parse_repeat(params: Mapping[str, str]) -> str | None:
    if "repeat" not in params:
        return None
    value = params["repeat"].strip().lower()
    if value not in LOOP_MODES:
        raise JukeboxError(10, "Invalid parameter: repeat")
    return value


def _parse_gain(params: Mapping[str, str]) -> float | None:
    if "gain" not in params:
        return None
    try:
        value = float(params["gain"])
    except ValueError:
        raise JukeboxError(10, "Invalid parameter: gain") from None
    if not math.isfinite(value):
        raise JukeboxError(10, "Invalid parameter: gain")
    return value


async def _collect(request: web.Request) -> tuple[dict[str, str], list[str]]:
    params: dict[str, str] = {}
    ids = request.query.getall("id", [])
    if request.method == "POST":
        form = await request.post()
        for key in form:
            value = form.get(key)
            if isinstance(value, str):
                params[key] = value
        if not ids:
            ids = [v for v in form.getall("id", []) if isinstance(v, str)]
    params.update(request.query)
    return params, list(ids)


def gzip_if_accepted(request: web.Request, response: web.Response) -> None:
    if "gzip" in request.headers.get("Accept-Encoding", "").lower():
        response.enable_compression(web.ContentCoding.gzip)


def add_jukebox_routes(
    app: web.Application, jukebox: Jukebox, authenticate: Authenticator
) -> None:
    def reply(envelope: dict[str, Any]) -> web.Response:
        return web.json_response(envelope, headers=CORS_ORIGIN)

    async def run(request: web.Request) -> web.Response:
        params, ids = await _collect(request)
        verdict = await authenticate(params)
        if verdict is AuthResult.UNREACHABLE:
            return reply(error_envelope(0, UNREACHABLE_MESSAGE))
        if verdict is not AuthResult.OK:
            logger.info("jukebox rejected login")
            return reply(error_envelope(WRONG_LOGIN, "Wrong username or password"))
        action = params.get("action")
        try:
            if not action:
                raise JukeboxError(10, "Required parameter is missing: action")
            index = _parse_int(params, "index")
            offset = _parse_int(params, "offset")
            gain = _parse_gain(params)
            to_index = _parse_int(params, "toIndex")
            mute = _parse_bool(params, "mute")
            shuffle = _parse_bool(params, "shuffle")
            repeat = _parse_repeat(params)
            payload = await jukebox.execute(
                action, ids, index, offset, gain, mute, to_index, shuffle, repeat
            )
        except JukeboxError as exc:
            if exc.code == WRONG_LOGIN:
                logger.info("jukebox rejected login")
            else:
                logger.warning(
                    "jukebox action=%s failed code=%d: %s",
                    action or "-",
                    exc.code,
                    redact(exc.message),
                )
            return reply(error_envelope(exc.code, redact(exc.message)))
        suffix = "".join(
            f" {name}={value}"
            for name, value in (("toIndex", to_index), ("shuffle", shuffle), ("repeat", repeat))
            if value is not None
        )
        if action in ("skip", "start"):
            label = jukebox.current_label()
            suffix += f' track="{label}"' if label is not None else ""
        elif action in ("set", "add", "insert") and ids:
            described = jukebox.describe(ids[0])
            suffix += f' first="{described[0]}"' if described is not None else ""
        logger.log(
            logging.DEBUG if action in QUIET_ACTIONS else logging.INFO,
            "jukebox action=%s index=%s offset=%s ids=%d gain=%s mute=%s%s",
            action,
            *("-" if value is None else value for value in (index, offset)),
            len(ids),
            *("-" if value is None else value for value in (gain, mute)),
            suffix,
        )
        response = reply(ok_envelope(payload))
        if action == "get":
            gzip_if_accepted(request, response)
        return response

    async def preflight(request: web.Request) -> web.Response:
        return web.Response(status=204, headers=CORS_PREFLIGHT)

    for path in PATHS:
        app.router.add_get(path, run)
        app.router.add_post(path, run)
        app.router.add_route("OPTIONS", path, preflight)
