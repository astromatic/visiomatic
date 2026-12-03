"""
Application module
"""
# Copyright CFHT/CNRS/CEA/UParisSaclay
# Licensed under the MIT licence

from __future__ import annotations

from contextlib import asynccontextmanager
import logging, re
from os import name as os_name, path
from pathlib import Path
from sys import modules
from typing import Annotated, List, Literal, Pattern

import cv2
from fastapi import FastAPI, Query, Request
from fastapi import responses, HTTPException
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.middleware.cors import CORSMiddleware
from fastapi.encoders import jsonable_encoder
import numpy as np
from pydantic import BeforeValidator

from .. import package
from . import config

from .tiled import ImageBuildLimitError, colordict
from .hdr import HDR_ENCODER_REQUIRED, hdr_available
from .transfer import GrayTransfer
from .cache import ImageCache, ImageCacheError

settings = config.settings
config_filename = config.config_filename

# Prepare the RegExps; note that those with non-capturing groups do not
# work with Rust
# JTL (tile indices)
reg_jtl = r"^(\d+),(\d+)$"
parse_jtl = re.compile(reg_jtl)
# MINMAX (intensity range)
reg_minmax = r"^(\d+):([+-]?(?:\d+(?:[.]\d*)?(?:[eE][+-]?\d+)?" \
    r"|[.]\d+(?:[eE][+-]?\d+)?)),([+-]?(?:\d+([.]\d*)" \
    r"?(?:[eE][+-]?\d+)?|[.]\d+(?:[eE][+-]?\d+)?))$"
parse_minmax = re.compile(reg_minmax)
# MIX (mixing matrix)
reg_mix = r"^(\d+):([+-]?\d+\.?\d*),([+-]?\d+\.?\d*),([+-]?\d+\.?\d*)$"
parse_mix = re.compile(reg_mix) 
# PFL (image profile(s))
reg_pfl = r"^([+-]?\d+),([+-]?\d+):([+-]?\d+),([+-]?\d+)$"
parse_pfl = re.compile(reg_pfl)
# RGN (image region)
reg_rgn = r"^([+-]?\d+),([+-]?\d+):([+-]?\d+),([+-]?\d+)$"
parse_rgn = re.compile(reg_rgn)
# VAL (pixel value(s)
reg_val = r"^([+-]?\d+),([+-]?\d+)$"
parse_val = re.compile(reg_val)

def validate_pattern(s: str, pattern):
    if not pattern.match(s):
        raise ValueError(f"string does not match {pattern} pattern")
    return s


def create_app() -> FastAPI:
    """
    Create FASTAPI application
    """

    banner_template = settings["banner_template"]
    base_template = settings["base_template"]
    template_dir = path.abspath(settings["template_dir"])
    cache_dir = path.abspath(settings["cache_dir"])
    client_dir = path.abspath(settings["client_dir"])
    data_dir = Path(settings["data_dir"]).resolve()
    extra_dir = path.abspath(settings["extra_dir"])
    doc_dir = settings["doc_dir"]
    doc_path = settings["doc_path"]
    userdoc_url = settings["userdoc_url"]
    api_path = settings["api_path"]
    brightness = settings["brightness"]
    contrast = settings["contrast"]
    color_saturation = settings["color_saturation"]
    gamma = settings["gamma"]
    quality = settings["quality"]
    tile_size = settings["tile_size"]
    image_argname = config.image_filename

    logger = logging.getLogger("uvicorn.error")

    # Provide an endpoint for the user's manual (if it exists)
    if config_filename:
        logger.info(f"Configuration read from {config_filename}.")
    else:
        logger.warning(
            f"Configuration file not found: {config_filename}!"
        )
    cache = ImageCache(
        cache_dir,
        maxsize=settings["max_cache_image_count"],
        brightness=brightness,
        contrast=contrast,
        color_saturation=color_saturation,
        gamma=gamma,
        quality=quality,
        tilesize=tile_size,
    )
    cache.prune(recover=True)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        try:
            yield
        finally:
            cache.close()

    app = FastAPI(
        lifespan=lifespan,
        title=package.title,
        description=package.description,
        version=package.version,
        contact = {
            "name":  f"{package.contact['name']} ({package.contact['affiliation']})",
            "url":   package.url,
            "email": package.contact['email']
        },
        license_info={
            "name": package.license_name,
            "url":  package.license_url
        }
    )

    """
    origins = [
        "http://halau.cfht.hawaii.edu",
        "https://halau.cfht.hawaii.edu",
        "http://halau",
        "https://halau"
    ]

    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    """

    # Provide a direct endpoint for static files (such as js and css)
    app.mount(
        "/client",
        StaticFiles(directory=client_dir),
        name="client"
    )

    # Provide a direct endpoint for extra static data files (such as json files)
    app.mount(
        "/extra",
        StaticFiles(directory=extra_dir),
        name="extra"
    )

    # Provide an endpoint for the user's manual (if it exists)
    if path.exists(doc_dir):
        logger.info(f"Default documentation found at {doc_dir}.")
        app.mount(
            doc_path,
            StaticFiles(directory=doc_dir),
            name="manual"
        )
    else:
        logger.warning(f"Default documentation not found in {doc_dir}!")
        logger.warning("Has the HTML documentation been compiled ?")
        logger.warning("De-activating documentation URL in built-in web client.")
        userdoc_url = ""

    # Instantiate templates
    templates = Jinja2Templates(
        directory=path.join(package.src_dir, template_dir)
    )


    @app.get(api_path + "/health", tags=["Web API"])
    async def get_health():
        """
        GET endpoint for server health check.

        Returns
        -------
        response:  byte stream
            Returns "ok" string if server is alive.
        """
        return {"ok": True}


    # Tile endpoint
    @app.get(api_path, tags=["services"])
    async def read_visio(
            request: Request,
            FIF: Annotated[
                str | None,
                Query(title="Image filename", min_length=1, max_length=1024)
            ] = None,
            obj: str = Query(
                None,
                title="Get image information instead of a tile"
                ),
            BIN: int = Query(
                1,
                title="Pixel Binning size",
                ge=1,
                le=65536
                ),
            CHAN: Annotated[List[int] | None, Query(
                title="Channel index (mono-channel mode) or indices (measurements)"
                )] = None,
            CMP: Literal[tuple(colordict.keys())] = Query( #type: ignore
                'grey',
                title="Name of the colormap"
                ),
            CNT: float = Query(
                contrast,
                title="Relative contrast",
                ge=0.,
                le=1000.
                ),
            GAM: float = Query(
                gamma,
                title="Display gamma",
                ge=0.2,
                le=5.
                ),
            INFO: str = Query(
                None,
                title="Get advanced image information instead of a tile"
                ),
            INV: str = Query(
                None,
                title="Invert the colormap"
                ),
            BRT: float = Query(
                brightness,
                title="Relative brightness",
                ge=-100.,
                le=100.
                ),
            QLT: int = Query(
                quality,
                title="JPEG quality",
                ge=0,
                le=100
                ),
            HDR: bool = Query(
                False,
                title="Encode display tiles as Ultra HDR JPEG"
                ),
            PIVOT: Literal["lower", "sky"] = Query("lower", title="Contrast pivot"),
            TRANSFER: GrayTransfer | None = Query(
                None,
                title="Grayscale contrast curve"
                ),
            JTL: str = Query(
                None,
                title="Tile coordinates",
                min_length=3,
                max_length=14,
                ),
            MINMAX: Annotated[
            	list[str] | None,
                # Trick to use a true Python regexp instead of Rust's
                # on a list of strings
                BeforeValidator(
                    lambda l: [validate_pattern(s, parse_minmax) for s in l]),
                Query(
                    title="Modified minimum and Maximum intensity ranges",
                    min_length=1,
                    max_length=100
                )] = None,
            MIX: Annotated[
                list[str] | None,
                # Trick to use a true Python regexp instead of Rust's
                # on a list of strings
                BeforeValidator(
                    lambda l: [validate_pattern(s, parse_mix) for s in l]),
                Query(
                    title="Slice of the mixing matrix",
                    min_length=1,
                    max_length=100
                )] = None,
            PFL: str = Query(
                None,
                title="Get image profile(s)", 
                min_length=7,
                max_length=39,
                pattern=reg_pfl
                ),
            RGN: str = Query(
                None,
                title="Get image region", 
                min_length=7,
                max_length=39,
                pattern=reg_rgn
                ),
            VAL: str = Query(
                None,
                title="Pixel value(s)",
                min_length=3,
                max_length=32,
                pattern=reg_val
                )
            ):
        """
        Tile endpoint of the web API: returns a JPEG tile at the requested position.

        Returns
        -------
        response: bytes
            Response containing the encoded JPEG image.
        """
        if FIF is None:
			# Just return the banner describing the service
            return templates.TemplateResponse(
                request,
                banner_template,
                {
                    "request": request,
                    "root_path": request.scope.get("root_path"),
                }
            )
        if image_argname:
            image_filename = path.abspath(image_argname)
        else:
            try:
                requested = Path(FIF)
                if requested.anchor or ".." in requested.parts or (os_name == "nt" and ":" in FIF):
                    raise FileNotFoundError
                candidate = (data_dir / requested).resolve(strict=True)
                if not candidate.is_relative_to(data_dir) or not candidate.is_file():
                    raise FileNotFoundError
            except (OSError, RuntimeError, ValueError):
                raise HTTPException(
                    status_code=404,
                    detail=[{
                        "loc": ["query", "FIF"],
                        "msg": "Image not found",
                        "type": "value_error.str",
                    }],
                ) from None
            image_filename = str(candidate)
        try:
            with cache.open(image_filename) as tiled:
                if obj is not None:
                    resp = tiled.get_iipheaderstr()
                    return responses.PlainTextResponse(resp)
                elif INFO is not None:
                    resp = tiled.get_model()
                    return responses.JSONResponse(content=jsonable_encoder(resp))
                elif PFL is not None:
                    val = parse_pfl.findall(PFL)[0]
                    try:
                        resp = tiled.get_profiles(
                            CHAN,
                            (int(val[0]), int(val[1])),
                            (int(val[2]), int(val[3]))
                        )
                    except ValueError as error:
                        raise HTTPException(
                            status_code=422,
                            detail=[{"loc": ["query", "PFL"], "msg": str(error)}],
                        ) from error
                    # We use the ORJSON response to properly manage NaNs
                    return responses.ORJSONResponse(content=jsonable_encoder(resp))
                elif VAL is not None:
                    val = parse_val.findall(VAL)[0]
                    resp = tiled.get_pixel_values(
                        CHAN,
                        (int(val[0]), int(val[1]))
                    )
                    return responses.JSONResponse(content=jsonable_encoder(resp))
                if JTL is None and RGN is None:
                    # No image data: return
                    return
                # Update intensity cuts only if they correspond to the current channel
                minmax = None
                if MINMAX is not None:
                    resp = [parse_minmax.findall(m)[0] for m in MINMAX]
                    minmax = tuple(
                        (
                            int(r[0]),
                            float(r[1]),
                            float(r[2])
                        ) for r in resp
                    )
                mix = None
                if MIX is not None:
                    resp = [parse_mix.findall(m)[0] for m in MIX]
                    mix = tuple(
                        (
                            int(r[0]),
                            float(r[1]),
                            float(r[2]),
                            float(r[3])
                        ) for r in resp
                    )
                if JTL is not None:
                    if HDR and not hdr_available():
                        raise HTTPException(
                            status_code=501,
                            detail=HDR_ENCODER_REQUIRED,
                        )
                    # Regular image tile
                    resp = parse_jtl.findall(JTL)[0]
                    tl = tiled.nlevels - 1 - int(resp[0])
                    if tl < 0:
                        tl = 0
                    ti = int(resp[1])
                    pix = tiled.get_encoded_tile(
                        tl,
                        ti,
                        channel=CHAN[0] if CHAN else CHAN,
                        minmax=minmax,
                        mix=mix,
                        brightness=BRT,
                        contrast=CNT,
                        gamma=GAM,
                        colormap=CMP,
                        invert=(INV is not None),
                        quality=QLT,
                        hdr=HDR,
                        sky_contrast=(PIVOT == "sky"),
                        gray_transfer=TRANSFER
                    )
                else:
                    # has to be an image region
                    val = parse_pfl.findall(RGN)[0]
                    try:
                        pix = tiled.get_encoded_region(
                            ((int(val[0]), int(val[1])), (int(val[2]), int(val[3]))),
                            BIN,
                            channel=CHAN[0] if CHAN else CHAN,
                            minmax=minmax,
                            mix=mix,
                            brightness=BRT,
                            contrast=CNT,
                            gamma=GAM,
                            colormap=CMP,
                            invert=(INV is not None),
                            quality=QLT,
                            sky_contrast=(PIVOT == "sky"),
                            gray_transfer=TRANSFER
                        )
                    except Exception as err:
                        raise HTTPException(
                            status_code=501,
                            detail=[{
                                "loc": ["query", "RGN"],
                                "msg": str(err)
                            }]
                        )
                return responses.Response(
                    content=pix, media_type="image/jpeg" if JTL is not None and HDR else "image/jpg"
                )
        except ImageBuildLimitError as error:
            raise HTTPException(
                status_code=413,
                detail=[{"loc": ["query", "FIF"], "msg": str(error)}],
            ) from error
        except ImageCacheError as error:
            raise HTTPException(
                status_code=404,
                detail=[{
                    "loc": ["query", "FIF"],
                    "msg": str(error).replace(path.join(data_dir, ""), ""),
                    "type": "value_error.str",
                }],
            ) from error

    # VisiOmatic client endpoint
    @app.get("/", tags=["UI"], response_class=responses.HTMLResponse)
    async def visiomatic(
            request: Request,
            image : str = "example.fits"):
        """
        Main web user interface.
        """
        return templates.TemplateResponse(
            request,
            base_template,
            {
                "request": request,
                "root_path": request.scope.get("root_path"),
                "api_path": api_path,
                "doc_url": userdoc_url,
                "image": image,
                "package": package.title
            }
        )
        

    return app

