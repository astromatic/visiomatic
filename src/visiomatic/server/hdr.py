"""Generate Ultra HDR JPEG tiles with a full-resolution analytic gain map."""

from __future__ import annotations

from collections.abc import Callable
import ctypes as ct
from ctypes.util import find_library
from functools import lru_cache, partial
from importlib import import_module
from math import log2
from sys import platform

import numpy as np
from simplejpeg import encode_jpeg  # type: ignore

from .transfer import GrayTransfer, grayscale_lut


# Tile intensities use units of SDR reference white.
HDR_HEADROOM = 1000.0 / 203.0
HDR_ENCODER_REQUIRED = "Ultra HDR requires imagecodecs with Ultra HDR support or libultrahdr 1.4 or newer"
_MAX_GAIN = 1.0 + HDR_HEADROOM
_GAIN_SCALE = 255.0 / log2(_MAX_GAIN)
_GAIN_QUALITY = 90

_SRGB = grayscale_lut("srgb")


class _Status(ct.Structure):
    _fields_ = [
        ("code", ct.c_int), ("has_detail", ct.c_int), ("detail", ct.c_char * 256),
    ]


class _CompressedImage(ct.Structure):
    _fields_ = [
        ("data", ct.c_void_p), ("size", ct.c_size_t), ("capacity", ct.c_size_t),
        ("gamut", ct.c_int), ("transfer", ct.c_int), ("range", ct.c_int),
    ]


_Triplet = ct.c_float * 3


class _GainMapMetadata(ct.Structure):
    # libultrahdr 1.4 extended the previous scalar fields to RGB triplets.
    _fields_ = [
        ("max_content_boost", _Triplet), ("min_content_boost", _Triplet),
        ("gamma", _Triplet), ("offset_sdr", _Triplet), ("offset_hdr", _Triplet),
        ("hdr_capacity_min", ct.c_float), ("hdr_capacity_max", ct.c_float),
        ("use_base_gamut", ct.c_int),
    ]


_METADATA = _GainMapMetadata(
    _Triplet(_MAX_GAIN, _MAX_GAIN, _MAX_GAIN), _Triplet(1, 1, 1),
    _Triplet(1, 1, 1), _Triplet(0, 0, 0), _Triplet(0, 0, 0),
    1.0, HDR_HEADROOM, 1,
)


def _check(status: _Status) -> None:
    if status.code:
        detail = status.detail.decode(errors="replace") if status.has_detail else ""
        raise RuntimeError(f"libultrahdr error {status.code}: {detail}")


def _package(lib: ct.CDLL, base_jpeg: bytes, gain_jpeg: bytes) -> bytes:
    # sRGB uses BT.709 primaries, the sRGB transfer and full range.
    base_ptr = ct.cast(ct.c_char_p(base_jpeg), ct.c_void_p)
    gain_ptr = ct.cast(ct.c_char_p(gain_jpeg), ct.c_void_p)
    base = _CompressedImage(base_ptr, len(base_jpeg), len(base_jpeg), 0, 3, 1)
    gain = _CompressedImage(gain_ptr, len(gain_jpeg), len(gain_jpeg), -1, -1, -1)
    encoder = lib.uhdr_create_encoder()
    if not encoder:
        raise RuntimeError("Could not allocate an Ultra HDR encoder")
    try:
        # UHDR_BASE_IMG is the pre-encoded JPEG rendition.
        _check(lib.uhdr_enc_set_compressed_image(encoder, ct.byref(base), 2))
        _check(lib.uhdr_enc_set_gainmap_image(encoder, ct.byref(gain), ct.byref(_METADATA)))
        _check(lib.uhdr_encode(encoder))
        result = lib.uhdr_get_encoded_stream(encoder).contents
        return ct.string_at(result.data, result.size)
    finally:
        lib.uhdr_release_encoder(encoder)


def _load_system_encoder(base: bytes, gain: bytes) -> ct.CDLL | None:
    fallback = {
        "linux": ("libuhdr.so.1",),
        "darwin": ("libuhdr.1.dylib", "libuhdr.dylib"),
        "win32": ("uhdr.dll", "libuhdr.dll"),
    }.get(platform, ())
    for name in (find_library("uhdr"), *fallback):
        if not name:
            continue
        try:
            lib = ct.CDLL(name)
            context = ct.c_void_p
            for symbol, result, args in (
                ("uhdr_create_encoder", context, ()),
                ("uhdr_release_encoder", None, (context,)),
                ("uhdr_enc_set_compressed_image", _Status,
                 (context, ct.POINTER(_CompressedImage), ct.c_int)),
                ("uhdr_enc_set_gainmap_image", _Status,
                 (context, ct.POINTER(_CompressedImage), ct.POINTER(_GainMapMetadata))),
                ("uhdr_encode", _Status, (context,)),
                ("uhdr_get_encoded_stream", ct.POINTER(_CompressedImage), (context,)),
            ):
                function = getattr(lib, symbol)
                function.restype = result
                function.argtypes = args
            # The 1.3 scalar ABI reads equal min/max headroom from this descriptor
            # and rejects it. A small encode also checks that JPEG packaging works.
            _package(lib, base, gain)
            return lib
        except (OSError, AttributeError, RuntimeError):
            continue
    return None


@lru_cache(maxsize=1)
def _load_encoder() -> Callable[[bytes, bytes], bytes] | None:
    base = encode_jpeg(np.zeros((8, 8, 3), dtype=np.uint8), colorspace="RGB")
    gain = encode_jpeg(np.zeros((8, 8, 1), dtype=np.uint8), colorspace="Gray")
    try:
        imagecodecs = import_module("imagecodecs")
        if imagecodecs.ULTRAHDR.available:
            package = partial(
                imagecodecs.ultrahdr_encode_jpeg, gamut=imagecodecs.ULTRAHDR.CG.BT_709,
                boostmin=1.0, boostmax=_MAX_GAIN, gainmap_gamma=1.0,
                offset_sdr=0.0, offset_hdr=0.0, hdr_capacity_min=1.0,
                hdr_capacity_max=HDR_HEADROOM, use_base_cg=True,
            )
            # Some builds omit Ultra HDR or expose an older packaging API.
            package(base, gain)
            return package
    except (ImportError, OSError, AttributeError, RuntimeError, TypeError, ValueError):
        pass
    lib = _load_system_encoder(base, gain)
    return partial(_package, lib) if lib is not None else None


def hdr_available() -> bool:
    """Return whether this server can package Ultra HDR JPEG tiles."""
    return _load_encoder() is not None


def encode_hdr_jpeg(
        raster: np.ndarray, quality: int, gray_transfer: GrayTransfer | None = None,
        *, preserve_sdr: bool = False,
    ) -> bytes:
    """Encode the display raster and its scalar gain map as two JPEGs."""
    package = _load_encoder()
    if package is None:
        raise RuntimeError(HDR_ENCODER_REQUIRED)
    # Use a common shoulder and gain range across tiles. At full display
    # headroom, multiplying by the gain reverses the shoulder.
    gray = raster.shape[2] == 1
    maximum = raster if gray else np.maximum(
        np.maximum(raster[:, :, :1], raster[:, :, 1:2]), raster[:, :, 2:3]
    )
    # Inverted images already use the full SDR range for faint detail.
    # Preserve that range and reserve gain for samples above reference white.
    gain = np.maximum(maximum, 1.0) if preserve_sdr else maximum + 1.0
    # Alternate grayscale curves are a contrast adjustment to the base
    # image. Its sRGB color interpretation and gain-map encoding still apply.
    table = grayscale_lut(gray_transfer) if gray and gray_transfer is not None else _SRGB
    sdr = table[np.rint((raster / gain) * 65535).astype(np.uint16)]
    gain_map = np.rint(np.log2(gain) * _GAIN_SCALE).astype(np.uint8)
    if gray:
        # HDR decoders expect a color JPEG base even for a monochrome tile.
        sdr = np.repeat(sdr, 3, axis=2)
    return package(
        encode_jpeg(sdr, quality=quality, colorspace="RGB"),
        encode_jpeg(gain_map, quality=_GAIN_QUALITY, colorspace="Gray"),
    )
