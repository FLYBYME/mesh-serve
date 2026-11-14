/**
 * An api whose protocol is openai (methods/openai.ts, SUR-92), over real HTTP, as an OpenAI client
 * speaks to it: /v1/chat/completions at its contract's path with no /api, a token's caller and gate
 * as over REST, the answer as JSON or as OpenAI's stream, and every failure in OpenAI's error shape.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoClient } from 'mongodb';
import {
    BrokerModule, DatabaseModule, defineContract, defaultPrint, JSONSerializer, Logger, LogLevel, MeshApp, NetworkModule,
    PlacementRegistry, RegistryModule, z,
} from '@flybyme/mesh';
import type { IServiceBroker } from '@flybyme/mesh';
import { WSTransport } from '@flybyme/mesh/node';

import { CATALOG_DOMAINS } from '../src/catalog/domains.js';
import { resolveHandler } from '../src/catalog/methods/resolveHandler.js';
import '../src/identity/contracts/user.contract.js';
import '../src/identity/contracts/organization.contract.js';
import '../src/identity/contracts/membership.contract.js';
import '../src/identity/contracts/role.contract.js';
import '../src/identity/contracts/ticket.contract.js';
import '../src/identity/contracts/apiToken.contract.js';
import '../src/identity/contracts/agent.contract.js';
import '../src/identity/contracts/identity.contract.js';
import '../src/api/contracts/api.contract.js';
import '../src/api/contracts/expose.contract.js';
import '../src/hold/contracts/hold.contract.js';
import { hashPassword } from '../src/identity/methods/hash.js';
import { ensureBootstrapApi } from '../src/api/ensureBootstrapApi.js';

const DB_NAME = 'mesh-serve-openai-integration-test';
const WS_PORT = 16614;
const API_PORT = 15614;
const BASE = `http://openai.localhost:${API_PORT}/v1`;

declare global {
    interface IServiceToolRegistry {
        'oaitest.complete': { params: { model: string; messages: unknown[]; stream?: boolean }; returns: Record<string, unknown> };
        'oaitest.models': { params: Record<string, never>; returns: { object: string; data: Array<{ id: string; object: string }> } };
    }
}

const completeContract = defineContract({
    domain: 'oaitest', action: 'complete', description: 'test: a chat completion',
    inputSchema: z.object({ model: z.string(), messages: z.array(z.unknown()), stream: z.boolean().optional() }).passthrough(),
    outputSchema: z.record(z.string(), z.unknown()),
    rest: { method: 'POST', path: '/v1/chat/completions' }, filePath: 'test/openai.integration.test.ts',
    concurrency: 'on-demand', permissions: ['agent'], visibility: 'public', print: defaultPrint, destructive: false,
});
const modelsContract = defineContract({
    domain: 'oaitest', action: 'models', description: 'test: the models',
    inputSchema: z.object({}),
    outputSchema: z.object({ object: z.string(), data: z.array(z.object({ id: z.string(), object: z.string() })) }),
    rest: { method: 'GET', path: '/v1/models' }, filePath: 'test/openai.integration.test.ts',
    concurrency: 'on-demand', permissions: ['agent'], visibility: 'public', print: defaultPrint, destructive: false,
});

/** What a model answers: a tool call when asked to list files, else text. */
function completion(model: string, asked: string): Record<string, unknown> {
    const call = asked.includes('files');

    return {
        id: 'chatcmpl-1', object: 'chat.completion', created: 1, model,
        choices: [{
            index: 0,
            message: call
                ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] }
                : { role: 'assistant', content: `You said: ${asked}` },
            finish_reason: call ? 'tool_calls' : 'stop',
        }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    };
}

describe('an openai api', () => {
    let app: MeshApp;
    let broker: IServiceBroker;
    let orgId = '';
    let agentToken = '';

    const post = async (body: Record<string, unknown>, token = agentToken): Promise<Response> => fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token !== '' ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
    });

    beforeAll(async () => {
        const uri = process.env.MONGODB_URI ?? 'mongodb://localhost:27017';
        const client = new MongoClient(uri);
        await client.connect();
        await client.db(DB_NAME).dropDatabase();
        await client.close();
        process.env.API_PORT = String(API_PORT);

        app = new MeshApp({ nodeID: 'openai-node', logger: new Logger(LogLevel.ERROR) });
        app.use(new RegistryModule({ implementation: PlacementRegistry }));
        app.use(new NetworkModule({ transports: [new WSTransport(new JSONSerializer(), WS_PORT, '127.0.0.1')] }));
        app.use(new DatabaseModule({ uri, dbName: DB_NAME }));
        app.use(new BrokerModule());
        await app.start();
        broker = app.getProvider<IServiceBroker>('broker');
        for (const domain of CATALOG_DOMAINS) await broker.loadDomain(domain, {}, { resolve: resolveHandler });
        for (const domain of ['identity', 'serve.api', 'serve.expose', 'serve.activity', 'serve.hold', 'serve.holdRule']) {
            await broker.loadDomain(domain, {}, { resolve: resolveHandler });
        }
        await broker.call('identity.role.ensureBuiltins', {});

        const operator = (await broker.call('identity.user.create', {
            email: 'operator@openai.invalid', displayName: 'operator', passwordHash: await hashPassword('a-real-password-for-tests-14'), roles: ['operator'], provisional: false,
        })).id;
        orgId = (await broker.call('identity.organization.create', { slug: 'platform', name: 'Platform', ownerId: operator })).id;
        const asOperator = { meta: { user: { id: operator, tenant_id: orgId } } };
        const agent = (await broker.call('identity.agent.ensure', { organizationId: orgId, name: 'opencode' }, asOperator)).userId;
        agentToken = (await broker.call('identity.apiToken.issue', { name: 'opencode', userId: agent, organizationId: orgId, roles: ['agent'] }, asOperator)).token;

        broker.registerContract(completeContract, async (input) => {
            const last: unknown = input.messages.at(-1);
            const asked = typeof last === 'object' && last !== null ? String(Reflect.get(last, 'content')) : '';

            return completion(input.model, asked);
        });
        broker.registerContract(modelsContract, async () => ({ object: 'list', data: [{ id: 'ornith:9b-q8_0', object: 'model' }] }));

        await ensureBootstrapApi(broker);
        await broker.call('serve.api.create', { tenantId: orgId, apiHost: 'openai.localhost', protocol: 'openai', description: 'Models, as OpenAI speaks' }, { meta: { tenant_id: orgId } });
        const api = await broker.call('serve.api.resolveByHost', { apiHost: 'openai.localhost' });
        if (api === undefined) throw new Error('openai api was not created');
        for (const key of ['oaitest.complete', 'oaitest.models']) {
            await broker.call('serve.expose.add', { apiId: api.id, contract: key }, { meta: { tenant_id: orgId } });
        }
    }, 40000);

    afterAll(async () => {
        await app.stop();
        const client = new MongoClient(process.env.MONGODB_URI ?? 'mongodb://localhost:27017');
        await client.connect();
        await client.db(DB_NAME).dropDatabase();
        await client.close();
    });

    it('answers a chat completion as JSON at /v1/chat/completions', async () => {
        const res = await post({ model: 'ornith:9b-q8_0', messages: [{ role: 'user', content: 'hello' }] });

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(await res.json()).toMatchObject({ object: 'chat.completion', model: 'ornith:9b-q8_0', choices: [{ message: { content: 'You said: hello' }, finish_reason: 'stop' }] });
    });

    it('lists the models at /v1/models', async () => {
        const res = await fetch(`${BASE}/models`, { headers: { authorization: `Bearer ${agentToken}` } });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ object: 'list', data: [{ id: 'ornith:9b-q8_0', object: 'model' }] });
    });

    it('streams the answer as OpenAI chunks when asked, a tool call whole at its index, then [DONE]', async () => {
        const res = await post({ model: 'ornith:9b-q8_0', stream: true, messages: [{ role: 'user', content: 'list the files' }] });

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');

        const events = (await res.text()).split('\n\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice('data: '.length));

        expect(events.at(-1)).toBe('[DONE]');

        const chunks: unknown[] = events.slice(0, -1).map((line) => JSON.parse(line));

        expect(chunks[0]).toMatchObject({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' } }] });
        expect(chunks[1]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] } }] });
        expect(chunks[2]).toMatchObject({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        expect(chunks[3]).toMatchObject({ choices: [], usage: { total_tokens: 7 } });
    });

    it('refuses a caller with no token in OpenAI\'s error shape', async () => {
        const res = await post({ model: 'ornith:9b-q8_0', messages: [{ role: 'user', content: 'hello' }] }, '');

        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: { type: 'authentication_error' } });
    });

    it('answers a path it does not serve with a 404 in OpenAI\'s error shape, and nothing at /api', async () => {
        const missing = await fetch(`${BASE}/embeddings`, { method: 'POST', headers: { authorization: `Bearer ${agentToken}` } });

        expect(missing.status).toBe(404);
        expect(await missing.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

        const underApi = await fetch(`http://openai.localhost:${API_PORT}/api/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${agentToken}` } });

        expect(underApi.status).toBe(404);
    });
});
