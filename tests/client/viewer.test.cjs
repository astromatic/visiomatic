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
