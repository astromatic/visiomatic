"""
App module tests
"""
# Copyright CFHT/CNRS/CEA/UParisSaclay
# Licensed under the MIT licence

from shutil import copyfile

from fastapi.testclient import TestClient
import pytest
from simplejpeg import decode_jpeg, decode_jpeg_header

from visiomatic.server import app, config, hdr, tiled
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



def test_profile_limits_are_checked_before_rasterizing(client, monkeypatch):
    monkeypatch.setattr(tiled, "MAX_PROFILE_SAMPLES", 10)
    monkeypatch.setattr(tiled, "MAX_PROFILE_VALUES", 12)

    def unexpected_rasterization(*args):
        pytest.fail("A rejected profile should never be rasterized")

    monkeypatch.setattr(tiled, "line", unexpected_rasterization)
    for profile, channels, message in (
        ("1,1:1,11", [1], "10 samples"),
        ("7,1:1,1", [1, 1], "12 pixel values"),
        ("1,1:1,1", [2], "valid one-based channel indices"),
    ):
        response = client.get("/api", params={"FIF": "test.fits", "PFL": profile, "CHAN": channels})
        assert response.status_code == 422
        assert message in response.json()["detail"][0]["msg"]


@pytest.fixture
def image_tree(tmp_path, tmp_image, monkeypatch):
    root = tmp_path / "images"
    nested = root / "field"
    nested.mkdir(parents=True)
    image = nested / "image.fits"
    copyfile(tmp_image, image)

    sibling = tmp_path / "images-private"
    sibling.mkdir()
    outside_image = sibling / "image.fits"
    copyfile(tmp_image, outside_image)

    monkeypatch.setitem(config.settings, "data_dir", str(root))
    monkeypatch.setitem(config.settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(config, "image_filename", None)
    return root, image, outside_image


def test_multi_image_paths_are_relative_to_data_dir(image_tree):
    _, image, outside_image = image_tree
    with TestClient(app.create_app()) as client:
        response = client.get("/api", params={"FIF": "field/image.fits", "INFO": ""})
        assert response.status_code == 200 and response.json()["header"]["NAXIS1"] == 1061

        for filename in (image, outside_image, "field", "missing.fits"):
            response = client.get("/api", params={"FIF": str(filename), "INFO": ""})
            assert response.status_code == 404
            assert response.json()["detail"][0]["msg"] == "Image not found"


def test_multi_image_symlinks_stay_inside_data_dir(image_tree):
    root, image, outside_image = image_tree
    try:
        (root / "inside.fits").symlink_to(image)
        (root / "outside.fits").symlink_to(outside_image)
    except (NotImplementedError, OSError):
        pytest.skip("Symlinks are unavailable")

    with TestClient(app.create_app()) as client:
        response = client.get("/api", params={"FIF": "inside.fits", "INFO": ""})
        assert response.status_code == 200 and response.json()["header"]["NAXIS1"] == 1061
        response = client.get("/api", params={"FIF": "outside.fits", "INFO": ""})
        assert response.status_code == 404
        assert response.json()["detail"][0]["msg"] == "Image not found"


def test_image_exceeding_build_budget_has_clear_api_error(image_tree, monkeypatch):
    monkeypatch.setitem(config.settings, "max_image_cache_bytes", 1024)
    with TestClient(app.create_app()) as client:
        response = client.get("/api", params={"FIF": "field/image.fits", "INFO": ""})
        assert response.status_code == 413
        assert "build limit" in response.json()["detail"][0]["msg"]


def test_grayscale_transfer(client):
    image = "/api?FIF=test.fits"
    assert client.get(image + "&INFO").json()["gray_transfer_available"] is True
    url = image + "&CHAN=1&MINMAX=1:-2.0,2.0"
    for request in ("&JTL=1,0", "&RGN=10,20:109,89&BIN=1"):
        default = client.get(url + request)
        bt709 = client.get(url + request + "&TRANSFER=bt709")
        assert default.status_code == bt709.status_code == 200
        assert decode_jpeg(default.content).shape == decode_jpeg(bt709.content).shape
        assert default.content != bt709.content
        assert client.get(url + request + "&TRANSFER=bt709").content == bt709.content
    assert client.get(url + "&JTL=1,0&TRANSFER=unknown").status_code == 422
    neutral = image + "&MIX=1:0.333,0.333,0.333&JTL=1,0"
    color = image + "&MIX=1:0.333,0.167,0.083&JTL=1,0"
    assert client.get(neutral + "&TRANSFER=bt709").content != client.get(neutral).content
    assert client.get(color + "&TRANSFER=bt709").content == client.get(color).content


@pytest.mark.parametrize("request_type", ["JTL=1,0", "RGN=101,113:401,373&BIN=1", "RGN=101,113:701,673&BIN=2"])
def test_hdr_jpeg(client, request_type):
    if not hdr.hdr_available():
        pytest.skip("Ultra HDR encoder is unavailable")

    image = "/api?FIF=test.fits"
    assert client.get(image + "&INFO").json()["hdr_available"] is True

    for rendering in ("CHAN=1", "CHAN=1&CMP=hot", "MIX=1:0.5,0.5,0.5", "CHAN=1&INV=1"):
        tile = image + "&" + request_type + "&" + rendering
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

    default = client.get(image + "&CHAN=1&" + request_type + "&HDR=1")
    bt709 = client.get(image + "&CHAN=1&" + request_type + "&HDR=1&TRANSFER=bt709")
    assert bt709.status_code == 200
    assert b"MPF\x00" in bt709.content
    assert default.content != bt709.content
    neutral = image + "&MIX=1:0.333,0.333,0.333&" + request_type + "&HDR=1"
    alternate = client.get(neutral + "&TRANSFER=bt709")
    assert alternate.status_code == 200
    assert b"MPF\x00" in alternate.content
    assert alternate.content != client.get(neutral).content


def test_hdr_unavailable(client, monkeypatch):
    monkeypatch.setattr(hdr, "_load_encoder", lambda: None)
    image = "/api?FIF=test.fits"
    assert client.get(image + "&INFO").json()["hdr_available"] is False
    tile = image + "&JTL=1,0&CHAN=1"
    assert client.get(image + "&RGN=10,20:109,89&HDR=1").status_code == 501
    assert client.get(tile + "&HDR=1").status_code == 501
    assert client.get(tile).status_code == 200

def test_web_client(client):
    """
    Test web client endpoint.
    """
    response = client.get("/")
    assert response.status_code == 200 and "VisiOmatic" in response.text


def test_shutdown_endpoint_is_absent(client):
    assert client.get("/kill").status_code == 404
