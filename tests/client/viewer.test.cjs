const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {spawn} = require('node:child_process');
const {createRequire} = require('node:module');
const {join, resolve} = require('node:path');
const {once} = require('node:events');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');
const {before, after, test} = require('node:test');

const root = resolve(__dirname, '../..');
const clientDir = join(root, 'src/visiomatic/client');
const clientRequire = createRequire(join(clientDir, 'package.json'));
const {chromium} = clientRequire('playwright');
let browser, server, viewerUrl;

before(async () => {
	server = spawn(process.env.PYTHON || 'python', ['-u', join(__dirname, 'fixture_server.py')], {
		cwd: root,
		env: {...process.env, PYTHONPATH: join(root, 'src'), PYTHONDONTWRITEBYTECODE: '1'},
		stdio: ['ignore', 'pipe', 'inherit']
	});
	const stdout = createInterface({input: server.stdout});
	const [line] = await Promise.race([
		once(stdout, 'line'),
		once(server, 'exit').then(([code]) => { throw new Error('Fixture exited: ' + code); }),
		delay(15_000, undefined, {ref: false}).then(() => { throw new Error('Fixture did not start'); })
	]);
	viewerUrl = line;
	for (let attempt = 0; ; attempt++) {
		try {
			if ((await fetch(viewerUrl + '/tiles/health')).ok) {
				break;
			}
		} catch {
			// Wait for Uvicorn to finish startup.
		}
		assert.ok(attempt < 100, 'Viewer health endpoint did not start');
		await delay(50);
	}
	browser = await chromium.launch({
		executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
	});
});

after(async () => {
	await browser?.close();
	if (server && server.exitCode === null && server.signalCode === null) {
		server.kill();
		await once(server, 'exit');
	}
});

async function newPage(t) {
	const page = await browser.newPage({viewport: {width: 1100, height: 800}});
	page.on('pageerror', error => t.diagnostic(error.stack || error.message));
	t.after(() => page.close());
	// Use the installed Leaflet stylesheet without reaching out to the CDN.
	await page.route(/\/viewer\/\?/, async route => {
		const response = await route.fetch();
		const body = (await response.text()).replace(
			/<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet[^>]+>/,
			'<link rel="stylesheet" href="/viewer/leaflet-test.css">'
		);
		await route.fulfill({response, body});
	});
	await page.route('**/viewer/leaflet-test.css', route => route.fulfill({
		path: clientRequire.resolve('leaflet/dist/leaflet.css'),
		contentType: 'text/css'
	}));
	return page;
}

async function openBookmarks(page, field) {
	await page.goto(viewerUrl + '/?image=' + field + '/sky.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-bookmarks-toggle').click();
	await page.waitForFunction(() => !document.querySelector(
		'.visiomatic-bookmark-actions button'
	).disabled);
}

function saveView(page) {
	return page.getByRole('button', {name: 'Save current view'}).click();
}

function names(page) {
	return page.locator('.visiomatic-bookmark-name').evaluateAll(inputs =>
		inputs.map(input => input.value)
	);
}

function getView(page) {
	return page.evaluate(() => {
		const {lat, lng} = map.getCenter();
		return [lat, lng, map.getZoom()];
	});
}

function matchesView([lat, lng, zoom]) {
	return map.getZoom() === zoom && map.project(map.getCenter(), zoom)
		.distanceTo(map.project([lat, lng], zoom)) < 1;
}

async function waitForView(page, view) {
	await page.waitForFunction(matchesView, view);
}

async function assertView(page, view) {
	assert.ok(await page.evaluate(matchesView, view),
		'Expected a view within one display pixel of ' + JSON.stringify(view));
}

test('bookmarks restore the view, reorder, and persist independently per image', async t => {
	const page = await newPage(t);
	await openBookmarks(page, 'field-a');
	await page.evaluate(() => map.setView([250, 500], 3, {animate: false}));
	const first = await getView(page);
	await saveView(page);
	await page.evaluate(() => map.setView([300, 450], 2, {animate: false}));
	await saveView(page);
	await saveView(page);
	assert.deepEqual(await names(page), ['#1', '#2', '#3']);

	const name = page.getByRole('textbox', {name: 'Rename bookmark #1'});
	await name.fill('<Cluster>');
	await name.press('Enter');
	const restore = page.getByRole('button', {name: 'Restore bookmark <Cluster>'});
	const renamed = page.getByRole('textbox', {name: 'Rename bookmark <Cluster>'});
	assert.ok((await restore.boundingBox()).x < (await renamed.boundingBox()).x);
	await page.evaluate(() => {
		window.flightFrames = 0;
		map.on('move', event => {
			if (event.flyTo) {
				window.flightFrames++;
			}
		});
	});
	await restore.click();
	await waitForView(page, first);
	assert.ok(await page.evaluate(() => window.flightFrames) > 1);

	const grip = await page.getByRole('button', {name: 'Move bookmark <Cluster>'}).boundingBox();
	const last = await page.getByRole('button', {name: 'Move bookmark #3'}).boundingBox();
	await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
	await page.mouse.down();
	await page.mouse.move(last.x + last.width / 2, last.y + last.height - 2, {steps: 10});
	await page.mouse.up();
	assert.deepEqual(await names(page), ['#2', '#3', '<Cluster>']);
	await page.getByRole('button', {name: 'Move bookmark <Cluster>'}).press('ArrowUp');
	assert.deepEqual(await names(page), ['#2', '<Cluster>', '#3']);

	// A new navigation reloads storage and the map from the server.
	await openBookmarks(page, 'field-a');
	assert.deepEqual(await names(page), ['#2', '<Cluster>', '#3']);
	await page.getByRole('button', {name: 'Restore bookmark <Cluster>'}).click();
	await waitForView(page, first);
	await page.getByRole('button', {name: 'Delete bookmark #2'}).click();
	assert.deepEqual(await names(page), ['<Cluster>', '#3']);

	await openBookmarks(page, 'field-b');
	assert.deepEqual(await names(page), []);
	await saveView(page);
	assert.deepEqual(await names(page), ['#1']);

	await openBookmarks(page, 'field-a');
	assert.deepEqual(await names(page), ['<Cluster>', '#3']);
	await page.getByRole('button', {name: 'Clear all bookmarks'}).click();
	assert.deepEqual(await names(page), []);
	await openBookmarks(page, 'field-b');
	assert.deepEqual(await names(page), ['#1']);
});

test('bookmark navigation flies in order, dwells, and honors all repeat modes', async t => {
	const page = await newPage(t);
	await page.clock.install();
	await openBookmarks(page, 'field-a');
	const views = [];
	for (const view of [[250, 500, 3], [300, 450, 2], [400, 600, 3]]) {
		await page.evaluate(([lat, lng, zoom]) =>
			map.setView([lat, lng], zoom, {animate: false, reset: true}), view);
		views.push(await getView(page));
		await saveView(page);
	}

	const button = name => page.getByRole('button', {name, exact: true});
	const repeatIcon = async (name, asset) => {
		const mode = button('Repeat mode: ' + name);
		assert.equal(await mode.textContent(), '');
		assert.equal(await mode.getAttribute('title'), 'Repeat mode: ' + name);
		assert.match(await mode.locator('span').evaluate(element => getComputedStyle(element).maskImage),
			new RegExp('/' + asset + '\\.svg'));
		return mode.boundingBox();
	};
	const repeatBox = await repeatIcon('No loop', 'icon-play-once');
	const lastButtonBox = await button('Go to last bookmark').boundingBox();
	assert.ok(repeatBox.x >= lastButtonBox.x + lastButtonBox.width);
	assert.equal(repeatBox.y, lastButtonBox.y);
	assert.equal(repeatBox.height, lastButtonBox.height);
	assert.ok(repeatBox.width > lastButtonBox.width);

	let activate = name => button(name).click();
	const jump = async (name, index) => {
		await activate(name);
		await page.clock.runFor(1_000);
		await waitForView(page, views[index]);
	};
	await jump('Go to first bookmark', 0);
	await jump('Go to next bookmark', 1);
	await jump('Go to previous bookmark', 0);
	await jump('Go to last bookmark', 2);
	await jump('Go to first bookmark', 0);

	const dwell = page.getByRole('spinbutton', {name: 'Dwell (s)'});
	await page.locator('.visiomatic-bookmark-dwell .leaflet-spinbox-down').click();
	assert.equal(Number(await dwell.inputValue()), 1.5);
	await page.locator('.visiomatic-bookmark-dwell .leaflet-spinbox-up').click();
	assert.equal(Number(await dwell.inputValue()), 2);
	await dwell.fill('1');
	await dwell.press('Tab');

	// Freeze wall time so locator waits and machine load don't affect the dwell checks.
	await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
	activate = name => button(name).evaluate(element => element.click());
	await activate('Play bookmarks forward');
	await page.clock.runFor(400);
	await assertView(page, views[0]);
	await page.clock.runFor(1500);
	await assertView(page, views[1]);
	// The second bookmark gets a full dwell after the first flight ends.
	await page.clock.runFor(400);
	await assertView(page, views[1]);
	await page.clock.runFor(1600);
	await assertView(page, views[2]);
	await page.clock.runFor(900);
	assert.equal(await button('Pause bookmarks').count(), 0);

	await activate('Repeat mode: No loop');
	await repeatIcon('Loop', 'icon-loop');
	await activate('Play bookmarks forward');
	await page.clock.runFor(1900);
	await assertView(page, views[0]);
	await activate('Pause bookmarks');
	await page.clock.runFor(2000);
	await assertView(page, views[0]);

	await jump('Go to last bookmark', 2);
	await activate('Repeat mode: Loop');
	await repeatIcon('Back and forth', 'icon-back-and-forth');
	await activate('Play bookmarks forward');
	await page.clock.runFor(1900);
	await assertView(page, views[1]);
	await page.clock.runFor(1800);
	await assertView(page, views[0]);
	await page.clock.runFor(1800);
	await assertView(page, views[1]);
	await activate('Pause bookmarks');

	await activate('Repeat mode: Back and forth');
	await jump('Go to last bookmark', 2);
	await activate('Play bookmarks backward');
	await page.clock.runFor(1900);
	await assertView(page, views[1]);
	await jump('Go to first bookmark', 0);
	assert.equal(await button('Pause bookmarks').count(), 0);
});

test('health disk matches PyDIET colors and recovers after failure and timeout', async t => {
	const page = await newPage(t);
	await page.clock.install();
	let reply = 'ok';
	await page.route('**/viewer/tiles/health', route => {
		if (reply === 'timeout') {
			return;
		}
		if (reply === 'error') {
			return route.fulfill({status: 503, json: {ok: false}});
		}
		return route.fulfill({json: {ok: reply === 'ok'}});
	});
	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	const indicator = page.locator('.visiomatic-health');
	await indicator.and(page.getByRole('img', {name: 'Server OK'})).waitFor();
	const corner = page.locator('.leaflet-bottom.leaflet-right');
	const prefix = corner.locator('.leaflet-control-attribution-logo');
	const logo = prefix.getByRole('link', {name: 'VisiOmatic'});
	const version = prefix.locator('.visiomatic-version');
	const schema = await page.request.get(viewerUrl + '/openapi.json');
	assert.equal(await version.innerText(), 'v' + (await schema.json()).info.version);
	const [icon, label, disk] = await Promise.all([logo, version, indicator].map(el => el.boundingBox()));
	const center = box => box.y + box.height / 2;
	const gap = disk.x - (label.x + label.width);
	assert.ok(icon.x + icon.width < label.x && gap >= 8 && gap <= 12);
	assert.ok(Math.abs(center(label) - center(icon) - 3) < 1);
	assert.ok(Math.abs(center(label) - center(disk)) < 1);
	assert.deepEqual(await indicator.evaluate(element => {
		const style = getComputedStyle(element);
		return [style.backgroundColor, style.width, style.height, style.borderRadius];
	}), ['rgb(0, 192, 0)', '8px', '8px', '50%']);

	reply = 'error';
	await page.clock.fastForward(10_000);
	await page.getByRole('img', {name: 'Status failed: HTTP 503'}).waitFor();
	assert.equal(await indicator.evaluate(element => getComputedStyle(element).backgroundColor),
		'rgb(192, 0, 0)');

	reply = 'timeout';
	const request = page.waitForRequest('**/viewer/tiles/health');
	await page.clock.fastForward(10_000);
	await request;
	await page.clock.fastForward(2_001);
	await page.getByRole('img', {name: 'Server down or unreachable'}).waitFor();

	reply = 'ok';
	await page.clock.fastForward(8_000);
	await page.getByRole('img', {name: 'Server OK'}).waitFor();
});

test('pixel-only mosaics keep the zoom anchor and accept detector-local coordinates', async t => {
	const page = await newPage(t);
	const tiles = page.waitForResponse(response => response.url().includes('JTL=') && response.ok());
	await page.goto(viewerUrl + '/?image=focal-plane.fits');
	await tiles;

	const result = await page.evaluate(() => {
		const crs = map.options.crs;
		const nativeZoom = crs.nzoom - 1;
		const cursor = L.point(610, 375);
		const center = map.getSize().divideBy(2);
		const rasterPixel = offset => crs.untransform(
			map.getPixelOrigin().add(map.containerPointToLayerPoint(offset)), map.getZoom()
		);
		const errors = [];
		// In the first detector, the gap, and the detector with reversed axes.
		for (const target of [L.point(245.5, 245.5), L.point(540.5, 530.5), L.point(830.5, 815.5)]) {
			map.setView(crs.projection.unproject(target), nativeZoom, {animate: false});
			errors.push(rasterPixel(center).distanceTo(target));
			for (const zoom of [nativeZoom + 1, nativeZoom, nativeZoom - 1, nativeZoom]) {
				const before = rasterPixel(cursor);
				map.setZoomAround(cursor, zoom, {animate: false});
				errors.push(rasterPixel(cursor).distanceTo(before) * crs.scale(zoom));
			}
		}
		return {pixelFlag: crs.pixelFlag, errors};
	});
	assert.equal(result.pixelFlag, true);
	assert.ok(result.errors.every(error => error <= 1.5), JSON.stringify(result.errors));

	await page.locator('#leaflet-ext-select').selectOption('1');
	await page.waitForFunction(() => {
		const {lat, lng} = map.getCenter();
		// The pan keeps updating the input until the animation finishes.
		return !map._panAnim?._inProgress && Math.hypot(lng - 816.5, lat - 806.5) <= 1;
	});
	const input = page.locator('.leaflet-control-coords-input');
	await input.fill('250, 300');
	await input.press('Tab');
	await page.waitForFunction(() => {
		const {lat, lng} = map.getCenter();
		// In the flipped detector, local (250, 300) maps to mosaic (823, 763).
		return Math.hypot(lng - 823, lat - 763) <= 1;
	});
});

test('one CDS mirror preference routes VizieR and Sesame and persists across reloads', async t => {
	const page = await newPage(t);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	const harvard = 'https://vizier.cfa.harvard.edu/viz-bin';
	const vizierQuery = /^https:\/\/vizier\.cfa\.harvard\.edu\/viz-bin\/asu-tsv\?/;
	const cors = {'access-control-allow-origin': '*'};
	await page.route(harvard + '/nph-sesame/**', route => route.fulfill({
		headers: cors, contentType: 'text/plain',
		body: '# M42\n%J 83.820100 -5.387600\n'
	}));
	await page.route(vizierQuery, route => route.fulfill({
		headers: cors, contentType: 'text/tab-separated-values',
		body: '# 2MASS\n05351682-0523153;83.8201;-5.3876;14;13;12\n'
	}));

	async function openCatalog() {
		await page.locator('.leaflet-control-zoom-sidebar').click();
		await page.locator('#visiomatic-catalog-toggle').click();
	}

	await page.goto(viewerUrl + '/?image=m42.fits');
	await openCatalog();
	const catalog = page.locator('#visiomatic-catalog');
	const menu = catalog.getByLabel('Catalog', {exact: true});
	const mirror = catalog.getByLabel('CDS mirror');
	assert.equal(await page.locator('#visiomatic-preferences [aria-label="CDS mirror"]').count(), 0);
	await menu.waitFor();
	assert.equal(await mirror.isVisible(), false);
	await menu.selectOption({label: '2MASS'});
	assert.ok(await mirror.isVisible());
	const selector = await menu.boundingBox();
	assert.ok((await mirror.boundingBox()).y >= selector.y + selector.height);
	assert.equal(await mirror.inputValue(), 'cds');
	await mirror.selectOption('harvard');
	await menu.selectOption({label: 'SkyBot'});
	assert.equal(await mirror.isVisible(), false);

	const startLookup = page.waitForRequest(harvard + '/nph-sesame/**');
	await page.goto(viewerUrl + '/?image=m42.fits&center=M%2042');
	assert.equal(new URL((await startLookup).url()).search, '?M%2042');
	await page.waitForFunction(() => map.getCenter().distanceTo([ -5.3876, 83.8201 ]) < 10);
	await openCatalog();
	await menu.selectOption({label: '2MASS'});
	assert.equal(await mirror.inputValue(), 'harvard');

	const manualLookup = page.waitForRequest(harvard + '/nph-sesame/**');
	const input = page.locator('.leaflet-control-coords-input');
	await input.fill('M42');
	await input.press('Tab');
	assert.equal(new URL((await manualLookup).url()).search, '?M42');

	const query = page.waitForRequest(vizierQuery);
	await catalog.locator('[title="Query catalog"]').click();
	assert.equal(new URL((await query).url()).searchParams.get('-source'), 'II/246');
	await catalog.getByText('2MASS (1 entries)').waitFor();
	assert.equal(await mirror.isVisible(), false);
	await page.evaluate(() => map.eachLayer(layer => {
		if (layer instanceof L.CircleMarker && layer.getPopup()) {
			layer.openPopup();
		}
	}));
	const href = await page.getByRole('link', {name: '05351682-0523153'}).getAttribute('href');
	assert.ok(href.startsWith(harvard + '/VizieR-5?'));
	assert.deepEqual(errors, []);
});

test('SkyBoT draws motion and reports empty fields and service errors', async t => {
	const page = await newPage(t);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	const requests = [];
	const results = [
		{json: [{
			Name: '2001 QL125', 'RA (hms)': '09 54 26.3778', 'DEC (dms)': '+16 22 9.498',
			Class: 'MB>Middle', 'VMag (mag)': 21.2, 'Err (arcsec)': 0.069,
			'dRA (arcsec/h)': -7.3645, 'dDEC (arcsec/h)': 2.4027,
			'dg (ua)': 2.28524, 'dh (ua)': 2.99886
		}]},
		{json: {flag: -1, status: 200, message: 'Test SkyBoT service error'}},
		{status: 400, json: {flag: -1, message: 'unknown code for the observer location'}},
		{status: 204}
	];
	await page.route(url => url.origin === 'https://ssp.imcce.fr' &&
		url.pathname === '/webservices/skybot/api/conesearch.php', route => {
		requests.push(new URL(route.request().url()).searchParams);
		return route.fulfill({headers: {'access-control-allow-origin': '*'}, ...results.shift()});
	});
	await page.route(url => url.pathname.endsWith('/tiles') && url.searchParams.has('INFO'), async route => {
		const response = await route.fetch();
		const meta = await response.json();
		Object.assign(meta.header, {
			CRVAL1: 148.666, CRVAL2: 16.3833,
			CD1_1: -0.001, CD2_2: 0.001,
			TELESCOP: 'CFHT 3.6m', LATITUDE: 19.825252, LONGITUD: -155.468876,
			'MJD-OBS': 60407.5 - 60 / 86400, EXPTIME: 120
		});
		return route.fulfill({response, json: meta});
	});

	await page.goto(viewerUrl + '/?image=m42.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-catalog-toggle').click();
	const catalog = page.locator('#visiomatic-catalog');
	async function querySkybot() {
		await catalog.getByLabel('Catalog', {exact: true}).selectOption({label: 'SkyBot'});
		await catalog.locator('[title="Query catalog"]').click();
	}

	await querySkybot();
	await catalog.getByText('SkyBot (1 entries)').waitFor();
	assert.ok(Math.abs(Number(requests[0].get('-ep')) - 2460408) < 1e-8);
	assert.equal(requests[0].get('-observer'), '568');
	assert.deepEqual(await page.evaluate(() => {
		const skybot = V.catalog.catalogs.skybot;
		return [
			skybot.getObserver({observatoryCode: 7, telescope: 'CFHT'}),
			skybot.getObserver({telescope: 'Euclid'}),
			skybot.getObserver({})
		];
	}), ['007', '@euclid', '500']);
	assert.equal(requests[0].get('-mime'), 'json');
	assert.match(requests[0].get('-bd'), /^\d+\.\d+x\d+\.\d+$/);
	assert.ok(Math.abs(Number(requests[0].get('-ra')) - 148.666) < 1e-6);
	const trail = await page.evaluate(() => {
		let points;
		map.eachLayer(layer => {
			if (layer instanceof L.Polyline && layer.feature?.id === '2001 QL125') {
				points = layer.getLatLngs().map(({lat, lng}) => [lat, lng]);
			}
		});
		return points;
	});
	assert.ok(trail[1][0] > trail[0][0]);
	assert.ok(trail[1][1] < trail[0][1]);
	assert.ok(Math.abs((trail[0][1] + trail[1][1]) / 2 - 148.6099075) < 1e-8);
	assert.ok(Math.abs((trail[0][0] + trail[1][0]) / 2 - 16.369305) < 1e-8);

	for (const expected of [/Test SkyBoT service error/, /HTTP 400.*unknown code for the observer location/]) {
		const error = page.waitForEvent('dialog').then(async dialog => {
			const message = dialog.message();
			await dialog.dismiss();
			return message;
		});
		await querySkybot();
		assert.match(await error, expected);
		await catalog.locator('.visiomatic-control-activity').waitFor({state: 'detached'});
	}

	await querySkybot();
	await catalog.getByText('SkyBot (0 entries)').waitFor();
	assert.deepEqual(errors, []);
});

test('SkyBoT observatory search is optional and saves overrides per image', async t => {
	const page = await newPage(t);
	let directoryRequests = 0;
	await page.route('https://minorplanetcenter.net/iau/lists/ObsCodes.html', route => {
		directoryRequests++;
		return route.fulfill({
			contentType: 'text/html',
			headers: {'access-control-allow-origin': '*'},
			body: '<pre>Code  Long.   cos      sin    Name\n007   2.336750.659470+0.749223Paris\n</pre>'
		});
	});
	await page.route(url => url.pathname.endsWith('/tiles') && url.searchParams.has('INFO'), async route => {
		const response = await route.fetch();
		const meta = await response.json();
		if (new URL(route.request().url()).searchParams.get('FIF') === 'm42.fits') {
			Object.assign(meta.header, {'MPC-CODE': '568', 'MJD-OBS': 60407.5});
		}
		return route.fulfill({response, json: meta});
	});
	const skybotQuery = /^https:\/\/ssp\.imcce\.fr\/webservices\/skybot\/api\/conesearch\.php\?/;
	await page.route(skybotQuery, route =>
		route.fulfill({status: 204, headers: {'access-control-allow-origin': '*'}}));
	const catalog = page.locator('#visiomatic-catalog');
	const observer = catalog.getByLabel('Observer', {exact: true});

	async function openCatalog(image) {
		await page.goto(viewerUrl + '/?image=' + image);
		await page.locator('.leaflet-control-zoom-sidebar').click();
		await page.locator('#visiomatic-catalog-toggle').click();
		await catalog.getByLabel('Catalog', {exact: true}).waitFor();
	}

	await openCatalog('m42.fits');
	assert.equal(await observer.isVisible(), false);
	await catalog.getByLabel('Catalog', {exact: true}).selectOption({label: 'SkyBot'});
	assert.equal(await observer.getAttribute('placeholder'), 'Auto (568)');
	assert.equal(directoryRequests, 0);
	await observer.focus();
	await catalog.locator('datalist option[value="Paris (007)"]').waitFor({state: 'attached'});
	const field = await observer.boundingBox();
	const panel = await catalog.boundingBox();
	assert.ok(field.x >= panel.x && field.x + field.width <= panel.x + panel.width);
	await observer.fill('Paris (007)');
	await observer.press('Tab');
	const match = page.waitForRequest(skybotQuery);
	await catalog.locator('[title="Query catalog"]').click();
	assert.equal(new URL((await match).url()).searchParams.get('-observer'), '007');
	await catalog.getByText('SkyBot (0 entries)').waitFor();
	assert.equal(await observer.isVisible(), false);

	await openCatalog('field-a/sky.fits');
	await catalog.getByLabel('Catalog', {exact: true}).selectOption({label: 'SkyBot'});
	assert.equal(await observer.getAttribute('placeholder'), 'Auto (500)');
	assert.equal(await observer.inputValue(), '');

	await openCatalog('m42.fits');
	await catalog.getByLabel('Catalog', {exact: true}).selectOption({label: 'SkyBot'});
	assert.equal(await observer.inputValue(), '007');
	await observer.fill('Auto');
	await observer.press('Tab');
	const automatic = page.waitForRequest(skybotQuery);
	await catalog.locator('[title="Query catalog"]').click();
	assert.equal(new URL((await automatic).url()).searchParams.get('-observer'), '568');
	await catalog.getByText('SkyBot (0 entries)').waitFor();
});

test('JPEG quality survives image reset and applies to the first tiles after reload', async t => {
	const page = await newPage(t);
	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	const panel = page.locator('#visiomatic-image');
	const quality = panel.locator('input[title^="Adjust JPEG"]');
	const gamma = panel.locator('input[title^="Adjust gamma"]');
	const initialGamma = await gamma.inputValue();
	await gamma.fill('3');
	await gamma.press('Tab');
	await quality.fill('73');
	await quality.press('Tab');
	await panel.locator('#visiomatic-control-button-image-reset').click();
	assert.equal(await gamma.inputValue(), initialGamma);
	assert.equal(await quality.inputValue(), '73');
	assert.equal(await page.evaluate(() => new URL(vlayer.getTileSettingsURL(), location.href)
		.searchParams.get('QLT')), '73');

	const tile = page.waitForRequest(request =>
		new URL(request.url()).searchParams.get('JTL')?.startsWith('1,'));
	await page.reload();
	assert.equal(new URL((await tile).url()).searchParams.get('QLT'), '73');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	assert.equal(await quality.inputValue(), '73');
});

test('Contrast pivot persists for the main image and minimap', async t => {
	const page = await newPage(t);
	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	const pivot = page.getByRole('combobox', {name: 'Contrast pivot'});
	assert.equal(await pivot.inputValue(), 'sky');
	await pivot.selectOption('lower');
	await page.reload();
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	assert.equal(await pivot.inputValue(), 'lower');
	const pivots = () => page.evaluate(() => [vlayer, minivlayer].map(layer =>
		new URL(layer.getTileSettingsURL(), location.href).searchParams.get('PIVOT')
	));
	assert.deepEqual(await pivots(), [null, null]);
	await pivot.selectOption('sky');
	assert.deepEqual(await pivots(), ['sky', 'sky']);
});

test('grayscale curve is saved and sent for grayscale tiles and snapshots', async t => {
	const page = await newPage(t);
	const url = viewerUrl + '/?image=field-a/sky.fits';
	const tileRequest = curve => page.waitForResponse(response => {
		const params = new URL(response.url()).searchParams;
		return params.has('JTL') && params.has('CHAN') && params.get('TRANSFER') === curve && response.ok();
	});

	const initial = tileRequest(null);
	await page.goto(url);
	await initial;
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	const select = page.getByRole('combobox', {name: 'Grayscale curve'});
	assert.equal(await select.inputValue(), '');

	for (const curve of ['bt709', 'bt2020']) {
		const tiles = tileRequest(curve);
		await select.selectOption(curve);
		await tiles;
	}
	const saved = tileRequest('bt2020');
	await page.reload();
	await saved;

	const settings = await page.evaluate(() => {
		const snapshot = () => new URL(vlayer.getTileSettingsURL(), location.href).searchParams;
		const minimap = new URL(minivlayer.getTileSettingsURL(), location.href).searchParams;
		vlayer.visio.gamma = 3.1;
		const params = snapshot();
		vlayer.setColor();
		const color = snapshot().has('TRANSFER');
		vlayer.visio.colorSaturation = 0;
		vlayer.updateMix();
		return {
			transfer: params.get('TRANSFER'),
			gamma: params.get('GAM'),
			minimap: minimap.get('TRANSFER'),
			color,
			neutral: snapshot().get('TRANSFER'),
		};
	});
	assert.deepEqual(settings, {
		transfer: 'bt2020', gamma: '3.1000', minimap: 'bt2020', color: false, neutral: 'bt2020'
	});

	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	const mixed = page.waitForResponse(response => {
		const params = new URL(response.url()).searchParams;
		return params.has('JTL') && params.has('MIX') && params.get('TRANSFER') === 'bt709' && response.ok();
	});
	await select.selectOption('bt709');
	await mixed;
});

test('grayscale curve is marked unavailable when the server lacks support', async t => {
	const page = await newPage(t);
	await page.route(url => url.pathname.endsWith('/tiles') && url.searchParams.has('INFO'), async route => {
		const response = await route.fetch();
		const meta = await response.json();
		delete meta.gray_transfer_available;
		await route.fulfill({response, json: meta});
	});
	await page.addInitScript(() => localStorage.setItem('visiomaticGrayTransfer', 'bt709'));
	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	const select = page.getByRole('combobox', {name: 'Grayscale curve'});
	assert.equal(await select.isDisabled(), true);
	assert.equal(await select.locator('option:checked').textContent(), 'Unavailable');
	assert.equal(await page.evaluate(() => new URL(vlayer.getTileSettingsURL(), location.href)
		.searchParams.has('TRANSFER')), false);
});

test('screen snapshots include map tiles and overlays in PNG and JPEG', async t => {
	await checkScreenSnapshots(t, false);
});

test('screen snapshots preserve Leaflet left/top positioning without 3D', async t => {
	await checkScreenSnapshots(t, true);
});

async function checkScreenSnapshots(t, disable3D) {
	const page = await newPage(t);
	if (disable3D) {
		await page.addInitScript(() => { window.L_DISABLE_3D = true; });
	}
	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	await page.locator('#map img.leaflet-tile-loaded').first().waitFor();
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-snapshot-toggle').click();
	if (disable3D) {
		assert.equal(await page.evaluate(() => L.Browser.any3d), false);
	}
	const popup = await page.evaluate(() => {
		map.panBy([30, 20], {animate: false});
		L.circleMarker(map.getCenter(), {radius: 20, color: 'red', fillOpacity: 1}).addTo(map);
		const swatch = document.createElement('div');
		swatch.style.cssText = 'background: lime; width: 40px; height: 24px';
		L.popup({autoPan: false, closeButton: false})
			.setLatLng(map.containerPointToLatLng([730, 350]))
			.setContent(swatch).openOn(map);
		const rect = swatch.getBoundingClientRect();
		return [rect.x + rect.width / 2, rect.y + rect.height / 2];
	});
	const format = page.locator('#visiomatic-snapshot select').last();
	for (const [label, ext] of [['PNG', 'png'], ['JPEG', 'jpg']]) {
		await format.selectOption({label});
		const pending = page.waitForEvent('download', {timeout: 5000});
		await page.locator('#visiomatic-control-button-snapscreen').click();
		const file = await pending;
		assert.ok(file.suggestedFilename().endsWith('.' + ext));
		const data = await readFile(await file.path());
		assert.equal(data.readUInt16BE(), ext === 'png' ? 0x8950 : 0xffd8);
		const pixels = await page.evaluate(async ({bytes, popup}) => {
			const image = await createImageBitmap(new Blob([bytes]));
			const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
			ctx.drawImage(image, 0, 0);
			const pixel = (x, y = 400) => [...ctx.getImageData(x, y, 1, 1).data];
			return [pixel(550), pixel(650), pixel(...popup)];
		}, {bytes: new Uint8Array(data), popup});
		assert.ok(pixels[0][0] > 240 && pixels[0][1] < 15, JSON.stringify(pixels));
		assert.ok(pixels[1][0] > 0, JSON.stringify(pixels));
		assert.ok(pixels[2][1] > 240 && pixels[2][0] < 15, JSON.stringify(pixels));
	}
}

test('HDR tiles use normal blending and SDR tiles retain Leaflet seam blending', async t => {
	const meta = await fetch(viewerUrl + '/tiles?FIF=field-a/sky.fits&INFO');
	if (!(await meta.json()).hdr_available) {
		t.skip('Ultra HDR encoder is unavailable');
		return;
	}

	const page = await newPage(t);
	const sdrTile = page.locator('#map img.leaflet-tile-loaded:not([src*="&HDR=1&"])').first();
	const hdrTile = page.locator('#map img.leaflet-tile-loaded[src*="&HDR=1&"]').first();
	const getBlendMode = tile => tile.evaluate(image => getComputedStyle(image).mixBlendMode);

	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	assert.equal(await getBlendMode(sdrTile), 'plus-lighter');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-image-toggle').click();
	const hdrToggle = page.locator('label[for="visiomatic-hdr"]');
	const response = page.waitForResponse(response => {
		const params = new URL(response.url()).searchParams;
		return params.has('JTL') && params.get('HDR') === '1' && response.ok();
	});
	await hdrToggle.click();
	assert.equal((await response).headers()['content-type'], 'image/jpeg');
	assert.equal(await getBlendMode(hdrTile), 'normal');

	await page.locator('#visiomatic-snapshot-toggle').click();
	const pending = page.waitForEvent('download', {timeout: 5000});
	await page.locator('#visiomatic-control-button-snapimage').click();
	const file = await pending;
	const jpeg = await readFile(await file.path());
	assert.ok(jpeg.includes(Buffer.from('MPF\x00')));
	await page.locator('#visiomatic-image-toggle').click();

	await hdrToggle.click();
	assert.equal(await getBlendMode(sdrTile), 'plus-lighter');
});

test('FITS filter labels and catalog popup data render as text', async t => {
	const page = await newPage(t);
	const filter = 'Filter <em>R</em>';
	await page.route(url => url.pathname.endsWith('/tiles') && url.searchParams.has('INFO'), async route => {
		const response = await route.fetch();
		const meta = await response.json();
		meta.images[0].header.FILTER = filter;
		await route.fulfill({response, json: meta});
	});

	await page.goto(viewerUrl + '/?image=m42.fits&mode=color');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-channel-toggle').click();
	const label = page.locator('.visiomatic-control-chanlabel').first();
	assert.equal(await label.textContent(), filter);
	assert.equal(await label.locator('em').count(), 0);

	const id = 'Example & <em>object</em>';
	const classification = '<em>Asteroid</em>';
	const details = await page.evaluate(({id, classification}) => {
		const popup = V.catalog.catalogs.skybot.popup({
			id, geometry: {coordinates: [83.82, -5.39]},
			properties: {items: [classification, 13, 1, 0, 0, 2, 3]}
		}, 'harvard');
		const link = popup.querySelector('a');
		return {
			id: link.textContent,
			classification: popup.querySelector('tr td:nth-child(2)').textContent,
			host: new URL(link.href).hostname,
			name: new URL(link.href).searchParams.get('Name'),
			emphasisCount: popup.querySelectorAll('em').length,
			keptUnitFormatting: popup.querySelector('sub') !== null
		};
	}, {id, classification});
	assert.deepEqual(details, {
		id, classification, host: 'vizier.cfa.harvard.edu', name: '==' + id,
		emphasisCount: 0, keptUnitFormatting: true
	});
});

test('existing viewer controls open and request image tiles', async t => {
	const page = await newPage(t);
	const tiles = page.waitForResponse(response => response.url().includes('JTL=') && response.ok());
	await page.goto(viewerUrl + '/?image=field-a/sky.fits');
	assert.equal((await tiles).headers()['content-type'], 'image/jpg');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	for (const tab of ['channel', 'image', 'preferences']) {
		await page.locator('#visiomatic-' + tab + '-toggle').click();
		await page.locator('#visiomatic-' + tab + '.active .visiomatic-control-dialog').waitFor();
	}
});

test('VizieR suggestions fall back to Harvard when the CDS footprint is unavailable', async t => {
	const page = await newPage(t);
	await page.route('https://alasky.cds.unistra.fr/MocServer/query?**', route =>
		route.fulfill({headers: {'access-control-allow-origin': '*'}, json: [
			{ID: 'CDS/I/355/gaiadr3', obs_title: 'Gaia DR3', nb_rows: '1811709771'}
		]}));
	await page.route('https://cdsarc.cds.unistra.fr/ftp/cats/I/355/**', route =>
		route.fulfill({status: 404}));
	const footprint = 'https://vizier.cfa.harvard.edu/ftp/cats/I/355/+footg5.png';
	await page.route(footprint, route => route.fulfill({contentType: 'image/png', body: Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFp8AAAAASUVORK5CYII=',
		'base64'
	)}));

	await page.goto(viewerUrl + '/?image=m42.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-catalog-toggle').click();
	const catalog = page.locator('#visiomatic-catalog');
	await catalog.getByLabel('Catalog', {exact: true}).selectOption({label: 'Add VizieR catalog'});
	await catalog.getByLabel('VizieR catalog').fill('I/355');
	await catalog.getByAltText('Catalog sky coverage').and(catalog.locator('img[src="' + footprint + '"]'))
		.waitFor();
	await page.waitForFunction(url => Array.from(document.images).some(image =>
		image.src === url && image.complete && image.naturalWidth > 0), footprint);
	assert.equal(await page.evaluate(() => localStorage.getItem('visiomaticCDSMirror')), null);
});

test('search a VizieR table and display its columns from the selected mirror', async t => {
	const page = await newPage(t);
	const pageErrors = [];
	page.on('pageerror', error => pageErrors.push(error));
	const source = 'J/A+A/123/45/stars';
	const cors = {'access-control-allow-origin': '*'};
	await page.route('https://alasky.cds.unistra.fr/MocServer/query?**', route =>
		route.fulfill({headers: cors, json: [
			{ID: 'CDS/' + source, obs_title: 'Example stars (Robin+2012) (stars)', obs_label: 'stars',
				bib_reference: '2012A&A...543A.100R', nb_rows: '12345'},
			...Array.from({length: 24}, (_, i) => ({ID: 'CDS/I/123/table' + i, obs_title: 'Table ' + i}))
		]}));
	await page.route('https://vizier.cfa.harvard.edu/ftp/cats/**', route =>
		route.request().url().includes('/I/123/') && route.request().url().endsWith('.png') ?
			route.fulfill({status: 404}) : route.fulfill({contentType: 'image/' +
				(route.request().url().endsWith('.png') ? 'png' : 'gif'), body: Buffer.from(
					route.request().url().endsWith('.png') ?
						'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFp8AAAAASUVORK5CYII=' :
						'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')}));
	await page.route('https://vizier.cfa.harvard.edu/viz-bin/votable?**', route => {
		const params = new URL(route.request().url()).searchParams;
		assert.equal(params.get('-source'), source);
		assert.ok(params.get('-c.bd'));
		return route.fulfill({headers: cors, contentType: 'application/xml', body:
			'<VOTABLE><RESOURCE><TABLE name="J/A+A/123/45/stars"><FIELD name="Object" ucd="meta.id;meta.main"/>' +
			'<FIELD name="_DEJ2000"/><FIELD name="_RAJ2000"/><DATA><TABLEDATA>' +
			'<TR><TD>Star &lt;A&gt;</TD><TD>-5.39111</TD><TD>83.82208</TD></TR>' +
			'<TR><TD>Missing position</TD><TD></TD><TD></TD></TR>' +
			'</TABLEDATA></DATA></TABLE></RESOURCE></VOTABLE>'});
	});
	await page.goto(viewerUrl + '/?image=m42.fits');
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-catalog-toggle').click();
	const catalog = page.locator('#visiomatic-catalog');
	const menu = catalog.getByLabel('Catalog', {exact: true});
	const picker = catalog.getByTitle('Click to set catalog color');
	const color = () => picker.evaluate(el => el.value);
	await menu.selectOption({label: 'SkyBot'});
	assert.match(await menu.getAttribute('title'), /Berthier et al\. 2006/);
	const original = await color();
	await picker.click();
	const hex = page.locator('.sp-input:visible');
	await hex.fill('#123456');
	await hex.press('Tab');
	await page.locator('.sp-choose:visible').click();
	assert.equal(await color(), '#123456');
	await menu.selectOption({label: 'Add VizieR catalog'});
	const mirror = catalog.getByLabel('CDS mirror');
	assert.ok(await mirror.isVisible());
	await mirror.selectOption('harvard');
	const input = catalog.getByLabel('VizieR catalog');
	await input.fill('Example');
	assert.ok(await input.evaluate(el => {
		const field = el.getBoundingClientRect();
		const panel = el.closest('.sidebar-pane').getBoundingClientRect();
		return field.width >= panel.width - 24 && field.right <= panel.right;
	}));
	const suggestion = catalog.getByRole('button', {name: source, exact: true}).locator('..');
	assert.equal(await suggestion.locator('strong').first().innerText(), source);
	assert.equal(await suggestion.locator('em').innerText(), 'Example stars (Robin+2012)');
	assert.equal(await suggestion.locator('img').getAttribute('src'),
		'https://vizier.cfa.harvard.edu/ftp/cats/J/A%2BA/123/45/+footg5.png');
	const paper = suggestion.getByRole('link', {name: 'Robin+2012'});
	const rowColor = () => suggestion.evaluate(el => getComputedStyle(el).backgroundColor);
	await input.hover();
	const restingColor = await rowColor();
	await paper.hover();
	const hoverColor = await rowColor();
	assert.notEqual(hoverColor, restingColor);
	await suggestion.locator('img').hover();
	assert.equal(await rowColor(), hoverColor);
	await input.hover();
	assert.equal(await rowColor(), restingColor);
	assert.equal(await paper.getAttribute('href'), 'https://ui.adsabs.harvard.edu/abs/2012A%26A...543A.100R/abstract');
	await page.context().route('https://ui.adsabs.harvard.edu/**', route => route.fulfill({body: 'ADS'}));
	const opened = page.waitForEvent('popup');
	await paper.click();
	await (await opened).close();
	assert.equal(await menu.inputValue(), 'other');
	assert.match(await suggestion.locator('img').locator('..').innerText(), /^12.345 sources$/);
	assert.equal(await suggestion.getAttribute('title'), 'Choose this catalog');
	assert.equal(await paper.getAttribute('title'), 'Open citation in ADS');
	await catalog.locator('img[src$="/I/123/+footg5.gif"]').first().waitFor();
	const list = catalog.getByRole('region', {name: 'Catalog suggestions'});
	assert.ok(await list.evaluate(el => Math.abs(el.getBoundingClientRect().bottom -
		el.closest('.sidebar-content').getBoundingClientRect().bottom) <= 6));
	assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight));
	await input.evaluate(el => el.blur());
	assert.ok(await suggestion.isVisible());
	await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
	await catalog.getByRole('button', {name: 'I/123/table23'}).waitFor();
	await suggestion.getByRole('button').click();
	assert.equal(await input.isVisible(), false);
	assert.ok(await mirror.isVisible());
	assert.equal(await menu.locator('option:checked').innerText(), source);
	assert.equal(await menu.getAttribute('title'), 'Example stars (Robin+2012)');
	await catalog.getByTitle('Query catalog').click();
	const layerName = catalog.getByText(source + ' (1 entries)');
	await layerName.waitFor();
	assert.equal(await layerName.getAttribute('title'), 'Bring to front');
	await layerName.click();
	const toggle = layerName.locator('..').getByRole('checkbox');
	assert.equal(await toggle.getAttribute('title'), 'Hide layer');
	await toggle.uncheck();
	assert.equal(await toggle.getAttribute('title'), 'Unhide layer');
	await toggle.check();
	assert.equal(await toggle.getAttribute('title'), 'Hide layer');
	await page.evaluate(() => map.eachLayer(layer => {
		if (layer instanceof L.CircleMarker && layer.getPopup()) {
			layer.openPopup();
		}
	}));
	const popup = page.locator('.leaflet-popup');
	const identifier = popup.getByRole('link', {name: 'Star <A>', exact: true});
	await identifier.waitFor();
	assert.equal(await popup.locator('caption').count(), 0);
	assert.equal(await identifier.getAttribute('target'), '_blank');
	const lookup = new URL(await identifier.getAttribute('href'));
	assert.equal(lookup.origin + lookup.pathname, 'https://vizier.cfa.harvard.edu/viz-bin/VizieR-5');
	assert.equal(lookup.searchParams.get('-source'), source);
	assert.equal(lookup.searchParams.get('-c'), '83.82208,-5.39111,eq=J2000');
	assert.equal(lookup.searchParams.get('-c.rs'), '0.1');
	await page.reload();
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-catalog-toggle').click();
	await menu.selectOption({label: source});
	assert.equal(await menu.getAttribute('title'), 'Example stars (Robin+2012)');
	await menu.selectOption({label: 'SkyBot'});
	assert.equal(await color(), '#123456');
	assert.equal(await menu.locator('hr + option').innerText(), 'Add VizieR catalog');
	const labels = () => menu.locator('option').allTextContents();
	assert.deepEqual((await labels()).slice(-3), ['Add VizieR catalog', 'Remove catalog', 'Reset catalog list']);
	await menu.selectOption({label: 'Remove catalog'});
	await catalog.getByLabel('Catalog to remove').selectOption({label: 'SkyBot'});
	assert.ok(!(await labels()).includes('SkyBot'));
	assert.ok((await labels()).includes(source));

	page.once('dialog', dialog => dialog.dismiss());
	await menu.selectOption({label: 'Reset catalog list'});
	assert.ok((await labels()).includes(source));
	page.once('dialog', dialog => dialog.accept());
	await menu.selectOption({label: 'Reset catalog list'});
	await page.reload();
	await page.locator('.leaflet-control-zoom-sidebar').click();
	await page.locator('#visiomatic-catalog-toggle').click();
	await menu.waitFor();
	await menu.selectOption({label: 'SkyBot'});
	assert.equal(await color(), original);
	assert.ok((await labels()).includes('SkyBot'));
	assert.ok(!(await labels()).includes(source));
	assert.deepEqual(pageErrors, []);
});
