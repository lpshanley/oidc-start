/**
 * Where the SCIM routes are mounted, without trailing slashes. A loop, not a
 * regex, so a path with many slashes costs time in proportion to its length.
 */
export function mountPath(basePath = "/scim/v2") {
	let end = basePath.length;
	while (end > 0 && basePath[end - 1] === "/") end--;
	return basePath.slice(0, end);
}
