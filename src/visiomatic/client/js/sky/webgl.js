function shader(gl, kind, source) {
	const handle = gl.createShader(kind);
	gl.shaderSource(handle, source);
	gl.compileShader(handle);
	if (!gl.getShaderParameter(handle, gl.COMPILE_STATUS)) {
		const message = gl.getShaderInfoLog(handle);
		gl.deleteShader(handle);
		throw new Error(message);
	}
	return handle;
}

export function linkProgram(gl, vertexSource, fragmentSource) {
	const vertex = shader(gl, gl.VERTEX_SHADER, vertexSource);
	let fragment;
	try {
		fragment = shader(gl, gl.FRAGMENT_SHADER, fragmentSource);
		const program = gl.createProgram();
		gl.attachShader(program, vertex);
		gl.attachShader(program, fragment);
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			const message = gl.getProgramInfoLog(program);
			gl.deleteProgram(program);
			throw new Error(message);
		}
		return program;
	} finally {
		gl.deleteShader(vertex);
		if (fragment) {
			gl.deleteShader(fragment);
		}
	}
}
