import {latLng} from 'leaflet';
import {vTileLayer} from '../layer';
import {Detector, SkyCamera, dot, radians, skyCoordinates, skyVector} from './geometry';
import {SkyTiles} from './SkyTiles';
import {setViewPosition} from './navigation';
import {assertSkySupport} from './support';

function decimalCoordinates(text) {
	const parts = text?.trim().split(/[,\s]+/).map(Number);
	if (parts?.length === 2 && parts.every(Number.isFinite) && Math.abs(parts[1]) <= 90) {
		return latLng(parts[1], parts[0]);
	}
}

function formatCoordinates({lng, lat}) {
	return `RA ${lng.toFixed(6)}° · Dec ${lat.toFixed(6)}°`;
}

export async function skyView(root, url, options = {}) {
	const canvas = root.querySelector('canvas');
	const status = root.querySelector('[role=status]');
	const readout = root.querySelector('output');
	const marker = root.querySelector('.sky-marker');
	const markerInput = root.querySelector('input');
	const planarURL = new URL(window.location.href);
	planarURL.searchParams.delete('view');
	const planarLink = root.querySelector('[data-action=planar]');
	planarLink.href = planarURL.href;

	try {
		const gl = canvas.getContext('webgl2');
		if (!gl) {
			throw new Error('WebGL2 is unavailable in this browser.');
		}
		const layer = vTileLayer(url, {...options, setTitleBar: true, reportMetadataError: false});
		const metadata = await layer.metadataReady;
		if (!metadata) {
			throw new Error('The image metadata could not be loaded.');
		}
		const wcs = layer.wcs;
		assertSkySupport(metadata.images);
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
		const initialCenter = options.center &&
			(decimalCoordinates(options.center) || wcs.parseCoords(options.center));
		let camera, focal, fitOnResize = true, frame, drag, cursor, lost;
		let markerDirection;
		const tiles = new SkyTiles(gl, layer, metadata, detectors, schedule);
		const controls = root.querySelectorAll('button, input');
		markerInput.value = options.marker || '';
		updateMarker();

		function schedule() {
			if (!frame && !lost) {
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

		let lastCamera;
		function updatePlanarLink(width, height) {
			const center = skyCoordinates(camera.forward);
			const fov = 2 * Math.atan(Math.hypot(width, height) / (2 * focal)) / radians;
			const cameraKey = [center.lng, center.lat, fov].join(',');
			if (cameraKey === lastCamera) {
				return;
			}
			lastCamera = cameraKey;
			const url = new URL(planarURL);
			if (detectors.some(detector => detector.pixel(camera.forward))) {
				setViewPosition(url, center, fov);
			}
			planarLink.href = url.href;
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
			const {visible, loaded, failed} = tiles.draw(camera, focal * ratio, sourceScale);
			updatePlanarLink(width, height);
			const message = failed ? `${failed} image tile(s) could not be loaded.` :
				!visible ? 'Outside the image footprint.' :
					loaded < visible ? 'Loading image tiles…' : '';
			if (status.textContent !== message) {
				status.textContent = message;
			}
			const direction = cursor ? ray(...cursor) : camera.forward;
			const sky = skyCoordinates(direction);
			let pixel;
			// Match the draw order in overlap regions.
			for (let i = detectors.length - 1; i >= 0 && !pixel; i--) {
				pixel = detectors[i].pixel(direction);
			}
			const coordinates = formatCoordinates(sky);
			readout.textContent = pixel ? `${coordinates} · FITS x ${pixel.x.toFixed(2)}, y ${pixel.y.toFixed(2)}` :
				coordinates;
			const depth = markerDirection ? dot(markerDirection, camera.forward) : -1;
			const x = depth > 0 ? width / 2 + focal * dot(markerDirection, camera.right) / depth : -1;
			const y = depth > 0 ? height / 2 - focal * dot(markerDirection, camera.up) / depth : -1;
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

		canvas.addEventListener('pointerdown', event => {
			if (!camera || drag || event.button !== 0) {
				return;
			}
			canvas.setPointerCapture(event.pointerId);
			drag = {id: event.pointerId, direction: ray(event.offsetX, event.offsetY)};
			canvas.classList.add('sky-dragging');
		});
		canvas.addEventListener('pointermove', event => {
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
		canvas.addEventListener('lostpointercapture', event => {
			if (drag?.id === event.pointerId) {
				drag = undefined;
				canvas.classList.remove('sky-dragging');
			}
		});
		canvas.addEventListener('pointerleave', () => {
			cursor = undefined;
			schedule();
		});
		canvas.addEventListener('wheel', event => {
			event.preventDefault();
			if (camera) {
				zoom(Math.exp(-Math.sign(event.deltaY) * 0.18));
			}
		}, {passive: false});
		canvas.addEventListener('keydown', event => {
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
		root.querySelector('[data-action=fit]').addEventListener('click', () => {
			if (camera) {
				fit();
				schedule();
			}
		});
		for (const [action, multiplier, rotation] of [
			['closer', 1.4, 0], ['farther', 1 / 1.4, 0], ['rotate', 1, 15 * radians]
		]) {
			root.querySelector(`[data-action=${action}]`).addEventListener('click', () => {
				if (camera) {
					camera.roll(rotation);
					zoom(multiplier);
				}
			});
		}
		markerInput.addEventListener('change', updateMarker);
		canvas.addEventListener('webglcontextlost', () => {
			lost = true;
			cancelAnimationFrame(frame);
			status.textContent = 'The WebGL context was lost. Reload to restart sky view.';
			controls.forEach(control => { control.disabled = true; });
		});
		controls.forEach(control => { control.disabled = false; });
		new ResizeObserver(schedule).observe(canvas);
		schedule();
	} catch (error) {
		status.textContent = error.message;
	}
}
