/**
 #	This file part of:	VisiOmatic
 * @file User Interface for managing preferences

 * @requires util/VUtil.js
 * @requires control/UI.js

 * @copyright (c) 2015-2023 CNRS/IAP/CFHT/SorbonneU
 * @author Emmanuel Bertin <bertin@cfht.hawaii.edu>
*/
import {DomUtil, TileLayer, Util} from 'leaflet';

import {VUtil} from '../util';
import {getServiceMirror, mirrorPreference, serviceMirrors} from '../util/ServiceMirrors';
import {UI} from './UI';
import {FlipSwitch} from './widget';

const pivotPreference = 'visiomaticContrastPivot';
const hdrPreference = 'visiomaticHDR';
const grayTransferPreference = 'visiomaticGrayTransfer';
const grayTransfers = {'': 'Default', srgb: 'sRGB', bt709: 'BT.709', bt2020: 'BT.2020'};


export const PreferencesUI = UI.extend( /** @lends PreferencesUI */ {
	options: {
		title: 'Preferences',
		collapsed: true,
		position: 'topleft'
	},

	/**
	 * Create a VisiOmatic dialog for managing preferences.

	 * @extends UI
	 * @memberof module:control/PreferencesUI.js
	 * @constructs
	 * @param {object} [options] - Options.

	 * @param {string} [options.title='Preferences']
	   Title of the dialog window or panel.

	 * @see {@link UI} for additional control options.

	 * @returns {PreferencesUI} Instance of a VisiOmatic preference interface.
	 */
	initialize: function (options) {
		Util.setOptions(this, options);

		this._className = 'visiomatic-control';
		this._id = 'visiomatic-preferences';
		this._sideClass = 'preferences';
	},

	addTo: function (dest) {
		const map = dest._sidebar ? dest._map : dest;
		map.options.skyContrast = localStorage.getItem(pivotPreference) !== 'lower';
		map.fire('contrastpivotchange');
		map.options.hdr = localStorage.getItem(hdrPreference) === 'true';
		const transfer = localStorage.getItem(grayTransferPreference);
		map.options.grayTransfer = Object.hasOwn(grayTransfers, transfer) ? transfer : '';
		map.fire('graytransferchange');
		return UI.prototype.addTo.call(this, dest);
	},

	/**
	 * Initialize the Preferences dialog.
	 * @method
	 * @static
	 * @private
	 */
	_initDialog: function () {
		const	className = this._className,
			line = this._addDialogLine('Theme:', this._dialog),
			elem = this._addDialogElement(line),
			prefix = 'visiomatic-theme-',
			defaultTheme = localStorage.getItem('visiomaticDefaultTheme');

		// Build theme class names from list in the CSS variable in themes.css.
		this._themeList = getComputedStyle(document.documentElement)
			.getPropertyValue('--visiomatic-theme-names').split(/\s+/);
		this._themeClassList = this._themeList.map(
			theme => prefix + theme.toLowerCase()
		);

		// Get and apply default theme from local storage or
		// from a CSS variable in themes.css.
		this._defaultTheme = defaultTheme ?
			defaultTheme : getComputedStyle(document.documentElement)
				.getPropertyValue('--visiomatic-theme-default');
		this._themeIndex = this._themeList.findIndex(
			theme => theme === this._defaultTheme
		);
		DomUtil.addClass(
			this._map._container,
			this._themeClassList[this._themeIndex]
		);

		this._themeSelect = this._addSelectMenu(
			this._className + '-select',
			elem,
			this._themeList,
			undefined,
			this._themeIndex,
			'Select theme',
			() => {
				const	index = parseInt(
					this._themeSelect.selectedIndex - 1,
					10
				);				
				// Remove pre-existing theme
				DomUtil.removeClass(
					this._map._container,
					this._themeClassList[this._themeIndex]
				);
				DomUtil.addClass(
					this._map._container,
					this._themeClassList[index]
				);
				this._themeIndex = index;
				// Set as default theme in local stage
				localStorage.setItem(
					'visiomaticDefaultTheme',
					this._themeList[index]
				);
				// Fire change to notify non-DOM stuff such as canvas content.
				this._map.fire('themeChange');
			}
		);

		const map = this._map,
			hdrAvailable = !!this._layer.visio.hdrAvailable,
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
		pivotSelect.disabled = !this._layer.visio.skyContrastAvailable;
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
		const grayTransferAvailable = this._layer.visio.grayTransferAvailable;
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

		const mirrorLine = this._addDialogLine('CDS mirror:', this._dialog);
		const mirrorElement = this._addDialogElement(mirrorLine);
		const mirrorWrapper = DomUtil.create('div', className + '-select', mirrorElement);
		const mirrorSelect = DomUtil.create('select', className + '-select', mirrorWrapper);
		mirrorSelect.setAttribute('aria-label', 'CDS mirror');
		mirrorSelect.title = 'Mirror for VizieR and Sesame';
		for (const [id, mirror] of Object.entries(serviceMirrors)) {
			mirrorSelect.add(new Option(mirror.label, id));
		}
		mirrorSelect.value = getServiceMirror();
		mirrorSelect.addEventListener('change', () => {
			localStorage.setItem(mirrorPreference, mirrorSelect.value);
		});
	}

});

/**
 * Instantiate a VisiOmatic dialog for managing preferences.
 * @function
 * @param {object} [options] - Options: see {@link PreferencesUI}
 * @returns {PreferencesUI} Instance of a VisiOmatic preference interface.
 */
export const preferencesUI = function (options) {
	return new PreferencesUI(options);
};

