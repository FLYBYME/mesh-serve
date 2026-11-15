import { z } from 'zod';

export const sitePageSchema = z.object({
  path: z.string().describe('The URL path for this page (e.g. /pricing)'),
  title: z.string().describe('The title for this page'),
  description: z.string().describe('The description meta tag for this page'),
  index: z.boolean().describe('False serves noindex robots meta tag and omits from sitemap'),
});

export const siteSchema = z.object({
  host: z.string().describe('The frontend hostname that resolves to this site\'s cdn; normalized by lowercasing, stripping port and trailing dot'),
  apiId: z.string().optional().describe('The serve.api backing this site, if any -- absent means this site calls no exposed contracts of its own'),
  // Optional on create -- CdnService's before-hook mints `mcp-${host}` when absent. mesh-serve
  // carries this purely as inert config (baked into preconnect links/CSP); the actual MCP protocol
  // endpoint has no implementation here -- that responsibility moved to mesh-infer.
  mcpHost: z.string().describe('The hostname that resolves to this site\'s mcp endpoint').optional(),
  connect: z.array(z.string().regex(/^(https|wss|http|ws):\/\/[a-z0-9.-]+(:\d+)?$/, 'An origin: scheme://host[:port], nothing after it'))
    .optional().describe('Other origins the page may open connections to (CSP connect-src), e.g. wss://stream.surfdns.net'),
  tenantId: z.string().describe('The organization that owns this site'),
  releaseHash: z.string().optional().describe('The release this site serves; absent means not deployed yet'),
  application: z.string().describe('Namespaces this page\'s settings, so two Applications cannot collide in one backing store'),
  policy: z.record(z.string(), z.unknown()).describe('Values frozen into this deployment, e.g. { "window-manager/mode": "tiled" } -- matches mesh-web\'s BuildPolicy'),
  open: z.array(z.object({
    application: z.string().describe('Which Application to open'),
    views: z.array(z.string()).optional().describe('Which views of it; absent means none open'),
  })).optional().describe('Absent means every Application in the composition, with no views open'),
  theme: z.record(z.string(), z.string()).describe('CSS custom property values; the kernel owns the rules, the site owns the values'),
  title: z.string().describe('Falls back to application when empty'),
  description: z.string().describe('Empty means no description meta tags'),
  canonical: z.string().optional().describe('The canonical URL for this page'),
  image: z.string().optional().describe('An og:image URL'),
  organization: z.string().optional().describe('Organization name for Schema.org Organization JSON-LD'),
  pages: z.array(sitePageSchema).optional().describe('Public pages of the site with their own head and sitemap entries'),
  lang: z.string().default('en').describe('The language attribute for the <html> element; defaults to "en"'),
  favicon: z.string().optional().describe('Path (an asset of its release, /assets/...) or URL of the site\'s icon; /favicon.ico and /favicon.svg are sent there. Absent: SurfDNS\'s icon (cdn/favicon.ts)'),
  indexable: z.boolean().describe('False adds a noindex, nofollow meta tag'),
  maintenance: z.boolean().default(false).describe('True means the site is under maintenance; redirect all traffic to /.well-known/maintenance'),
}).describe('A hostname, what it composes, and how the page it serves looks');
