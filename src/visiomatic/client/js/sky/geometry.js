import {latLng, point} from 'leaflet';

export const radians = Math.PI / 180;
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
	a[1] * b[2] - a[2] * b[1],
	a[2] * b[0] - a[0] * b[2],
	a[0] * b[1] - a[1] * b[0]
];
const addScaled = (a, b, scale) => a.map((value, i) => value + b[i] * scale);
const unit = a => {
	const length = Math.hypot(...a);
	return a.map(value => value / length);
};

export function skyVector({lat, lng}) {
	const p = lat * radians, l = lng * radians;
	return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
}

export function skyCoordinates([x, y, z]) {
	return latLng(Math.atan2(z, Math.hypot(x, y)) / radians,
		(Math.atan2(y, x) / radians + 360) % 360);
}

export class SkyCamera {
	constructor(center) {
		const {lng} = skyCoordinates(center);
		this.forward = unit(center);
		this.right = [Math.sin(lng * radians), -Math.cos(lng * radians), 0];
		this.up = cross(this.right, this.forward);
	}

	ray(x, y) {
		return unit(addScaled(addScaled(this.forward, this.right, x), this.up, y));
	}

	pan(from, to) {
		// Rotate the sky camera so the direction under the pointer follows the drag.
		const axis = cross(to, from), cosine = dot(to, from);
		const rotate = direction => {
			const first = cross(axis, direction);
			return unit(addScaled(addScaled(direction, first, 1),
				cross(axis, first), 1 / (1 + cosine)));
		};
		this.forward = rotate(this.forward);
		this.right = rotate(this.right);
		this.up = cross(this.right, this.forward);
	}

	roll(angle) {
		this.right = unit(addScaled(this.right.map(value => value * Math.cos(angle)),
			this.up, Math.sin(angle)));
		this.up = cross(this.right, this.forward);
	}
}

export class Detector {
	constructor(projection, header, height) {
		this.projection = projection;
		this.height = height;
		this.distorted = projection.code === 'TPV';
		const {detslice, crval} = projection.projparam;
		this.rect = [
			Math.min(...detslice[0].slice(0, 2)) - 1,
			height - Math.max(...detslice[1].slice(0, 2)),
			Math.max(...detslice[0].slice(0, 2)),
			height - Math.min(...detslice[1].slice(0, 2)) + 1
		];

		// Express the source tangent plane in celestial Cartesian coordinates.
		// Keep its homogeneous scale so TAN-to-TAN texture interpolation is exact.
		const tangent = new SkyCamera(skyVector(crval));
		const pole = (header.LONPOLE ?? (crval.lat === 90 ? 0 : 180)) * radians;
		const cos = Math.cos(pole), sin = Math.sin(pole);
		this.origin = tangent.forward;
		this.xAxis = addScaled(tangent.right.map(value => value * cos), tangent.up, sin);
		this.yAxis = addScaled(tangent.right.map(value => value * sin), tangent.up, -cos);
	}

	vector(x, y) {
		const projection = this.projection;
		const pixel = projection._multiToPix(point(x + 0.5, this.height - y + 0.5));
		const red = projection._pixToRed(pixel);
		return addScaled(addScaled(this.origin, this.xAxis, red.x * radians),
			this.yAxis, red.y * radians);
	}

	pixel(direction) {
		const distance = dot(direction, this.origin);
		if (distance <= 0) {
			return;
		}
		const red = point(dot(direction, this.xAxis) / (distance * radians),
			dot(direction, this.yAxis) / (distance * radians));
		const projection = this.projection;
		let pixel = projection._redToPix(red);
		if (this.distorted) {
			// Refine the existing TPV inverse approximation against the forward WCS.
			for (let i = 0; i < 8; i++) {
				const actual = projection._pixToRed(pixel);
				const error = red.subtract(actual);
				const dx = projection._pixToRed(pixel.add([0.1, 0])).subtract(actual);
				const dy = projection._pixToRed(pixel.add([0, 0.1])).subtract(actual);
				const determinant = dx.x * dy.y - dx.y * dy.x;
				const step = point((error.x * dy.y - error.y * dy.x) / determinant,
					(dx.x * error.y - dx.y * error.x) / determinant).multiplyBy(0.1);
				if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) {
					return;
				}
				pixel = pixel.add(step);
				if (Math.hypot(step.x, step.y) < 1e-4) {
					break;
				}
				if (i === 7) {
					return;
				}
			}
		}
		pixel = projection._pixToMulti(pixel);
		const [left, top, right, bottom] = this.rect;
		if (pixel.x >= left + 0.5 && pixel.x < right + 0.5 &&
			pixel.y > this.height - bottom + 0.5 && pixel.y <= this.height - top + 0.5) {
			return pixel;
		}
	}
}

export function patchMesh(detector, rect, divisions) {
	const [left, top, right, bottom] = rect;
	const vectors = [];
	for (let row = 0; row <= divisions; row++) {
		for (let col = 0; col <= divisions; col++) {
			vectors.push(detector.vector(left + (right - left) * col / divisions,
				top + (bottom - top) * row / divisions));
		}
	}
	return vectors;
}
