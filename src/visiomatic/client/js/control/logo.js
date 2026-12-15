/**
 #	This file part of:	VisiOmatic
 * @file Add a VisiOmatic logo to the map.

 * @copyright (c) 2013-2023 CNRS/IAP/CFHT/SorbonneU
 * @author Emmanuel Bertin <bertin@cfht.hawaii.edu>
*/
import {Control, DomUtil, Map} from 'leaflet';


/**
 * Remove this ugly Pipe sign.
 * @memberof leaflet.Control.Attribution
 * @mixin
*/
Control.Attribution.include({
	_update: function () {
		if (!this._map) { return; }

		const	attribs = [];

		for (var i in this._attributions) {
			if (this._attributions[i]) {
				attribs.push(i);
			}
		}

		const	prefixAndAttribs = [];

		if (this.options.prefix) {
			prefixAndAttribs.push(this.options.prefix);
		}
		if (attribs.length) {
			prefixAndAttribs.push(attribs.join(', '));
		}

		this._container.innerHTML = prefixAndAttribs.join(' &#169; ');
	}
});

/**
 * Show the VisiOmatic link and optional package version in the attribution.
 * @method
 * @static
 * @memberof leaflet.Map
 */
Map.addInitHook(function () {
	if (this.options.visiomaticLogo !== false &&
	 this.options.attributionControl) {
		const prefix = DomUtil.create('span', 'leaflet-control-attribution-logo');
		const logo = DomUtil.create('a', '', prefix);
		logo.id = 'logo-visiomatic';
		logo.href = 'https://www.visiomatic.org/';
		logo.target = '_blank';
		logo.setAttribute('aria-label', 'VisiOmatic');
		if (this.options.visiomaticVersion) {
			DomUtil.create('span', 'visiomatic-version', prefix).textContent = 'v' + this.options.visiomaticVersion;
		}
		this.attributionControl.setPrefix(prefix.outerHTML);
	}
});

