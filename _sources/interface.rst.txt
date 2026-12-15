.. File interface.rst

.. include:: global.rst

.. _Section-HowToUse:

=====================
How to use VisiOmatic
=====================

The main window
===============

The Figure below shows the main window of the VisiOmatic web interface in its default configuration.

.. figure:: figures/web_interface.png
   :alt: Snapshot of Main Window
   :align: center

   Snapshot of the Main VisiOmatic Window

The main window contains a `"slippy map" <http://en.wikipedia.org/wiki/Tiled_web_map>`_ carrying the current image layer and optional vector overlays, plus a series of widgets.
One navigates through the image and its overlays by "dragging" the map to the desired position.
On computers this is done by clicking and holding the left button while moving the mouse, or by using the keyboard arrow keys.
On touch devices one must press and move a finger throughout the screen.

At the top left, two magnifier buttons can be used to zoom in (|magnifyplus|) or out (|magnifyminus|).
One can also zoom using the mouse wheel or the -/+ keys on computers, or with a `pinch gesture <http://en.wikipedia.org/wiki/Pointing_device_gesture#Touchpad_and_touchscreen_gestures>`_ on touch devices.
The user can switch to/from full screen mode by clicking the |fullscreen| button (third from the top).
The |menu| button (last from the top) opens the :ref:`Advanced Settings Menu <chap_advanced>`.

The coordinates of the *center* of the current field of view (indicated by the cross-shaped reticle) are displayed at the top-right of the main window, in the *Coordinate Pane*.
Depending on the configuration, a drop-down list allows the user to switch between equatorial (RA,Dec) and other types of coordinates, including image pixel coordinates.

Below the coordinate and pixel value displays, a *Navigation Pane* may be offered, offering a larger view of the current image, as well as the current field of view, represented by a shaded orange box.

The scale, as measured at the center of the main window, is displayed in the lower left corner.

The Coordinates Pane 
====================

The Coordinates pane shows the position at the center of the image and lets you navigate to another position, object, or detector.

1. Check the central coordinates and the current |FITS| extension (for mosaics of detectors) of the current field of view.
2. Pan to the given coordinates or to a given object.
3. Pan to a given detector for mosaic images stored as |MEF| files.

To move to specific coordinates or objects, simply click in the coordinates pane, and enter the desired coordinates or object name.
For sky images, enter a coordinate pair in decimal degrees (for example, ``350.123456 -17.33333``) or in sexagesimal notation (``10:12:45.3-45:17:50``).
The viewer parses coordinates locally. For an object name such as ``M 42``, it queries the CDS Sesame resolver using the **CDS mirror** selected in :ref:`Catalog Overlays <catalog-overlays>`.


The Pixel Value Pane 
====================

The Pixel Value Pane displays the value of the pixel at the center of the field of view in the current image channel.
The unit is defined by the content of the ``BUNIT`` |FITS| image keyword; if not found, |VisiOmatic| uses |ADU|_ (counts) by default.
A drop-down list at the left of the widget allows the user to select various value display options:

* ``Raw``: raw value.
* ``-Bkg``: background-subtracted value
* ``SB``: surface brightness in instrumental mag.arcsec\ :math:`^{-2}`
* ``SB-Bkg``: background-subtracted surface brightness in instrumental mag.arcsec\ :math:`^{-2}`.

Note that the value of the background is assumed to be constant over the whole image, which may lead locally to significant inaccuracies.


The Navigation Pane 
===================

The Navigation Pane allows the user to quickly move over the image. Just drag the shaded orange rectangle representing the current field of view to the desired location.
The Navigation Pane can be minimized by clicking on the pair of arrows that appear on the top right when hovering the area.

.. figure:: figures/navigation.png
   :alt: Navigation Pane
   :align: center
   :figwidth: 75%
   :width: 50%

   Snapshot of the Navigation Pane.

Server status
=============

The lower right corner shows the |VisiOmatic| logo, the package version and the server status disk.
Click the logo to visit the project website. The disk turns green when the server reports a successful health check and red when the check fails.
The viewer checks the server when it opens and every ten seconds after that.

.. _chap_advanced:

Advanced Settings
=================

The Advanced Settings menu button gives access to a taskbar with the following tabs, from top to bottom. See :numref:`advanced_menu` for an example.

* |equalizer2| Channel Mixing, which allows the user to choose which image channels to use for display, color compositing, or animation.
* |contrast| Image Preferences, for adjusting the image and choosing JPEG quality, HDR, contrast pivot and grayscale settings.
* |bookmark| Bookmarks, for saving and restoring the image center and zoom.
* |make-group| Catalog Overlays for superimposing multiple catalogs in vector form, e.g., the 2MASS Point Source Catalog :cite:`2003yCat.2246....0C` or the SDSS Photometric Catalog :cite:`2009ApJS..182..543A`.
* |location| Region Overlays, for overlaying Points Of Interest (such as local catalogs) or any local vector data sets in `GeoJSON <http://geojson.org/>`_ format.
* |plot| Profile Overlays, for plotting image profiles and (pseudo-)spectral energy distributions from the full precision pixel values stored on the server.
* |camera| Snapshots, for capturing snapshots of the current display or of the whole image.
* |cog| Preferences, for choosing the viewer theme.
* |info| Documentation, which opens a panel where any web page can be embedded, e.g., an online-manual.

.. _advanced_menu:

.. figure:: figures/advanced_menu.png
   :alt: Advanced Menu main view
   :align: center

   Snapshot of the Advanced Menu (emphasized at the left).

All dialogs use similar widgets.
The values in numerical widgets may be entered directly or decreased/increased using the -/+ buttons.
Note that the image is only updated when the buttons are released so that data exchanges between the server and the client remain within reasonable values.

Channel Mixing |equalizer2|
---------------------------

The Channel Mixing panel has two modes, which can be selected using the radio buttons located at the top of the dialog: the Single Channel (monochromatic) mode, and the Color Mixing (composite) mode.

In Single Channel mode, one can:

* Select an image channel for display
* Select a color map for the current channel using the LUT (lookup table) buttons
* Set the minimum and maximum channel levels
* Play forward or backward an animation of the channel sequence at a given framerate

The five color maps appear from left to right in the following order:

* **Grey** (default) goes from black at low intensities to white at high intensities.
* **LSB** (low surface brightness) shows faint emission as dark structure against the sky
  while bright cores appear white at the default display settings.
  A photographic precedent for this contrast reversal is Malin’s superposition of
  positive and negative images of Centaurus A :cite:`Malin1981`.
* **Jet** runs from dark blue through cyan, yellow, and red, making intensity ranges easy to distinguish.
* **Cold** runs from cyan through blue-violet to magenta.
* **Hot** runs from black through red and yellow to white.

In Multi-Channel mode, one can:

* Select an image channel to be included in the color mix
* Set the color this channel contributes to the mix
* Set the minimum and maximum channel levels
* Click on a channel name in the active channel list to edit a channel contributing to the current mix, or click on the trashcan button to remove it.

Colors are linearly interpolated between the selected channels.

.. figure:: figures/channel_mixing.png
   :alt: Advanced Menu Channel Mixing
   :align: center

   Snapshots of the Channel Mixing panel in Single Channel mode (left) and Color Mixing mode (right).
	   
.. _hdr-display:

Image Preferences |contrast|
----------------------------

The Image Preferences panel controls how pixel values are displayed, including brightness, contrast, and color.

* Color map inversion (negative mode)
* Brightness (additive factor)
* Contrast (scaling factor)
* Color saturation: 0 for gray levels, >1 for exaggerating colors
* Gamma correction: 2.2 for linear output on a properly calibrated monitor, higher values for compressing the dynamic range, lower values for expanding it

Click **Reset** to restore the initial values of the five controls above it.
The browser remembers the settings below **Reset** across images.

.. figure:: figures/image_prefs.png
   :alt: Image Preferences with Reset above JPEG quality, HDR, Contrast pivot and Grayscale
   :align: center
   :figwidth: 75%
   :width: 50%

   Snapshot of the Image Preferences panel.

**JPEG quality**
   Lowering the quality reduces the amount of data transferred and can make the viewer more responsive
   on slow connections. Lower values can also introduce visible compression artifacts.

**HDR**
   `High dynamic range (HDR) <https://en.wikipedia.org/wiki/High-dynamic-range_television>`_ lets a compatible browser and display show brighter image highlights.

   HDR is off by default. When enabled, VisiOmatic sends image tiles and image snapshots in the
   `Ultra HDR JPEG format <https://developer.android.com/media/platform/hdr-image-format>`_.
   Each tile contains a standard dynamic range (SDR) image and a gain map that tells an HDR viewer
   how much to brighten each pixel. An SDR viewer displays the base image.

   In HDR mode, false-color maps blend smoothly between their usual colors. Beyond the
   upper display cut, **jet** continues from red through orange toward pale yellow,
   **cold** shifts from magenta toward pale pink, and **hot** grows brighter while staying
   white. With the scale inverted, these highlights appear below the lower cut.

   The switch is disabled when the server has no Ultra HDR encoder. On Python 3.12 and newer,
   pip installs `imagecodecs <https://pypi.org/project/imagecodecs/>`_ with VisiOmatic.
   Its binary wheels include the encoder. The server can also use a system installation of
   `libultrahdr 1.4 or newer <https://github.com/google/libultrahdr>`_, including on Python 3.10 and 3.11.

**Contrast pivot**
   This setting chooses the intensity that stays at the same shade when you adjust contrast.
   **Measured sky** (the default) holds each channel's estimated background fixed, including in
   color composites. **Lower cut** restores the original contrast behavior. At contrast 1 the
   two settings give the same image.

**Grayscale**
   The grayscale curve determines which displayed shade of gray corresponds to each image intensity.

   **Default** uses the viewer's usual gamma adjustment. The other choices apply standard brightness curves:

   * `sRGB <https://en.wikipedia.org/wiki/SRGB>`_ is commonly used for web images and was designed for
     `desktop viewing at home or in an office <https://www.w3.org/Graphics/Color/sRGB>`_.
     Its curve gives dark tones more shades of gray than the same intensity range receives near white.
   * `BT.709 <https://en.wikipedia.org/wiki/Rec._709>`_ is the high-definition television standard.
     Programs are typically mastered for `dim surroundings <https://www.itu.int/rec/R-REC-BT.2035/en>`_,
     much like a living room in the evening. Its curve renders shadows darker than sRGB at the same input intensity.
   * `BT.2020 <https://en.wikipedia.org/wiki/Rec._2020>`_ is the ultra-high-definition television standard.
     Standard dynamic range programs using BT.2020 are also typically mastered for a dim room.
     VisiOmatic uses its 12-bit curve coefficients, which give a grayscale image almost the same appearance as BT.709.

   With a named curve, a gamma of 2.2 in **Image Preferences** applies the curve as defined.
   The selector is disabled if the server does not support grayscale curves.

.. #figure:: figures/contrast.jpg
   :alt: Example of contrast adjustments
   :align: center

   Examples of contrast adjustments. A contrast of 1.0 is set in the left image and of 2.0 in the right image, and all other settings are equal in both images. The image tones is strongly affected.
  
.. #figure:: figures/saturation.jpg
   :alt: Example of gamma adjustments
   :align: center

   Examples of saturation adjustments. A saturation of 1.0 is set in the left image and of 2.0 in the right image, and all other settings are equal in both images. The color intensity are strongly affected.

  
.. #figure:: figures/gamma.jpg
   :alt: Example of gamma adjustments
   :align: center

   Examples of gamma adjustments. A gamma of 1.0 is set in the left image and of 2.0 in the right image, and all other settings are equal in both images. The brightness is strongly affected.

	   
Bookmarks |bookmark|
--------------------

The Bookmarks panel saves positions and zoom levels so you can revisit them or play through a sequence of views.

Click **Save current view** to add a bookmark for the current image center and zoom.
Edit the name in the list and click the location icon to its left to fly to the saved view.
Drag a row by its handle to move it, or focus the handle and use the Up and Down keys.
Use the trash icon to delete one bookmark or **Clear all** to clear the current image's list.
The browser stores a separate list for each image, including the names and ordering.
The navigation row jumps to the first or last bookmark, steps to a neighbor, or plays the list in either direction.
Click the active play button to pause.
**Dwell (s)** sets how long playback stays at a bookmark after arriving. The icon at the right of the navigation row cycles through **No loop**, **Loop**, and **Back and forth**.


.. _catalog-overlays:

Catalog Overlays |make-group|
-----------------------------

The Catalog Overlays panel plots catalog sources over the current field of view so you can identify objects and compare catalogs.

Pan and zoom to the field you want to search, select a catalog and an overlay color, then click **GO**.
The default menu offers Gaia DR3, 2MASS, SDSS, Pan-STARRS1 and unWISE through |VizieR|_ at |CDS|_ :cite:`2000A&AS..143...23O`.
SkyBoT searches for Solar System objects at the image's observation time.

Choose **Add VizieR catalog** to search by title or enter a table identifier such as ``II/246/out``.
Selecting a suggestion adds the table to the menu. Click **GO** to plot its sources.
The browser remembers the menu and catalog colors across images. **Remove catalog** removes one entry from the menu.
**Reset catalog list** restores the configured entries and their original colors.

**CDS mirror**
   The mirror selector appears below the catalog menu when you select a VizieR catalog or choose **Add VizieR catalog**.
   The browser remembers your choice for both VizieR queries and Sesame object-name lookups.

   The default is `CDS (Strasbourg) <https://vizier.cds.unistra.fr/viz-bin/VizieR>`__.
   If a site is slow or unavailable, you can switch to `CfA (Harvard) <https://vizier.cfa.harvard.edu/viz-bin/VizieR>`__
   or `IDIA (South Africa) <https://vizier.idia.ac.za/viz-bin/VizieR>`__.

Each query creates an overlay. Use its checkbox to hide or show it, click its name to bring it to the front, or click its trash icon to delete the overlay.

.. figure:: figures/catalog_overlays.png
   :alt: Catalog Overlays with the CDS mirror selector below Gaia DR3 and a source popup on the map
   :align: center

   Gaia DR3 (yellow) and 2MASS (blue) overlaid on the same field. The popup shows a Gaia source.

Click a source to inspect its fields. For added VizieR tables that declare an identifier,
click the identifier in the popup to open a 0.1 arcsecond radius search around the source in that table.


Region Overlays |location|
--------------------------

The Region Overlays panel displays configured points and regions of interest, such as local catalog sources and detector footprints, on the image.

Some overlays provide additional information in a popup when you click a point or region.

Choose a configured region and a color, then click **GO** to display it.

.. #figure:: figures/Advanced_Menu_Regions.jpg
   :alt: Region Overlays
   :align: center

   Snapshot of the Region Overlay panel.
   
Profile Overlays  |plot|
------------------------

The Profile overlay dialog gives the user the possibility to extract pixel values directly from the scientific data. These data are unaffected by channel mixing, image scaling or compression.

The profile option extracts series of pixel values along lines of constant galactic longitude or latitude. The line color is pink by default and can be changed using the color picker. The line itself is positioned on the image by first dragging the map to the desired start coordinate, pressing the "START" button, and dragging the map to the desired end coordinate and pressing the "END" button. After some calculation, a window appears with a plot of the image profile along the selected line. In mono-channel mode, a single line is plotted that corresponds to the currently selected channel. In color mode, all active channels are plotted, with their channel mixing color. On devices equipped with a mouse one can zoom inside the plots by clicking with the left button and selecting the zoom region. Double-click to zoom out. The plot window can be closed by clicking/touching the small cross in the upper right corner, and reopened at any time by clicking on the line.

Each request can return up to 65,536 samples and 262,144 pixel values across all selected channels. Shorten the line or select fewer channels if a profile exceeds these limits.

.. #figure:: figures/Advanced_Menu_Profile_Profile.jpg
   :alt: Profile Overlays - Profile
   :align: center

   Snapshot of the Profile Overlay panel with a line profile.


The spectrum option, as its name implied extracts pixel data along the channel axis at a given position. The position is selected by dragging the map to the desired coordinate and clicking on the "Go" button. A circle marker appears with the color that was selected using the color picker (purple by default). After some calculation, a window pops out with the "spectrum" of pixel values at the selected coordinate. Note that the ordering of pixel values follows that of the channels in the data cube.

.. #figure:: figures/Advanced_Menu_Profile_Spectrum.jpg
   :alt: Profile Overlays - Spectrum
   :align: center

   Snapshot of the Profile Overlay panel with a "spectrum" plot.

Snapshots |camera|
------------------

**Image** saves the current field of view as a JPEG without overlays.
Choose **current** for the displayed resolution or **native** for the original image resolution.
With **HDR** enabled in :ref:`Image Preferences <hdr-display>`, both options save an Ultra HDR JPEG with a gain map.

**Screen** includes visible map overlays and hides the viewer controls.
Choose **PNG** or **JPEG** and click the image button to save an SDR screenshot.
Use the printer button to print or save a PDF.

.. _viewer-preferences:

Preferences |cog|
-----------------

The **Theme** menu sets the colors of the viewer's menus and controls.
**Auto** follows the system's light or dark appearance. Choose **Light**, **Dark** or **CFHT** for a fixed theme.
The browser remembers your choice across images.


Documentation panel |info| 
--------------------------

Clicking on the |info| symbol (which may be located at the bottom of the taskbar) brings up the online documentation panel.
A navigation bar is located at the bottom of the panel to facilitate browsing through the provided documentation or website sections and come back to the main page.
Finally, a download button (PDF Symbol |pdf|) located at the bottom right of the Manual Pane may be present to allow the user saving an entire manual as a PDF file for offline reading.
   
.. #figure:: figures/Advanced_Menu_Manual.jpg
   :alt: Documentation
   :align: center

   Snapshot of the Documentation panel

