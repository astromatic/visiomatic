import {latLng} from 'leaflet';
import {Detector, SkyCamera, dot, radians, skyCoordinates, skyVector} from './geometry';
import {SkyTiles} from './SkyTiles';
import {skyCatalog} from './SkyCatalog';

function decimalCoordinates(text) {
	const parts = text?.trim().split(/[,\s]+/).map(Number);
	if (parts?.length === 2 && parts.every(Number.isFinite) && Math.abs(parts[1]) <= 90) {
		return latLng(parts[1], parts[0]);
	}
}

function formatCoordinates({lng, lat}) {
	return `RA ${lng.toFixed(6)}° · Dec ${lat.toFixed(6)}°`;
}

export function createSkyViewport(root, layer, metadata, options) {
	const canvas = root.querySelector('canvas');
	const status = root.querySelector('[role=status]');
	const readout = root.querySelector('output');
	const marker = root.querySelector('.sky-marker');
	const markerInput = root.querySelector('input');
	// The sky is opaque and the catalogue shader antialiases markers itself.
	const gl = canvas.getContext('webgl2', {alpha: false, antialias: false, depth: false});
	if (!gl || gl.isContextLost()) {
		throw new Error('WebGL2 is unavailable in this browser.');
	}
	const wcs = layer.wcs;
	const detectors = metadata.images.map(({header, dataslice, detslice}) =>
		new Detector(wcs.getProjection(header, {dataslice, detslice}), header, metadata.full_size[1]));
	const first = detectors[0];
	const [left, top, right, bottom] = first.rect;
	const midX = (left + right) / 2, midY = (top + bottom) / 2;
	const mid = first.vector(midX, midY);
	const sourceScale = Math.max(...detectors.map(detector => {
		const [l, t, r, b] = detector.rect;
		const x = (l + r) / 2, y = (t + b) / 2;
		const origin = detector.vector(x, y);
		const dx = detector.vector(x + 1, y), dy = detector.vector(x, y + 1);
		return Math.max(Math.hypot(...dx.map((v, i) => v - origin[i])),
			Math.hypot(...dy.map((v, i) => v - origin[i]))) / Math.hypot(...origin);
	}));
	if (!Number.isFinite(sourceScale) || sourceScale <= 0) {
		throw new Error('The FITS WCS has an invalid pixel scale.');
	}
	const footprint = detectors.flatMap(detector => {
		const [l, t, r, b] = detector.rect;
		return [detector.vector(l, t), detector.vector(r, t),
			detector.vector(l, b), detector.vector(r, b)];
	});
	const centroid = footprint.reduce((sum, corner) =>
		sum.map((value, i) => value + corner[i] / Math.hypot(...corner)), [0, 0, 0]);
	const initialCenter = typeof options.center === 'string' ?
		(decimalCoordinates(options.center) || wcs.parseCoords(options.center)) : options.center;
	let camera, focal, fitOnResize = true, frame, drag, cursor, moveTimer;
	let markerDirection, lastCamera;
	const lifecycle = new AbortController();
	const {signal} = lifecycle;
	const listen = (element, event, callback, options) =>
		element.addEventListener(event, callback, {...options, signal});
	const tiles = new SkyTiles(gl, metadata, detectors, schedule);
	const catalog = skyCatalog(root, options.map, gl, projectDirection, schedule);
	updateDisplay();
	markerInput.value = options.marker || '';
	updateMarker();

	function schedule() {
		if (!frame && !signal.aborted) {
			frame = requestAnimationFrame(draw);
		}
	}

	function fit(useInitialOptions = false) {
		camera = new SkyCamera(useInitialOptions && initialCenter ?
			skyVector(initialCenter) : (Math.hypot(...centroid) > 1e-8 ? centroid : mid));
		const span = footprint.reduce((max, corner) => {
			const depth = dot(corner, camera.forward);
			if (depth <= 0) {
				return Infinity;
			}
			return Math.max(max,
				Math.abs(dot(corner, camera.right) / depth / canvas.clientWidth),
				Math.abs(dot(corner, camera.up) / depth / canvas.clientHeight));
		}, 0);
		const diagonal = Math.hypot(canvas.clientWidth, canvas.clientHeight);
		const fov = useInitialOptions && options.fov > 0 ? Math.min(options.fov, 160) : 0;
		focal = fov ? diagonal / (2 * Math.tan(fov * radians / 2)) :
			Math.max(diagonal / 12, 0.45 / span);
		fitOnResize = !useInitialOptions;
	}

	function updateMarker() {
		const position = decimalCoordinates(markerInput.value);
		markerInput.setCustomValidity(!markerInput.value || position ? '' : 'Enter RA, Dec in decimal degrees.');
		markerInput.reportValidity();
		markerDirection = position && skyVector(position);
		marker.title = position ? formatCoordinates(position) : '';
		schedule();
	}

	function ray(x, y) {
		return camera.ray((x - canvas.clientWidth / 2) / focal,
			(canvas.clientHeight / 2 - y) / focal);
	}

	function hitTest(direction) {
		// Match the draw order in overlap regions.
		for (let index = detectors.length - 1; index >= 0; index--) {
			const detector = detectors[index];
			const mosaic = detector.pixel(direction);
			if (mosaic) {
				return {mosaic, pixel: detector.projection._multiToPix(mosaic), index};
			}
		}
	}

	function skyToScreen(position) {
		return projectDirection(skyVector(position));
	}

	function projectDirection(direction) {
		if (!camera) {
			return;
		}
		const depth = dot(direction, camera.forward);
		if (depth > 0) {
			return {
				x: canvas.clientWidth / 2 + focal * dot(direction, camera.right) / depth,
				y: canvas.clientHeight / 2 - focal * dot(direction, camera.up) / depth
			};
		}
	}

	function updateDisplay() {
		const {nChannel, channel, playAnimation, reverseAnimation, mixingMode} = layer.visio;
		const direction = reverseAnimation ? -1 : 1;
		const next = [];
		if (playAnimation && mixingMode === 'mono') {
			for (let i = 1; i <= Math.min(2, nChannel - 1); i++) {
				next.push(layer.getTileSettingsURL((channel + direction * i + nChannel) % nChannel));
			}
		}
		tiles.setSettings(layer.getTileSettingsURL(), next);
		schedule();
	}

	function draw() {
		frame = undefined;
		const width = canvas.clientWidth, height = canvas.clientHeight;
		if (!width || !height) {
			return;
		}
		const ratio = window.devicePixelRatio || 1;
		const framebufferWidth = Math.round(width * ratio);
		const framebufferHeight = Math.round(height * ratio);
		const resized = framebufferWidth !== canvas.width || framebufferHeight !== canvas.height;
		if (resized) {
			canvas.width = framebufferWidth;
			canvas.height = framebufferHeight;
		}
		if (!camera || (resized && fitOnResize)) {
			fit(!camera && Boolean(initialCenter || options.fov > 0));
		}
		const cameraKey = [...camera.forward, ...camera.right, focal, framebufferWidth, framebufferHeight].join(',');
		const {visible, loaded, failed} = tiles.draw(camera, focal * ratio, sourceScale, cameraKey);
		catalog.draw(camera, focal * ratio, ratio);
		if (cameraKey !== lastCamera) {
			lastCamera = cameraKey;
			options.onMove();
			clearTimeout(moveTimer);
			moveTimer = setTimeout(options.onMoveEnd, 80);
		}
		const message = failed ? `${failed} image tile(s) could not be loaded.` :
			!visible ? 'Outside the image footprint.' :
				loaded < visible ? 'Loading image tiles…' : '';
		if (status.textContent !== message) {
			status.textContent = message;
		}
		const direction = cursor ? ray(...cursor) : camera.forward;
		const sky = skyCoordinates(direction);
		const pixel = hitTest(direction)?.mosaic;
		const coordinates = formatCoordinates(sky);
		readout.textContent = pixel ? `${coordinates} · FITS x ${pixel.x.toFixed(2)}, y ${pixel.y.toFixed(2)}` :
			coordinates;
		const {x, y} = (markerDirection && skyToScreen(skyCoordinates(markerDirection))) || {x: -1, y: -1};
		marker.hidden = x < 0 || x >= width || y < 0 || y >= height;
		if (!marker.hidden) {
			marker.style.left = `${x}px`;
			marker.style.top = `${y}px`;
		}
	}

	function zoom(multiplier) {
		const min = Math.hypot(canvas.clientWidth, canvas.clientHeight) / 12;
		focal = Math.max(min, Math.min(64 / sourceScale, focal * multiplier));
		fitOnResize = false;
		schedule();
	}

	listen(canvas, 'pointerdown', event => {
		if (!camera || drag || event.button !== 0) {
			return;
		}
		canvas.setPointerCapture(event.pointerId);
		drag = {id: event.pointerId, direction: ray(event.offsetX, event.offsetY)};
		canvas.classList.add('sky-dragging');
	});
	listen(canvas, 'pointermove', event => {
		if (!camera) {
			return;
		}
		cursor = [event.offsetX, event.offsetY];
		if (drag?.id === event.pointerId) {
			camera.pan(drag.direction, ray(...cursor));
			fitOnResize = false;
		}
		schedule();
	});
	listen(canvas, 'lostpointercapture', event => {
		if (drag?.id === event.pointerId) {
			drag = undefined;
			canvas.classList.remove('sky-dragging');
		}
	});
	listen(canvas, 'pointerleave', () => {
		cursor = undefined;
		schedule();
	});
	listen(canvas, 'wheel', event => {
		event.preventDefault();
		if (camera) {
			zoom(Math.exp(-Math.sign(event.deltaY) * 0.18));
		}
	}, {passive: false});
	listen(canvas, 'keydown', event => {
		const shifts = {ArrowLeft: [-70, 0], ArrowRight: [70, 0],
			ArrowDown: [0, -70], ArrowUp: [0, 70]};
		if (camera && Object.hasOwn(shifts, event.key)) {
			event.preventDefault();
			const [x, y] = shifts[event.key];
			camera.pan(camera.ray(x / focal, y / focal), camera.forward);
			fitOnResize = false;
			schedule();
		}
	});
	listen(root.querySelector('[data-action=fit]'), 'click', () => {
		if (camera) {
			fit();
			schedule();
		}
	});
	for (const [action, multiplier, rotation] of [
		['closer', 1.4, 0], ['farther', 1 / 1.4, 0], ['rotate', 1, 15 * radians]
	]) {
		listen(root.querySelector(`[data-action=${action}]`), 'click', () => {
			if (camera) {
				camera.roll(rotation);
				zoom(multiplier);
			}
		});
	}
	listen(markerInput, 'change', updateMarker);
	listen(canvas, 'webglcontextlost', options.onContextLost);
	layer.on('displaychange animationchange', updateDisplay);
	options.map.on('graytransferchange', updateDisplay);
	const observer = new ResizeObserver(schedule);
	observer.observe(canvas);
	schedule();

	return {
		layer,
		element: root,
		getCenter: () => camera ? skyCoordinates(camera.forward) : initialCenter,
		getFov: () => focal ?
			2 * Math.atan(Math.hypot(canvas.clientWidth, canvas.clientHeight) / (2 * focal)) / radians :
			options.fov,
		channelReady: channel => tiles.channelReady(layer.getTileSettingsURL(channel)),
		getPixel: () => camera && hitTest(camera.forward),
		screenToSky: ({x, y}) => camera && skyCoordinates(ray(x, y)),
		skyToScreen,
		panTo(position) {
			camera = new SkyCamera(skyVector(position));
			fitOnResize = false;
			schedule();
		},
		detectorToSky(index, pixel) {
			const detector = detectors[index];
			if (!detector) {
				return;
			}
			const [left, top, right, bottom] = detector.rect;
			if (pixel) {
				const mosaic = detector.projection._pixToMulti(pixel);
				return skyCoordinates(detector.vector(mosaic.x - 0.5,
					metadata.full_size[1] - mosaic.y + 0.5));
			}
			return skyCoordinates(detector.vector((left + right) / 2, (top + bottom) / 2));
		},
		dispose() {
			lifecycle.abort();
			clearTimeout(moveTimer);
			cancelAnimationFrame(frame);
			observer.disconnect();
			layer.off('displaychange animationchange', updateDisplay);
			options.map.off('graytransferchange', updateDisplay);
			catalog.dispose();
			tiles.dispose();
			canvas.classList.remove('sky-dragging');
			status.textContent = '';
			readout.textContent = '';
		}
	};
}
