/**
 * @file Map status indicator based on the PyDIET health monitor.
 */
// Copyright 2026 CFHT/CNRS/OSUPS/CEA/UParisSaclay
// Licensed under MIT
import {Control, DomUtil} from 'leaflet';

export const HealthMonitor = Control.extend({
	options: {
		position: 'bottomright',
		apiUrl: '/api'
	},

	onAdd: function () {
		const indicator = DomUtil.create('span', 'visiomatic-health');
		const url = this.options.apiUrl.replace(/\/$/, '') + '/health';
		let active = true;
		let controller;

		const setStatus = (ok, title) => {
			if (active) {
				indicator.classList.toggle('ok', ok);
				indicator.classList.toggle('fail', !ok);
				indicator.title = title;
				indicator.setAttribute('aria-label', title);
			}
		};
		const check = async () => {
			const request = controller = new AbortController();
			const timeout = setTimeout(() => request.abort(), 2_000);
			try {
				const response = await fetch(url, {
					cache: 'no-store',
					signal: request.signal,
					headers: {accept: 'application/json'}
				});
				if (!response.ok) {
					setStatus(false, `Status failed: HTTP ${response.status}`);
					return;
				}
				const data = await response.json();
				const ok = data?.ok === true;
				setStatus(ok, ok ? 'Server OK' : 'Server failed');
			} catch {
				setStatus(false, 'Server down or unreachable');
			} finally {
				clearTimeout(timeout);
			}
		};

		indicator.setAttribute('role', 'img');
		indicator.setAttribute('aria-label', 'Checking server health');
		check();
		const interval = setInterval(check, 10_000);
		this._stop = () => {
			active = false;
			clearInterval(interval);
			controller.abort();
		};
		return indicator;
	},

	onRemove: function () {
		this._stop();
	}
});

export const healthMonitor = function (apiUrl = '/api', options) {
	return new HealthMonitor({...options, apiUrl});
};
