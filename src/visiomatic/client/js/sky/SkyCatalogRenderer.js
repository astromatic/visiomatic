import {linkProgram} from './webgl';

const components = 18;

const vertex = `#version 300 es
layout(location = 0) in vec3 fromHigh;
layout(location = 1) in vec3 fromLow;
layout(location = 2) in vec3 toHigh;
layout(location = 3) in vec3 toLow;
layout(location = 4) in vec2 size;
layout(location = 5) in vec4 color;
layout(location = 6) in vec2 corner;

uniform vec3 centerHigh, centerLow, right, up;
uniform vec2 scale, pixelSize;
uniform float pixelRatio;
uniform highp int kind;
out vec2 local;
flat out vec2 shapeSize;
flat out vec4 paint;

vec3 project(vec3 hi, vec3 lo) {
	// Subtract a split camera center before rotating. This preserves nearby
	// source offsets when individual pixels subtend fractions of an arcsecond.
	vec3 delta = (hi - centerHigh) + (lo - centerLow);
	vec2 transverse = vec2(dot(right, delta), dot(up, delta));
	return vec3(transverse * scale, 1.0 + dot(centerHigh, delta));
}

void main() {
	vec3 from = project(fromHigh, fromLow);
	paint = color;
	shapeSize = size;
	local = corner * (size.x + 1.0);
	if (kind == 0) {
		gl_PointSize = 2.0 * (size.x + 1.0) * pixelRatio;
		gl_Position = vec4(from.xy, 0.0, from.z);
		return;
	}
	if (kind == 1) {
		gl_Position = vec4(from.xy + local * pixelSize * from.z, 0.0, from.z);
		return;
	}
	vec3 to = project(toHigh, toLow);
	if (min(from.z, to.z) <= 0.0) {
		gl_Position = vec4(2.0, 0.0, 0.0, 1.0);
		return;
	}
	vec2 a = from.xy / from.z;
	vec2 b = to.xy / to.z;
	vec2 delta = (b - a) / pixelSize;
	vec2 perpendicular = vec2(-delta.y, delta.x) / max(length(delta), 0.0001);
	vec2 position = mix(a, b, (corner.x + 1.0) * 0.5);
	gl_Position = vec4(position + perpendicular * local.y * pixelSize, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform highp int kind;
in vec2 local;
flat in vec2 shapeSize;
flat in vec4 paint;
out vec4 color;
void main() {
	vec2 offset = kind == 0 ? (2.0 * gl_PointCoord - 1.0) * (shapeSize.x + 1.0) : local;
	float distanceToEdge = kind == 2 ? abs(offset.y) - shapeSize.x :
		abs(length(offset) - (shapeSize.x - 0.5 * shapeSize.y)) - 0.5 * shapeSize.y;
	float alpha = clamp(0.5 - distanceToEdge, 0.0, 1.0) * paint.a;
	color = vec4(paint.rgb, alpha);
}`;

function encodeVector(data, offset, vector) {
	for (let i = 0; i < 3; i++) {
		const high = Math.fround(vector[i]);
		data[offset + i] = high;
		data[offset + 3 + i] = vector[i] - high;
	}
}

export class SkyCatalogRenderer {
	constructor(gl) {
		this.gl = gl;
		this.program = linkProgram(gl, vertex, fragment);
		this.uniform = Object.fromEntries(
			['centerHigh', 'centerLow', 'right', 'up', 'scale', 'pixelSize', 'pixelRatio', 'kind']
				.map(name => [name, gl.getUniformLocation(this.program, name)]));
		this.corners = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
		this.markers = this.createBatch(false);
		this.largeMarkers = this.createBatch();
		this.maxPointSize = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1];
		this.tracks = this.createBatch();
	}

	createBatch(instanced = true) {
		const {gl} = this;
		const array = gl.createVertexArray(), buffer = gl.createBuffer();
		gl.bindVertexArray(array);
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		let offset = 0;
		[3, 3, 3, 3, 2, 4].forEach((size, index) => {
			gl.enableVertexAttribArray(index);
			gl.vertexAttribPointer(index, size, gl.FLOAT, false, 4 * components, offset);
			gl.vertexAttribDivisor(index, Number(instanced));
			offset += 4 * size;
		});
		if (instanced) {
			gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
			gl.enableVertexAttribArray(6);
			gl.vertexAttribPointer(6, 2, gl.FLOAT, false, 0, 0);
		}
		return {array, buffer, count: 0};
	}

	upload(markers, tracks, pixelRatio) {
		const {gl} = this;
		const maxRadius = this.maxPointSize / (2 * pixelRatio) - 1;
		const small = [], large = [];
		for (const marker of markers) {
			(marker.radius <= maxRadius ? small : large).push(marker);
		}
		for (const [batch, items] of [[this.markers, small], [this.largeMarkers, large], [this.tracks, tracks]]) {
			const data = new Float32Array(items.length * components);
			items.forEach(({from, to, radius, stroke, color}, i) => {
				const offset = i * components;
				encodeVector(data, offset, from);
				if (to) {
					encodeVector(data, offset + 6, to);
				}
				data[offset + 12] = radius;
				data[offset + 13] = stroke;
				data.set(color, offset + 14);
			});
			batch.count = items.length;
			gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
			gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
		}
	}

	draw(camera, focal, pixelRatio) {
		if (!this.markers.count && !this.largeMarkers.count && !this.tracks.count) {
			return;
		}
		const {gl, uniform} = this;
		const viewportWidth = gl.drawingBufferWidth, viewportHeight = gl.drawingBufferHeight;
		const centerHigh = camera.forward.map(Math.fround);
		const centerLow = camera.forward.map((value, i) => value - centerHigh[i]);
		gl.useProgram(this.program);
		gl.uniform3fv(uniform.centerHigh, centerHigh);
		gl.uniform3fv(uniform.centerLow, centerLow);
		gl.uniform3fv(uniform.right, camera.right);
		gl.uniform3fv(uniform.up, camera.up);
		gl.uniform2f(uniform.scale, 2 * focal / viewportWidth, 2 * focal / viewportHeight);
		gl.uniform2f(uniform.pixelSize, 2 * pixelRatio / viewportWidth, 2 * pixelRatio / viewportHeight);
		gl.uniform1f(uniform.pixelRatio, pixelRatio);
		gl.enable(gl.BLEND);
		gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		for (const [batch, kind] of [[this.tracks, 2], [this.markers, 0], [this.largeMarkers, 1]]) {
			if (batch.count) {
				gl.uniform1i(uniform.kind, kind);
				gl.bindVertexArray(batch.array);
				if (kind === 0) {
					gl.drawArrays(gl.POINTS, 0, batch.count);
				} else {
					gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count);
				}
			}
		}
		gl.disable(gl.BLEND);
	}

	dispose() {
		const {gl} = this;
		for (const {array, buffer} of [this.markers, this.largeMarkers, this.tracks]) {
			gl.deleteVertexArray(array);
			gl.deleteBuffer(buffer);
		}
		gl.deleteBuffer(this.corners);
		gl.deleteProgram(this.program);
	}
}
