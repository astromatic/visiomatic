export const commonObservers = new Map([
	['500', 'Geocenter'],
	['568', 'Maunakea'],
	['T14', 'CFHT / Canada-France-Hawaii Telescope'],
	['@euclid', 'Euclid'],
	['@kepler', 'Kepler'],
	['@rosetta', 'Rosetta'],
	['@tess', 'TESS'],
	['l2', 'Sun–Earth L2']
]);

export function normalizeObserverCode(value) {
	const code = String(value ?? '').trim();
	if (/^\d{1,3}$/.test(code)) {
		return code.padStart(3, '0');
	}
	if (/^[a-z0-9]{3}$/i.test(code)) {
		return code.toUpperCase();
	}
	if (/^(?:@(?:[a-z][a-z0-9-]*|-\d+)|(?:earth|500)@l2|l2)$/i.test(code)) {
		return code.toLowerCase();
	}
	return '';
}

let directory;

export function loadObserverDirectory() {
	directory ??= fetch('https://minorplanetcenter.net/iau/lists/ObsCodes.html')
		.then(async response => {
			if (!response.ok) {
				throw new Error('The MPC observatory directory could not be loaded.');
			}
			const html = new DOMParser().parseFromString(await response.text(), 'text/html');
			const observers = new Map();
			for (const line of (html.querySelector('pre')?.textContent ?? '').split('\n')) {
				// MPC's flat file starts with the three-character code and has the name in column 31.
				const code = line.slice(0, 3);
				const name = line.slice(30).trim();
				if (/^[A-Z0-9]{3}$/.test(code) && name) {
					observers.set(code, name);
				}
			}
			if (!observers.size) {
				throw new Error('The MPC observatory directory contained no observatories.');
			}
			return observers;
		})
		.catch(error => {
			directory = undefined;
			throw error;
		});
	return directory;
}
