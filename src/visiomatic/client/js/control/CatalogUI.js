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
	geoJson,
	point
} from 'leaflet';

import {VUtil} from '../util';
import {getServiceMirror, mirrorPreference, serviceMirrors, useVizierMirror} from '../util/ServiceMirrors';
import {commonObservers, loadObserverDirectory, normalizeObserverCode} from '../catalog/ObserverDirectory';
import {VizierCatalog, searchVizier} from '../catalog/VizierCatalog';
import {UI} from './UI';
import {
	gaiaDR3,
	panstarrs1,
	skybot,
	sdss,
	twomass,
	unWISE
} from '../catalog/catalogs';


const vizierIdentifier = /^[\w.+&()-]+(?:\/[\w.+&()-]+)+$/;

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
		this._configuredCatalogs = catalogs || this.defaultCatalogs;
		this._menuKey = 'visiomatic:catalog-menu:' + JSON.stringify(this._configuredCatalogs.map(c => c.name));
		this._catalogs = this._configuredCatalogs.slice();
		this._colors = new Map();
		try {
			const menu = JSON.parse(localStorage.getItem(this._menuKey));
			if (Array.isArray(menu?.removed) && Array.isArray(menu.added)) {
				for (const [name, color] of Object.entries(menu.colors || {})) {
					if (typeof color === 'string' && CSS.supports('color', color)) {
						this._colors.set(name, color);
					}
				}
				this._catalogs = this._catalogs.filter(c => !menu.removed.includes(c.name));
				for (const name of menu.added) {
					if (typeof name === 'string' && vizierIdentifier.test(name) &&
						!this._catalogs.some(c => c.name === name)) {
						this._catalogs.push(new VizierCatalog(name, this.options.color, menu.attributions?.[name]));
					}
				}
			}
		} catch {
			// Use the configured menu when preferences are unavailable.
		}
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
			box = this._addDialogBox();

		const line = this._addDialogLine('', box),
			elem = this._addDialogElement(line),
			colpick = this._addColorPicker(
				className + '-color',
				elem,
				'catalog',
				this.options.color,
				'visiomaticCatalog',
				'Click to set catalog color',
				color => {
					const catalog = catalogs[select.selectedIndex - 1];
					if (catalog && color) {
						this._colors.set(catalog.name, color);
						this._saveCatalogMenu();
					}
				}
			);

		const select = this._catalogSelect = this._addSelectMenu(className + '-select',
			elem, [], undefined, -1, 'Select Catalog');
		select.setAttribute('aria-label', 'Catalog');
		line.style.display = 'flex';
		line.style.padding = '0';
		line.firstElementChild.hidden = true;
		elem.style.flex = '1';
		elem.style.minWidth = '0';
		select.parentElement.style.minWidth = '0';
		select.style.minWidth = '0';
		select.style.maxWidth = '100%';

		const actions = this._addDialogElement(line);

		const mirrorLine = this._addDialogLine('CDS mirror:', box);
		Object.assign(mirrorLine.style, {
			gridTemplateColumns: 'auto 1fr', alignItems: 'center', padding: '0', marginTop: '4px'
		});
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

		const removalRow = DomUtil.create('div');
		removalRow.style.marginTop = '10px';
		const removalLabel = DomUtil.create('label', '', removalRow);
		removalLabel.textContent = 'Catalog to remove';
		const removalMenu = DomUtil.create('select', className + '-select', removalLabel);

		const updateSelection = () => {
			const catalog = catalogs[select.selectedIndex - 1];
			const searching = select.value === 'other';
			removalRow.remove();
			if (select.value === 'remove') {
				box.appendChild(removalRow);
				const prompt = new Option('Choose a catalog to remove');
				prompt.disabled = true;
				removalMenu.replaceChildren(prompt, ...catalogs.map((c, i) => new Option(c.name, i)));
				removalMenu.selectedIndex = 0;
				removalMenu.focus();
			}
			select.title = catalog ? catalog.attribution || catalog.name : 'Select Catalog';
			DomUtil.setClass(select, className + '-select ' +
				(catalog?.className || (searching ? 'logo-catalog-vizier' : '')));
			colpick.setColor(catalog ? this._colors.get(catalog.name) || catalog.color : this.options.color);
			mirrorLine.style.display = searching || catalog?.service === 'Vizier@CDS' ? 'grid' : 'none';
			this._vizierRow.hidden = !searching;
			this._vizierInput.value = '';
			this._vizierInput.dispatchEvent(new Event('input'));
			if (searching) {
				this._vizierInput.focus();
			}
			this._updateObserver();
		};
		const refreshMenu = selected => {
			const options = catalogs.map((catalog, i) => new Option(catalog.name, i));
			const remove = new Option('Remove catalog', 'remove');
			remove.disabled = !catalogs.length;
			select.replaceChildren(select.options[0], ...options, document.createElement('hr'),
				new Option('Add VizieR catalog', 'other'), remove, new Option('Reset catalog list', 'reset'));
			select.selectedIndex = catalogs.indexOf(selected) + 1;
			updateSelection();
		};
		const addCatalog = (name, attribution) => {
			if (!this._configuredCatalogs.some(c => c.name === name) && !vizierIdentifier.test(name)) {
				this._vizierInput.setCustomValidity('Choose a suggestion or enter a VizieR table ID.');
				this._vizierInput.reportValidity();
				return;
			}
			let catalog = catalogs.find(c => c.name === name);
			if (!catalog) {
				catalog = this._configuredCatalogs.find(c => c.name === name);
				if (!catalog) {
					catalog = new VizierCatalog(name, this.options.color, attribution);
					this._colors.set(name, colpick.value);
				}
				catalogs.push(catalog);
				this._saveCatalogMenu();
			} else if (catalog instanceof VizierCatalog && attribution && catalog.attribution !== attribution) {
				catalog.attribution = attribution;
				this._saveCatalogMenu();
			}
			refreshMenu(catalog);
			select.focus();
			return catalog;
		};
		this._initVizier(box, addCatalog);
		if (this._configuredCatalogs.includes(skybot)) {
			this._initObserver(box);
		}
		select.addEventListener('change', () => {
			if (select.value !== 'reset') {
				updateSelection();
				return;
			}
			if (window.confirm('Restore the default catalog list and colors?')) {
				this._colors.clear();
				catalogs.splice(0, catalogs.length, ...this._configuredCatalogs);
				this._saveCatalogMenu();
			}
			refreshMenu();
		});
		removalMenu.addEventListener('change', () => {
			const [removed] = catalogs.splice(removalMenu.selectedIndex - 1, 1);
			this._colors.delete(removed.name);
			this._saveCatalogMenu();
			refreshMenu();
			select.focus();
		});
		refreshMenu();

		this._addButton(className + '-button', actions, 'catalog', 'Query catalog', () => {
			const catalog = select.value === 'other' ? addCatalog(this._vizierInput.value.trim()) :
				catalogs[select.selectedIndex - 1];
			if (!catalog) {
				return;
			}
			if (catalog instanceof VizierCatalog && this._map.options.crs.pixelFlag) {
				alert('VizieR requires celestial WCS coordinates.');
				return;
			}
			if (catalog === skybot && !this._saveObserver()) {
				this._observerInput.reportValidity();
				return;
			}
			select.selectedIndex = 0;
			updateSelection();
			this._getCatalog(catalog, this.options.timeOut);
		});
	},

	_saveCatalogMenu: function () {
		const removed = this._configuredCatalogs.filter(c => !this._catalogs.includes(c));
		const added = this._catalogs.filter(c => !this._configuredCatalogs.includes(c));
		try {
			if (!removed.length && !added.length && !this._colors.size) {
				localStorage.removeItem(this._menuKey);
				return;
			}
			localStorage.setItem(this._menuKey, JSON.stringify({
				removed: removed.map(c => c.name), added: added.map(c => c.name),
				attributions: Object.fromEntries(added.map(c => [c.name, c.attribution])),
				colors: Object.fromEntries(this._colors)
			}));
		} catch {
			// Keep the menu available for this session.
		}
	},

	_initVizier: function (box, addCatalog) {
		const row = this._vizierRow = DomUtil.create('div', '', box);
		row.style.position = 'relative';
		row.style.marginTop = '10px';
		if (this._sidebar) {
			this._dialog.style.display = 'block';
		}
		const input = this._vizierInput = DomUtil.create('input', 'leaflet-spinbox-input', row);
		input.type = 'text';
		input.setAttribute('aria-label', 'VizieR catalog');
		input.placeholder = 'Search catalogs or enter table ID';
		input.autocomplete = 'off';
		input.spellcheck = false;
		const panel = row.closest('.sidebar-content') || this._map.getContainer();
		const popup = DomUtil.create('div', '', row);
		Object.assign(popup.style, {
			position: 'absolute', top: '100%', left: '0', right: '0', zIndex: '2',
			background: 'var(--dialog-background-color)', boxShadow: '0 2px 4px var(--shadow-color)'
		});
		const scroller = DomUtil.create('div', '', popup);
		Object.assign(scroller.style, {overflowY: 'auto', scrollbarWidth: 'none', overscrollBehavior: 'contain'});
		DomEvent.disableScrollPropagation(scroller);
		const list = DomUtil.create('div', '', scroller);
		const track = DomUtil.create('div', '', popup);
		Object.assign(track.style, {
			position: 'absolute', right: '0', top: '0', bottom: '0', width: '10px',
			touchAction: 'none', userSelect: 'none'
		});
		const thumb = DomUtil.create('div', '', track);
		Object.assign(thumb.style, {
			position: 'absolute', right: '2px', width: '4px', borderRadius: '2px',
			background: 'var(--button-color)', cursor: 'grab', transition: 'opacity 120ms'
		});
		const updateThumbVisibility = () => {
			const visible = !window.matchMedia('(hover: hover)').matches || popup.matches(':hover') ||
				popup.contains(document.activeElement) || dragPointer !== -1;
			thumb.style.opacity = visible ? '0.55' : '0';
		};
		let dragPointer = -1;
		popup.addEventListener('pointerenter', updateThumbVisibility);
		popup.addEventListener('pointerleave', updateThumbVisibility);
		popup.addEventListener('focusin', updateThumbVisibility);
		popup.addEventListener('focusout', () => queueMicrotask(updateThumbVisibility));
		track.addEventListener('lostpointercapture', () => {
			dragPointer = -1;
			updateThumbVisibility();
		});
		scroller.tabIndex = 0;
		scroller.setAttribute('aria-label', 'Catalog suggestions');
		scroller.setAttribute('role', 'region');
		const updateThumb = () => {
			const height = scroller.clientHeight;
			const overflow = scroller.scrollHeight - height;
			track.hidden = overflow <= 0;
			if (overflow > 0) {
				const size = Math.min(height, Math.max(28, height * height / scroller.scrollHeight));
				thumb.style.height = size + 'px';
				thumb.style.top = (height - size) * scroller.scrollTop / overflow + 'px';
			}
		};
		const fitPopup = () => {
			const bottom = Math.min(panel.getBoundingClientRect().bottom, window.innerHeight);
			scroller.style.maxHeight = Math.max(0, bottom - popup.getBoundingClientRect().top - 4) + 'px';
			updateThumb();
		};
		const resize = new ResizeObserver(fitPopup);
		scroller.addEventListener('scroll', updateThumb);
		let grabOffset = 0;
		const drag = event => {
			const travel = track.clientHeight - thumb.offsetHeight;
			if (travel > 0) {
				scroller.scrollTop = (event.clientY - track.getBoundingClientRect().top - grabOffset) /
					travel * (scroller.scrollHeight - scroller.clientHeight);
			}
		};
		track.addEventListener('pointerdown', event => {
			if (event.button !== 0 || !event.isPrimary) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const offset = event.clientY - thumb.getBoundingClientRect().top;
			grabOffset = offset >= 0 && offset <= thumb.offsetHeight ? offset : thumb.offsetHeight / 2;
			dragPointer = event.pointerId;
			track.setPointerCapture(dragPointer);
			updateThumbVisibility();
			drag(event);
		});
		track.addEventListener('pointermove', event => {
			if (track.hasPointerCapture(event.pointerId)) {
				drag(event);
			}
		});
		const status = DomUtil.create('small', '', row);
		status.setAttribute('role', 'status');
		let timer, request, listening = false;
		const dismissOutside = event => {
			if (!row.contains(event.target)) {
				setOpen(false);
			}
		};
		const setOpen = open => {
			popup.hidden = !open || !list.childElementCount;
			if (open === listening) {
				return;
			}
			listening = open;
			if (open) {
				resize.observe(panel);
				resize.observe(list);
				window.addEventListener('resize', fitPopup);
			} else {
				resize.disconnect();
				window.removeEventListener('resize', fitPopup);
			}
			for (const type of ['pointerdown', 'focusin']) {
				if (open) {
					document.addEventListener(type, dismissOutside, true);
				} else {
					document.removeEventListener(type, dismissOutside, true);
				}
			}
		};
		const display = choices => {
			list.replaceChildren();
			for (const {name, title, attribution, citation, bibcode, sourceCount, previews} of choices) {
				const item = DomUtil.create('div', 'visiomatic-bookmark-action', list);
				item.title = 'Choose this catalog';
				item.addEventListener('pointerenter', () => {
					item.style.backgroundColor = 'var(--button-background-color-hover)';
					item.style.color = 'var(--button-color-hover)';
				});
				item.addEventListener('pointerleave', () => {
					item.style.backgroundColor = '';
					item.style.color = '';
				});
				Object.assign(item.style, {textAlign: 'left', overflowWrap: 'anywhere'});
				const button = DomUtil.create('button', '', item);
				button.type = 'button';
				Object.assign(button.style, {
					display: 'block', background: 'transparent', border: '0', padding: '0',
					color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer'
				});
				DomUtil.create('strong', '', button).textContent = name;
				if (title && title !== name || citation) {
					const description = DomUtil.create('em', '', item);
					description.textContent = title;
					if (citation) {
						description.append(' (');
						const link = DomUtil.create('a', '', description);
						link.href = 'https://ui.adsabs.harvard.edu/abs/' + encodeURIComponent(bibcode) + '/abstract';
						link.target = '_blank';
						link.title = 'Open citation in ADS';
						link.rel = 'noopener noreferrer';
						link.style.color = 'inherit';
						link.textContent = citation;
						description.append(')');
					}
				}
				if (previews?.length) {
					const details = DomUtil.create('div', '', item);
					Object.assign(details.style, {display: 'flex', alignItems: 'center', gap: '6px', marginTop: '3px'});
					if (sourceCount !== undefined) {
						DomUtil.create('strong', '', details).textContent = sourceCount.toLocaleString() +
							(sourceCount === 1 ? ' source' : ' sources');
					}
					const image = DomUtil.create('img', '', details);
					image.loading = 'lazy';
					image.width = 64;
					image.height = 32;
					image.style.objectFit = 'contain';
					image.style.marginLeft = 'auto';
					image.alt = 'Catalog sky coverage';
					const remaining = previews.values();
					const loadPreview = () => {
						const {value: url, done} = remaining.next();
						if (done) {
							image.remove();
							if (!details.childElementCount) {
								details.remove();
							}
						} else {
							image.src = url;
						}
					};
					image.addEventListener('error', loadPreview);
					loadPreview();
				}
				item.addEventListener('click', event => {
					if (!event.target.closest('a')) {
						addCatalog(name, attribution);
					}
				});
			}
			popup.hidden = !listening || !choices.length;
			if (!popup.hidden) {
				updateThumbVisibility();
				fitPopup();
			}
		};
		// Native scrollbar drags can blur the input without focusing another element.
		// Dismiss on an outside press or focus instead of treating blur as dismissal.
		input.addEventListener('focus', () => setOpen(true));
		row.addEventListener('keydown', event => {
			const current = document.activeElement;
			if (event.key === 'Escape') {
				input.focus();
				setOpen(false);
			} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				if (!list.childElementCount) {
					return;
				}
				setOpen(true);
				const item = current.closest('.visiomatic-bookmark-action');
				const next = current === input ? list.firstElementChild :
					(event.key === 'ArrowDown' ? item?.nextElementSibling : item?.previousElementSibling);
				(next?.querySelector('button') || input).focus();
			} else if (event.key === 'Enter' && current === input) {
				addCatalog(input.value.trim());
			} else {
				return;
			}
			event.preventDefault();
		});
		input.addEventListener('input', () => {
			clearTimeout(timer);
			request?.abort();
			input.setCustomValidity('');
			status.textContent = '';
			setOpen(!row.hidden && row.contains(document.activeElement));
			const term = input.value.trim();
			const local = this._configuredCatalogs.filter(c => !this._catalogs.includes(c) &&
				c.name.toLowerCase().includes(term.toLowerCase()));
			display(local);
			if (term.length < 2 || row.hidden) {
				return;
			}
			const controller = request = new AbortController();
			timer = setTimeout(async () => {
				try {
					const choices = await searchVizier(term, controller.signal);
					if (!controller.signal.aborted) {
						display([...local, ...choices]);
						status.textContent = list.childElementCount ? '' : 'No suggestions. You can enter a table ID.';
					}
				} catch {
					if (!controller.signal.aborted) {
						status.textContent = 'Directory unavailable. You can enter a table ID.';
					}
				}
			}, 300);
		});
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
		    center = map.getCenter(),
		    b = map.getPixelBounds(),
		    z = map.getZoom(),
		    mirror = getServiceMirror();

		if (catalog.requiresObservation && (wcs.pixelFlag || !(jd[0] > 0) || !Number.isFinite(jdmean))) {
			alert(catalog.name + ' requires celestial WCS coordinates and an observation date.');
			return;
		}

		const url = useVizierMirror(catalog.url, mirror);
		const overlayCatalog = Object.create(catalog);
		overlayCatalog.color = this._colors.get(catalog.name) || catalog.color;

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
		const	lngfac = Math.abs(Math.cos(center.lat * Math.PI / 180.0)),
			c = [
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
			const	dr = Math.max(wcs.distance(c[0], center),
				                wcs.distance(c[0], center),
				                wcs.distance(c[0], center),
				                wcs.distance(c[0], center));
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
			await this._loadCatalog(overlayCatalog, templayer, response, mirror, jd);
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

		const geo = catalog.toGeoJSON(data);
		const excessflag = geo.features.length > catalog.nmax;
		if (excessflag) {
			geo.features.length = catalog.nmax;
		}
		const geocatalog = geoJson(geo, {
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

		geocatalog.nameColor = catalog.color;
		geocatalog.addTo(this._map);
		this.removeLayer(templayer);
		this.addLayer(geocatalog, catalog.name +
			' (' + geo.features.length.toString() +
			(excessflag ? '+ entries)' : ' entries)'));
		if (excessflag) {
			alert(
				'Selected area is too large: ' + catalog.name +
				' sample has been truncated to ' +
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

