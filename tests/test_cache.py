"""
Tests for the shared image cache.
"""
# Copyright CFHT/CNRS/CEA/UParisSaclay
# Licensed under the MIT licence

from contextlib import ExitStack, closing, contextmanager
import multiprocessing
import os
from pathlib import Path
import pickle
from stat import S_IMODE
from tempfile import TemporaryDirectory
from threading import Event, Thread

from astropy.io import fits
import numpy as np
import pytest

from visiomatic.server import cache as cache_module
from visiomatic.server.cache import ImageCache, ImageCacheError
from visiomatic.server.tiled import Tiled, get_object_filename, get_tiles_filename


def write_image(path, value):
    fits.writeto(path, np.full((41, 63), value, dtype=np.float32), overwrite=True)
    return str(path)


def open_image_in_worker(directory, filename, start, readers):
    make_tiles = Tiled.make_tiles

    def count_build(tiled):
        with open(Path(directory) / "builds", "a") as log:
            print("build", file=log)
        make_tiles(tiled)

    Tiled.make_tiles = count_build
    with closing(ImageCache(directory, maxsize=2, tilesize=(16, 16), nthreads=1)) as cache:
        start.wait(timeout=20)
        # Finish the initial open (which may hold the exclusive build lock).
        with cache.open(filename) as tiled:
            assert tiled.get_pixel_values((1,), (1, 1)).values == [1.0]
        with cache.open(filename) as tiled:
            assert tiled.get_pixel_values((1,), (1, 1)).values == [1.0]
            readers.wait(timeout=20)  # Both workers can read the same image at once.


@pytest.fixture
def make_cache(tmp_path):
    with ExitStack() as cleanup:
        def create(maxsize=1):
            return cleanup.enter_context(closing(ImageCache(
                str(tmp_path), maxsize=maxsize, tilesize=(16, 16), nthreads=1
            )))
        yield create


@pytest.fixture
def expire_cache(monkeypatch):
    now = 0.0
    monkeypatch.setattr(cache_module, "monotonic", lambda: now)

    def advance():
        nonlocal now
        now += 2.0

    return advance


@pytest.mark.skipif(os.name != "posix", reason="Unix cache permissions")
def test_private_cache_is_created_and_reused(tmp_path, monkeypatch):
    directory = tmp_path / "xdg-cache" / "visiomatic"
    filename = write_image(tmp_path / "image.fits", 4)
    with closing(ImageCache(str(directory), maxsize=2, tilesize=(16, 16), nthreads=1)) as cache:
        assert S_IMODE(directory.stat().st_mode) == 0o700
        with cache.open(filename):
            pass

    directory.chmod(0o775)

    def unexpected_build(_tiled):
        pytest.fail("A trusted existing cache should be reused")

    monkeypatch.setattr(Tiled, "make_tiles", unexpected_build)
    with closing(ImageCache(str(directory), maxsize=2, tilesize=(16, 16), nthreads=1)) as reopened:
        assert S_IMODE(directory.stat().st_mode) == 0o700
        with reopened.open(filename) as tiled:
            assert tiled.get_pixel_values((1,), (1, 1)).values == [4.0]


@pytest.mark.skipif(os.name != "posix", reason="Unix cache permissions")
def test_cache_requires_trusted_directory_and_entries():
    with TemporaryDirectory(prefix="visiomatic-cache-test-", dir="/tmp") as name:
        directory = Path(name)
        directory.chmod(0o775)
        with pytest.raises(PermissionError, match="protected from other writers"):
            ImageCache(str(directory), maxsize=2)
        assert not list(directory.iterdir())

        with pytest.raises(PermissionError, match="Untrusted parent directory"):
            ImageCache(str(directory / "nested"), maxsize=2)
        assert not (directory / "nested").exists()

        directory.chmod(0o755)
        marker = directory / "image.pkl"
        marker.touch()
        marker.chmod(0o664)
        with pytest.raises(PermissionError, match="Untrusted image cache entry"):
            ImageCache(str(directory), maxsize=2)
        assert not (directory / ".revisions").exists()


@pytest.mark.skipif(os.name != "posix", reason="Unix cache permissions")
def test_cache_requires_regular_entries(tmp_path):
    directory = tmp_path / "cache"
    directory.mkdir(mode=0o700)
    target = tmp_path / "file"
    target.touch()
    (directory / ".revisions").symlink_to(target)
    with pytest.raises(PermissionError, match="Untrusted image cache entry"):
        ImageCache(str(directory), maxsize=2)
    assert target.stat().st_size == 0


def test_spawned_workers_share_cache(tmp_path):
    filename = write_image(tmp_path / "shared.fits", 1)
    ctx = multiprocessing.get_context("spawn")
    start, readers = ctx.Barrier(2), ctx.Barrier(2)
    workers = [ctx.Process(target=open_image_in_worker,
                           args=(str(tmp_path), filename, start, readers))
               for _ in range(2)]
    try:
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=30)
            assert worker.exitcode == 0
    finally:
        for worker in workers:
            if worker.is_alive():
                worker.terminate()
                worker.join(timeout=5)
    assert (tmp_path / "builds").read_text().splitlines() == ["build"]


def test_disk_eviction_invalidates_other_worker_objects(tmp_path, make_cache):
    first = write_image(tmp_path / "first.fits", 1)
    second = write_image(tmp_path / "second.fits", 2)
    first_cache = make_cache()
    second_cache = make_cache()
    marker = Path(get_object_filename(first, tmp_path))

    with first_cache.open(first) as stale:
        assert stale.get_pixel_values((1,), (1, 1)).values == [1.0]
    with second_cache.open(second):
        pass
    assert not marker.exists()
    with first_cache.open(first) as rebuilt:
        assert rebuilt is not stale
        assert rebuilt.get_pixel_values((1,), (1, 1)).values == [1.0]
    assert len(list(tmp_path.glob("*.pkl"))) == 1
    assert len(list(tmp_path.glob("*.np"))) == 2


def test_stale_and_incomplete_cache_can_be_rebuilt(tmp_path, make_cache, expire_cache):
    filename = write_image(tmp_path / "name with % and space.fits", 1)
    cache = make_cache()
    marker = Path(get_object_filename(filename, tmp_path))

    with cache.open(filename):
        pass
    before = os.stat(filename)
    write_image(Path(filename), 3)
    os.utime(filename, ns=(before.st_atime_ns, before.st_mtime_ns + 2_000_000_000))
    expire_cache()
    with cache.open(filename) as rebuilt:
        assert rebuilt.get_pixel_values((1,), (1, 1)).values == [3.0]

    marker.unlink()
    orphan = Path(get_tiles_filename(filename, tmp_path))
    cache.prune(recover=True)
    assert not orphan.exists()
    marker.write_bytes(b"partial")
    orphan.write_bytes(b"partial tiles")
    with cache.open(filename) as repaired:
        assert repaired.get_pixel_values((1,), (1, 1)).values == [3.0]
        assert repaired.get_encoded_tile(0, 0, channel=1)


def test_legacy_cache_metadata_is_reused(tmp_path, make_cache, expire_cache):
    filename = write_image(tmp_path / "legacy image.fits", 1)
    cache = make_cache()
    marker = Path(get_object_filename(filename, tmp_path))
    with cache.open(filename):
        pass
    with marker.open("rb") as stream:
        legacy = pickle.load(stream)
    del legacy._source_signature
    legacy.tiles_filename = "previous-cache-dir/tiles.np"
    with marker.open("wb") as stream:
        pickle.dump(legacy, stream)
    # Legacy entries rely on the metadata timestamp, which can tie on Windows.
    source = os.stat(filename)
    os.utime(marker, ns=(source.st_mtime_ns + 1_000_000_000,) * 2)
    expire_cache()
    with cache.open(filename) as loaded:
        assert not hasattr(loaded, "_source_signature")
        assert loaded.get_encoded_tile(0, 0, channel=1)


def test_failed_build_releases_lock_and_allows_retry(tmp_path, make_cache):
    path = tmp_path / "retry.fits"
    path.write_text("Invalid FITS")
    filename = str(path)
    cache = make_cache()
    with pytest.raises(ImageCacheError):
        with cache.open(filename):
            pytest.fail("Opened an invalid FITS file")
    assert not list(tmp_path.glob("*.pkl"))
    write_image(path, 2)
    with cache.open(filename) as tiled:
        assert tiled.get_pixel_values((1,), (1, 1)).values == [2.0]
    cache.prune(clear=True)
    assert not list(tmp_path.glob("*.pkl"))
    assert not list(tmp_path.glob("*.np"))


def test_warm_reads_reuse_mappings_without_opening_disk_cache(tmp_path, make_cache, monkeypatch):
    filename = write_image(tmp_path / "warm.fits", 4)
    cache = make_cache()
    with cache.open(filename) as first:
        data_id = id(first.get_data())
        tiles_id = id(first.get_tiles())

    def unexpected_open(_filename):
        pytest.fail("Warm read went through the disk cache")

    monkeypatch.setattr(cache, "_open_disk", unexpected_open)
    with cache.open(filename) as cached:
        assert id(cached.get_data()) == data_id
        assert id(cached.get_tiles()) == tiles_id
        assert cached.get_tiles()[0, 0, 0, 0] == 4


def test_eviction_waits_for_pinned_reader(tmp_path, make_cache, monkeypatch):
    # Exercise the Windows mapping lease protocol on POSIX as well.
    monkeypatch.setattr(cache_module, "_PIN_MAPPINGS", True)
    first = write_image(tmp_path / "active.fits", 4)
    second = write_image(tmp_path / "replacement.fits", 9)
    reader, writer = make_cache(), make_cache()
    marker = Path(get_object_filename(first, tmp_path))
    stripe = reader._stripe(marker)
    pin_attempted = Event()
    finished = Event()
    file_lock = cache_module.file_lock

    @contextmanager
    def watch_pin(filename, exclusive):
        if filename.name == f".pin-{stripe:03x}.lock" and exclusive:
            pin_attempted.set()
        with file_lock(filename, exclusive):
            yield

    def replace():
        with writer.open(second):
            pass
        finished.set()

    # Populate the first entry before watching for an eviction.
    with reader.open(first):
        pass
    monkeypatch.setattr(cache_module, "file_lock", watch_pin)
    building = Thread(target=replace, daemon=True)
    with reader.open(first) as tiled:
        building.start()
        assert pin_attempted.wait(10)
        assert not finished.wait(0.1)
        assert tiled.get_tiles()[0, 0, 0, 0] == 4

    building.join(10)
    assert finished.is_set()
    assert not marker.exists()
    assert not Path(get_tiles_filename(first, tmp_path)).exists()
