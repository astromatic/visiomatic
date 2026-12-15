/**
 #	This file part of:	VisiOmatic
 * @file User Interface for taking snapshots of the current screen/image.

 * @requires util/VUtil.js
 * @requires control/UI.js

 * @copyright (c) 2015-2024 CNRS/IAP/CFHT/SorbonneU/CEA/UParisSaclay
 * @author Emmanuel Bertin <bertin@cfht.hawaii.edu>
*/
import html2canvas from 'html2canvas';

import {Util} from 'leaflet';

import {UI} from './UI';


export const SnapshotUI = UI.extend( /** @lends SnapshotUI */ {
	options: {
		title: 'Snapshots',
		collapsed: true,
		position: 'topleft'
	},

	/**
	 * Create a VisiOmatic dialog for taking snapshots of the current
	 screen/image.

	 * @extends UI
	 * @memberof module:control/SnapshotUI.js
	 * @constructs
	 * @param {object} [options] - Options.

	 * @param {string} [options.title='Snapshots']
	   Title of the dialog window or panel.

	 * @see {@link UI} for additional control options.

	 * @returns {SnapshotUI} Instance of a VisiOmatic snapshot interface.
	 */
	initialize: function (options) {
		Util.setOptions(this, options);

		this._className = 'visiomatic-control';
		this._id = 'visiomatic-snapshot';
		this._sideClass = 'snapshot';
	},

	/**
	 * Initialize the snapshot dialog.
	 * @method
	 * @static
	 * @private
	 */
	_initDialog: function () {
		const	className = this._className,
			layer = this._layer,
			visio = layer.visio,
			map = this._map;

		// Image snapshot
		const	line = this._addDialogLine('Image:', this._dialog),
			elem = this._addDialogElement(line),
			items = ['current', 'native'];

		this._snapType = 0;
		this._snapSelect =  this._addSelectMenu(
			this._className + '-select',
			elem,
			items,
			undefined,
			this._snapType,
			'Select snapshot resolution',
			function () {
				this._snapType = parseInt(this._snapSelect.selectedIndex - 1, 10);
			}
		);

		const filename = () => visio.imageName.replace(/(\.fits)|(\.fit)|(\.fz)/g, '') +
			'_' + map.options.crs.latLngToHMSDMS(map.getCenter()).replace(/[\s:.]/g, '');
		const download = (blob, name) => {
			const link = document.createElement('a');
			link.href = URL.createObjectURL(blob);
			link.download = name;
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 60000);
		};

		this._addButton(
			className + '-button',
			this._addDialogElement(line),
			'snapimage',
			'Snap the image within the current frame',
			async function () {
				const bounds = map.getPixelBounds(),
					binfac = Math.pow(2, visio.maxZoom - map.getZoom()),
					bin = this._snapType ? 1 : Math.max(1, binfac),
					name = filename() + '.jpg';
				try {
					const response = await fetch(
						layer.getTileSettingsURL() + '&RGN=' +
						(binfac * bounds.min.x).toFixed(0) + ',' +
						(binfac * bounds.min.y).toFixed(0) + ':' +
						(binfac * bounds.max.x).toFixed(0) + ',' +
						(binfac * bounds.max.y).toFixed(0) + '&BIN=' + bin.toFixed(0)
					);
					if (!response.ok) {
						const {detail} = await response.json();
						throw new Error(detail[0]?.msg || detail);
					}
					download(await response.blob(), name);
				} catch (error) {
					alert('Image export failed: ' + error.message);
				}
			}
		);

		// Screen snapshot
		const line2 = this._addDialogLine('Screen:', this._dialog),
			formatCell = this._addDialogElement(line2),
			elem3 = this._addDialogElement(line2),
			container = map.getContainer(),
			controls = container.querySelector('.leaflet-control-container'),
			format = this._addSelectMenu(className + '-select', formatCell,
				['PNG', 'JPEG'], undefined, 0, 'Select screenshot format');

		this._addButton(
			className + '-button',
			elem3,
			'printscreen',
			'Print current screen',
			function () {
				const display = controls.style.display;
				controls.style.display = 'none';
				try {
					window.print();
				} finally {
					controls.style.display = display;
				}
			}
		);

		this._addButton(
			className + '-button',
			elem3,
			'snapscreen',
			'Snap current screen',
			async function () {
				const jpeg = format.value === '1',
					name = filename() + (jpeg ? '.jpg' : '.png');
				try {
					const canvas = await html2canvas(container, {
						// Keep adjacent tile edges on whole pixels at fractional display scales.
						scale: Math.ceil(window.devicePixelRatio),
						backgroundColor: '#000000',
						ignoreElements: element => element === controls,
						// html2canvas can apply nested Leaflet translations twice.
						// Flatten them only in the copy used for the screenshot.
						onclone: (_, root) => {
							root.style.overflow = 'clip';
							// Leave popup and marker anchors to Leaflet.
							const layers = root.querySelectorAll(
								'.leaflet-map-pane, .leaflet-tile-container, .leaflet-tile, ' +
								'.leaflet-pane > svg, .leaflet-pane > canvas'
							);
							for (const el of layers) {
								// Leaflet uses pixel offsets when 3D transforms are disabled.
								const m = new DOMMatrix(el.style.transform),
									left = (parseFloat(el.style.left) || 0) + m.e,
									top = (parseFloat(el.style.top) || 0) + m.f;
								// Firefox also applies inline offsets inside a serialized SVG.
								// Position its wrapper instead so the offset is applied once.
								let target = el;
								if (el.localName === 'svg') {
									target = root.ownerDocument.createElement('div');
									target.style.position = 'absolute';
									el.replaceWith(target);
									target.appendChild(el);
									el.style.position = 'static';
								}
								target.style.left = left + 'px';
								target.style.top = top + 'px';
								m.e = m.f = 0;
								el.style.transform = m.isIdentity ? 'none' : m.toString();
							}
						},
						useCORS: true,
						logging: false
					});
					canvas.toBlob(blob => {
						if (blob) {
							download(blob, name);
						} else {
							alert('Could not encode screenshot.');
						}
					}, jpeg ? 'image/jpeg' : 'image/png', 0.95);
				} catch (error) {
					alert('Screenshot failed: ' + error.message);
				}
			}
		);
	}

});


/**
 * Instantiate a VisiOmatic dialog for taking snapshots.
 * @function
 * @param {object} [options] - Options: see {@link SnapshotUI}
 * @returns {SnapshotUI} Instance of a VisiOmatic snapshot interface.
 */
export const snapshotUI = function (options) {
	return new SnapshotUI(options);
};

