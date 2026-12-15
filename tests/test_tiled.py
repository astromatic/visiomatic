"""
Image tiling module tests
"""
# Copyright CFHT/CNRS/CEA/UParisSaclay
# Licensed under the MIT licence

from os.path import join
from types import SimpleNamespace

from astropy.io import fits
import cv2
import numpy as np
import pytest
from simplejpeg import decode_jpeg

from visiomatic.server import config, hdr

from visiomatic.server import tiled

from .fixures import tmp_cachedir, tmp_image

def test_PixelValueModel():
    """
    Test instantiation and validation of the PixelValueModel pydantic model.
    """
    assert tiled.PixelValueModel(values=[1.1, 2.2])
    assert tiled.PixelValueModel(values=[-0.1, None])
    with pytest.raises(Exception):
        assert tiled.PixelValueModel(values=1.1)


def test_PixelModel():
    """
    Test instantiation and validation of the PixelModel pydantic model.
    """
    assert tiled.PixelModel(x=128, y=129, values=[1.1, 2.2])
    assert tiled.PixelModel(x=128, y=129, values=[-0.1, None])
    with pytest.raises(Exception):
        assert tiled.PixelModel(x=128, values=[1.1, 2.2])


def test_ProfileModel():
    """
    Test instantiation and validation of the ProfileModel pydantic model.
    """
    assert tiled.ProfileModel(
        profile=[
            tiled.PixelModel(x=128, y=129, values=[1.1, 2.2])
        ]
    )
    assert tiled.ProfileModel(
        profile=[
            tiled.PixelModel(x=128, y=129, values=[-0.1, None])
        ]
    )
    with pytest.raises(Exception):
        tiled.ProfileModel(
            profile=[
                tiled.PixelModel(y=129, values=[1.1, 2.2])
            ]
        )


def test_get_object_filename():
    """
    Test retrieval of tiled object from original image filename.
    """
    cache_dir = config.settings["cache_dir"]
    config.settings["cache_dir"] = "/cache"
    filename = "/tmp/test.fits"
    result = tiled.get_object_filename(filename)
    config.settings["cache_dir"] = cache_dir
    assert result == join("/cache", "%2Ftmp%2Ftest.fits.pkl")
    

def test_get_data_filename():
    """
    Test retrieval of data mosaic from original image filename.
    """
    cache_dir = config.settings["cache_dir"]
    config.settings["cache_dir"] = "/cache"
    filename = "/tmp/test.fits"
    result = tiled.get_data_filename(filename)
    config.settings["cache_dir"] = cache_dir
    assert result == join("/cache", "%2Ftmp%2Ftest.fits.data.np")


def test_get_tiles_filename():
    """
    Test retrieval of tiled multiresolution mosaic filename
    from original image filename.
    """
    cache_dir = config.settings["cache_dir"]
    config.settings["cache_dir"] = "/cache"
    filename = "/tmp/test.fits"
    result = tiled.get_tiles_filename(filename)
    config.settings["cache_dir"] = cache_dir
    assert result == join("/cache", "%2Ftmp%2Ftest.fits.tiles.np")


def test_get_image_filename():
    """
    Test retrieval of original image filename from encoded prefix.
    """
    prefix = "/cache/%2Ftmp%2Ftest.fits"
    assert tiled.get_image_filename(prefix) == "/tmp/test.fits"


def test_tiled(tmp_image, tmp_cachedir):
    """
    Test tile object and data initialization.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    data = tiled_image.get_data()
    # Check that the standard deviation of the data is close to 1.
    assert 0.9 < np.std(data) < 1.1
    # A second time to pick up data from the cached object
    assert np.all(
        tiled_image.get_data() == tiled.pickledTiled(tmp_image).get_data()
    )
    # Wrong filename
    with pytest.raises(Exception):
        assert tiled.pickledTiled("do_not_exist")


@pytest.mark.parametrize(
    "detsec, mosaic_shape, x_pixels, y_pixels",
    [
        ("[11:18,21:26]", (6, 8), [2, 3, 4, 5], [3, 4, 5]),
        ("[18:11,26:21]", (6, 8), [7, 6, 5, 4], [4, 3, 2]),
        ("[11:14,21:23]", (3, 4), [1, 2, 3, 4], [1, 2, 3]),
        ("[14:11,23:21]", (3, 4), [4, 3, 2, 1], [3, 2, 1]),
    ],
)
def test_tiled_detector_sections(tmp_path, detsec, mosaic_shape, x_pixels, y_pixels):
    pixels = np.arange(48, dtype=np.float32).reshape(6, 8) + 1
    header = fits.Header({
        "DETSEC": detsec, "DATASEC": "[2:5,3:5]", "CRPIX1": 3, "CRPIX2": 4,
    })
    filename = tmp_path / "detector.fits"
    fits.HDUList([fits.PrimaryHDU(), fits.ImageHDU(pixels, header)]).writeto(filename)

    mosaic = tiled.Tiled(str(filename), tilesize=(4, 4), cache_dir=tmp_path, nthreads=1)
    expected = np.zeros(mosaic_shape, dtype=np.float32)
    expected[np.ix_(np.array(y_pixels) - 1, np.array(x_pixels) - 1)] = pixels[2:5, 1:5]
    np.testing.assert_array_equal(mosaic.get_data()[0], expected)

    model = mosaic.get_model()
    assert model.images[0].header["DETSEC"] == detsec
    assert model.images[0].dataslice == [[2, 5, 1], [3, 5, 1]]
    for axis, coords in enumerate((x_pixels, y_pixels), 1):
        step = coords[1] - coords[0]
        assert model.images[0].detslice[axis - 1] == [coords[0], coords[-1], step]
        assert model.header[f"CRPIX{axis}"] == coords[1]
        assert model.header[f"CD{axis}_{axis}"] == step


@pytest.mark.parametrize(
    "detsec, datasec",
    [("[11:18,21:23]", "[2:5,3:5]"), ("[11:18,21:26]", "[2:5,3:7]")],
)
def test_tiled_rejects_incompatible_detector_sections(tmp_path, detsec, datasec):
    header = fits.Header({"DETSEC": detsec, "DATASEC": datasec})
    filename = tmp_path / "invalid.fits"
    primary = fits.PrimaryHDU()
    detector = fits.ImageHDU(np.arange(48).reshape(6, 8), header, name="DET11.SCI")
    fits.HDUList([primary, detector]).writeto(filename)

    with pytest.raises(IndexError, match=r"Inconsistent DETSEC and/or DATASEC values in DET11\.SCI"):
        tiled.Tiled(str(filename), cache_dir=tmp_path, nthreads=1)
    assert not list(tmp_path.glob("*.data.np"))


def test_delTiled(tmp_image, tmp_cachedir):
    """
    Test tiling of tiled object and data.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    assert tiled.delTiled(tmp_image) is None


def test_get_iipheaderstr(tmp_image, tmp_cachedir):
    """
    Test legacy IIP header retrieval.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    assert "IIP:1.0" in tiled_image.get_iipheaderstr()


def test_get_tile_raster(tmp_image, tmp_cachedir):
    """
    Test tile raster retrieval at two different resolution levels.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    # First tile with default settings
    raster = tiled_image.get_tile_raster(0, 0, channel=1)
    assert np.any(raster != tiled_image.get_tile_raster(1, 0, channel=1))
    # Non-gray colormap should generate RGB data (3 channels)
    raster = tiled_image.get_tile_raster(0, 0, channel=1, colormap='jet')
    assert raster.shape[2] == 3
    # Color mix should generate RGB data (3 channels)
    raster = raster = tiled_image.get_tile_raster(0, 0, mix=((1, 0.5, 0.5, 0.5),))
    assert raster.shape[2] == 3



def test_hdr_raster_preserves_highlights(tmp_image, tmp_cachedir):
    config.settings["cache_dir"] = tmp_cachedir
    image = tiled.pickledTiled(tmp_image)
    pixels = np.array([[[0.0, 0.5, 1.0, 2.0]]], dtype=np.float32)
    cuts = ((1, 0.0, 1.0),)

    sdr = image.convert_tile(pixels, channel=1, minmax=cuts, gamma=2.2)
    hdr = image.convert_tile(pixels, channel=1, minmax=cuts, gamma=2.2, hdr=True)
    assert sdr[0, -1, 0] == sdr[0, -2, 0]
    np.testing.assert_array_equal(hdr[0, :, 0], pixels[0, 0])


@pytest.mark.parametrize("channel", [1, None])
@pytest.mark.parametrize("hdr_mode", [False, True])
def test_sky_contrast_keeps_each_background_fixed(tmp_path, channel, hdr_mode):
    path = tmp_path / "bands.fits"
    pixels = np.array([[[12., 13.]], [[45., 48.]], [[-8., -7.]]], dtype=np.float32)
    fits.writeto(path, np.tile(pixels, (1, 8, 8)))
    image = tiled.Tiled(str(path), cache_dir=tmp_path)
    image.images[0].background_level = pixels[:, 0, 0]
    image.cmix = np.eye(3, dtype=np.float32)
    options = dict(channel=channel, minmax=((1, 10., 20.), (2, 40., 60.), (3, -10., 0.)),
                   gamma=2.2, brightness=5., hdr=hdr_mode)
    reference = image.convert_tile(pixels, contrast=1., **options)
    np.testing.assert_array_equal(reference, image.convert_tile(pixels, contrast=1.,
                                                               sky_contrast=True, **options))
    result = image.convert_tile(pixels, contrast=2., sky_contrast=True, **options)
    np.testing.assert_allclose(result[:, 0], reference[:, 0], atol=1e-6)
    assert np.all(result[:, 1] > reference[:, 1])
    legacy = image.convert_tile(pixels, contrast=2., **options)
    assert np.all(legacy[:, 0] > reference[:, 0])


def test_lsb_default_cuts(tmp_image, tmp_cachedir):
    image = tiled.pickledTiled(tmp_image, cache_dir=tmp_cachedir)
    pixels = np.array([[[-2., 0., 2., 20., 400.]]], dtype=np.float32)
    rgb = image.convert_tile(pixels, channel=1, minmax=((1, -2., 400.),),
                             brightness=0, contrast=1, gamma=2.2, colormap='lsb')
    gray = rgb[0, :, 0]
    np.testing.assert_array_equal(rgb, np.repeat(gray[None, :, None], 3, axis=2))
    assert 255 > gray[0] > gray[1] > gray[2] == 0
    assert 0 < gray[3] < gray[4] == 255


@pytest.mark.parametrize("name, peak", [
    ("lsb", [1., 1., 1.]), ("jet", [1., .85, .35]), ("hot", [1., 1., 1.]),
    ("cool", [1., .55, 1.]), ("cold", [1., .55, 1.]),
])
@pytest.mark.parametrize("invert", [False, True])
def test_hdr_colormap_interpolation_and_highlights(tmp_image, tmp_cachedir, name, peak, invert):
    image = tiled.pickledTiled(tmp_image, cache_dir=tmp_cachedir)
    tone = np.array([100, 100.5, 101, 255], dtype=np.float32) / 255
    headroom = np.array([1.0001, 2., hdr.HDR_HEADROOM, hdr.HDR_HEADROOM + 1])
    samples = np.r_[((1 - tone) if invert else tone) ** 2.2,
                    (1 - headroom) if invert else headroom].astype(np.float32)
    rgb = image.convert_tile(samples[None, None, :], channel=1, minmax=((1, 0., 1.),),
                             brightness=0, contrast=1, gamma=2.2, colormap=name,
                             hdr=True, invert=invert)[0]
    palette = tiled.hdr_colormaps[name]
    np.testing.assert_allclose(rgb[[0, 2, 3]], palette[[100, 101, 255]], atol=2e-6)
    np.testing.assert_allclose(rgb[1], (palette[100] + palette[101]) / 2, atol=2e-6)
    np.testing.assert_allclose(rgb[4], rgb[3], atol=2e-4)
    assert np.all(np.diff(rgb[3:7], axis=0) >= 0)
    np.testing.assert_allclose(rgb[6], np.array(peak) * hdr.HDR_HEADROOM, atol=1e-5)
    np.testing.assert_array_equal(rgb[7], rgb[6])


@pytest.mark.parametrize("curve", [None, "srgb", "bt709", "bt2020"])
def test_inverted_hdr_preserves_sky_tones(tmp_path, curve):
    if not hdr.hdr_available():
        pytest.skip("Ultra HDR encoder is unavailable")
    sky = np.linspace(0.0, 0.04, 128, dtype=np.float32)
    path = tmp_path / "sky.fits"
    fits.writeto(path, np.broadcast_to(sky, (128, 128)))
    image = tiled.pickledTiled(path, cache_dir=tmp_path)
    settings = dict(channel=1, minmax=((1, 0., 1.),), brightness=0, contrast=1,
                    gamma=2.2, invert=True, gray_transfer=curve)
    sdr = decode_jpeg(image.get_encoded_tile(0, 0, quality=95, **settings), colorspace="Gray")
    hdr_tile = image.get_encoded_tile(0, 0, quality=95, hdr=True, **settings)
    assert b"MPF\x00" in hdr_tile
    preview = decode_jpeg(hdr_tile, colorspace="Gray")
    # Separate JPEG encodes can differ by a few code values.
    np.testing.assert_allclose(preview.astype(float), sdr, atol=4)
    assert np.unique(preview).size >= 35

    cuts = np.array([[[-1.0, 0.0, 1.0, 2.0]]], dtype=np.float32)
    raster = image.convert_tile(cuts, hdr=True, **settings)
    np.testing.assert_allclose(raster[0, :, 0], [2.0, 1.0, 0.0, 0.0], atol=1e-6)


def test_grayscale_display_curves_and_relative_gamma(tmp_image, tmp_cachedir):
    config.settings["cache_dir"] = tmp_cachedir
    image = tiled.pickledTiled(tmp_image)
    linear = np.linspace(0, 1, 4096, dtype=np.float32)
    pixels = linear[None, None, :]
    settings = dict(channel=1, minmax=((1, 0., 1.),), brightness=0, contrast=1)
    bt709 = image.convert_tile(pixels, gamma=2.2, gray_transfer="bt709", **settings)[0, :, 0]
    reference = np.where(linear < 0.018, 4.5 * linear, 1.099 * linear ** 0.45 - 0.099)
    np.testing.assert_allclose(bt709, np.rint(255 * reference), atol=1)

    bt2020 = image.convert_tile(pixels, gamma=2.2, gray_transfer="bt2020", **settings)[0, :, 0]
    reference = np.where(linear < 0.0181, 4.5 * linear, 1.0993 * linear ** 0.45 - 0.0993)
    np.testing.assert_allclose(bt2020, np.rint(255 * reference), atol=1)
    assert np.any(bt709 != bt2020)

    lighter = image.convert_tile(pixels, gamma=4.4, gray_transfer="bt709", **settings)[0, :, 0]
    assert lighter[1024] > bt709[1024]
    np.testing.assert_array_equal(
        image.convert_tile(pixels, gamma=2.2, gray_transfer="bt709", invert=True, **settings)[0, :, 0],
        255 - bt709,
    )
    np.testing.assert_array_equal(
        image.convert_tile(pixels, gamma=2.2, colormap="jet", gray_transfer="bt709", **settings),
        image.convert_tile(pixels, gamma=2.2, colormap="jet", **settings),
    )
    mix_settings = dict(minmax=settings["minmax"], gamma=2.2, brightness=0, contrast=1)
    neutral = ((1, 1/3, 1/3, 1/3),)
    color = ((1, 1/3, 1/6, 1/12),)
    mixed = image.convert_tile(pixels, mix=neutral, gray_transfer="bt709", **mix_settings)
    np.testing.assert_array_equal(mixed, np.repeat(bt709[None, :, None], 3, axis=2))
    np.testing.assert_array_equal(
        image.convert_tile(pixels, mix=color, gray_transfer="bt709", **mix_settings),
        image.convert_tile(pixels, mix=color, **mix_settings),
    )


def test_get_encoded_tile(tmp_image, tmp_cachedir):
    """
    Test encoded tile (e.g., JPEG) retrieval and encoding.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    tile = tiled_image.get_encoded_tile(0, 0)
    # A second time to pick up the cached encoded tile
    assert np.all(tiled_image.get_encoded_tile(0, 0) == tile)
    # Check that it differs from another  encoded tile
    assert np.any(tiled_image.get_encoded_tile(1, 0) != tile)


def test_get_encoded_region(tmp_image, tmp_cachedir):
    """
    Test encoded region (e.g., JPEG) retrieval and encoding.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    # Use overflowed coordinates to test for clipping
    region = tiled_image.get_encoded_region([(-1,-3), (2261,3255)], binning=1)
    # Check that it differs from another  encoded tile
    assert np.any(
        tiled_image.get_encoded_region([(4,11), (264,263)], binning=2) != region)
    # Check that inconsistent coordinates trigger exception
    with pytest.raises(Exception):
        assert tiled_image.get_encoded_region([(500,11), (26,263)], binning=1)


def test_binned_region_clips_to_stored_tiles(tmp_path):
    path = tmp_path / "odd.fits"
    fits.writeto(path, np.ones((1025, 1025), dtype=np.float32))
    image = tiled.Tiled(str(path), cache_dir=tmp_path)
    image.max_region_tile_count = 4
    region = image.get_encoded_region(((-10, -10), (1100, 1100)), binning=2, channel=1)
    assert decode_jpeg(region).shape[:2] == (512, 512)
    with pytest.raises(IndexError, match="Inconsistent"):
        image.get_encoded_region(((1025, 1025), (1100, 1100)), binning=2)


def test_region_tile_limit_is_checked_before_rendering(tmp_image, tmp_cachedir, monkeypatch):
    config.settings["cache_dir"] = tmp_cachedir
    image = tiled.pickledTiled(tmp_image)
    monkeypatch.setattr(image, "max_region_tile_count", 1)
    monkeypatch.setattr(image, "get_tile_raster", lambda *args, **kwargs: pytest.fail("rendered tile"))
    with pytest.raises(IndexError, match="server limit of 1 tile"):
        image.get_encoded_region(((1, 1), (300, 300)))


def test_get_pixel_values(tmp_image, tmp_cachedir):
    """
    Test pixel value retrieval.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    # Get pixel value at the first image pixel
    val = tiled_image.get_pixel_values((1), (1,1)).values[0]
    # Check that the pixel value is different at a different position
    assert tiled_image.get_pixel_values((1), (1,2)).values[0] != val
    # Check that pixel values outside the raster area are None
    assert tiled_image.get_pixel_values((1), (-1, 10)).values[0] == None
    assert tiled_image.get_pixel_values((1), (10000,20000)).values[0] == None


def test_get_profiles(tmp_image, tmp_cachedir):
    """
    Test image profile retrieval.
    """
    config.settings["cache_dir"] = tmp_cachedir
    tiled_image = tiled.pickledTiled(tmp_image)
    assert tiled_image.get_profiles((1,), (1,4), (101,420))
    profile = tiled_image.get_profiles((1,), (2, 1), (0, 1)).profile
    assert [(pixel.x, pixel.y) for pixel in profile] == [(1, 0), (0, 0), (-1, 0)]
    assert np.isnan(profile[-1].values[0])



@pytest.mark.parametrize("hdu_type", [fits.PrimaryHDU, fits.CompImageHDU])
def test_fits_build_limit_checks_headers_before_loading_pixels(tmp_path, monkeypatch, hdu_type):
    filename = tmp_path / "source.fits"
    hdu_type(np.ones((16, 16), dtype=np.int16)).writeto(filename)

    def unexpected_data(_hdu):
        pytest.fail("The build limit must be checked before accessing FITS data")

    monkeypatch.setattr(hdu_type, "data", property(unexpected_data))
    with pytest.raises(tiled.ImageBuildLimitError, match="Decoded FITS image data"):
        tiled.Tiled(str(filename), tilesize=(16, 16), cache_dir=tmp_path, max_image_cache_bytes=1024)
    assert not list(tmp_path.glob("*.np"))
    assert not list(tmp_path.glob("*.pkl"))


def test_fits_build_budget_counts_mosaic_and_tiles_before_allocating(tmp_path, monkeypatch):
    filename = tmp_path / "source.fits"
    fits.writeto(filename, np.ones((32, 32), dtype=np.int16))
    mosaic = tmp_path / "mosaic.fits"
    fits.HDUList([
        fits.PrimaryHDU(),
        fits.ImageHDU(np.ones((16, 16), dtype=np.int16), fits.Header({"DETSEC": "[1:16,1:16]"})),
        fits.ImageHDU(np.ones((16, 16), dtype=np.int16), fits.Header({"DETSEC": "[33:48,1:16]"})),
    ]).writeto(mosaic)

    def unexpected_memmap(*args, **kwargs):
        pytest.fail("A rejected FITS build must not allocate cache arrays")

    monkeypatch.setattr(tiled.np, "memmap", unexpected_memmap)
    # Input samples fit, but the padded pyramid and mosaic do not, including detector gaps.
    for source in (filename, mosaic):
        with pytest.raises(tiled.ImageBuildLimitError, match="mosaic and tile pyramid"):
            tiled.Tiled(str(source), tilesize=(16, 16), cache_dir=tmp_path, max_image_cache_bytes=8192)

    monkeypatch.setattr(tiled, "disk_usage", lambda _: SimpleNamespace(free=8192))
    with pytest.raises(tiled.ImageBuildLimitError, match="insufficient free disk space"):
        tiled.Tiled(str(filename), tilesize=(16, 16), cache_dir=tmp_path, max_image_cache_bytes=16384)


def test_pyramid_for_odd_tile_sizes(tmp_path):
    data = np.arange(2 * 49 * 71, dtype=np.float32).reshape(2, 49, 71)
    filename = str(tmp_path / "cube.fits")
    fits.writeto(filename, data)
    image = tiled.Tiled(filename, tilesize=(15, 17), cache_dir=tmp_path)
    tiles = image.get_tiles()
    flipped = data[:, ::-1, :]
    np.testing.assert_array_equal(tiles[0], flipped[:, :15, :17])
    padded_border = np.zeros((2, 15, 17), dtype=np.float32)
    padded_border[:, :4, :3] = flipped[:, 45:, 68:]
    np.testing.assert_array_equal(tiles[image.tiles_end[0] - 1], padded_border)
    for channel in range(2):
        expected = cv2.resize(flipped[channel, :30, :34].astype(np.float64),
                              (17, 15), interpolation=cv2.INTER_AREA)
        np.testing.assert_array_equal(tiles[image.tiles_start[1], channel],
                                      expected.astype(np.float32))
