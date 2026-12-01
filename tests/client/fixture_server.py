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
