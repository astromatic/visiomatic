// Fixed-point degrees also work with the planar viewer's coordinate parser.
export function setViewPosition(url, {lng, lat}, fov) {
	url.searchParams.set('center', lng.toFixed(10) + ',' + lat.toFixed(10));
	url.searchParams.set('fov', fov.toPrecision(10));
}
