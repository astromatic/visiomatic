/**
 #	This file part of:	VisiOmatic
 * @file User Interface for setting the rendering of a VisiOmatic layer.

 * @requires control/UI.js

 * @copyright (c) 2014-2023 CNRS/IAP/CFHT/SorbonneU/CEA/UParisSaclay
 * @author Emmanuel Bertin <bertin@cfht.hawaii.edu>
*/
import {DomUtil, TileLayer, Util} from 'leaflet';

import {UI} from './UI';
import {FlipSwitch} from './widget';

const qualityPreference = 'visiomaticJPEGQuality';
const pivotPreference = 'visiomaticContrastPivot';
const hdrPreference = 'visiomaticHDR';
const grayTransferPreference = 'visiomaticGrayTransfer';
const grayTransfers = {'': 'Default', srgb: 'sRGB', bt709: 'BT.709', bt2020: 'BT.2020'};


export const ImageUI = UI.extend( /** @lends ImageUI */ {
	options: {
		title: 'Image preferences',
		collapsed: true,
		position: 'topleft'
	},

	/**
	 * Create a VisiOmatic dialog for setting the VisiOmatic layer rendering.

	 * @extends UI
	 * @memberof module:control/ImageUI.js
	 * @constructs
	 * @param {object} [options] - Options.

	 * @param {string} [options.title='Image preferences']
	   Title of the dialog window or panel.

	 * @see {@link UI} for additional control options.

	 * @returns {ImageUI} Instance of a user interface for the rendering
	 * preferences.
	 */
	initialize: function (options) {
		Util.setOptions(this, options);

		this._className = 'visiomatic-control';
		this._id = 'visiomatic-image';
		this._sideClass = 'image';
		this._initsettings = {};
	},

	addTo: function (dest) {
		const map = dest._sidebar ? dest._map : dest;
		const quality = Number(localStorage.getItem(qualityPreference));
		if (Number.isInteger(quality) && quality >= 1 && quality <= 100) {
			map.options.jpegQuality = quality;
		}
		map.options.skyContrast = localStorage.getItem(pivotPreference) !== 'lower';
		map.fire('contrastpivotchange');
		map.options.hdr = localStorage.getItem(hdrPreference) === 'true';
		const transfer = localStorage.getItem(grayTransferPreference);
		map.options.grayTransfer = Object.hasOwn(grayTransfers, transfer) ? transfer : '';
		map.fire('graytransferchange');
		return UI.prototype.addTo.call(this, dest);
	},

	/**
	 * Copy rendering settings from a VisiOmatic layer.
	 * @param {VTileLayer} layer
	   VisiOmatic layer.
	 * @param {object} settings
	   Object where to save the settings properties.
	 */
	saveSettings: function (layer, settings) {
		if (!settings) {
			return;
		}

		const	visio = layer.visio;
		settings.invertCMap = visio.invertCMap;
		settings.brightness = visio.brightness;
		settings.contrast = visio.contrast;
		settings.colorSaturation = visio.colorSaturation;
		settings.gamma = visio.gamma;
	},

	/**
	 * Copy rendering settings to a VisiOmatic layer.
	 * @param {VTileLayer} layer
	   VisiOmatic layer.
	 * @param {object} settings
	   Object where to save the settings properties.
	 */
	loadSettings: function (layer, settings) {
		if (!settings) {
			return;
		}

		const	visio = layer.visio;
		visio.invertCMap = settings.invertCMap;
		this._updateInput(this._input.invertCMap, settings.invertCMap);
		visio.brightness = settings.brightness;
		this._updateInput(this._input.brightness, settings.brightness);
		visio.contrast = settings.contrast;
		this._updateInput(this._input.contrast, settings.contrast);
		visio.colorSaturation = settings.colorSaturation;
		this._updateInput(this._input.colorSaturation, settings.colorSaturation);
		visio.gamma = settings.gamma;
		this._updateInput(this._input.gamma, settings.gamma);
	},

	/**
	 * Initialize the rendering preference dialog.
	 * @private
	 */
	_initDialog: function () {
		const	_this = this,
			className = this._className,
			layer = this._layer,
			visio = layer.visio,
			map = this._map;

		// _input will contain widget instances
		this._input = {};

		// copy initial image parameters from the layer object
		this.saveSettings(layer, this._initsettings);

		// Invert
		this._input.invertCMap = this._addSwitchInput(
			layer,
			'invertCMap',
			this._dialog,
			'Invert:',
			'Invert color map(s)',
			visio.invertCMap
		);

		// Brightness
		this._input.brightness = this._addNumericalInput(
			layer,
			'brightness',
			this._dialog,
			'Brightness:',
			'Adjust brightness. 0.0: normal',
			visio.brightness,
			0.05,
			-10.0, 10.0
		);

		// Contrast
		this._input.contrast = this._addNumericalInput(
			layer,
			'contrast',
			this._dialog,
			'Contrast:',
			'Adjust Contrast. 1.0: normal',
			visio.contrast,
			0.1,
			0.0, 1000.0
		);

		// Colour saturation
		this._input.colorSaturation = this._addNumericalInput(
			layer,
			'colorSaturation',
			this._dialog,
			'Color Sat.:',
			'Adjust Color Saturation. 0: B&W, 1.0: normal',
			visio.colorSaturation,
			0.05,
			0.0, 5.0,
			layer.updateMix
		);

		// Gamma
		this._input.gamma = this._addNumericalInput(
			layer,
			'gamma',
			this._dialog,
			'Gamma:',
			'Adjust gamma. 2.2 applies a selected grayscale curve as defined.',
			visio.gamma,
			0.05,
			0.2, 5.0
		);

		// Reset settings button
		const line = this._addDialogLine('Reset:', this._dialog),
		    elem = this._addDialogElement(line);

		this._addButton(
			className + '-button',
			elem,
			'image-reset',
			'Reset image settings',
			function () {
				_this.loadSettings(layer, _this._initsettings);
				layer.updateMix();
				layer.redraw();
			}
		);

		// Display preferences shared across images
		// JPEG quality
		this._input.quality = this._addNumericalInput(
			layer,
			'quality',
			this._dialog,
			'JPEG quality:',
			'Adjust JPEG compression quality. 1: lowest, 100: highest',
			visio.quality,
			1,
			1, 100,
			() => {
				const quality = Number.isFinite(visio.quality) ? Math.round(visio.quality) :
					map.options.jpegQuality ?? layer.visioDefault.quality;
				visio.quality = map.options.jpegQuality = quality;
				this._input.quality.spinbox.value(quality);
				localStorage.setItem(qualityPreference, quality);
			}
		);

		const hdrAvailable = !!visio.hdrAvailable,
			hdrLine = this._addDialogLine('HDR:', this._dialog),
			hdrElement = this._addDialogElement(hdrLine),
			hdrSwitch = new FlipSwitch(hdrElement, {
				id: 'visiomatic-hdr',
				checked: hdrAvailable && map.options.hdr,
				title: hdrAvailable ? 'Show brighter highlights on HDR displays' :
					'Ultra HDR is unavailable on this server'
			}),
			hdrInput = hdrElement.querySelector('input');

		hdrInput.disabled = !hdrAvailable;
		hdrInput.setAttribute('aria-label', 'HDR');
		hdrSwitch.on('change', () => {
			map.options.hdr = hdrSwitch.value();
			localStorage.setItem(hdrPreference, map.options.hdr);
			map.eachLayer(layer => {
				if (layer.visio?.hdrAvailable) {
					TileLayer.prototype.redraw.call(layer);
				}
			});
		});

		const pivotLine = this._addDialogLine('Contrast pivot:', this._dialog);
		const pivotWrapper = DomUtil.create('div', className + '-select', this._addDialogElement(pivotLine));
		const pivotSelect = DomUtil.create('select', className + '-select', pivotWrapper);
		pivotSelect.setAttribute('aria-label', 'Contrast pivot');
		pivotSelect.add(new Option('Measured sky', 'sky'));
		pivotSelect.add(new Option('Lower cut', 'lower'));
		pivotSelect.disabled = !visio.skyContrastAvailable;
		pivotSelect.value = !pivotSelect.disabled && map.options.skyContrast ? 'sky' : 'lower';
		pivotWrapper.title = pivotSelect.disabled ? 'This server supports the lower-cut pivot only' :
			'Intensity held fixed when adjusting contrast';
		pivotSelect.addEventListener('change', () => {
			map.options.skyContrast = pivotSelect.value === 'sky';
			localStorage.setItem(pivotPreference, pivotSelect.value);
			map.eachLayer(layer => {
				if (layer.visio?.skyContrastAvailable) {
					TileLayer.prototype.redraw.call(layer);
				}
			});
			map.fire('contrastpivotchange');
		});

		const grayLine = this._addDialogLine('Grayscale:', this._dialog);
		const grayElement = this._addDialogElement(grayLine);
		const grayWrapper = DomUtil.create('div', className + '-select', grayElement);
		const graySelect = DomUtil.create('select', className + '-select', grayWrapper);
		graySelect.setAttribute('aria-label', 'Grayscale curve');
		const grayTransferAvailable = visio.grayTransferAvailable;
		graySelect.disabled = !grayTransferAvailable;
		grayWrapper.title = grayTransferAvailable ? 'Display curve for grayscale images' :
			'Grayscale curves require an updated VisiOmatic server. Restart it after updating.';
		if (grayTransferAvailable) {
			for (const [curve, label] of Object.entries(grayTransfers)) {
				graySelect.add(new Option(label, curve));
			}
			graySelect.value = map.options.grayTransfer;
		} else {
			graySelect.add(new Option('Unavailable', ''));
		}
		graySelect.addEventListener('change', () => {
			map.options.grayTransfer = graySelect.value;
			localStorage.setItem(grayTransferPreference, graySelect.value);
			map.eachLayer(layer => {
				if (layer.visio?.grayTransferAvailable && layer.isGrayscale()) {
					TileLayer.prototype.redraw.call(layer);
				}
			});
			map.fire('graytransferchange');
		});

	}

});

/**
 * Instantiate a VisiOmatic dialog for setting the rendering of a VisiOmatic
 * layer.
 * @function
 * @param {object} [options] - Options: see {@link ImageUI}
 * @returns {ImageUI} Instance of a user interface for the rendering
 * preferences.
 */
export const imageUI = function (options) {
	return new ImageUI(options);
};

