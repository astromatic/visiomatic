"""
App module tests
"""
# Copyright CFHT/CNRS/CEA/UParisSaclay
# Licensed under the MIT licence

from fastapi.testclient import TestClient
import pytest
from simplejpeg import decode_jpeg, decode_jpeg_header

from visiomatic.server import app, config, hdr
from .fixures import tmp_cachedir, tmp_image


def test_create_app():
    """
    Test creation of the app.
    """
    with TestClient(app.create_app()) as client:
        assert client.get("/api/health").status_code == 200


@pytest.fixture
def client(tmp_cachedir, tmp_image, monkeypatch):
    monkeypatch.setitem(config.settings, "cache_dir", tmp_cachedir)
    monkeypatch.setattr(config, "image_filename", tmp_image)
    with TestClient(app.create_app()) as active_client:
        yield active_client


def test_api(client):
    """
    Test web API endpoints.
    """

    # Banner
    response = client.get("/api")
    assert response.status_code == 200 and "VisiOmatic" in response.text

    # Image info
    response = client.get("/api?FIF=test.fits&INFO")
    assert response.status_code == 200 \
        and response.json()['header']['NAXIS1'] == 1061

    # Image obj info (deprecated)
    response = client.get("/api?FIF=test.fits&obj")
    assert response.status_code == 200 and "Max-size:1061" in response.text

    # Image pixel value should be 0. within 10 sigma
    response = client.get("/api?FIF=test.fits&CHAN=1&VAL=101,99")
    assert response.status_code == 200 \
        and -10. < response.json()['values'][0] < 10.

    # Image pixel value should be 0. within 10 sigma
    response = client.get("/api?FIF=test.fits&CHAN=1&VAL=101,99")
    assert response.status_code == 200 \
        and -10. < response.json()['values'][0] < 10.

    # Image profile
    response = client.get("/api?FIF=test.fits&CHAN=1&PFL=7,4:106,34")
    assert response.status_code == 200 \
        and len(response.json()['profile']) == 100

    # Image tile with default settings
    response = client.get("/api?FIF=test.fits&CHAN=1&JTL=1,0")
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/jpg"
    assert response.content.startswith(b"\xff\xd8")

    # Image tile in color mode
    response = client.get("/api?FIF=test.fits&MIX=1:0.5,0.5,0.5&JTL=1,0")
    assert response.status_code == 200

    # Image region with MINMAX settings
    response = client.get(
        "/api?FIF=test.fits&MINMAX=1:-3.,3.&RGN=10,20:109,89&BIN=1"
    )
    assert response.status_code == 200



def test_hdr_tiles(client):
    if not hdr.hdr_available():
        pytest.skip("Ultra HDR encoder is unavailable")

    image = "/api?FIF=test.fits"
    assert client.get(image + "&INFO").json()["hdr_available"] is True

    for rendering in ("CHAN=1", "CHAN=1&CMP=hot", "MIX=1:0.5,0.5,0.5"):
        tile = image + "&JTL=1,0&" + rendering
        sdr = client.get(tile)
        result = client.get(tile + "&HDR=1")
        assert result.status_code == 200
        assert result.headers["content-type"] == "image/jpeg"
        assert b"MPF\x00" in result.content
        assert decode_jpeg_header(result.content)[2] == "YCbCr"
        assert b"MPF\x00" not in sdr.content
        assert decode_jpeg(result.content).shape == decode_jpeg(sdr.content).shape
        assert client.get(tile + "&HDR=1").content == result.content
        assert client.get(tile).content == sdr.content


def test_hdr_unavailable(client, monkeypatch):
    monkeypatch.setattr(hdr, "_load_encoder", lambda: None)
    image = "/api?FIF=test.fits"
    assert client.get(image + "&INFO").json()["hdr_available"] is False
    tile = image + "&JTL=1,0&CHAN=1"
    assert client.get(tile + "&HDR=1").status_code == 501
    assert client.get(tile).status_code == 200

def test_web_client(client):
    """
    Test web client endpoint.
    """
    response = client.get("/")
    assert response.status_code == 200 and "VisiOmatic" in response.text

