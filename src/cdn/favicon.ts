/**
 * A site's icon (SUR-3). Every page names one (`<link rel="icon">`, gateway.ts), and browsers ask for
 * /favicon.ico on their own, but nothing answered either: the request fell through to the site's page, so every
 * site showed the browser's blank icon and its log a page served for an image. The gateway now answers both
 * paths here: the site's own icon when its record names one, else SurfDNS's.
 */

/** SurfDNS's icon: an "S" on the brand's blue, for a site that names none of its own. */
export const DEFAULT_FAVICON_SVG = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    '<rect width="64" height="64" rx="14" fill="#4f46e5"/>',
    '<text x="32" y="46" text-anchor="middle" font-family="Inter, Segoe UI, Helvetica, Arial, sans-serif" font-size="42" font-weight="700" fill="#ffffff">S</text>',
    '</svg>',
].join('');

/** Where a page's `<link rel="icon">` points: the site's own icon, or the default at /favicon.svg. */
export function faviconHref(favicon: string | undefined): string {
    return favicon === undefined || favicon.trim() === '' ? '/favicon.svg' : favicon;
}

/** The paths a browser asks a site's icon at. */
export const FAVICON_PATHS: ReadonlySet<string> = new Set(['/favicon.ico', '/favicon.svg']);

/** How the gateway answers a request for a site's icon. */
export type FaviconAnswer =
    | { readonly kind: 'redirect'; readonly location: string }
    | { readonly kind: 'icon'; readonly contentType: string; readonly body: string };

/**
 * The answer to /favicon.ico or /favicon.svg. A site whose record names its own icon (an asset of its release,
 * or a URL) is sent there; any other gets SurfDNS's. An icon named as one of these two paths would only send the
 * browser round in a circle, so it counts as none.
 */
export function faviconAnswer(favicon: string | undefined): FaviconAnswer {
    const own = favicon?.trim() ?? '';

    if (own !== '' && !FAVICON_PATHS.has(own)) return { kind: 'redirect', location: own };

    return { kind: 'icon', contentType: 'image/svg+xml', body: DEFAULT_FAVICON_SVG };
}
