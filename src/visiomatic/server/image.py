"""
Image reading and processing module
"""
# Copyright CFHT/CNRS/SorbonneU/CEA/UParisSaclay
# Licensed under the MIT licence

from __future__ import annotations

import re
from typing import List, Tuple
from pydantic import BaseModel

import numpy as np
from astropy.io import fits #type: ignore

from .. import package


class ImageModel(BaseModel):
    """
    Pydantic image model class.

    Parameters
    ----------
    size: List[int]
        Image shape, FITS style (x comes first)
    dataslice: List[List[int]]
        Active area slice parameters, FITS style
    detslice: List[List[int]]
        Mosaic area slice parameters, FITS style
    min_max: List[List[float]]
        Lower and upper intensity cuts for each channel
    header: dict
        FITS header dictionary
    """
    size: List[int]
    dataslice: List[List[int]]
    detslice: List[List[int]]
    background_level: List[float]
    background_mad: List[float]
    min_max: List[List[float]]
    header: dict



class Image(object):
    """
    Class for the individual images that can be part of a mosaic.
 
    Parameters
    ----------
    header: ~astropy.io.fits.Header
        Image header.
    data: ~numpy.ndarray
        Image data 
    extnum: int
        Position in mosaic or Extension number (for Multi-Extension FITS files).
    minmax: tuple[float,float], optional
        Default intensity cuts.
    """
    def __init__(
            self,
            hdu : fits.ImageHDU,
            minmax : Tuple[float] | None = None):

        # Small hack to translate compressed FITS headers
        self.header = fits.Header.fromstring(hdu.header.tostring())
        shape = hdu.data.shape
        self.data = hdu.data.reshape(-1,shape[-2], shape[-1])
        self.shape = self.data.shape
        self.bitpix = self.header["BITPIX"]
        self.bitdepth = 32
        self.nchannels = self.data.shape[0]
        # Section of the image that contains data, FITS style
        # (x comes first, first pixel has coordinate 1)
        self.datasec = datasec \
            if (datasec := self.parse_2dslice(self.header.get("DATASEC", ""))) \
            else [1, self.data.shape[2], 1, self.data.shape[1]]
        # Section of the mosaic that contains the detector, FITS style
        self.detsec = detsec \
            if (detsec := self.parse_2dslice(self.header.get("DETSEC",""))) \
            else self.datasec
        self.background_level, self.background_mad = self.compute_background()
        self.minmax = self.compute_minmax(
            self.background_level,
            self.background_mad
        ) if minmax == None else np.array(minmax, dtype=np.float32)


    def get_model(self) -> ImageModel:
        """
        Return a Pydantic model of the image
        
        Returns
        -------
        model: ImageModel
            Pydantic model instance of the image
        """
        return ImageModel(
            size=self.shape[::-1],
            dataslice=self.datasliceinfo,
            detslice=self.detsliceinfo,
            background_level=self.background_level.tolist(),
            background_mad=self.background_mad.tolist(),
            min_max=[list(minmax) for minmax in self.minmax],
            header=dict(self.header.items())
        )


    def get_header_string(self) -> str:
        """
        Get the image header as a string.
        
        Returns
        -------
        header: str
            Image header string.
        """
        return self.header.tostring()


    re_2dslice = re.compile(r"\[(\d+):(\d+),(\d+):(\d+)\]")

    def parse_2dslice(self, str: str) -> List[int] | None:
        """
        Parse a string representation of a 2D slice.

        Parameters
        ----------
        str:  str
            Input string.

        Returns
        -------
        tile: tuple[int,int,int,int]
            4-tuple representing the slice parameters or 4-tuple of Nones if not found.
        """
        coords = self.re_2dslice.findall(str)
        return [int(s) for s in coords[0]] if coords else None


    def compute_geometry(
            self,
            start: Tuple[int, int],
            shape: Tuple[int, int, int]
        ) -> None:
        """
        Compute geometry parameters related to the image position in a mosaic.
        
        Parameters
        ----------
        start: Tuple[int, int]
            Position of starting point in mosaic (Python style).
        shape: Tuple[int, int, int]
            Shape of the mosaic (Python style).
        """
        
        data_x1, data_x2, data_y1, data_y2 = self.datasec
        det_x1, det_x2, det_y1, det_y2 = self.detsec
        xsign = 1 if det_x1 <= det_x2 else -1
        ysign = 1 if det_y1 <= det_y2 else -1
        width, height = self.shape[2], self.shape[1]
        data_size = (data_x2 - data_x1 + 1, data_y2 - data_y1 + 1)
        det_size = (abs(det_x2 - det_x1) + 1, abs(det_y2 - det_y1) + 1)
        if not (1 <= data_x1 <= data_x2 <= width
                and 1 <= data_y1 <= data_y2 <= height
                and (det_size == data_size or det_size == (width, height))):
            raise IndexError(
                f"Inconsistent DETSEC and/or DATASEC values in "
                f"{self.header.get('EXTNAME', 'unnamed HDU')}: "
                f"DETSEC={self.detsec}, DATASEC={self.datasec}, "
                f"image size={width}x{height}"
            )

        # A full-raster DETSEC includes reference pixels or overscan. Map
        # DATASEC into that footprint, keeping the original mosaic bounds.
        if det_size == (width, height):
            det_x1 += xsign * (data_x1 - 1)
            det_x2 -= xsign * (width - data_x2)
            det_y1 += ysign * (data_y1 - 1)
            det_y2 -= ysign * (height - data_y2)

        # Compute data and mosaic slices in Python format (y first, starts at 0)
        self.dataslice = \
            slice(0, self.data.shape[0]), \
            slice(data_y1 - 1, data_y2), \
            slice(data_x1 - 1, data_x2)
        self.detslice = \
            slice(0, self.data.shape[0]), \
            slice(
                det_y1 - start[0] - 1,
                None if (endy := det_y2 - start[0] - 1 + ysign) < 0 \
                    else endy,
                ysign
            ), \
            slice(
                det_x1 - start[1] - 1,
                None if (endx := det_x2 - start[1] - 1 + xsign) < 0 \
                    else endx,
                xsign
            )

        # Compute data slice info, FITS style (x first, starts at 1)
        dax = self.dataslice[2].indices(self.data.shape[2])
        day = self.dataslice[1].indices(self.data.shape[1])
        self.datasliceinfo = [
                [dax[0] + 1, dax[1], dax[2]],
                [day[0] + 1, day[1], day[2]]
        ]
        dex = self.detslice[2].indices(shape[2])
        dey = self.detslice[1].indices(shape[1])
        # Compute mosaic slice info, FITS style
        self.detsliceinfo=[
                [dex[0] + 1, dex[1] + (2 if dex[2] < 0 else 0), dex[2]],
                [dey[0] + 1, dey[1] + (2 if dey[2] < 0 else 0), dey[2]]
        ]

    def compute_background(self, skip : int = 15) -> tuple[np.ndarray, np.ndarray]:
        """
        Return background level and median absolute deviation
        of every image channel.

        Parameters
        ----------
        skip:  int, optional
            Number of lines skipped after each line analyzed.

        Returns
        -------
        background_level: ~numpy.ndarray
            Background level for every channel.
        background_mad: ~numpy.ndarray
            Background median absolute deviation for every channel.
        """
        # NumPy version
        # Speed up ~x8 by using only a fraction of the lines
        x = self.data[:, ::(skip + 1), :].reshape(self.data.shape[0],-1).astype(np.float32)
        # First, normalize to avoid overflows
        norm = abs(np.nanmean(x))
        if norm > 0.:
            x /= norm
        else:
            norm = 1.
        med = np.nanmedian(x, axis=1, keepdims=True)
        std = np.nanstd(x, axis=1)
        ax = np.abs(x-med)
        mad = np.nanmedian(ax, axis=1, keepdims=True)
        x[ax > 3.0 * mad] = np.nan
        med = np.nanmedian(x, axis=1, keepdims=True)
        ax = np.abs(x-med)
        mad = np.nanmedian(ax, axis=1)
        # Handle cases where the MAD is tiny because of many identical values
        cond = 1e5 * mad < std
        mad[cond] = 0.1 * std[cond]
        return norm * np.nanmean(3.5*med - 2.5*x, axis=1), norm * mad


    def compute_minmax(
            self,
            background_level: np.ndarray,
            background_mad: np.ndarray,
            nmadmin: float = -2.0,
            nmadmax: float = 400.0) -> np.ndarray:
        """
        Return matrix of "appropriate" intensity cuts for displaying the image.
        
        Parameters
        ----------
        background_level: ~numpy.ndarray
            Background level for every channel.
        background_mad: ~numpy.ndarray
            Background median absolute deviation for every channel.
        grey: float, optional
            Lower intensity cut above background in units of Maximum Absolute Deviations.
        nmad: float, optional
            Upper intensity cut above background in units of Maximum Absolute Deviations.

        Returns
        -------
        minmax: ~numpy.ndarray
            Intensity cuts for displaying the image.
        """
        low = self.background_level + nmadmin * self.background_mad
        high = self.background_level + nmadmax * self.background_mad
        return np.array([low, high]).T




