/**
 #	This file part of:	VisiOmatic
 * @file User Interface for managing preferences

 * @requires control/UI.js

 * @copyright (c) 2015-2023 CNRS/IAP/CFHT/SorbonneU
 * @author Emmanuel Bertin <bertin@cfht.hawaii.edu>
*/
import {DomUtil, Util} from 'leaflet';

import {getServiceMirror, mirrorPreference, serviceMirrors} from '../util/ServiceMirrors';
import {UI} from './UI';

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

