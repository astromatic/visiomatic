import {skyVector} from './geometry';
import {SkyCatalogRenderer} from './SkyCatalogRenderer';

function screenDistance(point, from, to) {
	const dx = to.x - from.x, dy = to.y - from.y;
	const length = dx * dx + dy * dy;
	const fraction = length ? Math.max(0, Math.min(1,
		((point.x - from.x) * dx + (point.y - from.y) * dy) / length)) : 0;
	return Math.hypot(point.x - from.x - dx * fraction, point.y - from.y - dy * fraction);
}

export function skyCatalog(root, map, gl, project, schedule) {
	const canvas = gl.canvas;
	const popup = root.querySelector('.sky-catalog-popup');
	const content = popup.querySelector('div');
	const controller = new AbortController();
	const {signal} = controller;
	const colors = new Map();
	const swatch = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
	const renderer = new SkyCatalogRenderer(gl);
	let markers = [], tracks = [], selected, dirty = true, down, lastRatio;

	function colorFor(style) {
		if (!colors.has(style)) {
			swatch.clearRect(0, 0, 1, 1);
			swatch.fillStyle = '#ffff00';
			swatch.fillStyle = style;
			swatch.fillRect(0, 0, 1, 1);
			colors.set(style, Array.from(swatch.getImageData(0, 0, 1, 1).data, value => value / 255));
		}
		return colors.get(style);
	}

	function clearSelection() {
		selected = undefined;
		popup.hidden = true;
		content.replaceChildren();
	}

	function updatePopup() {
		if (!selected) {
			return;
		}
		const point = project(selected.anchor);
		const width = canvas.clientWidth, height = canvas.clientHeight;
		popup.hidden = !point || point.x < 0 || point.y < 0 || point.x > width || point.y > height;
		if (!popup.hidden) {
			popup.style.left = Math.max(0, Math.min(point.x + 12, width - popup.offsetWidth)) + 'px';
			popup.style.top = Math.max(0, Math.min(point.y + 12, height - popup.offsetHeight)) + 'px';
		}
	}

	function sync() {
		markers = [];
		tracks = [];
		let selectionPresent = false;
		map.eachLayer(group => {
			if (!group.skyCatalog) {
				return;
			}
			group.eachLayer(layer => {
				selectionPresent ||= layer === selected?.layer;
				const {color, weight} = layer.options || {};
				const paint = colorFor(color);
				if (layer.getLatLngs) {
					const addSegments = points => {
						let previous;
						for (const point of points) {
							if (Array.isArray(point)) {
								addSegments(point);
								previous = undefined;
								continue;
							}
							const to = skyVector(point);
							if (previous) {
								tracks.push({layer, from: previous, to, radius: (weight || 2) / 2,
									stroke: 0, color: paint});
							}
							previous = to;
						}
					};
					addSegments(layer.getLatLngs());
				} else if (layer.getLatLng) {
					markers.push({layer, from: skyVector(layer.getLatLng()),
						radius: Math.max(3, layer.getRadius?.() || 7), stroke: weight || 2, color: paint});
				}
			});
		});
		if (!selectionPresent) {
			clearSelection();
		}
	}

	function pick(point, focus = false) {
		let hit, anchor, closest = Infinity;
		for (const items of [markers, tracks]) {
			for (const item of items) {
				const from = project(item.from), to = item.to ? project(item.to) : from;
				if (!from || !to) {
					continue;
				}
				const distance = screenDistance(point, from, to);
				if (distance <= item.radius + 5 && distance < closest && item.layer.getPopup?.()) {
					hit = item.layer;
					anchor = item.to ? item.from.map((value, i) => (value + item.to[i]) / 2) : item.from;
					closest = distance;
				}
			}
		}
		if (!hit) {
			clearSelection();
			return;
		}
		selected = {layer: hit, anchor};
		// Reuse the catalogue details displayed by the planar viewer.
		content.innerHTML = hit.getPopup().getContent();
		updatePopup();
		if (focus && !popup.hidden) {
			popup.querySelector('button').focus();
		}
	}

	function invalidate(event) {
		if (event.layer.skyCatalog) {
			dirty = true;
			schedule();
		}
	}

	popup.querySelector('button').addEventListener('click', clearSelection, {signal});
	canvas.addEventListener('pointerdown', event => {
		if (event.button === 0) {
			down = {id: event.pointerId, x: event.offsetX, y: event.offsetY};
		}
	}, {signal});
	canvas.addEventListener('pointerup', event => {
		if (down?.id === event.pointerId) {
			const point = {x: event.offsetX, y: event.offsetY};
			if (Math.hypot(point.x - down.x, point.y - down.y) <= 4) {
				pick(point);
			}
			down = undefined;
		}
	}, {signal});
	canvas.addEventListener('pointercancel', () => { down = undefined; }, {signal});
	canvas.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			event.preventDefault();
			pick({x: canvas.clientWidth / 2, y: canvas.clientHeight / 2}, true);
		}
	}, {signal});
	// Ignore Leaflet's individual source events. One upload per animation frame
	// also handles several catalogue groups being toggled together.
	map.on('layeradd layerremove', invalidate);

	return {
		draw(camera, focal, pixelRatio) {
			if (dirty) {
				sync();
			}
			if (dirty || pixelRatio !== lastRatio) {
				renderer.upload(markers, tracks, pixelRatio);
				lastRatio = pixelRatio;
				dirty = false;
			}
			renderer.draw(camera, focal, pixelRatio);
			if (selected) {
				updatePopup();
			}
		},
		dispose() {
			controller.abort();
			map.off('layeradd layerremove', invalidate);
			renderer.dispose();
			clearSelection();
		}
	};
}
