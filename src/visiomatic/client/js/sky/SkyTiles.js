import {dot, patchMesh} from './geometry';

const maxMeshes = 1024;
const maxTextures = 192;
const maxRequests = 8;

function compile(gl, kind, source) {
	const shader = gl.createShader(kind);
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		throw new Error(gl.getShaderInfoLog(shader));
	}
	return shader;
}

export class SkyTiles {
	constructor(gl, layer, metadata, detectors, redraw) {
		this.gl = gl;
		this.detectors = detectors;
		this.redraw = redraw;
		this.size = metadata.full_size;
		this.tileSize = metadata.tile_size;
		this.maxLevel = metadata.tile_levels - 1;
		this.grids = Array.from({length: metadata.tile_levels}, (_, level) => {
			const factor = this.factor(level);
			return this.size.map((size, axis) => Math.ceil(Math.floor(size / factor) /
				this.tileSize[axis]));
		});
		this.meshes = new Map();
		this.textures = new Map();
		this.requests = 0;
		this.settings = layer.getTileSettingsURL();

		const program = gl.createProgram();
		const vertex = compile(gl, gl.VERTEX_SHADER, `#version 300 es
layout(location = 0) in vec3 position;
layout(location = 1) in vec2 uv;
out vec2 texcoord;
void main() {
	gl_Position = vec4(position.xy, 0.0, position.z);
	texcoord = uv;
}`);
		const fragment = compile(gl, gl.FRAGMENT_SHADER, `#version 300 es
precision highp float;
in vec2 texcoord;
uniform sampler2D tile;
out vec4 color;
void main() {
	color = texture(tile, texcoord);
}`);
		gl.attachShader(program, vertex);
		gl.attachShader(program, fragment);
		gl.linkProgram(program);
		gl.deleteShader(vertex);
		gl.deleteShader(fragment);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			throw new Error(gl.getProgramInfoLog(program));
		}
		gl.useProgram(program);
		const array = gl.createVertexArray();
		gl.bindVertexArray(array);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
		gl.enableVertexAttribArray(1);
		gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
	}

	factor(level) {
		return 2 ** (this.maxLevel - level);
	}

	mesh(level, x, y) {
		const key = `${level}/${x}/${y}`;
		let tile = this.meshes.get(key);
		if (tile) {
			this.meshes.delete(key);
		} else {
			const factor = this.factor(level);
			const [width, height] = this.tileSize.map(size => size * factor);
			const left = x * width, top = y * height;
			const right = Math.min(left + width, this.size[0]);
			const bottom = Math.min(top + height, this.size[1]);
			const patches = [];
			for (const detector of this.detectors) {
				const [l, t, r, b] = detector.rect;
				const rect = [Math.max(left, l), Math.max(top, t),
					Math.min(right, r), Math.min(bottom, b)];
				if (rect[0] < rect[2] && rect[1] < rect[3]) {
					patches.push({detector, rect, grids: new Map([[2, patchMesh(detector, rect, 2)]])});
				}
			}
			tile = {key, level, x, y, left, top, patches,
				width: Math.ceil((right - left) / factor) * factor,
				height: Math.ceil((bottom - top) / factor) * factor};
		}
		this.meshes.set(key, tile);
		if (this.meshes.size > maxMeshes) {
			this.meshes.delete(this.meshes.keys().next().value);
		}
		return tile;
	}

	clip(direction) {
		return [
			dot(direction, this.camera.right) * this.scaleX,
			dot(direction, this.camera.up) * this.scaleY,
			dot(direction, this.camera.forward)
		];
	}

	visible(vectors) {
		const clips = vectors.map(vector => this.clip(vector));
		// Give the sampled bounds room for TPV curvature between samples.
		const margin = 1.15;
		return clips.some(([x, y, w]) => w > 0) &&
			[0, 1].every(axis => clips.some(v => v[axis] >= -margin * v[2]) &&
				clips.some(v => v[axis] <= margin * v[2]));
	}

	select(level, x, y, target, visible) {
		const tile = this.mesh(level, x, y);
		if (!tile.patches.some(patch => this.visible(patch.grids.get(2)))) {
			return;
		}
		if (level === target) {
			visible.push(tile);
			return;
		}
		const factor = this.factor(level + 1);
		for (let row = y * 2; row < y * 2 + 2 && row * this.tileSize[1] * factor < this.size[1]; row++) {
			for (let col = x * 2; col < x * 2 + 2 && col * this.tileSize[0] * factor < this.size[0]; col++) {
				this.select(level + 1, col, row, target, visible);
			}
		}
	}

	usable(level) {
		// A rounded-up border texel can require a tile that the server rounded
		// down when counting this level. Use a finer level in that case.
		return this.grids[level].every((count, axis) => count ===
			Math.ceil(this.size[axis] / (this.tileSize[axis] * this.factor(level))));
	}

	grid(patch, divisions) {
		if (!patch.grids.has(divisions)) {
			patch.grids.set(divisions, patchMesh(patch.detector, patch.rect, divisions));
		}
		return patch.grids.get(divisions);
	}

	subdivisions(patch) {
		const gl = this.gl;
		for (let divisions = 1; divisions < 16; divisions *= 2) {
			const stride = 2 * divisions + 1;
			const fine = this.grid(patch, 2 * divisions).map(vector => this.clip(vector));
			const close = (mid, a, b) => {
				const w = a[2] + b[2];
				if (mid[2] <= 0 || w <= 0) {
					return false;
				}
				const dx = mid[0] / mid[2] - (a[0] + b[0]) / w;
				const dy = mid[1] / mid[2] - (a[1] + b[1]) / w;
				return Math.hypot(dx * gl.canvas.width, dy * gl.canvas.height) < 0.5;
			};
			let adequate = true;
			for (let row = 0; row < 2 * divisions && adequate; row += 2) {
				for (let col = 0; col < 2 * divisions && adequate; col += 2) {
					const i = row * stride + col;
					const a = fine[i], b = fine[i + 2];
					const c = fine[i + 2 * stride], d = fine[i + 2 * stride + 2];
					adequate = close(fine[i + 1], a, b) &&
						close(fine[i + stride], a, c) &&
						close(fine[i + stride + 1], b, c) &&
						close(fine[i + stride + 2], b, d) &&
						close(fine[i + 2 * stride + 1], c, d);
				}
			}
			if (adequate) {
				return divisions;
			}
		}
		return 16;
	}

	async load(tile, entry) {
		const gl = this.gl;
		this.requests++;
		try {
			const [columns] = this.grids[tile.level];
			const response = await fetch(this.settings + '&JTL=' +
				`${tile.level},${tile.x + columns * tile.y}`);
			if (!response.ok) {
				throw new Error(`Tile request failed (HTTP ${response.status})`);
			}
			const image = await createImageBitmap(await response.blob());
			try {
				if (gl.isContextLost()) {
					return;
				}
				const texture = gl.createTexture();
				gl.bindTexture(gl.TEXTURE_2D, texture);
				gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
				entry.texture = texture;
			} finally {
				image.close();
			}
		} catch (error) {
			entry.error = error;
		} finally {
			entry.loading = false;
			this.requests--;
			this.redraw();
		}
	}

	cachedParent(tile) {
		let {x, y} = tile;
		for (let level = tile.level - 1; level >= 0; level--) {
			x = Math.floor(x / 2);
			y = Math.floor(y / 2);
			if (this.textures.get(`${level}/${x}/${y}`)?.texture) {
				return this.mesh(level, x, y);
			}
		}
	}

	drawPatch(tile, patch, divisions) {
		const gl = this.gl;
		const [left, top, right, bottom] = patch.rect;
		const stride = divisions + 1;
		const vertices = new Float32Array(stride * stride * 5);
		const indices = new Uint16Array(divisions * divisions * 6);
		for (const [i, vector] of this.grid(patch, divisions).entries()) {
			const x = left + (right - left) * (i % stride) / divisions;
			const y = top + (bottom - top) * Math.floor(i / stride) / divisions;
			vertices.set([...this.clip(vector), (x - tile.left) / tile.width,
				(y - tile.top) / tile.height], i * 5);
		}
		for (let row = 0; row < divisions; row++) {
			for (let col = 0; col < divisions; col++) {
				const a = row * stride + col;
				const b = a + 1, c = a + stride, d = c + 1;
				indices.set([a, b, c, b, d, c], (row * divisions + col) * 6);
			}
		}
		gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STREAM_DRAW);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STREAM_DRAW);
		gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
	}

	draw(camera, focal, sourceScale) {
		const gl = this.gl;
		this.camera = camera;
		this.scaleX = 2 * focal / gl.canvas.width;
		this.scaleY = 2 * focal / gl.canvas.height;
		gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
		gl.clear(gl.COLOR_BUFFER_BIT);
		let level = Math.max(0, Math.min(this.maxLevel,
			this.maxLevel + Math.round(Math.log2(focal * sourceScale))));
		while (!this.usable(level)) {
			level++;
		}
		const visible = [];
		this.select(0, 0, 0, level, visible);
		const divisions = new Map();
		const draws = new Map(this.detectors.map(detector => [detector, []]));
		const inView = new Set(visible.map(tile => tile.key));
		let loaded = 0, failed = 0;
		for (const tile of visible) {
			let entry = this.textures.get(tile.key);
			if (entry) {
				this.textures.delete(tile.key);
				this.textures.set(tile.key, entry);
			} else if (this.requests < maxRequests) {
				entry = {loading: true};
				this.textures.set(tile.key, entry);
				this.load(tile, entry);
			}
			if (entry?.error) {
				failed++;
			}
			if (entry?.texture) {
				loaded++;
			}
			const source = entry?.texture ? tile : this.cachedParent(tile);
			if (source) {
				inView.add(source.key);
			}
			for (const patch of tile.patches) {
				if (!this.visible(patch.grids.get(2))) {
					continue;
				}
				// A common subdivision count keeps neighboring edges coincident.
				if (patch.detector.distorted) {
					const count = this.subdivisions(patch);
					divisions.set(patch.detector, Math.max(count, divisions.get(patch.detector) || 1));
				}
				if (source) {
					draws.get(patch.detector).push({source, patch});
				}
			}
		}

		// In sky overlaps, the last detector in FITS order is on top.
		for (const [detector, patches] of draws) {
			for (const {source, patch} of patches) {
				gl.bindTexture(gl.TEXTURE_2D, this.textures.get(source.key).texture);
				const filter = source.level === this.maxLevel && focal * sourceScale >= 1 ?
					gl.NEAREST : gl.LINEAR;
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
				gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
				this.drawPatch(source, patch, divisions.get(detector) || 1);
			}
		}
		for (const [key, entry] of this.textures) {
			if (this.textures.size <= maxTextures) {
				break;
			}
			if (!entry.loading && !inView.has(key)) {
				gl.deleteTexture(entry.texture || null);
				this.textures.delete(key);
			}
		}
		return {visible: visible.length, loaded, failed};
	}
}
