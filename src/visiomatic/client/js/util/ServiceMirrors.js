export const cdsSesameURL = 'https://cdsweb.u-strasbg.fr/cgi-bin/nph-sesame';

export const serviceMirrors = {
	cds: {label: 'CDS (Strasbourg)'},
	harvard: {
		label: 'CfA (Harvard)',
		vizier: 'https://vizier.cfa.harvard.edu/viz-bin',
		sesame: 'https://vizier.cfa.harvard.edu/viz-bin/nph-sesame'
	},
	idia: {
		label: 'IDIA (South Africa)',
		vizier: 'https://vizier.idia.ac.za/viz-bin',
		sesame: 'https://vizier.idia.ac.za/viz-bin/nph-sesame'
	}
};

export const mirrorPreference = 'visiomaticCDSMirror';

export function getServiceMirror() {
	const selected = localStorage.getItem(mirrorPreference);
	return Object.hasOwn(serviceMirrors, selected) ? selected : 'cds';
}

export function useVizierMirror(text, mirror) {
	const endpoint = serviceMirrors[mirror]?.vizier;
	// Match both Strasbourg aliases used in built-in queries and popup links.
	return endpoint ? text.replace(
		/(^|["'])https:\/\/vizier(?:\.cds)?\.unistra\.fr\/viz-bin(?=\/|[?"']|$)/g,
		'$1' + endpoint
	) : text;
}

export function sesameRequestURL(serviceURL, name) {
	const mirror = serviceMirrors[getServiceMirror()];
	const endpoint = serviceURL === cdsSesameURL ? mirror.sesame || serviceURL : serviceURL;
	return endpoint + '/-oI/A?' + encodeURIComponent(name);
}
