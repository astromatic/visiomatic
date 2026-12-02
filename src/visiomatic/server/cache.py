"""
Shared disk image cache and per-worker image metadata cache.
"""
# Copyright CFHT/CNRS/SorbonneU
# Licensed under the MIT licence

from __future__ import annotations

from collections import OrderedDict
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from hashlib import blake2b
import logging
from mmap import ACCESS_WRITE, mmap
import os
from pathlib import Path
from stat import S_IMODE, S_ISDIR, S_ISLNK, S_ISREG, S_ISVTX
import sys
from threading import Event, Lock, Thread
from time import monotonic, time_ns
from typing import Any, Iterator
from weakref import ReferenceType, ref

import numpy as np

from .tiled import ImageBuildLimitError, Tiled, delTiled, get_image_filename, get_object_filename, pickledTiled

if sys.platform == "win32":
    from ctypes import POINTER, Structure, WinDLL, WinError, byref, c_size_t, get_last_error
    from ctypes.wintypes import BOOL, DWORD, HANDLE
    from msvcrt import get_osfhandle

    class Overlapped(Structure):
        _fields_ = [
            ("Internal", c_size_t),
            ("InternalHigh", c_size_t),
            ("Offset", DWORD),
            ("OffsetHigh", DWORD),
            ("hEvent", HANDLE),
        ]

    LOCKFILE_EXCLUSIVE_LOCK = 2
    kernel32 = WinDLL("kernel32", use_last_error=True)
    lock_file_ex = kernel32.LockFileEx
    lock_file_ex.argtypes = [HANDLE, DWORD, DWORD, DWORD, DWORD, POINTER(Overlapped)]
    lock_file_ex.restype = BOOL
    unlock_file_ex = kernel32.UnlockFileEx
    unlock_file_ex.argtypes = [HANDLE, DWORD, DWORD, DWORD, POINTER(Overlapped)]
    unlock_file_ex.restype = BOOL

    @contextmanager
    def file_lock(filename: Path, exclusive: bool) -> Iterator[None]:
        fd = os.open(filename, os.O_CREAT | os.O_RDWR | os.O_BINARY)
        try:
            handle = get_osfhandle(fd)
            offset = Overlapped()
            # LockFileEx on this synchronous handle waits for the lock.
            flags = LOCKFILE_EXCLUSIVE_LOCK if exclusive else 0
            if not lock_file_ex(handle, flags, 0, 1, 0, byref(offset)):
                raise WinError(get_last_error())
            try:
                yield
            finally:
                if not unlock_file_ex(handle, 0, 1, 0, byref(offset)):
                    raise WinError(get_last_error())
        finally:
            os.close(fd)

else:
    from fcntl import flock, LOCK_EX, LOCK_SH

    @contextmanager
    def file_lock(filename: Path, exclusive: bool) -> Iterator[None]:
        fd = os.open(filename, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            flock(fd, LOCK_EX if exclusive else LOCK_SH)
            yield
        finally:
            os.close(fd)


class ImageCacheError(Exception):
    """An image could not be opened or cached."""


_CACHE_DATA_SUFFIXES = (".pkl", ".pkl.tmp", ".data.np", ".tiles.np")


def _check_cache_parent(parent: Path, state: os.stat_result, owner: int, private: bool) -> bool:
    # A sticky directory such as /tmp protects entries owned by us or root.
    if (not S_ISDIR(state.st_mode) or state.st_uid not in (0, owner)
            or (not private and state.st_mode & 0o022 and not state.st_mode & S_ISVTX)):
        raise PermissionError(f"Untrusted parent directory for image cache: {parent}")
    return private or not (state.st_mode & 0o011)


def prepare_cache_directory(directory: Path) -> Path:
    """Create the cache and check its trust boundary before opening any entry."""
    if sys.platform == "win32":
        directory.mkdir(parents=True, exist_ok=True)
        return directory

    owner = os.geteuid()
    directory = Path(os.path.abspath(directory))
    resolved = directory.resolve()
    if directory != resolved:
        # Check the configured path before accepting a symlink's destination.
        private = False
        for component in (*reversed(directory.parents), directory):
            try:
                state = component.lstat()
            except FileNotFoundError:
                break
            if S_ISLNK(state.st_mode):
                if state.st_uid not in (0, owner):
                    raise PermissionError(f"Untrusted symlink for image cache: {component}")
            elif component != directory:
                private = _check_cache_parent(component, state, owner, private)
        directory = resolved

    private = False
    for parent in reversed(directory.parents):
        try:
            state = parent.lstat()
        except FileNotFoundError:
            parent.mkdir(mode=0o700, exist_ok=True)
            state = parent.lstat()
        private = _check_cache_parent(parent, state, owner, private)

    if directory == directory.parent:
        raise PermissionError(f"Use a dedicated directory for the image cache: {directory}")
    directory.mkdir(mode=0o700, exist_ok=True)
    state = directory.lstat()
    mode = S_IMODE(state.st_mode)
    if not S_ISDIR(state.st_mode) or state.st_uid != owner or (not private and mode & 0o022):
        raise PermissionError(
            f"Image cache must be owned by the service account and protected from other writers: "
            f"{directory}. Set cache_dir to a new private directory if this cache may have been modified."
        )

    for entry in directory.iterdir():
        name = entry.name
        if not (name.endswith(_CACHE_DATA_SUFFIXES) or name in (".revisions", ".prune.lock")
                or (name.startswith((".image-", ".pin-")) and entry.suffix == ".lock")):
            continue
        try:
            state = entry.lstat()
        except FileNotFoundError:
            continue  # Another worker removed or published a cache entry.
        if (not S_ISREG(state.st_mode) or state.st_uid != owner or state.st_nlink != 1
                or (not private and mode & 0o011 and state.st_mode & 0o022)):
            raise PermissionError(
                f"Untrusted image cache entry: {entry}. Set cache_dir to a new private directory."
            )

    if mode != 0o700:
        directory.chmod(0o700)
    return directory


# One slot per image-lock stripe. Writers update their slot while holding the
# exclusive stripe lock. A collision invalidates both images' local mappings.
_STRIPE_COUNT = 4096
_VALIDATE_INTERVAL = 1.0
_SWEEP_INTERVAL = 0.05
_PIN_MAPPINGS = sys.platform == "win32"


@dataclass
class _MappedImage:
    tiled: Tiled
    signature: tuple[int, ...]
    stripe: int
    revision: int
    expires: float
    pin: ExitStack
    guard: Lock = field(default_factory=Lock)

    def unmap(self) -> None:
        self.tiled.__dict__.pop("data", None)
        self.tiled.__dict__.pop("tiles", None)
        self.pin.close()


def _sweep(cache_ref: ReferenceType[ImageCache], stop: Event) -> None:
    while not stop.wait(_SWEEP_INTERVAL):
        cache = cache_ref()
        if cache is None:
            return
        cache._unmap_invalidated()
        del cache


class ImageCache:
    """Share disk entries across workers and keep their hot arrays mapped.

    Warm reads consult a shared revision counter and use the existing maps.
    The file locks protect disk changes and creation of new mappings.
    Each server worker uses one cache from its event loop. The yielded arrays
    are valid for the lifetime of the open context.
    """

    def __init__(self, directory: str, maxsize: int, **image_options: Any):
        self.directory = prepare_cache_directory(Path(directory))
        self.maxsize = maxsize
        self.image_options = image_options
        self.images: OrderedDict[str, _MappedImage] = OrderedDict()
        self._images_lock = Lock()
        with file_lock(self.directory / ".prune.lock", exclusive=True):
            with open(self.directory / ".revisions", "a+b") as index:
                size = _STRIPE_COUNT * 8
                if os.fstat(index.fileno()).st_size == 0:
                    index.truncate(size)
                    index.flush()
                self._index = mmap(index.fileno(), size, access=ACCESS_WRITE)
        self._revisions = memoryview(self._index).cast("Q")
        self._stop = Event()
        self._sweeper = Thread(target=_sweep, args=(ref(self), self._stop), daemon=True)
        self._sweeper.start()

    def close(self) -> None:
        if self._stop.is_set():
            return
        self._stop.set()
        self._sweeper.join()
        for entry in self.images.values():
            entry.unmap()
        self.images.clear()
        self._revisions.release()
        self._index.close()

    @staticmethod
    def _stripe(marker: str | Path) -> int:
        name = os.path.basename(marker).casefold().encode()
        return int.from_bytes(blake2b(name, digest_size=2).digest(), "big") % _STRIPE_COUNT

    def _writer_pin(self, stripe: int, locks: ExitStack) -> None:
        # The revision changes before a writer touches disk. On Windows the
        # exclusive pin also waits for other workers to unmap the old files.
        self._revisions[stripe] = (self._revisions[stripe] + 1) % (1 << 64)
        self._unmap_invalidated()
        if _PIN_MAPPINGS:
            locks.enter_context(file_lock(self.directory / f".pin-{stripe:03x}.lock", exclusive=True))

    def _unmap_invalidated(self) -> None:
        with self._images_lock:
            entries = tuple(self.images.items())
        for filename, entry in entries:
            if entry.revision != self._revisions[entry.stripe] and entry.guard.acquire(False):
                try:
                    with self._images_lock:
                        if self.images.get(filename) is entry:
                            del self.images[filename]
                    entry.unmap()
                finally:
                    entry.guard.release()

    @contextmanager
    def open(self, filename: str) -> Iterator[Tiled]:
        entry = self.images.get(filename)
        if entry is not None:
            with entry.guard:
                if (entry.revision == self._revisions[entry.stripe]
                        and monotonic() < entry.expires):
                    yield entry.tiled
                    return
        with self._open_disk(filename) as tiled:
            yield tiled

    @contextmanager
    def _open_disk(self, filename: str) -> Iterator[Tiled]:
        marker = get_object_filename(filename, self.directory)
        stripe = self._stripe(marker)
        lock = self.directory / f".image-{stripe:03x}.lock"
        built = False
        try:
            with ExitStack() as locks:
                locks.enter_context(file_lock(lock, exclusive=False))
                try:
                    entry = self._read(filename, marker, stripe)
                    if entry is None:
                        locks.close()
                        locks.enter_context(file_lock(lock, exclusive=True))
                        # Another worker may have built the image while we waited.
                        entry = self._read(filename, marker, stripe)
                        if entry is None:
                            source = os.stat(filename)
                            with ExitStack() as pin:
                                self._writer_pin(stripe, pin)
                                tiled = pickledTiled(
                                    filename, cache_dir=self.directory, **self.image_options
                                )
                            entry = self._remember(filename, stripe, tiled, os.stat(marker), source)
                            built = True
                except ImageBuildLimitError:
                    raise
                except Exception as error:
                    raise ImageCacheError(str(error)) from error
                with entry.guard:
                    yield entry.tiled
        finally:
            if built:
                try:
                    self.prune()
                except OSError:
                    logging.getLogger("uvicorn.error").warning(
                        "Could not trim the image cache", exc_info=True
                    )

    def _remember(self, filename: str, stripe: int, tiled: Tiled,
                  state: os.stat_result, source: os.stat_result) -> _MappedImage:
        self._forget(filename)
        with ExitStack() as pin:
            if _PIN_MAPPINGS:
                pin.enter_context(file_lock(self.directory / f".pin-{stripe:03x}.lock", exclusive=False))
            # Open both files under the disk lock. Keep their mapped storage
            # and use normal ndarray slices without the memmap subclass hooks.
            try:
                tiled.data = tiled.get_data().view(np.ndarray)
                tiled.tiles = tiled.get_tiles().view(np.ndarray)
            except Exception:
                tiled.__dict__.pop("data", None)
                tiled.__dict__.pop("tiles", None)
                raise
            entry = _MappedImage(tiled, self._signature(state, source), stripe,
                                 self._revisions[stripe], monotonic() + _VALIDATE_INTERVAL,
                                 pin.pop_all())
        with self._images_lock:
            self.images[filename] = entry
            oldest = self.images.popitem(last=False)[1] if len(self.images) > self.maxsize else None
        if oldest is not None:
            with oldest.guard:
                oldest.unmap()
        return entry

    def _forget(self, filename: str) -> None:
        with self._images_lock:
            entry = self.images.pop(filename, None)
        if entry is not None:
            with entry.guard:
                entry.unmap()

    @staticmethod
    def _signature(state: os.stat_result, source: os.stat_result) -> tuple[int, ...]:
        return (state.st_ino, state.st_mtime_ns, *Tiled.source_signature(source))

    def _read(self, filename: str, marker: str, stripe: int) -> _MappedImage | None:
        source = os.stat(filename)
        try:
            state = os.stat(marker)
        except FileNotFoundError:
            self._forget(filename)
            return None
        entry = self.images.get(filename)
        if (entry is None or entry.revision != self._revisions[stripe]
                or entry.signature != self._signature(state, source)):
            self._forget(filename)
            tiled = Tiled.load_cache(filename, marker, source, state, **self.image_options)
            if tiled is None:
                return None
            entry = self._remember(filename, stripe, tiled, state, source)
        entry.expires = monotonic() + _VALIDATE_INTERVAL
        with self._images_lock:
            self.images.move_to_end(filename)
        now = time_ns()
        if now - state.st_atime_ns >= 1_000_000_000:
            os.utime(marker, ns=(now, state.st_mtime_ns))
        return entry

    def prune(self, *, recover: bool = False, clear: bool = False) -> None:
        """Trim least-recently-used disk entries, including those from earlier runs."""
        with file_lock(self.directory / ".prune.lock", exclusive=True):
            if recover or clear:
                prefixes = {
                    candidate.name.removesuffix(suffix)
                    for candidate in self.directory.iterdir()
                    for suffix in _CACHE_DATA_SUFFIXES
                    if candidate.name.endswith(suffix)
                }
                for prefix in prefixes:
                    marker = self.directory / (prefix + ".pkl")
                    if clear or not marker.exists():
                        self._remove(marker, missing_only=not clear)
            if clear:
                return
            while True:
                entries = []
                for candidate in self.directory.glob("*.pkl"):
                    try:
                        state = candidate.stat()
                    except FileNotFoundError:
                        continue
                    entries.append((state.st_atime_ns, candidate))
                excess = len(entries) - self.maxsize
                if excess <= 0:
                    return
                for atime, marker in sorted(entries)[:excess]:
                    if not self._remove(marker, atime=atime):
                        break
                else:
                    return

    def _remove(self, marker: Path, *, atime: int | None = None,
                missing_only: bool = False) -> bool:
        stripe = self._stripe(marker)
        with ExitStack() as locks:
            locks.enter_context(file_lock(
                self.directory / f".image-{stripe:03x}.lock", exclusive=True
            ))
            if missing_only and marker.exists():
                return False
            if atime is not None:
                try:
                    if marker.stat().st_atime_ns != atime:
                        return False
                except FileNotFoundError:
                    return False
            self._writer_pin(stripe, locks)
            delTiled(get_image_filename(marker.stem), self.directory)
            return True
