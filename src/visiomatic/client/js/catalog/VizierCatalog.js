import {circleMarker} from 'leaflet';
import {getServiceMirror, serviceMirrors, useVizierMirror} from '../util/ServiceMirrors';
import {Catalog} from './Catalog';

export async function searchVizier(term, signal) {
	const endpoint = serviceMirrors[getServiceMirror()].vizier;
	const archive = endpoint ? new URL('/ftp/cats/', endpoint).href : 'https://cdsarc.cds.unistra.fr/ftp/cats/';
	const harvardArchive = new URL('/ftp/cats/', serviceMirrors.harvard.vizier).href;
	const archives = archive === harvardArchive ? [archive] : [archive, harvardArchive];
	const params = new URLSearchParams({
		ID: 'CDS/*', dataproduct_type: 'catalog', get: 'record', fmt: 'json',
		fields: 'ID,obs_title,obs_label,nb_rows,bib_reference', MAXREC: 30, casesensitive: 'false'
	});
	if (term.includes('/')) {
		params.set('ID', 'CDS/' + term + '*');
	} else {
		params.set('obs_title', '*' + term + '*');
	}
	const response = await fetch('https://alasky.cds.unistra.fr/MocServer/query?' + params, {signal});
	if (!response.ok) {
		throw new Error('VizieR directory unavailable');
	}
	return (await response.json()).map(record => {
		const name = record.ID.slice(4);
		const path = name.split('/');
		const table = path.pop();
		const shortName = record.obs_label || table;
		let title = (record.obs_title || '').trim();
		for (const suffix of [shortName, table]) {
			if (title.endsWith('(' + suffix + ')')) {
				title = title.slice(0, -suffix.length - 2).trimEnd();
				break;
			}
		}
		const citation = title.match(/\(([^()]*?(?:19|20)\d{2}[a-z]?)\)$/i);
		const refs = [].concat(record.bib_reference || []);
		const bibcode = citation && refs.find(ref => typeof ref === 'string' &&
			citation[1].includes(ref.slice(0, 4)) && /^\d{4}.+/.test(ref));
		const footprint = path.map(encodeURIComponent).join('/') + '/+footg5';
		return {
			name, attribution: title, title: bibcode ? title.slice(0, citation.index).trimEnd() : title,
			citation: bibcode && citation[1], bibcode,
			previews: archives.flatMap(url => [url + footprint + '.png', url + footprint + '.gif']),
			sourceCount: /^\d+$/.test(record.nb_rows) ? Number(record.nb_rows) : undefined
		};
	});
}

export const VizierCatalog = Catalog.extend({
	initialize: function (source, color, attribution) {
		Catalog.prototype.initialize.call(this, {
			name: source, color,
			attribution: typeof attribution === 'string' && attribution.trim() || 'VizieR catalog ' + source + ' (CDS)',
			catalogURL: '/votable?-source=' + encodeURIComponent(source) +
				'&-c={lng}%20{lat}&-c.bd={dlng}x{dlat}&-out.max={nmax}' +
				'&-out.add=_RAJ2000,_DEJ2000&-oc.form=d'
		});
	},

	toGeoJSON: function (data) {
		const doc = new DOMParser().parseFromString(data, 'application/xml');
		if (doc.documentElement.localName !== 'VOTABLE') {
			throw new Error('Invalid VizieR response.');
		}
		const error = doc.querySelector('INFO[name="Error" i], INFO[name="QUERY_STATUS"][value="ERROR"]');
		if (error) {
			throw new Error(error.textContent.trim() || error.getAttribute('value'));
		}

		const features = [];
		let positioned = false;
		for (const table of doc.querySelectorAll('TABLE')) {
			const fields = Array.from(table.querySelectorAll(':scope > FIELD'));
			const names = fields.map(field => field.getAttribute('name'));
			const ra = names.indexOf('_RAJ2000'), dec = names.indexOf('_DEJ2000');
			if (ra < 0 || dec < 0) {
				continue;
			}
			positioned = true;
			const ucds = fields.map(field => (field.getAttribute('ucd') || '').toLowerCase().trim());
			let idIndex = ucds.findIndex(ucd => ucd === 'id_main' ||
				(ucd.startsWith('meta.id;') && ucd.split(';').includes('meta.main')));
			if (idIndex < 0) {
				idIndex = ucds.indexOf('meta.id');
			}
			const labels = fields.map((field, i) => field.hasAttribute('unit') ?
				names[i] + ' (' + field.getAttribute('unit') + ')' : names[i]);
			for (const row of table.querySelectorAll('TABLEDATA > TR')) {
				const items = Array.from(row.children, cell => cell.textContent.trim());
				if (!items[ra] || !items[dec]) {
					continue;
				}
				const coordinates = [Number(items[ra]), Number(items[dec])];
				if (!coordinates.every(Number.isFinite) || Math.abs(coordinates[1]) > 90) {
					continue;
				}
				features.push({
					type: 'Feature', geometry: {type: 'Point', coordinates},
					properties: {table: table.getAttribute('name') || this.name, idIndex, labels, items}
				});
				if (features.length > this.nmax) {
					break;
				}
			}
			if (features.length > this.nmax) {
				break;
			}
		}
		if (!positioned && doc.querySelector('TABLE')) {
			throw new Error('This catalog has no plottable sky coordinates.');
		}
		return {type: 'FeatureCollection', features};
	},

	draw: function (feature, latlng) {
		return circleMarker(latlng, {radius: 5});
	},

	popup: function (feature, mirror) {
		return () => {
			const {table, idIndex, labels, items} = feature.properties;
			const content = document.createElement('table');
			for (const [i, label] of labels.entries()) {
				const row = content.insertRow();
				row.insertCell().textContent = label;
				const cell = row.insertCell();
				cell.textContent = items[i] || '—';
				if (i === idIndex && items[i]) {
					const url = new URL(useVizierMirror(this.serviceURL + '/VizieR-5', mirror));
					url.searchParams.set('-source', table);
					url.searchParams.set('-c', feature.geometry.coordinates.join(',') + ',eq=J2000');
					url.searchParams.set('-c.rs', '0.1');
					const link = document.createElement('a');
					link.href = url.href;
					link.target = '_blank';
					link.rel = 'noopener noreferrer';
					link.textContent = items[i];
					cell.replaceChildren(link);
				}
			}
			return content;
		};
	}
});
