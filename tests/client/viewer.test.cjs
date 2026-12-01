const assert = require('node:assert/strict');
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
	assert.ok(await indicator.evaluate(disk => {
		const bar = disk.previousElementSibling;
		const zoomBox = bar.getBoundingClientRect();
		const diskBox = disk.getBoundingClientRect();
		return bar.classList.contains('leaflet-control-zoom') &&
			diskBox.top + diskBox.height / 2 - zoomBox.bottom === 16 &&
			Math.abs(diskBox.left + diskBox.width / 2 - zoomBox.left - zoomBox.width / 2) < 1;
	}));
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
		return Math.hypot(lng - 816.5, lat - 806.5) <= 1;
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

	async function openPreferences() {
		await page.locator('.leaflet-control-zoom-sidebar').click();
		await page.locator('#visiomatic-preferences-toggle').click();
	}

	await page.goto(viewerUrl + '/?image=m42.fits');
	await openPreferences();
	const mirror = page.getByRole('combobox', {name: 'CDS mirror'});
	assert.equal(await mirror.inputValue(), 'cds');
	await mirror.selectOption('harvard');

	const startLookup = page.waitForRequest(harvard + '/nph-sesame/**');
	await page.goto(viewerUrl + '/?image=m42.fits&center=M%2042');
	assert.equal(new URL((await startLookup).url()).search, '?M%2042');
	await page.waitForFunction(() => map.getCenter().distanceTo([ -5.3876, 83.8201 ]) < 10);
	await openPreferences();
	assert.equal(await mirror.inputValue(), 'harvard');

	const manualLookup = page.waitForRequest(harvard + '/nph-sesame/**');
	const input = page.locator('.leaflet-control-coords-input');
	await input.fill('M42');
	await input.press('Tab');
	assert.equal(new URL((await manualLookup).url()).search, '?M42');

	await page.locator('#visiomatic-catalog-toggle').click();
	const catalog = page.locator('#visiomatic-catalog');
	await catalog.locator('select').selectOption({label: '2MASS'});
	const query = page.waitForRequest(vizierQuery);
	await catalog.locator('[title="Query catalog"]').click();
	assert.equal(new URL((await query).url()).searchParams.get('-source'), 'II/246');
	await catalog.getByText('2MASS (1 entries)').waitFor();
	await page.evaluate(() => map.eachLayer(layer => {
		if (layer instanceof L.CircleMarker && layer.getPopup()) {
			layer.openPopup();
		}
	}));
	const href = await page.getByRole('link', {name: '05351682-0523153'}).getAttribute('href');
	assert.ok(href.startsWith(harvard + '/VizieR-5?'));
	assert.deepEqual(errors, []);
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
