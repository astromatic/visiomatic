export function assertSkySupport(images) {
	const frames = new Set();
	for (const {header} of images) {
		const code = header.CTYPE1?.slice(5);
		const frame = header.RADESYS || header.RADECSYS || (header.EQUINOX ? 'FK5' : 'ICRS');
		const supportedFrame = frame === 'ICRS' || (frame === 'FK5' && (header.EQUINOX ?? 2000) === 2000);
		const unsupportedKeywords = Object.keys(header).some(key =>
			/^(A_ORDER|B_ORDER|CPDIS[12]|D2IMDIS[12]|CROTA[12]|PC00[12]00[12])$/.test(key) ||
			(code === 'TAN' && /^PV[12]_/.test(key)));
		if (!['TAN', 'TPV'].includes(code) || header.CTYPE1 !== 'RA---' + code ||
			header.CTYPE2 !== 'DEC--' + code || !supportedFrame || unsupportedKeywords ||
			[header.CUNIT1, header.CUNIT2].some(unit => unit && unit.toLowerCase() !== 'deg')) {
			throw new Error('Sky view requires TAN or TPV WCS on every detector, with standard RA and Dec axes.');
		}
		frames.add(frame);
	}
	if (frames.size !== 1) {
		throw new Error('Sky view requires all detectors to use the same equatorial frame.');
	}
}
