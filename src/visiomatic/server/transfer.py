"""Display transfer functions and grayscale lookup tables."""

from functools import lru_cache
from typing import Literal

import numpy as np


GrayTransfer = Literal["srgb", "bt709", "bt2020"]
_LINEAR = np.arange(65536, dtype=np.float32) / 65535


def grayscale_transfer(linear: np.ndarray, curve: GrayTransfer) -> np.ndarray:
    """Apply a grayscale display curve to normalized linear values."""
    if curve == "srgb":
        encoded = np.where(
            linear <= 0.0031308, 12.92 * linear, 1.055 * linear ** (1 / 2.4) - 0.055
        )
    else:
        # BT.2020's 10-bit coefficients are identical to BT.709; use the
        # 12-bit coefficients for the distinct BT.2020 display curve.
        alpha, beta = (1.0993, 0.0181) if curve == "bt2020" else (1.099, 0.018)
        encoded = np.where(linear < beta, 4.5 * linear, alpha * linear ** 0.45 - (alpha - 1))
    return encoded


def srgb_to_linear(encoded: np.ndarray) -> np.ndarray:
    """Convert sRGB code values to display-linear intensities."""
    return np.where(encoded <= 0.04045, encoded / 12.92, ((encoded + 0.055) / 1.055) ** 2.4)


@lru_cache(maxsize=32)
def grayscale_lut(curve: GrayTransfer, exponent: float = 1.0) -> np.ndarray:
    """Map normalized linear intensities to full-range JPEG gray levels."""
    linear = _LINEAR if exponent == 1.0 else np.power(_LINEAR, exponent)
    return np.rint(255 * grayscale_transfer(linear, curve)).astype(np.uint8)
