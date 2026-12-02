"""Serve FITS fixtures and the production client for browser tests."""

from pathlib import Path
import socket
from tempfile import TemporaryDirectory

from astropy.io import fits
from fastapi import FastAPI
import numpy as np
import uvicorn

from visiomatic.server.app import create_app
from visiomatic.server import config


def celestial_hdu(rng, shape, crval, crpix, section=None):
    data = rng.normal(size=shape).astype(np.float32)
    projection = "TPV" if section else "TAN"
    header = fits.Header({
        "CTYPE1": f"RA---{projection}", "CTYPE2": f"DEC--{projection}",
        "RADESYS": "ICRS",
        "CRVAL1": crval[0], "CRVAL2": crval[1],
        "CRPIX1": crpix[0], "CRPIX2": crpix[1],
        "CD1_1": -0.024, "CD1_2": 0.006,
        "CD2_1": 0.006, "CD2_2": 0.024,
    })
    if section:
        header.update({"DETSEC": section, "PV1_1": 1.0, "PV2_1": 1.0,
                       "PV1_4": 0.04, "PV2_4": -0.04})
    return fits.ImageHDU(data=data, header=header)


def write_celestial_fixtures(root):
    rng = np.random.default_rng(42)
    tan = celestial_hdu(rng, (385, 513), (359.0, 60.0), (257, 193))
    tan.data[180:205, 244:269] = 100
    fits.PrimaryHDU(data=tan.data, header=tan.header).writeto(root / "tan.fits")
    frames = [tan.data]
    for i in range(1, 4):
        frame = rng.normal(size=tan.data.shape).astype(np.float32)
        frame[180:205, 244 + 30 * i:269 + 30 * i] = 100
        frames.append(frame)
    fits.PrimaryHDU(data=np.stack(frames), header=tan.header).writeto(root / "channels.fits")
    left = celestial_hdu(rng, (192, 192), (10.0, 25.0), (97, 97), "[1:192,1:192]")
    right = celestial_hdu(rng, (192, 192), (4.0, 25.0), (97, 97), "[416:225,192:1]")
    right.header.update({"CDELT1": -0.024, "CDELT2": 0.024,
                         "PC1_1": 1.0, "PC1_2": -0.25, "PC2_1": 0.25, "PC2_2": 1.0})
    for key in ("CD1_1", "CD1_2", "CD2_1", "CD2_2"):
        del right.header[key]
    right.data[130:144, 145:159] = 100
    left.header["EXTNAME"] = "LEFT"
    right.header["EXTNAME"] = "RIGHT"
    fits.HDUList([fits.PrimaryHDU(), left, right]).writeto(root / "tpv.fits")


def main():
    with TemporaryDirectory(prefix="visiomatic-client-") as directory:
        root = Path(directory)
        for field, seed in (("field-a", 1), ("field-b", 2)):
            (root / field).mkdir()
            data = np.random.default_rng(seed).normal(size=(2, 768, 1024)).astype(np.float32)
            fits.writeto(root / field / "sky.fits", data)
        detectors = [fits.PrimaryHDU()]
        for index, detsec in enumerate(("[1:512,1:512]", "[1072:561,1062:551]"), 1):
            data = np.random.default_rng(index).normal(size=(512, 512)).astype(np.float32)
            header = fits.Header({
                "CTYPE1": "Y_MOSA",
                "CTYPE2": "Z_MOSA",
                "CUNIT1": "mm",
                "CUNIT2": "mm",
                "DATASEC": "[5:508,5:508]",
                "DETSEC": detsec,
            })
            detectors.append(fits.ImageHDU(data, header, name=f"DET{index}.SCI"))
        fits.HDUList(detectors).writeto(root / "focal-plane.fits")
        sky = fits.Header({
            "CTYPE1": "RA---TAN", "CTYPE2": "DEC--TAN",
            "CRVAL1": 83.82208, "CRVAL2": -5.39111,
            "CRPIX1": 512.5, "CRPIX2": 384.5,
            "CD1_1": -0.00005, "CD2_2": 0.00005,
        })
        fits.writeto(root / "m42.fits", data=np.ones((768, 1024), np.float32), header=sky)
        write_celestial_fixtures(root)
        package_dir = Path(__file__).resolve().parents[2] / "src" / "visiomatic"
        config.image_filename = None
        config.settings.update({
            "api_path": "/tiles",
            "data_dir": directory,
            "cache_dir": str(root / "cache"),
            "client_dir": str(package_dir / "client"),
            "template_dir": str(package_dir / "templates"),
            "doc_dir": str(root / "doc"),
        })
        application = FastAPI()
        application.mount("/viewer", create_app())

        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            print(f"http://127.0.0.1:{listener.getsockname()[1]}/viewer", flush=True)
            uvicorn.Server(uvicorn.Config(application, log_level="warning")).run(sockets=[listener])


if __name__ == "__main__":
    main()
