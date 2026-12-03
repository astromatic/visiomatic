"""
Image tiling module
"""
# Copyright CFHT/CNRS/SorbonneU/CEA/UParisSaclay
# Licensed under the MIT licence

from __future__ import annotations

import glob, math, pickle
from concurrent.futures import ThreadPoolExecutor
from functools import cached_property
from hashlib import sha256

from methodtools import lru_cache #type: ignore
from math import isnan
from os import PathLike, fsencode, path, replace, stat, stat_result, unlink
from shutil import disk_usage
from sys import modules
from typing import Any, List, NamedTuple, Sequence, Tuple
from urllib.parse import quote, unquote

import numpy as np
import cv2

from astropy.io import fits #type: ignore
from joblib import Parallel, delayed, effective_n_jobs  #type: ignore
from pydantic import BaseModel
from simplejpeg import encode_jpeg  #type: ignore
from skimage.draw import line
from tiler import Merger, Tiler #type: ignore

from .. import package
from .image import Image, ImageModel
from .config import override, settings
from .hdr import HDR_HEADROOM, encode_hdr_jpeg, hdr_available
from .transfer import GrayTransfer, grayscale_lut, grayscale_transfer, srgb_to_linear

MAX_PROFILE_SAMPLES = 65_536
MAX_PROFILE_VALUES = 262_144
_PROFILE_COORDINATES = np.iinfo(np.intp)


def _lsb_palette() -> np.ndarray:
    """Map default display levels back to clipped MADs above the sky."""
    level = np.arange(256) / 255.0
    above_sky = 402.0 * level ** 2.2 - 2.0
    dark = -np.expm1(-np.maximum(2.0 - above_sky, 0.0) / 2.7)
    bright = np.arcsinh(np.maximum(above_sky - 2.0, 0.0) / 5.0) / np.arcsinh(398.0 / 5.0)
    gray = np.rint(255.0 * (dark + bright)).astype(np.uint8)
    # Anchor black at the palette entry selected for sky + 2 MAD.
    gray[31] = 0
    return np.repeat(gray[:, None, None], 3, axis=2)


colordict: dict[str, int | np.ndarray] = {
    'grey': cv2.COLORMAP_BONE, # equivalent to grayscale
    'lsb': _lsb_palette(),
    'jet': cv2.COLORMAP_JET,
    'cold': cv2.COLORMAP_COOL, # cold actually corresponds to COOL
    'cool': cv2.COLORMAP_COOL,
    'hot': cv2.COLORMAP_HOT
}



# Convert the existing sRGB palettes once for display-linear HDR rendering.
_linear_palette = np.arange(256, dtype=np.uint8).reshape(256, 1)
# Linear RGB at maximum headroom, before scaling by highlight intensity.
_highlight_colors = {
    'jet': (1.0, 0.85, 0.35),  # dark red through orange to pale yellow
    'cool': (1.0, 0.55, 1.0),  # magenta to pale pink
    'lsb': (1.0, 1.0, 1.0),
    'hot': (1.0, 1.0, 1.0),    # white throughout the highlights
}
hdr_colormaps = {}
for _name, _code in colordict.items():
    if _name == 'grey':
        continue
    _rgb = cv2.applyColorMap(_linear_palette, _code)[:, 0, ::-1].astype(np.float32) / 255.0
    hdr_colormaps[_name] = np.vstack((
        srgb_to_linear(_rgb), np.asarray(_highlight_colors['cool' if _name == 'cold' else _name], dtype=np.float32)
    ))


def _hdr_colormap(name: str, tone: np.ndarray, headroom: np.ndarray) -> np.ndarray:
    """Interpolate the SDR palette and its highlight extension in linear light."""
    # Indices 0 through 255 are the original colors. The final interval spans
    # the full HDR range, starting at the same endpoint in either polarity.
    position = 255.0 * tone + (headroom - 1.0) / (HDR_HEADROOM - 1.0)
    lower = np.minimum(position.astype(np.intp), 255)
    fraction = (position - lower).astype(np.float32)[..., None]
    palette = hdr_colormaps[name]
    start = palette[lower]
    return (start + fraction * (palette[lower + 1] - start)) * headroom[..., None]


class ImageBuildLimitError(ValueError):
    """An image exceeds the resources available for its cache build."""


class PixelValueModel(BaseModel):
    """
    Pydantic model class for VisiOmatic pixel values.

    Parameters
    ----------
    values: list[float | None]
        Pixel values.
    """
    values: list[float | None]



class PixelModel(BaseModel):
    """
    Pydantic model class for pixels.

    Parameters
    ----------
    x: int
        x coordinate of the pixel.
    y: int
        y coordinate of the pixel.
    values: list[float, None]
        Pixel values.
    """
    x: int
    y: int
    values: list[float | None]



class ProfileModel(BaseModel):
    """
    Pydantic model class for VisiOmatic profiles.

    Parameters
    ----------
    profile: list[PixelModel]
        List of pixel models.
    """
    profile: list[PixelModel]



class TiledModel(BaseModel):
    """
    Pydantic tiled model class.

    Parameters
    ----------
    type: str
        Name of the web service.
    version: str
        Version of the web service.
    image_id: str
        Stable identifier for the image path, used by client-side bookmarks.
    full_size: List[int]
        Full raster size, FITS style (x comes first).
    tile_size: List[int]
        Tile size, FITS style.
    tile_levels: int
        Number of levels in the image pyramid.
    channels: int
        Number of channels.
    bits_per_channel: int 
        Number of bits per pixel.
    brightness:  float
        Relative tile brightness (black level).
    contrast:  float
        Relative tile contrast.
    color_saturation:  float
        Tile color saturation.
    gamma: float
        Tile display gamma.
    quality: int
        JPEG quality (0-100).
    hdr_available: bool
        Whether the server can encode Ultra HDR JPEG tiles.
    gray_transfer_available: bool
        Whether the server accepts the grayscale transfer option.
    header: dict
        Image header keyword/value pairs.
    images: List[ImageModel]
        List of image model objects.
    """
    type: str
    version: str
    image_name: str
    image_id: str
    object_name: str
    full_size: Tuple[int, ...]
    tile_size: Tuple[int, ...]
    tile_levels: int
    channels: int
    bits_per_channel: int
    brightness: float
    contrast: float
    color_saturation: float
    gamma: float
    quality: int
    hdr_available: bool = False
    gray_transfer_available: bool = True
    sky_contrast_available: bool = True
    header: dict
    images: List[ImageModel]



class Tiled(object):
    """
    Class for the tiled image pyramid to be visualized.
    
    Parameters
    ----------
    filename: str | ~pathlib.Path,
        Path to the image.
    extnum: int, optional
        Extension number (for Multi-Extension FITS files).
    tilesize: tuple[int, int], optional
        shape of the served tiles.
    minmax: tuple[float, float], optional
        Intensity cuts of the served tiles.
    brightness:  float, optional
        Relative tile black level of the served tiles.
    contrast:  float, optional
        Relative tile contrast of the served tiles.
    color_saturation:  float, optional
        Default color saturation of the served tiles.
    gamma: float, optional
        Display gamma of the served tiles.
    nthreads: int, optional
        Number of compute threads for parallelized operations.
    max_image_cache_bytes: int, optional
        Per-image limit for estimated decoded bytes and output array bytes.
    """
    def __init__(
            self,
            filename: str,
            extnum : int | None = None,
            tilesize : Tuple[int, int] = (256,256),
            minmax : Tuple[int, int] | None = None,
            brightness : float | None = None,
            contrast : float | None = None,
            color_saturation: float | None = None,
            gamma : float | None = None,
            quality: int | None = None,
            max_region_tile_count: int | None = None,
            nthreads : int | None = None,
            cache_dir: str | PathLike | None = None,
            max_image_cache_bytes: int | None = None):

        self.filename = path.abspath(filename)
        self.image_name = path.basename(filename)
        self._source_signature = self.source_signature(stat(self.filename))
        self.data_filename = get_data_filename(self.filename, cache_dir)
        self.tiles_filename = get_tiles_filename(self.filename, cache_dir)
        self.max_region_tile_count = override(
            "max_region_tile_count",
            max_region_tile_count
        )
        self.nthreads = nthreads or (
            settings["thread_count"] if 'sphinx' not in modules else 4
        )
        byte_limit = override("max_image_cache_bytes", max_image_cache_bytes)
        try:
            hdus = fits.open(self.filename, mode='denywrite')
        except Exception:
            raise FileNotFoundError(f"Cannot open {filename}") from None
        try:
            with hdus:
                # Inspect image shapes before Astropy constructs any pixel arrays.
                selected = hdus if extnum is None else [hdus[extnum]]
                image_hdus = []
                decoded_bytes = 0
                for hdu in selected:
                    if (not isinstance(hdu, (fits.PrimaryHDU, fits.ImageHDU, fits.CompImageHDU))
                            or isinstance(hdu, fits.GroupsHDU)):
                        continue
                    shape = hdu.shape
                    if len(shape) < 2 or any(axis <= 0 for axis in shape):
                        continue
                    # Scaling can widen the decoded dtype. Budget up to 64 bits per pixel.
                    decoded_bytes += math.prod(int(axis) for axis in shape) * 8
                    if decoded_bytes > byte_limit:
                        raise ImageBuildLimitError(
                            f"Decoded FITS image data would exceed the {byte_limit:,}-byte build limit."
                        )
                    image_hdus.append(hdu)
                if not image_hdus:
                    raise LookupError(f"No 2D+ data found in {filename}")
                self.images = Parallel(n_jobs=self.nthreads, prefer="threads")(
                    delayed(Image)(hdu) for hdu in image_hdus
                )
                self.nimages = len(self.images)
                self.nchannels = self.images[0].data.shape[0]
                self.cmix = np.ones((3, self.nchannels), dtype=np.float32)
                self.tile_shape = (self.nchannels, tilesize[0], tilesize[1])
                self.make_mosaic(self.images, max_image_cache_bytes=byte_limit)
            for image in self.images:
                del image.data
            del selected, image_hdus, hdu, hdus
            self.object_name = self.header.get("OBJECT", "")
            self.brightness = override("brightness", brightness)
            self.contrast = override("contrast", contrast)
            self.color_saturation = override("color_saturation", color_saturation)
            self.gamma = override("gamma", gamma)
            self.quality = override("quality", quality)
            self.maxfac = 1.0e30
            self.make_tiles()
            self.nbytes = self.tiles.nbytes + self.data.nbytes
        finally:
            self.__dict__.pop("tiles", None)
            self.__dict__.pop("data", None)
        # Publish the metadata only once both mapped arrays are complete.
        marker = get_object_filename(self.filename, cache_dir)
        temporary_marker = marker + ".tmp"
        try:
            with open(temporary_marker, "wb") as f:
                pickle.dump(self, f, protocol=5)
                self.nbytes += f.tell()
            replace(temporary_marker, marker)
        finally:
            try:
                unlink(temporary_marker)
            except FileNotFoundError:
                pass


    @staticmethod
    def source_signature(source: stat_result) -> tuple[int, int, int, int]:
        return (source.st_dev, source.st_ino, source.st_size, source.st_mtime_ns)


    @classmethod
    def load_cache(cls, filename: str, marker: str, source: stat_result,
                   state: stat_result, **kwargs) -> Tiled | None:
        """Open a complete cache entry, including entries from earlier versions."""
        try:
            with open(marker, "rb") as f:
                tiled = pickle.load(f)
            if getattr(tiled, "_source_signature", None) is None:
                if state.st_mtime_ns <= source.st_mtime_ns:
                    return None
            elif tiled._source_signature != cls.source_signature(source):
                return None
            tiled.filename = filename
            tiled.data_filename = marker[:-4] + ".data.np"
            tiled.tiles_filename = marker[:-4] + ".tiles.np"
            if (path.getsize(tiled.data_filename) != math.prod(tiled.shape) * 4
                    or path.getsize(tiled.tiles_filename) != tiled.ntiles * math.prod(tiled.tile_shape) * 4):
                return None
        except (FileNotFoundError, EOFError, pickle.UnpicklingError, AttributeError):
            return None
        tiled.nbytes += state.st_size
        for key in ("brightness", "contrast", "color_saturation", "gamma", "quality"):
            setattr(tiled, key, override(key, kwargs.get(key)))
        return tiled


    def compute_nlevels(self) -> int:
        """
        Return the number of image resolution levels.
        
        Returns
        -------
        nlevels: int
            Number of image resolution levels in the pyramid.
        """
        return max(
            ((self.shape[1] - 1) // self.tile_shape[1]).bit_length() + 1,
            ((self.shape[2] - 1) // self.tile_shape[2]).bit_length() + 1
        )


    def compute_grid_shape(self, level: int=0) -> Tuple[int, int, int]:
        """
        Return the number of tiles per axis at a given image resolution level.
        
        Returns
        -------
        shape: tuple[int, int, int]
            Number of tiles.
        """
        return (
            self.shape[0],
            ((self.shape[1] >> level) - 1) // self.tile_shape[1] + 1,
            ((self.shape[2] >> level) - 1) // self.tile_shape[2] + 1
        )


    def compute_tile_bordershape(self, level=0) -> Tuple[int, int, int]:
        """
        Return the border shape of tiles at a given image resolution level.
        
        Returns
        -------
        shape: tuple[int, int, int]
            Border shape.
        """
        return (
            self.tile_shape[0],
            ((self.shape[1] - 1) >> level) % self.tile_shape[1] + 1,
            ((self.shape[2] - 1) >> level) % self.tile_shape[2] + 1
        )


    def get_model(self) -> TiledModel:
        """
        Return a Pydantic model of the tiled object.
        
        Returns
        -------
        model: TiledModel
            Pydantic model instance of the tiled object
        """
        return TiledModel(
            type=package.name,
            version="3.0",
            image_name=self.image_name,
            image_id=sha256(fsencode(path.normcase(self.filename))).hexdigest(),
            object_name=self.object_name,
            full_size=self.shape[2:0:-1],
            tile_size=self.tile_shape[2:0:-1],
            tile_levels=self.nlevels,
            channels=self.shape[0],
            bits_per_channel=32,
            brightness=self.brightness,
            contrast=self.contrast,
            color_saturation=self.color_saturation,
            gamma=self.gamma,
            quality=self.quality,
            hdr_available=hdr_available(),
            header=dict(self.header.items()),
            images=[image.get_model() for image in self.images]
        )


    def _prepare_pyramid(self, byte_limit: int) -> None:
        self.nlevels = self.compute_nlevels()
        grids = [self.compute_grid_shape(level) for level in range(self.nlevels)]
        counts = [rows * cols for _, rows, cols in grids]
        self.ntiles = sum(counts)
        cache_bytes = 4 * (math.prod(self.shape) + self.ntiles * math.prod(self.tile_shape))
        if cache_bytes > byte_limit:
            raise ImageBuildLimitError(
                f"The mosaic and tile pyramid would exceed the {byte_limit:,}-byte build limit."
            )
        if max(self.ntiles, self.nchannels) > np.iinfo(np.int32).max:
            raise ImageBuildLimitError("The tile pyramid exceeds the supported index range.")
        if cache_bytes > disk_usage(path.dirname(self.data_filename)).free:
            raise ImageBuildLimitError("The image cache has insufficient free disk space for this image.")

        self.shapes = np.asarray(grids, dtype=np.int32)
        self.counts = np.asarray(counts, dtype=np.int64)
        self.border_shapes = np.asarray(
            [self.compute_tile_bordershape(level) for level in range(self.nlevels)],
            dtype=np.int32,
        )


    def make_mosaic(self, images: List[Image], *, max_image_cache_bytes: int | None = None) -> None:
        """
        Stitch together several images to make a mosaic
        
        Parameters
        ----------
        images: list[Image]
            list of input images.
        """
        x = [image.detsec[0] for image in images] \
            + [image.detsec[1] for image in images]
        y = [image.detsec[2] for image in images] \
            + [image.detsec[3] for image in images]
        if None in x or None in y:
            pass
        else:
            # Compute the chip corner position in the mosaic, Python style
            start = (min(y) - 1, min(x) -1)
            # Compute the mosaic shape
            shape = (self.nchannels, max(y) - start[0],  max(x) - start[1])
            self.shape = shape
            self._prepare_pyramid(override("max_image_cache_bytes", max_image_cache_bytes))
            for image in images:
                image.compute_geometry(start, shape)
            self.data = np.memmap(
                self.data_filename,
                dtype=np.float32,
                mode='w+',
                shape=shape
            )
            for image in images:
                try:
                    self.data[image.detslice] = image.data[image.dataslice]
                except:
                    raise IndexError(
                        "Inconsistent DETSEC and/or DATASEC values"
                    )
            self.minmax =  np.median(
                np.array([image.minmax for image in images]),
                axis=0
            )
            self.bitdepth = images[0].bitdepth
            self.header = self.make_header()
            self.data.flush()


    def make_header(self) -> fits.header:
        """
        Generate a FITS header with a global WCS for the mosaic.

        Returns
        -------
        header: ~astropy.io.fits.Header
            FITS header for the mosaic.
        """
        images = self.images
        image = images[0]
        header = image.header.copy()
        # Update parameters so that they apply to the mosaic
        header["NAXIS1"] = self.shape[2]
        header["NAXIS2"] = self.shape[1]
        header["NAXIS3"] = self.shape[0]
        datainfo = image.datasliceinfo
        detinfo = image.detsliceinfo
        crpix1 = header.get("CRPIX1", 1)
        crpix2 = header.get("CRPIX2", 1)
        header["CRPIX1"] = detinfo[0][0] \
            + detinfo[0][2] * (crpix1 - datainfo[0][0]);
        header["CRPIX2"] = detinfo[1][0] \
            + detinfo[1][2] * (crpix2 - datainfo[1][0]);
        # Recover CD matrix, possibly from obsolete WCS parameters
        if "CD1_1" in header:
            cd1_1 = header.get("CD1_1", 1.0)
            cd1_2 = header.get("CD1_2", 0.0)
            cd2_1 = header.get("CD2_1", 0.0)
            cd2_2 = header.get("CD2_2", 1.0)
        else:
            cdelt1 = header.get("CDELT1", 1.0)
            cdelt2 = header.get("CDELT2", 1.0)
            if "PC1_1" in header:
                cd1_1 = header.get("PC1_1", 1.0) * cdelt1
                cd1_2 = header.get("PC1_2", 0.0) * cdelt1
                cd2_1 = header.get("PC2_1", 0.0) * cdelt2
                cd2_2 = header.get("PC2_2", 1.0) * cdelt2
            elif "PC001001" in header:
                cd1_1 = header.get("PC001001", 1.0) * cdelt1
                cd1_2 = header.get("PC001002", 0.0) * cdelt1
                cd2_1 = header.get("PC002001", 0.0) * cdelt2
                cd2_2 = header.get("PC002002", 1.0) * cdelt2
            elif "CROTA2" in header:
                crota2 = math.radians(header.get("CROTA2", 0.0))
                ccrota2 = math.cos(crota2)
                scrota2 = math.sin(crota2)
                cd1_1 = cdelt1 * ccrota2
                cd1_2 = -cdelt1 * scrota2
                cd2_1 = cdelt2 * scrota2
                cd2_2 = cdelt2 * ccrota2
            else:
                cd1_1 = cdelt1
                cd1_2 = 0.
                cd2_1 = 0.
                cd2_2 = cdelt2
        header["CD1_1"] = detinfo[0][2] * cd1_1;
        header["CD1_2"] = detinfo[1][2] * cd1_2;
        header["CD2_1"] = detinfo[0][2] * cd2_1;
        header["CD2_2"] = detinfo[1][2] * cd2_2;
        # Remove obsolete headers to avoid confusion
        del header["CDELT?"], header["CROTA?"], \
            header["PC?_?"], header["PC0??0??"]
        return header


    def get_iipheaderstr(self) -> str:
        """
        Generate an IIP image header.
        
        Returns
        -------
        header: str
            IIP image header.
        """
        string = "IIP:1.0\n"
        string += f"Max-size:{self.shape[2]} {self.shape[1]}\n"
        string += f"Tile-size:{self.tile_shape[1]} {self.tile_shape[2]}\n"
        string += f"Resolution-number:{self.nlevels}\n"
        string += f"Bits-per-channel:{self.bitdepth}\n"
        string += f"Min-Max-sample-values:{self.minmax[:,0]} {self.minmax[:,1]}\n"
        string2 = self.header.tostring()
        string += f"subject/{len(string2)}:{string2}"
        return string


    @cached_property
    def _contrast_background(self) -> np.ndarray:
        """Combine per-detector sky estimates already stored in the image cache."""
        levels = np.ma.masked_invalid([image.background_level for image in self.images])
        return np.ma.median(levels, axis=0).filled(np.nan)


    def convert_tile(
            self,
            tile: np.ndarray,
            channel: int | None = None,
            minmax: Tuple[Tuple[int, float, float], ...] | None = None,
            mix: Tuple[Tuple[int, float, float, float], ...] | None = None,
            brightness: float | None = None,
            contrast: float | None = None,
            gamma: float | None = None,
            colormap: str = 'grey',
            invert: bool = False,
            hdr: bool = False,
            gray_transfer: GrayTransfer | None = None,
            sky_contrast: bool = False) -> np.ndarray:
        """
        Process the dynamic range of a tile.
        
        Parameters
        ----------
        tile:  ~numpy.ndarray
            Input tile.
        channel: int, optional
            Image channel
        minmax: list[float, float], optional
            Tile intensity cuts.
        mix: list[int, float, float, float], optional
            Tile slice RGB colors.
        brightness:  float, optional
            Relative tile brightness (black level).
        contrast:  float, optional
            Relative tile contrast.
        gamma:  float, optional
            Inverse tile display gamma.
        colormap: str, optional
            Colormap: 'grey' (default), 'lsb', 'jet', 'cold', or 'hot'.
        invert: bool, optional
            Invert the colormap.
        hdr: bool, optional
            Return display-linear samples with HDR headroom.
        gray_transfer: str, optional
            Contrast curve for SDR grayscale samples.

        Returns
        -------
        raster: ~numpy.ndarray
            Processed tile image raster.
        """
        if brightness is None:
            brightness = self.brightness
        if contrast is None:
           contrast = self.contrast
        if gamma is None:
           gamma = self.gamma
        invgamma = 1./gamma if gamma > 0.01 else 0.01
        gray_mix = False
        # The legacy lower-cut pivot also scales the brightness offset.
        offset = 0.01 * brightness * (1.0 if sky_contrast else contrast)
        if channel is not None:
            # Mono mode
            chan = channel - 1
            cminmax = minmax[0][1:] \
                if minmax is not None and int(minmax[0][0]) == channel \
                else self.minmax[chan]
            fac = cminmax[1] - cminmax[0]
            fac = contrast / fac if fac > 0. else self.maxfac
            if sky_contrast and contrast != 1.0 and cminmax[1] > cminmax[0]:
                sky = self._contrast_background[chan]
                if np.isfinite(sky):
                    offset += (1.0 - contrast) * (sky - cminmax[0]) / (cminmax[1] - cminmax[0])
            ctile = np.nan_to_num(
                tile[chan] - cminmax[0], nan=0., copy=False
            ) * fac + offset
        else:
            # Color mode
            cminmax = self.minmax
            if minmax:
                cminmax = cminmax.copy()
                iminmax = np.array(minmax, dtype=int)[:, 0] - 1
                cminmax[iminmax] = np.array(minmax, dtype=np.float32)[:, 1:]
            fac = cminmax[:,1] - cminmax[:,0]
            if sky_contrast and contrast != 1.0:
                sky = self._contrast_background
                pivot = np.divide(sky - cminmax[:,0], fac, out=np.zeros_like(fac),
                                  where=(fac > 0) & np.isfinite(sky))
                offset = offset + ((1.0 - contrast) * pivot)[:, None, None]
       	    fac[fac <= 0] = self.maxfac
            fac = (contrast / fac).reshape(self.nchannels, 1, 1)
            ctile = np.nan_to_num(
                tile - cminmax[:,0].reshape(self.nchannels, 1, 1),
                nan=0.,
                copy=False
            ) * fac + offset
            cmix = self.cmix
            if mix is not None:
                cmix = cmix.copy()
                indices = np.arange(self.nchannels, dtype=np.float32)
                imix = np.array(mix, dtype=int)[:, 0] - 1
                npmix = np.array(mix, dtype=np.float32)[:, 1:]
                cmix[0] = np.interp(indices, imix, npmix[:, 0]) * 3 / self.nchannels
                cmix[1] = np.interp(indices, imix, npmix[:, 1]) * 3 / self.nchannels
                cmix[2] = np.interp(indices, imix, npmix[:, 2]) * 3 / self.nchannels
            # Equal RGB weights give the same intensity in every output plane.
            if (gray_transfer is not None and np.array_equal(cmix[0], cmix[1])
                    and np.array_equal(cmix[0], cmix[2])):
                gray_mix = True
                cmix = cmix[:1]
            ctile = (
                cmix @ ctile.reshape(
                    ctile.shape[0],
                    ctile.shape[1] * ctile.shape[2]
                )
            ).T.reshape(tile.shape[1], ctile.shape[2], cmix.shape[0]).copy()
        grayscale = gray_mix or (channel is not None and colormap == 'grey')
        if hdr:
            # Keep the default gamma as the reference for display-linear HDR.
            exponent = 2.2 * invgamma
            linear_limit = HDR_HEADROOM ** (1.0 / exponent)
            if invert:
                # Invert display levels as in SDR. Inverting the linear sky
                # samples first would compress faint tones near white.
                headroom = np.fmax(1.0 - ctile, 1.0)
                np.minimum(headroom, linear_limit, out=headroom)
                np.power(headroom, exponent, out=headroom)
                np.fmin(ctile, 1.0, out=ctile)
                np.maximum(ctile, 0.0, out=ctile)
                if gray_transfer is not None and grayscale:
                    tone = grayscale_transfer(np.power(ctile, exponent), gray_transfer)
                else:
                    tone = np.power(ctile, invgamma)
                if channel is not None:
                    if colormap != 'grey':
                        return _hdr_colormap(colormap, 1.0 - tone, headroom)
                    tone, headroom = tone[:, :, np.newaxis], headroom[:, :, np.newaxis]
                return srgb_to_linear(1.0 - tone) * headroom

            np.fmax(ctile, 0.0, out=ctile)
            np.minimum(ctile, linear_limit, out=ctile)
            if exponent != 1.0:
                np.power(ctile, exponent, out=ctile)
            if channel is not None:
                if colormap == 'grey':
                    return ctile[:, :, np.newaxis]
                tone = np.power(np.minimum(ctile, 1.0), 1.0 / 2.2)
                return _hdr_colormap(colormap, tone, np.maximum(ctile, 1.0))
            return ctile

        if gray_transfer is not None and grayscale:
            table = grayscale_lut(gray_transfer, 2.2 * invgamma)
            np.fmax(ctile, 0.0, out=ctile)
            np.minimum(ctile, 1.0, out=ctile)
            ctile *= 65535
            np.rint(ctile, out=ctile)
            ctile = table[ctile.astype(np.intp)]
        else:
            np.clip(ctile, 0.0, 1.0, out=ctile)
            ctile = (255.49 * np.power(ctile, invgamma)).astype(np.uint8)
        if invert:
            ctile = 255 - ctile
        if channel is not None:
            if colormap == 'grey':
                return ctile[:, :, np.newaxis]
            return cv2.cvtColor(cv2.applyColorMap(ctile, colordict[colormap]), cv2.COLOR_BGR2RGB)
        return np.repeat(ctile, 3, axis=2) if gray_mix else ctile


    def make_tiles(self) -> None:
        """
        Generate all tiles from the image.
        """
        self.tiles_start = np.zeros(self.nlevels, dtype=np.int32)
        self.tiles_end = np.cumsum(self.counts, dtype=np.int32)
        self.tiles_start[1:] = self.tiles_end[:-1]
        channels, height, width = self.tile_shape
        self.tiles = np.memmap(
            self.tiles_filename, dtype=np.float32, mode="w+",
            shape=(self.ntiles, *self.tile_shape),
        )
        image = np.flip(self.data, axis=1)
        full_cols, border = divmod(image.shape[2], width)
        full_width = full_cols * width
        base = self.tiles[:self.tiles_end[0]].reshape(
            self.shapes[0, 1], self.shapes[0, 2], channels, height, width
        )

        def copy_row(row: int) -> None:
            stripe = image[:, row * height:(row + 1) * height]
            rows = stripe.shape[1]
            base[row, :full_cols, :, :rows] = stripe[:, :, :full_width].reshape(
                channels, rows, full_cols, width
            ).transpose(2, 0, 1, 3)
            if border:
                base[row, full_cols, :, :rows, :border] = stripe[:, :, full_width:]
                base[row, full_cols, :, :rows, border:] = 0
            base[row, :, :, rows:] = 0

        def reduce_row(row: int) -> None:
            # Retain the float64 work buffer used by INTER_AREA to preserve
            # the original results, including rounding at lower resolutions.
            scratch = np.empty((2 * height, 2 * width), dtype=np.float64)
            reduced = np.empty((height, width), dtype=np.float64)
            for col, output in enumerate(current[row]):
                for channel in range(channels):
                    for dy in range(2):
                        for dx in range(2):
                            y, x = 2 * row + dy, 2 * col + dx
                            scratch[dy * height:(dy + 1) * height,
                                    dx * width:(dx + 1) * width] = (
                                previous[y, x, channel]
                                if y < previous.shape[0] and x < previous.shape[1]
                                else 0
                            )
                    cv2.resize(scratch, (width, height), dst=reduced,
                               interpolation=cv2.INTER_AREA)
                    output[channel] = reduced

        # Large rows are independent, and NumPy and OpenCV release the GIL.
        # Small levels cost less to process inline than to dispatch.
        workers = min(effective_n_jobs(self.nthreads), base.shape[0])
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for level in range(self.nlevels):
                rows, cols = self.shapes[level, 1:]
                current = self.tiles[self.tiles_start[level]:self.tiles_end[level]].reshape(
                    rows, cols, channels, height, width
                )
                process_row = copy_row if level == 0 else reduce_row
                if workers > 1 and rows > 1 and current.nbytes >= 16 * 1024**2:
                    # Drain every submitted task before advancing to the next level.
                    for _ in pool.map(process_row, range(rows)):
                        pass
                else:
                    for row in range(rows):
                        process_row(row)
                previous = current
        self.tiles.flush()


    def get_tile_raster(
            self,
            tilelevel: int,
            tileindex: int,
            channel: int | None = None,
            minmax: Tuple[Tuple[int, float, float], ...] | None = None,
            mix: Tuple[Tuple[int, float, float, float], ...] | None = None,
            brightness: float | None = None,
            contrast: float | None = None,
            gamma: float | None = None,
            colormap: str = 'grey',
            invert: bool = False,
            hdr: bool = False,
            gray_transfer: GrayTransfer | None = None,
            sky_contrast: bool = False,
            **_:  Any) -> np.ndarray:
        """
        Compute a gray-level or color image raster from a tile.
        
        Parameters
        ----------
        tilelevel:  int
            Tile resolution level.
        tileindex:  int
            Tile index.
        channel: int
            Data channel (first channel is 1)
        minmax: list[float, float], optional
            Tile intensity cuts.
        brightness:  float, optional
            Relative tile brightness.
        contrast:  float, optional
            Relative tile contrast.
        gamma:  float, optional
            Inverse tile display gamma.
        colormap: str, optional
            Colormap: 'grey' (default), 'lsb', 'jet', 'cold', or 'hot'.
        invert: bool, optional
            Invert the colormap.
        hdr: bool, optional
            Return display-linear samples with HDR headroom.
        gray_transfer: str, optional
            Contrast curve for SDR grayscale samples.

        Returns
        -------
        raster: ~numpy.ndarray
            The computed tile image raster.
        """
        if channel and channel > self.nchannels:
            channel = 1
        # Compute final tile shape depending on position in grid
        # Note that tileindex increases first with x (Numpy index #2)
        shape = [
            self.tile_shape[0],
            self.tile_shape[1] if tileindex // self.shapes[tilelevel][2] + 1\
                    < self.shapes[tilelevel][1] \
                else self.border_shapes[tilelevel][1],
            self.tile_shape[2] if (tileindex+1) % self.shapes[tilelevel][2] \
                else self.border_shapes[tilelevel][2],
        ]
        return self.convert_tile(
            self.get_tiles()[
                self.tiles_start[tilelevel] + tileindex][:,0:shape[1],
                0:shape[2]
            ],
            channel=channel,
            minmax=minmax,
            mix=mix,
            brightness=self.brightness if brightness is None else brightness,
            contrast=self.contrast if contrast is None else contrast,
            gamma=self.gamma if gamma is None else gamma,
            colormap=colormap,
            invert=invert,
            hdr=hdr,
            gray_transfer=gray_transfer,
            sky_contrast=sky_contrast
        )


    def encode(
            self,
            raster: np.ndarray,
            channel: int | None = None,
            colormap: str = 'grey',
            quality: int | None = None,
            **_: Any) -> bytes:
        """
        Generate a JPEG bytestream from an image raster (e.g., a tile).
        
        Parameters
        ----------
        raster:  ~numpy.ndarray
            Input tile.
        channel: int, optional
            Data channel (first channel is 1)
        colormap: str, optional
            Colormap: 'grey' (default), 'lsb', 'jet', 'cold', or 'hot'.
        quality: int, optional
            JPEG quality (0-100)

        Returns
        -------
        tile: bytes
            JPEG bytestream of the tile.
        """
        return encode_jpeg(
            raster,
            quality=self.quality if quality is None else quality,
            colorspace='Gray' if colormap=='grey' and channel else 'RGB'
        )


    @lru_cache(maxsize=settings["max_cache_tile_count"] if settings else 0)
    def get_encoded_tile(self,
            *args: Any,
            channel: int | None = None,
            colormap: str = 'grey',
            quality: int | None = None,
            hdr: bool = False,
            gray_transfer: GrayTransfer | None = None,
            **kwargs: Any) -> bytes:
        """
        Return a JPEG bytestream of a specific tile.

        Parameters
        ----------
        *args:
            get_tile_raster() arguments.
        channel: int, optional
            Data channel (first channel is 1)
        colormap: str, optional
            Colormap: 'grey' (default), 'lsb', 'jet', 'cold', or 'hot'.
        quality: int, optional
            JPEG quality (0-100)
        hdr: bool, optional
            Encode an Ultra HDR JPEG with a full-resolution gain map.
        gray_transfer: str, optional
            Contrast curve for grayscale tiles.
        **kwargs:
            Additional get_tile_raster() keyword arguments.

        Returns
        -------
        tile: bytes
            JPEG bytestream of the tile.

        Raises
        ------
        IndexError: exception
            An error occurred because of unexpected bounding box coordinates.
            It is raised if any of the following occur:
            - The number of requested region tiles exceeds max_region_tile_count.
            - Bounding box coordinates are inconsistent.
        """
        raster = self.get_tile_raster(  #type: ignore
            *args, channel=channel, colormap=colormap, hdr=hdr, gray_transfer=gray_transfer, **kwargs
        )
        if hdr:
            inverted = kwargs.get('invert', False)
            return encode_hdr_jpeg(
                raster, self.quality if quality is None else quality,
                None if inverted else gray_transfer, preserve_sdr=inverted,
            )
        return self.encode(
            raster,
            channel=channel,
            colormap=colormap,
            quality=quality,
            **kwargs
        )


    def get_encoded_region(
            self,
            bounds: Tuple[Tuple[int, int], Tuple[int, int]],
            binning: int = 1,
            channel: int | None = None,
            colormap: str = 'grey',
            **kwargs: Any) -> bytes:
        """
        Return a JPEG bytestream of a specific image region by stitching
        tiles that fall in that region.

        Parameters
        ----------
        bounds: tuple[tuple[int, int], tuple[int, int]]
            Image boundaries in pixels.
        binning: int, optional
            Binning factor per axis, in pixels.
        channel: int, optional
            Data channel (first channel is 1)
        colormap: str, optional
            Colormap: 'grey' (default), 'lsb', 'jet', 'cold', or 'hot'.
        **kwargs:
            Additional get_tile_raster() and encode() keyword arguments.

        Returns
        -------
        tile: bytes
            JPEG bytestream of the tile.

        Raises
        ------
        IndexError: exception
            An error occurred because of unexpected bounding box coordinates.
            It is raised if any of the following occur:
            - The number of requested region tiles exceeds max_region_tile_count.
            - Bounding box coordinates are inconsistent.
        """
        if channel and channel > self.nchannels:
            channel = 1
        color = not (colormap=='grey' and channel)
        level = binning.bit_length() - 1
        # Compute sub-tile margins to be trimmed around the tiled region
        xmin = (bounds[0][0] - 1) >> level
        if (txmin := xmin // self.tile_shape[2]) < 0:
             txmin = 0
             rxmin = 0
        else:
             rxmin = xmin % self.tile_shape[2]
        ymin = (bounds[0][1] - 1) >> level
        if (tymin := ymin // self.tile_shape[1]) < 0:
             tymin = 0
             rymin = 0
        else:
             rymin = ymin % self.tile_shape[1]
        xmax = (bounds[1][0] - 1) >> level
        if (txmax := xmax // self.tile_shape[2] + 1) > self.shapes[level][2]:
            txmax = self.shapes[level][2]
            rxmax = self.tile_shape[2] - self.border_shapes[level][2]
        elif txmax == self.shapes[level][2]:
            rxmax = self.tile_shape[2] - \
                min(xmax % self.tile_shape[2], self.border_shapes[level][2])
        else:
            rxmax = self.tile_shape[2] - (xmax % self.tile_shape[2])
        ymax = (bounds[1][1] - 1) >> level
        if (tymax := ymax // self.tile_shape[1] + 1) > self.shapes[level][1]:
            tymax = self.shapes[level][1]
            rymax = self.tile_shape[1] - self.border_shapes[level][1]
        elif tymax == self.shapes[level][1]:
            rymax = self.tile_shape[1] - \
                min(ymax % self.tile_shape[1], self.border_shapes[level][1])
        else:
            rymax = self.tile_shape[1] - (ymax % self.tile_shape[1])

        rows = int(tymax) - int(tymin)
        cols = int(txmax) - int(txmin)
        if rows <= 0 or cols <= 0:
            raise IndexError(
                "Inconsistent region bounding box coordinates"
            )
        if rows * cols > self.max_region_tile_count:
            raise IndexError(
                "The requested image size exceeds the server limit of "
                f"{self.max_region_tile_count} tile"
                f"{'s' if self.max_region_tile_count > 1 else ''}. "
                "Please zoom in or increase image binning"
            )
        tile_grid = np.mgrid[tymin:tymax, txmin:txmax]
        merger = Merger(
            Tiler(
                data_shape = (
                    rows * self.tile_shape[1],
                    cols * self.tile_shape[2],
                    3 if color else 1
                ),
                tile_shape = (
                    self.tile_shape[1],
                    self.tile_shape[2],
                    3 if color else 1
                ),
                mode='irregular',
                channel_dimension=2
            )
        )
        tile_ids = tile_grid[0].ravel() * self.shapes[level][2] + tile_grid[1].ravel()
        for tile_id_rel, tile_id in enumerate(tile_ids):
            merger.add(
                tile_id_rel,
                self.get_tile_raster(
                    level,
                    tile_id,
                    channel=channel,
                    colormap=colormap,
                    **kwargs
                )
            )
        return self.encode(
            np.ascontiguousarray(
                merger.merge().astype(np.uint8)[rymin:-rymax, rxmin:-rxmax, :]
            ),
            channel=channel,
            colormap=colormap,
            **kwargs
        )


    def get_pixel_values(
            self,
            channels: Tuple[int],
            pos: Tuple[int, int]) -> PixelValueModel:
        """
        Get pixel values at the given pixel coordinates in merged frame.
        
        Parameters
        ----------
        channels: tuple[int]
            Tuple of data channels (first channel is 1).
        pos:  tuple[int, int]
            Pixel coordinates.

        Returns
        -------
        value: ~numpy.ndarray
            Pixel value at the given position, or NaN outside of the
            frame boundaries.
        """
        shape = self.shape
        chans = np.array(channels, dtype=np.int32) - 1
        nchans = chans.size
        chanexists = (chans >= 0) & (chans < self.nchannels)
        vals = np.full(nchans, np.nan, dtype=np.float32)
        xpos = pos[0] - 1
        ypos = pos[1] - 1
        if (0 <= xpos < shape[2]) and (0 <= ypos < shape[1]):
            vals[chanexists] = self.get_data()[
                chans[chanexists],
                ypos,
                xpos
            ]
        values = [None if np.isnan(v) else v.item() for v in vals]
        return PixelValueModel(values=values)


    def get_profiles(
            self,
            channels: Sequence[int] | None,
            pos1: Tuple[int, int],
            pos2: Tuple[int, int]) -> ProfileModel:
        """
        Get image profile(s) between the given pixel coordinates in the merged
        frame.
        
        Parameters
        ----------
        channels: tuple[int, ...] or None
            Tuple of data channels (first channel is 1) or None for all channels.
        pos1:  tuple[int, int]
            Start pixel coordinates.
        pos2:  tuple[int, int]
            End pixel coordinates.

        Returns
        -------
        profile: ProfileModel
            Profile pydantic model of pixel value(s) along the line.
        """
        x0, y0 = (int(value) - 1 for value in pos1)
        x1, y1 = (int(value) - 1 for value in pos2)
        dx, dy = x1 - x0, y1 - y0
        samples = max(abs(dx), abs(dy)) + 1
        channel_count = len(channels) if channels else self.nchannels
        if samples > MAX_PROFILE_SAMPLES:
            raise ValueError(f"Image profiles are limited to {MAX_PROFILE_SAMPLES:,} samples.")
        if samples * channel_count > MAX_PROFILE_VALUES:
            raise ValueError(f"Image profiles are limited to {MAX_PROFILE_VALUES:,} pixel values across all channels.")
        if any(not _PROFILE_COORDINATES.min <= coord <= _PROFILE_COORDINATES.max for coord in (x0, y0, x1, y1)):
            raise ValueError("Image profile coordinates are out of range.")
        if channels and any(not 1 <= channel <= self.nchannels for channel in channels):
            raise ValueError("Image profile channels must be valid one-based channel indices.")

        shape = self.shape
        npchannels = np.asarray(channels, dtype=np.intp) - 1 if channels else np.arange(self.nchannels)
        # Rasterize bounded offsets, then translate back to image coordinates.
        y, x = line(0, 0, dy, dx)
        y += y0
        x += x0
        values = np.full((x.size, npchannels.size), np.nan, dtype=np.float32)
        valid = (x>=0) & (x<shape[2]) & (y>=0) & (y<shape[1])
        values[valid] = self.get_data()[
        	npchannels[:, np.newaxis],
        	y[valid],
        	x[valid]
        ].transpose()
        return ProfileModel(
            profile=list(
                PixelModel(x=pixel[0], y=pixel[1], values=pixel[2]) #type: ignore
                    for pixel in zip(x, y, tuple(map(list,values)))
                )
        )


    def get_data(self):
        """
        Get current memory-mapped image data.
        
        Returns
        -------
        data: numpy.ndarray
            Image data.
        """
        if not hasattr(self, 'data'):
            self.data = np.memmap(
                self.data_filename,
                dtype=np.float32,
                mode='r',
                shape=self.shape
            )
        return self.data


    def get_tiles(self):
        """
        Get current memory-mapped tile data.
        
        Returns
        -------
        data: numpy.ndarray
            Tile data.
        """
        if not hasattr(self, 'tiles'):
            self.tiles = np.memmap(
                self.tiles_filename,
                dtype=np.float32,
                mode='r',
                shape=(
                    self.ntiles,
                    self.tile_shape[0],
                    self.tile_shape[1],
                    self.tile_shape[2]
                )
            )
        return self.tiles



def pickledTiled(filename: str, *, cache_dir: str | PathLike | None = None,
                 **kwargs) -> Tiled:
    """Use the on-disk image cache or build it if needed.

    Callers sharing a cache directory across processes must hold an exclusive
    image lock when this function can build an entry.
    """
    filename = path.abspath(filename)
    try:
        source = stat(filename)
    except FileNotFoundError:
        raise FileNotFoundError(f"Cannot open {filename}") from None
    marker = get_object_filename(filename, cache_dir)
    try:
        state = stat(marker)
    except FileNotFoundError:
        pass
    else:
        tiled = Tiled.load_cache(filename, marker, source, state, **kwargs)
        if tiled is not None:
            return tiled
    # Remove the marker before touching the arrays. Unlinking keeps any old
    # POSIX mappings attached to their original inode during a rebuild.
    delTiled(filename, cache_dir)
    try:
        return Tiled(filename, cache_dir=cache_dir, **kwargs)
    except Exception:
        try:
            delTiled(filename, cache_dir)
        except OSError:
            # A traceback can still hold a mapped view on Windows.
            # With no metadata marker, the next attempt will clean up the arrays.
            pass
        raise


def delTiled(filename: str, cache_dir: str | PathLike | None = None) -> None:
    marker = get_object_filename(filename, cache_dir)
    for name in (marker, marker[:-4] + ".data.np", marker[:-4] + ".tiles.np", marker + ".tmp"):
        try:
            unlink(name)
        except FileNotFoundError:
            pass


def get_object_filename(image_filename: str, cache_dir: str | PathLike | None = None) -> str:
    """
    Return the name of the file containing the pickled Tiled object.
    
    Parameters
    ----------
    Image filename: str
        Full image filename.
    
    Returns
    -------
    filename: str
        Pickled object filename.
    """
    return path.join(
        settings["cache_dir"] if cache_dir is None else cache_dir,
        quote(image_filename, safe='') + ".pkl"
    )



def get_data_filename(image_filename: str, cache_dir: str | PathLike | None = None) -> str:
    """
    Return the name of the file containing the memory-mapped image data.
    
    Parameters
    ----------
    Image filename: str
        Full image filename.
    
    Returns
    -------
    filename: str
        Filename of the memory-mapped image data.
    """
    return path.join(
        settings["cache_dir"] if cache_dir is None else cache_dir,
        quote(image_filename, safe='') + ".data.np"
    )



def get_tiles_filename(image_filename: str, cache_dir: str | PathLike | None = None) -> str:
    """
    Return the name of the file containing the memory-mapped tile datacube.
    
    Parameters
    ----------
    Image filename: str
        Full image filename.
    
    Returns
    -------
    filename: str
        Filename of the memory mapped tile datacube.
    """
    return path.join(
        settings["cache_dir"] if cache_dir is None else cache_dir,
        quote(image_filename, safe='') + ".tiles.np"
    )



def get_image_filename(prefix: str) -> str:
    """
    Return the name of the file containing the memory-mapped image datacube.
    
    Parameters
    ----------
    prefix: str
        Image name prefix.

    Returns
    -------
    filename: str
        Filename of the memory mapped tile datacube.
    """
    return unquote(path.basename(prefix))



