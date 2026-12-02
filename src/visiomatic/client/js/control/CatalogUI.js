/**
 #	This file part of:	VisiOmatic
 * @file User Interface for catalog queries and catalog overlays.

 * @requires util/VUtil.js
 * @requires control/UI.js
 * @requires catalog/catalogs.js

 * @copyright (c) 2014-2024 CNRS/IAP/CFHT/SorbonneU/CEA/AIM/UParisSaclay
 * @author Emmanuel Bertin <bertin@cfht.hawaii.edu>
*/
import {
	DomEvent,
	DomUtil,
	LayerGroup,
	Util,
	GeoJSON,
	point
} from 'leaflet';

import {VUtil} from '../util';
import {getServiceMirror, useVizierMirror} from '../util/ServiceMirrors';
import {commonObservers, loadObserverDirectory, normalizeObserverCode} from '../catalog/ObserverDirectory';
import {UI} from './UI';
import {
	gaiaDR3,
	panstarrs1,
	skybot,
	sdss,
	twomass,
	unWISE
} from '../catalog/catalogs';

// In Sky view the catalogue group supplies geometry to WebGL without mounting
// a second set of Leaflet paths. Create them when the user returns to Planar view.
const CatalogLayer = GeoJSON.extend({
	skyCatalog: true,

	onAdd(map) {
		map.on('viewmodechange', this.showPlanar, this);
		this.showPlanar();
	},

	onRemove(map) {
		map.off('viewmodechange', this.showPlanar, this);
		if (this.planarDrawn) {
			GeoJSON.prototype.onRemove.call(this, map);
			this.planarDrawn = false;
		}
	},

	showPlanar() {
		if (!this._map.skyViewport && !this.planarDrawn) {
			this.planarDrawn = true;
			GeoJSON.prototype.onAdd.call(this, this._map);
		}
	}
});


export const CatalogUI = UI.extend( /** @lends CatalogUI */ {

	/**
	   Default array of catalogs.
	 * @type {Catalog[]}
	 * @default
	 */
	defaultCatalogs: [
		gaiaDR3,
		twomass,
		sdss,
		panstarrs1,
		unWISE,
		skybot
	],

	options: {
		title: 'Catalog overlays',
		color: '#FFFF00',
		timeOut: 30,	// seconds
		authenticate: false, // Force authentication
		collapsed: true,
		position: 'topleft'
	},

	/**
	 * Create a VisiOmatic dialog for catalog queries and catalog overlays.

	 * @extends UI
	 * @memberof module:control/CatalogUI.js
	 * @constructs
	 * @param {Catalog[]} catalogs - Array of catalogs
	 * @param {object} [options] - Options.

	 * @param {string} [options.title='Catalog overlays']
	   Title of the dialog window or panel.

	 * @param {string} [options.color='#FFFF00']
	   Default catalog overlay color.

	 * @param {number} [options.timeOut=30]
	   Time out delay for catalog queries, in seconds.

	 * @param {boolean} [options.authenticate=false]
	   Force authentication for querying catalogs?

	 * @see {@link UI} for additional control options.

	 * @returns {CatalogUI} VisiOmatic CatalogUI instance.
	 */
	initialize: function (catalogs, options) {
		Util.setOptions(this, options);
		this._className = 'visiomatic-control';
		this._id = 'visiomatic-catalog';
		this._layers = {};
		this._handlingClick = false;
		this._sideClass = 'catalog';
		this._catalogs = catalogs ? catalogs : this.defaultCatalogs;
		this._observerOverrides = new Map();
	},

	_checkVisiomatic: function (event) {
		UI.prototype._checkVisiomatic.call(this, event);
		if (event.layer === this._layer) {
			this._updateObserver();
		}
	},

	/**
	 * Initialize the catalog query dialog.
	 * @private
	 */
	_initDialog: function () {
		const	className = this._className,
			catalogs = this._catalogs,
			box = this._addDialogBox(),
			line = this._addDialogLine('', box),
			elem = this._addDialogElement(line),
			colpick = this._addColorPicker(
				className + '-color',
				elem,
				'catalog',
				this.options.color,
				'visiomaticCatalog',
				title='Click to set catalog color'
			);

		const	catselect = this._addSelectMenu(
			this._className + '-select',
			elem,
			catalogs.map(
				function (catalog) {
					return catalog.name;
				}
			),
			undefined,
			-1,
			'Select Catalog',
			function () {
				const catalog = catalogs[catselect.selectedIndex - 1];
				if (!catalog) {
					return;
				}
				colpick.style.backgroundColor = colpick.value = catalog.color;
				DomUtil.setClass(
					catselect,
					this._className + '-select ' + (catalog.className || '')
				);
				catselect.title = catalog.attribution + ' from ' + catalog.service;
				this._updateObserver();
			}
		);

		this._catalogSelect = catselect;
		if (catalogs.includes(skybot)) {
			this._initObserver(box);
		}

		const	elem2 = this._addDialogElement(line);

		this._addButton(
			className + '-button',
			elem2,
			'catalog',
			'Query catalog',
			function () {
				// Ignore dummy 'Choose catalog' entry
				const	index = catselect.selectedIndex - 1;
				if (index >= 0) {
					const	catalog = catalogs[index];
					if (catalog === skybot && !this._saveObserver()) {
						this._observerInput.reportValidity();
						return;
					}
					catalog.color = colpick.value;
					catselect.selectedIndex = 0;
					catselect.title = 'Select Catalog';
					DomUtil.setClass(catselect, this._className + '-select ');
					this._updateObserver();
					this._getCatalog(catalog, this.options.timeOut);
				}
			}
		);
	},

	_initObserver: function (box) {
		const row = this._observerRow = DomUtil.create('div', 'visiomatic-skybot-observer', box);
		row.hidden = true;
		const label = DomUtil.create('label', '', row);
		label.textContent = 'Observer';
		const input = this._observerInput = DomUtil.create('input', '', row);
		label.htmlFor = input.id = this._id + '-observer-' + Util.stamp(this);
		input.type = 'search';
		input.autocomplete = 'off';
		input.spellcheck = false;
		input.title = 'Search by observatory name or enter a code. Clear for Auto.';
		const list = this._observerList = DomUtil.create('datalist', '', row);
		list.id = input.id + '-choices';
		input.setAttribute('list', list.id);
		this._setObserverChoices(new Map());
		input.addEventListener('focus', async () => {
			if (this._observerDirectoryLoaded) {
				return;
			}
			try {
				this._setObserverChoices(await loadObserverDirectory());
				this._observerDirectoryLoaded = true;
				input.title = 'Search by observatory name or enter a code. Clear for Auto.';
			} catch {
				input.title = 'MPC directory unavailable. Enter a code or clear for Auto.';
			}
		});
		input.addEventListener('input', () => input.setCustomValidity(''));
		input.addEventListener('change', () => this._saveObserver());
	},

	_setObserverChoices: function (directory) {
		this._observerLabels = new Map();
		this._observerCodes = new Map();
		const choices = [new Option('Auto', 'Auto')];
		for (const [code, name] of new Map([...commonObservers, ...directory])) {
			const label = (commonObservers.get(code) ?? name) + ' (' + code + ')';
			this._observerLabels.set(code, label);
			this._observerCodes.set(label, code);
			choices.push(new Option(label, label));
		}
		this._observerList.replaceChildren(...choices);
	},

	_observerKey: function () {
		const layer = this._layer;
		if (!layer || layer.wcs !== this._map.options.crs) {
			return undefined;
		}
		const url = new URL(layer._url, document.baseURI);
		const identity = layer.visio.imageId || [url.searchParams.get('FIF'), layer.visio.imageName];
		return 'visiomatic:skybot-observer:' + JSON.stringify([url.origin + url.pathname, identity]);
	},

	_observerOverride: function (key) {
		if (!key) {
			return '';
		}
		if (!this._observerOverrides.has(key)) {
			let code = '';
			try {
				code = normalizeObserverCode(localStorage.getItem(key));
			} catch {
				// The override can still be set for this session.
			}
			this._observerOverrides.set(key, code);
		}
		return this._observerOverrides.get(key);
	},

	_updateObserver: function () {
		if (!this._observerRow) {
			return;
		}
		const selected = this._catalogs[this._catalogSelect.selectedIndex - 1];
		this._observerRow.hidden = selected !== skybot;
		if (this._observerRow.hidden) {
			return;
		}
		const key = this._observerKey();
		const code = this._observerOverride(key);
		this._observerInput.disabled = !key;
		this._observerInput.value = this._observerLabels.get(code) ?? code;
		this._observerInput.placeholder = 'Auto (' + skybot.getObserver(this._map.options.crs) + ')';
		this._observerInput.setCustomValidity('');
	},

	_saveObserver: function () {
		const key = this._observerKey();
		if (!key || this._observerRow.hidden) {
			return true;
		}
		const input = this._observerInput;
		const text = input.value.trim();
		const automatic = !text || text.toLowerCase() === 'auto';
		const code = automatic ? '' : this._observerCodes.get(text) ?? normalizeObserverCode(text);
		if (!automatic && !code) {
			input.setCustomValidity('Choose an observatory from the list, or enter its code.');
			return false;
		}
		input.setCustomValidity('');
		input.value = this._observerLabels.get(code) ?? code;
		if (this._observerOverride(key) !== code) {
			this._observerOverrides.set(key, code);
			try {
				if (code) {
					localStorage.setItem(key, code);
				} else {
					localStorage.removeItem(key);
				}
			} catch {
				// Keep the override in memory while this viewer is open.
			}
		}
		return true;
	},

	/**
	 * Reset the catalog query dialog.
	 * @private
	 */
	_resetDialog: function () {
	// Do nothing: no need to reset with layer changes
	},

	/**
	 * Query catalog.
	 * @private
	 * @param {Catalog} catalog
	   Catalog.
	 * @param {number} [timeout]
	   Query time out delay, in seconds. Defaults to no time out.
	 */
	_getCatalog: async function (catalog, timeout) {
		const	map = this._map,
			wcs = map.options.crs,
		    jd = wcs.jd,
		    jdmean = (jd[0] + jd[1]) / 2,
		    center = map.skyViewport?.getCenter() || map.getCenter(),
		    b = map.getPixelBounds(),
		    z = map.getZoom(),
		    mirror = getServiceMirror();

		if (catalog.requiresObservation && (wcs.pixelFlag || !(jd[0] > 0) || !Number.isFinite(jdmean))) {
			alert(catalog.name + ' requires celestial WCS coordinates and an observation date.');
			return;
		}

		const url = useVizierMirror(catalog.url, mirror);

		// Add a temporary "dummy" layer to activate a spinner sign
		const templayer = new LayerGroup(null);
		templayer.notReady = true;
		this.addLayer(templayer, catalog.name);

		if (catalog.authenticate) {
			this.options.authenticate = catalog.authenticate;
		} else {
			this.options.authenticate = false;
		}

		// Compute the search cone
		const viewport = map.skyViewport, size = map.getSize();
		const	lngfac = Math.abs(Math.cos(center.lat * Math.PI / 180.0)),
			c = viewport ? [
				{x: 0, y: 0}, {x: 0, y: size.y}, {x: size.x, y: size.y}, {x: size.x, y: 0}
			].map(pixel => viewport.screenToSky(pixel)) : [
				map.unproject(b.min, z),
				map.unproject(point(b.min.x, b.max.y), z),
				map.unproject(b.max, z),
				map.unproject(point(b.max.x, b.min.y), z)
			];
		let region;

		const override = catalog === skybot ? this._observerOverride(this._observerKey()) : '';
		const observer = override || catalog.getObserver?.(wcs) || '500';
		const longitudeDeg = catalog.requiresObservation ? (center.lng % 360 + 360) % 360 : center.lng;

		if (catalog.regionType === 'box') {
			// CDS box search
			let	dlng = (Math.max(wcs._deltaLng(c[0], center),
				                   wcs._deltaLng(c[1], center),
				                   wcs._deltaLng(c[2], center),
				                   wcs._deltaLng(c[3], center)) -
			            Math.min(wcs._deltaLng(c[0], center),
				                   wcs._deltaLng(c[1], center),
				                   wcs._deltaLng(c[2], center),
				                   wcs._deltaLng(c[3], center))) * lngfac,
		       dlat = Math.max(c[0].lat, c[1].lat, c[2].lat, c[3].lat) -
		              Math.min(c[0].lat, c[1].lat, c[2].lat, c[3].lat);
			if (dlat < 0.0001) {
				dlat = 0.0001;
			}
			if (dlng < 0.0001) {
				dlng = 0.0001;
			}

			region = {dlng: dlng.toFixed(4), dlat: dlat.toFixed(4), maglim: catalog.maglim};
		} else {
			// Regular cone search
			const dr = Math.max(...c.map(corner => wcs.distance(corner, center)));
			region = {dr: dr.toFixed(4), drm: (dr * 60.0).toFixed(4)};
		}

		let response;
		try {
			response = await fetch(Util.template(url, {
				sys: 'J2000.0',
				jd: jdmean,
				observer: encodeURIComponent(observer),
				lng: longitudeDeg.toFixed(6),
				lat: center.lat.toFixed(6),
				nmax: catalog.nmax + 1,
				...region
			}));
		} catch {
			this.removeLayer(templayer);
			alert('Could not reach the service for ' + catalog.name + '.');
			return;
		}
		try {
			if (!response.ok) {
				const payload = catalog.format === 'json' ? await response.json().catch(() => null) : null;
				const message = typeof payload?.message === 'string' ? payload.message.split('\n', 1)[0].trim() : '';
				throw new Error('HTTP ' + response.status + (message ? ' — ' + message : ''));
			}
			await this._loadCatalog(catalog, templayer, response, mirror, jd);
		} catch (error) {
			this.removeLayer(templayer);
			alert('Could not load ' + catalog.name + ': ' + error.message);
		}
	},

	/**
	 * Load catalog data and display the overlay layer.
	 * @private
	 * @param {Catalog} catalog
	   Catalog.
	 * @param {leaflet.Layer} templayer
	   "Dummy" layer to activate a spinner sign.
	 * @param {object} response
	   Response object from the fetch() request.
	 * @param {string} mirror
	   VizieR mirror selected when the query was made.
	 * @param {number[]} jd
	   Julian date interval for the image used in the query.
	 */
	_loadCatalog: async function (catalog, templayer, response, mirror, jd) {
		const data = catalog.format === 'json' ?
			(response.status === 204 ? [] : await response.json()) : await response.text();
		// Motion trails use the exposure interval of the image that made the query.
		catalog.jd = jd;

		const	geo = catalog.toGeoJSON(data),
			geocatalog = new CatalogLayer(geo, {
				onEachFeature: function (feature, layer) {
					if (feature.properties && feature.properties.items) {
						layer.bindPopup(catalog.popup(feature, mirror));
					}
				},
				coordsToLatLng: function (coords) {
					return new L.LatLng(coords[1],coords[0],coords[2]);
				},
				filter: function (feature) {
					return catalog.filter(feature);
				},
				pointToLayer: function (feature, latlng) {
					return catalog.draw(feature, latlng);
				},
				style: function (feature) {
					return catalog.style(feature);
				}
			});

		let	excessflag = false;

		geocatalog.nameColor = catalog.color;
		geocatalog.addTo(this._map);
		this.removeLayer(templayer);
		if (geo.features.length > catalog.nmax) {
			geo.features.pop();
			excessflag = true;
		}
		this.addLayer(geocatalog, catalog.name +
			' (' + geo.features.length.toString() +
			(excessflag ? '+ entries)' : ' entries)'));
		if (excessflag) {
			alert(
				'Selected area is too large: ' + catalog.name +
				' sample has been truncated to the brightest ' +
				catalog.nmax + ' sources.'
			);
		}
	}
});


/**
 * Instantiate a VisiOmatic dialog for catalog queries and catalog overlays.
 * @function
 * @param {Catalog[]} catalogs - Array of catalogs
 * @param {object} [options] - Options: see {@link CatalogUI}
 * @returns {CatalogUI} Instance of a VisiOmatic catalog interface.
 */
export const catalogUI = function (catalogs, options) {
	return new CatalogUI(catalogs, options);
};

