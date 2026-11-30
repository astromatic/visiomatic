/**
 * @file Sidebar control for saving and restoring image views.
 */
import {Browser, DomUtil, Util, latLng} from 'leaflet';

import {UI} from './UI';
import {Spinbox} from './widget';

const repeatModes = [['once', 'No loop'], ['loop', 'Loop'], ['bounce', 'Back and forth']];

function bookmarkButton(parent, className, label, action) {
	const button = DomUtil.create('button', className, parent);
	button.type = 'button';
	button.title = label;
	button.setAttribute('aria-label', label);
	if (action) {
		button.addEventListener('click', action);
	}
	return button;
}

export const BookmarkUI = UI.extend({
	options: {
		title: 'Bookmarks'
	},

	initialize: function (options) {
		Util.setOptions(this, options);
		this._className = 'visiomatic-control';
		this._id = 'visiomatic-bookmarks';
		this._sideClass = 'bookmarks';
		this._views = new Map();
		this._dwell = 2;
		this._repeat = 0;
	},

	addTo: function (sidebar) {
		UI.prototype.addTo.call(this, sidebar);
		this._initDialog();
		this._map.on('layerremove', this._onLayerRemove, this);
		this._map.on('movestart zoomstart', this._onMapMove, this);
		this._map.once('unload', this._onUnload, this);
		this._map.eachLayer(layer => this._checkVisiomatic({layer}));
		return sidebar;
	},

	_onUnload: function () {
		this._stopPlayback();
		this._clearFlight();
		this._map.off('layeradd', this._checkVisiomatic, this);
		this._map.off('layerremove', this._onLayerRemove, this);
		this._map.off('movestart zoomstart', this._onMapMove, this);
	},

	_onMapMove: function () {
		if (!this._startingFlight) {
			this._clearFlight();
			this._stopPlayback();
		}
	},

	_checkVisiomatic: function ({layer}) {
		if (!layer.visioDefault || layer.wcs !== this._map.options.crs) {
			return;
		}
		this._stopPlayback();
		this._clearFlight();
		this._selectedId = undefined;
		const url = new URL(layer._url, document.baseURI);
		const identity = layer.visio.imageId || [url.searchParams.get('FIF'), layer.visio.imageName];
		this._layer = layer;
		this._key = 'visiomatic:bookmarks:' + JSON.stringify([url.origin + url.pathname, identity]);
		this._notice.textContent = '';
		this._render();
	},

	_onLayerRemove: function ({layer}) {
		if (this._layer === layer) {
			this._stopPlayback();
			this._clearFlight();
			this._layer = this._key = this._selectedId = undefined;
			this._render();
			this._map.eachLayer(candidate => this._checkVisiomatic({layer: candidate}));
		}
	},

	_initDialog: function () {
		this._dialog.classList.add('visiomatic-bookmark-dialog');
		const actions = DomUtil.create('div', 'visiomatic-bookmark-actions', this._dialog);
		this._add = bookmarkButton(actions, 'visiomatic-bookmark-action', 'Save current view',
			() => this._saveView());
		this._add.textContent = 'Save current view';
		this._clear = bookmarkButton(actions, 'visiomatic-bookmark-action', 'Clear all bookmarks', () => {
			this._commit({nextId: 1, entries: []});
			this._add.focus();
		});
		this._clear.textContent = 'Clear all';
		this._initNavigation();
		this._empty = DomUtil.create('p', 'visiomatic-bookmark-message', this._dialog);
		this._list = DomUtil.create('ol', 'visiomatic-bookmark-list', this._dialog);
		this._notice = DomUtil.create('p', 'visiomatic-bookmark-message', this._dialog);
		this._notice.setAttribute('role', 'status');
		this._render();
	},

	_initNavigation: function () {
		const nav = DomUtil.create('div', 'visiomatic-bookmark-navigation', this._dialog);
		nav.setAttribute('role', 'group');
		nav.setAttribute('aria-label', 'Bookmark navigation');
		this._nav = {};
		for (const [icon, label, action] of [
			['first', 'Go to first bookmark', () => this._goTo(0)],
			['reverse', 'Play bookmarks backward', () => this._togglePlayback(-1)],
			['previous', 'Go to previous bookmark', () => this._step(-1)],
			['next', 'Go to next bookmark', () => this._step(1)],
			['play', 'Play bookmarks forward', () => this._togglePlayback(1)],
			['last', 'Go to last bookmark', () => this._goTo(this._entries().length - 1)]
		]) {
			const button = bookmarkButton(nav, 'visiomatic-control-button', label, action);
			button.dataset.action = icon;
			DomUtil.create('span', 'visiomatic-control-button-icon', button);
			this._nav[icon] = button;
		}

		const mode = bookmarkButton(nav, 'visiomatic-control-button visiomatic-bookmark-repeat',
			'Repeat mode', () => {
				this._repeat = (this._repeat + 1) % repeatModes.length;
				updateMode();
			});
		DomUtil.create('span', 'visiomatic-control-button-icon', mode);
		const updateMode = () => {
			const [icon, name] = repeatModes[this._repeat];
			mode.dataset.repeat = icon;
			mode.title = 'Repeat mode: ' + name;
			mode.setAttribute('aria-label', mode.title);
		};
		updateMode();

		const settings = DomUtil.create('div', 'visiomatic-bookmark-settings', this._dialog);
		const label = DomUtil.create('label', '', settings);
		label.textContent = 'Dwell (s)';
		const dwell = DomUtil.create('div', 'visiomatic-bookmark-dwell', settings);
		const spin = new Spinbox(dwell, {
			title: 'Time at each bookmark in seconds',
			initValue: this._dwell,
			dmin: 0,
			step: 0.5
		});
		spin._input.id = this._id + '-dwell';
		label.htmlFor = spin._input.id;
		spin.on('change', () => {
			const value = spin.value();
			if (Number.isFinite(value)) {
				this._dwell = value;
			} else {
				spin.value(this._dwell);
			}
			if (this._timer !== undefined) {
				this._scheduleNext();
			}
		});
	},

	_entries: function () {
		return this._key ? this._currentViews().entries : [];
	},

	_selectedIndex: function () {
		return this._entries().findIndex(entry => entry.id === this._selectedId);
	},

	_updateNavigation: function () {
		const count = this._entries().length;
		const selected = this._selectedIndex();
		this._nav.first.disabled = this._nav.last.disabled = !count;
		this._nav.previous.disabled = !count || selected === 0;
		this._nav.next.disabled = !count || selected === count - 1;
		for (const [icon, direction, name] of [['reverse', -1, 'backward'], ['play', 1, 'forward']]) {
			const playing = this._playback?.buttonDirection === direction;
			const button = this._nav[icon];
			const label = playing ? 'Pause bookmarks' : 'Play bookmarks ' + name;
			button.disabled = count < 2;
			button.classList.toggle('playing', playing);
			button.setAttribute('aria-label', label);
			button.title = label;
		}
		for (const [index, row] of Array.from(this._list.children).entries()) {
			const restore = row.querySelector('.visiomatic-bookmark-restore');
			if (index === selected) {
				restore.setAttribute('aria-current', 'location');
			} else {
				restore.removeAttribute('aria-current');
			}
		}
	},

	_goTo: function (index) {
		this._stopPlayback();
		this._visit(index);
	},

	_step: function (direction) {
		const index = this._selectedIndex();
		this._goTo(index < 0 ? (direction > 0 ? 0 : this._entries().length - 1) : index + direction);
	},

	_visit: function (index) {
		const entry = this._entries()[index];
		if (!entry) {
			return;
		}
		this._selectedId = entry.id;
		this._updateNavigation();

		const map = this._map;
		const target = latLng(entry.lat, entry.lng);
		const atTarget = () => map.getCenter().equals(target) && map.getZoom() === entry.zoom;
		const flying = this._flightEnd || !atTarget();
		this._clearFlight();
		if (!flying) {
			this._holdAtBookmark();
			return;
		}
		this._startingFlight = true;
		try {
			map.flyTo(target, entry.zoom, {duration: 0.8, animate: true});
		} finally {
			this._startingFlight = false;
		}
		// Leaflet may set the view synchronously on browsers without 3D transforms.
		if (!Browser.any3d && atTarget()) {
			this._holdAtBookmark();
		} else {
			this._flightEnd = () => {
				this._flightEnd = undefined;
				this._holdAtBookmark();
			};
			map.once('moveend', this._flightEnd);
		}
	},

	_clearFlight: function () {
		if (this._flightEnd) {
			this._map.off('moveend', this._flightEnd);
			this._flightEnd = undefined;
		}
	},

	_holdAtBookmark: function () {
		if (this._playback) {
			this._arrivedAt = performance.now();
			this._scheduleNext();
		}
	},

	_togglePlayback: function (direction) {
		const pause = this._playback?.buttonDirection === direction;
		this._stopPlayback();
		const count = this._entries().length;
		if (pause || count < 2) {
			return;
		}
		const selected = this._selectedIndex();
		const first = direction > 0 ? 0 : count - 1;
		const last = direction > 0 ? count - 1 : 0;
		this._playback = {direction, buttonDirection: direction};
		this._visit(selected < 0 || (this._repeat === 0 && selected === last) ? first : selected);
	},

	_scheduleNext: function () {
		clearTimeout(this._timer);
		const remaining = this._dwell * 1000 - (performance.now() - this._arrivedAt);
		this._timer = setTimeout(() => {
			this._timer = undefined;
			this._playNext();
		}, Math.min(2_147_483_647, Math.max(0, remaining)));
	},

	_playNext: function () {
		const count = this._entries().length;
		const selected = this._selectedIndex();
		const playback = this._playback;
		let next = selected + playback.direction;
		if (next < 0 || next >= count) {
			if (this._repeat === 0) {
				this._stopPlayback();
				return;
			}
			if (this._repeat === 1) {
				next = next < 0 ? count - 1 : 0;
			} else {
				playback.direction *= -1;
				next = selected + playback.direction;
			}
		}
		this._visit(next);
	},

	_stopPlayback: function () {
		if (this._playback) {
			this._playback = undefined;
			clearTimeout(this._timer);
			this._timer = undefined;
			this._updateNavigation();
		}
	},

	_currentViews: function () {
		if (!this._views.has(this._key)) {
			let entries = [], nextId = 1;
			try {
				const saved = JSON.parse(localStorage.getItem(this._key));
				if (Array.isArray(saved?.entries)) {
					entries = saved.entries.filter(entry => entry && Number.isSafeInteger(entry.id)
						&& entry.id > 0 && typeof entry.name === 'string' && entry.name.trim()
						&& [entry.lat, entry.lng, entry.zoom].every(Number.isFinite));
					nextId = entries.reduce((next, entry) => Math.max(next, entry.id + 1), 1);
					if (Number.isSafeInteger(saved.nextId)) {
						nextId = Math.max(nextId, saved.nextId);
					}
				}
			} catch {
				// Storage can be disabled, or the saved value can be malformed.
			}
			this._views.set(this._key, {nextId, entries});
		}
		return this._views.get(this._key);
	},

	_commit: function (views, render = true) {
		this._views.set(this._key, views);
		try {
			if (views.entries.length || views.nextId > 1) {
				localStorage.setItem(this._key, JSON.stringify(views));
			} else {
				localStorage.removeItem(this._key);
			}
			this._notice.textContent = '';
		} catch {
			this._notice.textContent = 'Bookmark changes could not be saved in this browser.';
		}
		if (render) {
			this._stopPlayback();
			this._render();
		}
	},

	_saveView: function () {
		const {nextId, entries} = this._currentViews();
		const {lat, lng} = this._map.getCenter();
		const zoom = this._map.getZoom();
		this._commit({
			nextId: nextId + 1,
			entries: [...entries, {id: nextId, name: '#' + nextId, lat, lng, zoom}]
		});
	},

	_render: function () {
		this._drag = undefined;
		DomUtil.empty(this._list);
		const entries = this._entries();
		if (this._selectedIndex() < 0) {
			this._selectedId = undefined;
		}
		this._add.disabled = !this._key;
		this._clear.disabled = !entries.length;
		this._empty.hidden = entries.length > 0;
		this._empty.textContent = this._key ? 'No bookmarks yet.' : 'Open an image to save a bookmark.';
		for (const [index, entry] of entries.entries()) {
			this._addRow(entry, index);
		}
		this._updateNavigation();
	},

	_addRow: function (entry, index) {
		const row = DomUtil.create('li', 'visiomatic-bookmark-row', this._list);
		const handle = bookmarkButton(row, 'visiomatic-bookmark-handle', 'Move bookmark');
		handle.textContent = '⠿';
		const restore = bookmarkButton(row, 'visiomatic-bookmark-restore', 'Restore bookmark',
			() => this._goTo(index));
		const name = DomUtil.create('input', 'visiomatic-bookmark-name', row);
		name.type = 'text';
		name.value = entry.name;
		const trash = bookmarkButton(row, 'visiomatic-control-trash visiomatic-bookmark-trash',
			'Delete bookmark', () => {
				const views = this._currentViews();
				this._commit({...views, entries: views.entries.filter(item => item !== entry)});
			});
		DomUtil.create('span', 'visiomatic-control-trash-icon', trash);

		const updateLabels = () => {
			name.setAttribute('aria-label', 'Rename bookmark ' + entry.name);
			for (const [button, label] of [[handle, 'Move'], [restore, 'Restore'], [trash, 'Delete']]) {
				const title = label + ' bookmark ' + entry.name;
				button.title = title;
				button.setAttribute('aria-label', title);
			}
		};
		updateLabels();
		name.addEventListener('change', () => {
			entry.name = name.value.trim() || entry.name;
			name.value = entry.name;
			updateLabels();
			this._commit(this._currentViews(), false);
		});
		name.addEventListener('keydown', event => {
			if (event.key === 'Enter' || event.key === 'Escape') {
				event.preventDefault();
				if (event.key === 'Escape') {
					name.value = entry.name;
				}
				name.blur();
			}
		});
		handle.addEventListener('keydown', event => {
			const step = {ArrowUp: -1, ArrowDown: 1}[event.key];
			if (step) {
				event.preventDefault();
				event.stopPropagation();
				this._move(index, index + step, true);
			}
		});
		this._addDragHandle(handle, row, index);
	},

	_addDragHandle: function (handle, row, index) {
		handle.addEventListener('pointerdown', event => {
			if (event.button === 0 && event.isPrimary) {
				handle.setPointerCapture(event.pointerId);
				this._drag = {row, index, pointerId: event.pointerId, startY: event.clientY};
			}
		});
		handle.addEventListener('pointermove', event => {
			const drag = this._drag;
			if (!drag || drag.row !== row || drag.pointerId !== event.pointerId ||
				(drag.to === undefined && Math.abs(event.clientY - drag.startY) < 4)) {
				return;
			}
			drag.target?.classList.remove('drop-before', 'drop-after');
			const otherRows = Array.from(this._list.children).filter(item => item !== row);
			const next = otherRows.find(item => {
				const rect = item.getBoundingClientRect();
				return event.clientY < rect.top + rect.height / 2;
			});
			drag.to = next ? otherRows.indexOf(next) : otherRows.length;
			drag.target = next || otherRows[otherRows.length - 1];
			drag.target?.classList.add(next ? 'drop-before' : 'drop-after');
			row.classList.add('dragging');
		});
		const finish = event => {
			const drag = this._drag;
			if (!drag || drag.row !== row || drag.pointerId !== event.pointerId) {
				return;
			}
			this._drag = undefined;
			drag.target?.classList.remove('drop-before', 'drop-after');
			row.classList.remove('dragging');
			if (event.type === 'pointerup' && drag.to !== undefined) {
				this._move(index, drag.to);
			}
		};
		for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
			handle.addEventListener(type, finish);
		}
	},

	_move: function (from, to, focus = false) {
		const views = this._currentViews();
		if (from === to || to < 0 || to >= views.entries.length) {
			return;
		}
		const entries = [...views.entries];
		const [entry] = entries.splice(from, 1);
		entries.splice(to, 0, entry);
		this._commit({...views, entries});
		if (focus) {
			this._list.children[to].querySelector('.visiomatic-bookmark-handle').focus();
		}
	}
});

export const bookmarkUI = function (options) {
	return new BookmarkUI(options);
};
