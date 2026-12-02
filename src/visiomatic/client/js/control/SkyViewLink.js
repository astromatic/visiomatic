import {Control, DomEvent, DomUtil} from 'leaflet';
import {setViewPosition} from '../sky/navigation';
import {assertSkySupport} from '../sky/support';

const SkyViewLink = Control.extend({
	options: {position: 'topleft'},

	onAdd(map) {
		const link = this.link = DomUtil.create('a', 'visiomatic-sky-view-link');
		link.textContent = 'Sky view';
		link.setAttribute('role', 'link');
		link.tabIndex = 0;
		DomEvent.disableClickPropagation(link);
		DomEvent.on(link, 'click', this.update, this);
		map.on('layeradd layerremove', this.selectLayer, this);
		map.on('moveend resize', this.update, this);
		this.selectLayer();
		return link;
	},

	onRemove(map) {
		map.off('layeradd layerremove', this.selectLayer, this);
		map.off('moveend resize', this.update, this);
		this.layer?.off('channelupdate', this.update, this);
		this.layer = undefined;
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
		this.layer?.off('channelupdate', this.update, this);
		this.layer = currentLayer;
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
			this.link.removeAttribute('aria-disabled');
			this.link.title = 'Open the current image in Sky view';
			currentLayer.on('channelupdate', this.update, this);
			this.update();
		} catch (error) {
			if (this.layer === currentLayer) {
				this.setUnavailable(error.message);
			}
		}
	},

	setUnavailable(reason) {
		this.link.removeAttribute('href');
		this.link.setAttribute('aria-disabled', 'true');
		this.link.title = reason;
	},

	update() {
		const map = this._map, layer = this.layer;
		if (!layer || this.link.hasAttribute('aria-disabled')) {
			return;
		}
		const url = new URL(window.location.href);
		const image = new URL(layer.getTileSettingsURL(), document.baseURI).searchParams.get('FIF');
		const center = map.getCenter();
		const fov = layer.wcs.zoomToFov(map, map.getZoom(), center);
		setViewPosition(url, center, fov);
		url.searchParams.set('view', 'sky');
		url.searchParams.set('image', image);
		url.searchParams.set('mode', layer.visio.mixingMode);
		url.searchParams.set('channel', layer.visio.channel);
		this.link.href = url.href;
	}
});

export const skyViewLink = options => new SkyViewLink(options);
