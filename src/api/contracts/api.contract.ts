import { defineContract, defineCrud, defineEvent, z } from '@flybyme/mesh';

import { apiSchema } from '../schema/api.js';

/** A signed-in person's (or agent's) live connection to an api: who, where, and which one (boards SUR-178). */
const streamFields = {
    tenantId: z.string().describe('The organization it streams'),
    userId: z.string().describe('Whose it is'),
    host: z.string().describe('The api it is on, such as api.boards.surfdns.net'),
    stream: z.string().describe('This connection, so one person\'s several pages count apart'),
};

/**
 * A person opened a live connection to an api (its `/api/events`): what "online" is read from, with no page
 * asking on a clock (boards SUR-178). Only for a signed-in caller. Services handle it; it is no browser's.
 */
export const streamOpenedEvent = defineEvent(
    'serve.stream.opened',
    z.object(streamFields).describe('A signed-in caller opened a live connection to an api'),
    { scopedBy: 'tenantId', permissions: ['operator'] },
);

/** That connection ended: the page closed, the network went, the credential ended, or the api stopped. */
export const streamClosedEvent = defineEvent(
    'serve.stream.closed',
    z.object(streamFields).describe('A signed-in caller\'s live connection to an api ended'),
    { scopedBy: 'tenantId', permissions: ['operator'] },
);

export const apiCrud = defineCrud('serve.api', apiSchema, {
    pluralPath: 'apis',
    scopedBy: 'tenantId',
    unique: [{ fields: 'apiHost', scope: 'global' }],
    visibility: {
        find: 'public', findOne: 'public', get: 'public', count: 'public', create: 'public',
        update: 'public', delete: 'public',
    },
    dependencies: [],
    filePath: 'src/api/contracts/api.contract.ts',
    permissions: ['operator'],
});

export type Api = z.infer<typeof apiCrud.outputSchema>;

export const resolveApiByIdInputSchema = z.object({
    id: z.string().min(1).describe('The api id'),
}).describe('One api, by id, for a caller who does not yet know its tenant');

export const resolveApiByIdOutputSchema = apiCrud.get.outputSchema;

export const apiResolveByIdContract = defineContract({
    domain: 'serve.api',
    action: 'resolveById',
    description: 'One api, by id, for a caller who does not yet know its tenant.',
    inputSchema: resolveApiByIdInputSchema,
    outputSchema: resolveApiByIdOutputSchema,
    rest: { method: 'GET', path: '/apis/id/:id' },
    visibility: 'public',
    filePath: 'src/api/tools/resolveApiById.ts', concurrency: 'on-demand', permissions: [],
    print: (o) => `${o.apiHost} (${o.tenantId})`,
});

export type ResolveApiByIdInput = z.infer<typeof apiResolveByIdContract.inputSchema>;
export type ResolveApiByIdOutput = z.infer<typeof apiResolveByIdContract.outputSchema>;

export const resolveApiByHostInputSchema = z.object({
    apiHost: z.string().min(1).describe('The hostname an api connection arrived on'),
}).describe('One api, by hostname, for an anonymous connection');

export const resolveApiByHostOutputSchema = apiCrud.get.outputSchema;

export const apiResolveByHostContract = defineContract({
    domain: 'serve.api',
    action: 'resolveByHost',
    description: 'One api, by hostname, for an anonymous connection.',
    inputSchema: resolveApiByHostInputSchema,
    outputSchema: resolveApiByHostOutputSchema,
    rest: { method: 'GET', path: '/apis/host/:apiHost' },
    visibility: 'public',
    filePath: 'src/api/tools/resolveApiByHost.ts', concurrency: 'on-demand', permissions: [],
    print: (o) => `${o.apiHost} (${o.tenantId})`,
});

export type ResolveApiByHostInput = z.infer<typeof apiResolveByHostContract.inputSchema>;
export type ResolveApiByHostOutput = z.infer<typeof apiResolveByHostContract.outputSchema>;

export const describedCallSchema = z.object({
    key: z.string(),
    domain: z.string(),
    action: z.string(),
    description: z.string(),
    method: z.string(),
    path: z.string(),
    gate: z.string(),
    input: z.unknown().describe('JSON Schema for this call\'s input'),
    output: z.unknown().describe('JSON Schema for this call\'s output'),
    destructive: z.boolean().optional(),
    stream: z.boolean().optional(),
});

/** An event the api streams: its name, who may hear it, and its payload's JSON Schema when known. */
export const describedEventSchema = z.object({
    name: z.string(),
    gate: z.object({ kind: z.literal('role'), role: z.string() }).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
});

export const exposureDescriptorSchema = z.object({
    host: z.string(),
    base: z.string(),
    exposure: z.string(),
    shapeHash: z.string(),
    calls: z.array(describedCallSchema),
    // As /api/_describe gives them (SUR-473): left out here, an add-on's act read them again over HTTPS, the whole
    // description a second time, to know which events it may hear.
    events: z.array(describedEventSchema).default([]),
});

export const describeInputSchema = z.object({
    host: z.string().min(1).describe('The api hostname to describe the exposed surface of'),
}).describe('The same descriptor _describe returns over HTTP, callable in-process');

export const describeOutputSchema = exposureDescriptorSchema;

/**
 * The in-process twin of GET /api/_describe -- handleDescribe (api.service.ts) builds the exact
 * same ExposureDescriptor for an HTTP caller; this is that same buildDescriptor call, reachable by
 * ctx.call for a peer that needs a contract's real JSON Schema + destructive flag by key and isn't
 * itself an HTTP client. mesh-infer's tool loop is the first caller: an LLM needs a real schema to
 * call a tool correctly, and the turn loop needs `destructive` to decide hold vs. direct execution,
 * for a tool that may live on an entirely different node than the one asking.
 */
export const apiDescribeContract = defineContract({
    domain: 'serve.api',
    action: 'describe',
    description: 'The exposed, gated, schema-carrying surface of one api, by hostname.',
    inputSchema: describeInputSchema,
    outputSchema: describeOutputSchema,
    rest: { method: 'GET', path: '/apis/host/:host/describe' },
    visibility: 'public',
    filePath: 'src/api/tools/describe.ts', concurrency: 'on-demand', permissions: [],
    print: (o) => `${o.calls.length} calls on ${o.host}`,
});

export type DescribeInput = z.infer<typeof apiDescribeContract.inputSchema>;
export type DescribeOutput = z.infer<typeof apiDescribeContract.outputSchema>;

/**
 * The REST/SSE listener, as a contract -- the same `long-running` shape `serve.cdn.listen` uses.
 *
 * The handler binds a port and returns immediately; the gateway stays up until `ctx.signal`
 * aborts, which happens when the contract is unregistered or the node stops. Nothing holds the
 * `http.Server` but the closure that registered its `close()`, and there is no `onStart`/`onStop`
 * pair anywhere.
 *
 * Being a contract is what makes it placeable: deciding which node answers api traffic becomes
 * deciding where to call this. Until the placement layer exists, `loadDomain` calls it on whatever
 * node loads the part -- which is exactly what `onStart` did.
 */
export const apiListenContract = defineContract({
    domain: 'serve.api',
    action: 'listen',
    description: 'Bind the REST/SSE api listener on this node and serve requests until stopped.',
    inputSchema: z.object({
        port: z.number().optional().describe('Defaults to API_PORT, then 5005'),
        host: z.string().optional().describe('Defaults to SERVER_HOST, then ::'),
    }),
    outputSchema: z.object({
        boundTo: z.string().describe('host:port actually bound'),
        nodeID: z.string(),
    }),
    rest: { method: 'POST', path: '/api/listen' },
    destructive: true,
    filePath: 'src/api/tools/listen.ts',
    concurrency: 'long-running',
    permissions: ['operator'],
    print: (o) => `serving on ${o.boundTo} (${o.nodeID})`,
});

export type ApiListenInput = z.infer<typeof apiListenContract.inputSchema>;
export type ApiListenOutput = z.infer<typeof apiListenContract.outputSchema>;
