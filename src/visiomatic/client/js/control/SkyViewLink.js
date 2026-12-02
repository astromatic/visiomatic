import {Control, DomEvent, DomUtil} from 'leaflet';
import {setViewPosition} from '../sky/navigation';
import {assertSkySupport} from '../sky/support';
import {createSkyViewport} from '../sky/SkyView';

const planarPanels = ['visiomatic-bookmarks', 'visiomatic-profile', 'visiomatic-region', 'visiomatic-snapshot'];
const mapHandlers = ['dragging', 'scrollWheelZoom', 'doubleClickZoom', 'boxZoom', 'keyboard', 'touchZoom', 'tapHold'];

const SkyViewLink = Control.extend({
	options: {position: 'topleft'},

	onAdd(map) {
		const link = this.link = DomUtil.create('button', 'visiomatic-sky-view-link');
		link.type = 'button';
		link.textContent = 'Sky view';
		this.root = this.options.root;
		this.message = DomUtil.create('p', 'visiomatic-view-mode-message', map.getContainer());
		this.message.setAttribute('role', 'status');
		this.initialSky = this.options.initialSky;
		DomEvent.disableClickPropagation(link);
		DomEvent.disableClickPropagation(this.root);
		DomEvent.disableScrollPropagation(this.root);
		DomEvent.on(link, 'click', this.toggleMode, this);
		map.on('layeradd layerremove', this.selectLayer, this);
		this.selectLayer();
		return link;
	},

	onRemove(map) {
		map.off('layeradd layerremove', this.selectLayer, this);
		this.leaveSky(false);
		this.layer = undefined;
		this.message.remove();
	},

	async selectLayer() {
		const map = this._map;
		let currentLayer;
		map.eachLayer(layer => {
			if (layer.wcs === map.options.crs && layer.visio?.metaReady) {
				currentLayer = layer;
			}
		});
		if (currentLayer && currentLayer === this.layer) {
			return;
		}
		const wasSky = Boolean(map.skyViewport);
		this.leaveSky(false);
		this.layer = currentLayer;
		this.metadata = undefined;
		this.setUnavailable('Sky view is available after a celestial image loads.');
		if (!currentLayer) {
			return;
		}
		try {
			const metadata = await currentLayer.metadataReady;
			if (this.layer !== currentLayer) {
				return;
			}
			assertSkySupport(metadata.images);
			this.metadata = metadata;
			this.link.disabled = false;
			this.link.title = 'Open the current image in Sky view';
			if (this.initialSky || wasSky) {
				this.enterSky(this.initialSky);
			}
		} catch (error) {
			if (this.layer === currentLayer) {
				this.setUnavailable(error.message);
				if (this.initialSky || wasSky) {
					this.message.textContent = error.message;
					this.updateURL();
				}
			}
		} finally {
			if (this.layer === currentLayer) {
				this.initialSky = false;
			}
		}
	},

	setUnavailable(reason) {
		this.link.disabled = true;
		this.link.title = reason;
	},

	toggleMode() {
		if (this._map.skyViewport) {
			this.leaveSky(true);
		} else if (this.metadata) {
			this.enterSky(false);
		}
	},

	enterSky(useInitialView) {
		const map = this._map;
		const center = useInitialView ? this.options.center : map.getCenter();
		const fov = useInitialView ? this.options.fov :
			this.layer.wcs.zoomToFov(map, map.getZoom(), center);
		this.message.textContent = '';
		try {
			map.skyViewport = createSkyViewport(this.root, this.layer, this.metadata, {
				map, center, fov, marker: this.options.marker,
				onMove: () => map.fire('viewportmove'),
				onMoveEnd: () => {
					this.updateURL();
					map.fire('viewportmoveend');
				},
				onContextLost: () => {
					this.leaveSky(true);
					this.message.textContent = 'The WebGL context was lost. Switched to Planar view.';
				}
			});
		} catch (error) {
			this.message.textContent = error.message;
			this.updateURL();
			return;
		}
		this.handlers = mapHandlers.map(name => map[name]).filter(handler => handler?.enabled());
		this.handlers.forEach(handler => handler.disable());
		this.root.hidden = false;
		map.getContainer().classList.add('visiomatic-sky-active');
		this.updatePanels(true);
		this.link.textContent = 'Planar view';
		this.link.title = 'Switch to Planar view';
		map.fire('viewmodechange');
	},

	leaveSky(transferPosition) {
		const map = this._map, viewport = map?.skyViewport;
		if (!viewport) {
			return;
		}
		const center = viewport.getCenter(), fov = viewport.getFov();
		const canTransfer = transferPosition && viewport.getPixel() && fov > 0;
		this.options.marker = this.root.querySelector('input').value;
		viewport.dispose();
		delete map.skyViewport;
		this.root.hidden = true;
		map.getContainer().classList.remove('visiomatic-sky-active');
		this.handlers.forEach(handler => handler.enable());
		this.updatePanels(false);
		this.link.textContent = 'Sky view';
		this.link.title = 'Open the current image in Sky view';
		if (canTransfer) {
			map.setView(center, this.layer.wcs.fovToZoom(map, fov, center), {animate: false, reset: true});
		}
		this.layer.redraw();
		this.updateURL();
		map.fire('viewmodechange').fire('viewportmove').fire('viewportmoveend');
	},

	updatePanels(active) {
		const sidebar = this.options.sidebar;
		if (!sidebar) {
			return;
		}
		for (const id of planarPanels) {
			const tab = document.getElementById(id + '-toggle');
			const panel = document.getElementById(id);
			if (!tab || !panel) {
				continue;
			}
			if (active && panel.classList.contains('active')) {
				sidebar.close();
			}
			tab.closest('li').hidden = active;
			panel.inert = active;
		}
	},

	updateURL() {
		const url = new URL(window.location.href), map = this._map;
		const viewport = map.skyViewport;
		if (viewport) {
			url.searchParams.set('view', 'sky');
		} else {
			url.searchParams.delete('view');
		}
		const center = viewport?.getCenter() || map.getCenter();
		const fov = viewport?.getFov() || this.layer?.wcs.zoomToFov(map, map.getZoom(), center);
		if (fov > 0) {
			setViewPosition(url, center, fov);
		}
		if (url.href !== window.location.href) {
			history.replaceState(history.state, '', url.href);
		}
	}
});

export const skyViewLink = options => new SkyViewLink(options);
