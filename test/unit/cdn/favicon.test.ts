import { describe, expect, it } from 'vitest';
import { DEFAULT_FAVICON_SVG, FAVICON_PATHS, faviconAnswer, faviconHref } from '../../../src/cdn/favicon.js';

/**
 * A site's icon (SUR-3): /favicon.ico answered the site's own page (200 text/html), so no site had an icon.
 * The gateway now answers /favicon.ico and /favicon.svg with the site's icon, or SurfDNS's.
 */
describe('a site\'s icon', () => {
    it('is answered at both paths a browser asks', () => {
        expect([...FAVICON_PATHS]).toEqual(['/favicon.ico', '/favicon.svg']);
    });

    it('is SurfDNS\'s for a site that names none: an SVG image, never the page', () => {
        for (const none of [undefined, '', '   ']) {
            const answer = faviconAnswer(none);

            expect(answer).toEqual({ kind: 'icon', contentType: 'image/svg+xml', body: DEFAULT_FAVICON_SVG });
        }

        expect(DEFAULT_FAVICON_SVG).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
        expect(DEFAULT_FAVICON_SVG).toContain('>S</text>');
        expect(DEFAULT_FAVICON_SVG).not.toContain('<html');
    });

    it('sends a browser to the site\'s own icon, an asset of its release or a URL', () => {
        expect(faviconAnswer('/assets/abc123/icon.png')).toEqual({ kind: 'redirect', location: '/assets/abc123/icon.png' });
        expect(faviconAnswer('https://cdn.example.com/icon.svg')).toEqual({ kind: 'redirect', location: 'https://cdn.example.com/icon.svg' });
    });

    it('never sends a browser round in a circle: an icon named as /favicon.ico counts as none', () => {
        expect(faviconAnswer('/favicon.ico')).toMatchObject({ kind: 'icon' });
        expect(faviconAnswer('/favicon.svg')).toMatchObject({ kind: 'icon' });
    });

    it('is what the page\'s <link rel="icon"> names', () => {
        expect(faviconHref(undefined)).toBe('/favicon.svg');
        expect(faviconHref('')).toBe('/favicon.svg');
        expect(faviconHref('/assets/abc123/icon.png')).toBe('/assets/abc123/icon.png');
    });
});
