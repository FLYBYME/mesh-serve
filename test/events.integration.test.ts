/**
 * `/api/events` over real HTTP: an api's exposed events, streamed as Server-Sent Events.
 *
 * The rule under test is the one the first version of this stream (removed in the Sep 11 rebuild)
 * was built on: an event that cannot be scoped is delivered to nobody, and a subscription that
 * could never deliver is refused with its reasons rather than accepted and left silent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoClient } from 'mongodb';
import {
    BrokerModule, DatabaseModule, defaultPrint, defineContract, defineEvent, JSONSerializer, Logger, LogLevel, MeshApp, NetworkModule,
    PlacementRegistry, RegistryModule, z,
} from '@flybyme/mesh';
import type { IServiceBroker } from '@flybyme/mesh';
import { WSTransport } from '@flybyme/mesh/node';

import { CATALOG_DOMAINS } from '../src/catalog/domains.js';
import { resolveHandler } from '../src/catalog/methods/resolveHandler.js';
import '../src/catalog/contracts/repo.contract.js';
import '../src/catalog/contracts/part.contract.js';
import '../src/catalog/contracts/composition.contract.js';
import '../src/catalog/contracts/artifact.contract.js';
import '../src/catalog/contracts/release.contract.js';
import '../src/catalog/contracts/corePart.contract.js';
import '../src/identity/contracts/user.contract.js';
import '../src/identity/contracts/organization.contract.js';
import '../src/identity/contracts/membership.contract.js';
import '../src/identity/contracts/role.contract.js';
import '../src/identity/contracts/ticket.contract.js';
import '../src/identity/contracts/apiToken.contract.js';
import '../src/identity/contracts/identity.contract.js';
import '../src/api/contracts/api.contract.js';
import '../src/api/contracts/expose.contract.js';
import '../src/api/contracts/want.contract.js';
import '../src/api/contracts/generateClient.contract.js';
import { hashPassword } from '../src/identity/methods/hash.js';
import { ensureBootstrapApi } from '../src/api/ensureBootstrapApi.js';

const DB_NAME = 'mesh-serve-events-integration-test';
const WS_PORT = 16562;
const API_PORT = 15562;
const ORIGIN = `http://api.localhost:${API_PORT}`;
const PASSWORD = 'a-real-operator-password-12';

// An event whose author never said who it belongs to -- it must never be streamable.
defineEvent('eventstest.unscoped', z.object({ n: z.number() }));

// An event of this test's own that declares no gate, so its row is the whole gate under test:
// serve.part.* declare ['operator'] since 10-11, which a public row cannot lower.
const startedEvent = defineEvent('eventstest.started', z.object({
    tenantId: z.string(), partId: z.string(), key: z.string(), nodeID: z.string(),
}), { scopedBy: 'tenantId' });

const sessionReplySchema = z.object({
    valid: z.boolean(),
    role: z.string().optional(),
    subjectId: z.string().optional(),
    organizationId: z.string().optional(),
    fields: z.record(z.string(), z.string()).optional(),
});
type SessionReply = z.infer<typeof sessionReplySchema>;

const sessionValidateContract = (domain: string) => defineContract({
    domain,
    action: 'session_validate',
    description: `test: a ${domain} session`,
    inputSchema: z.object({ token: z.string() }),
    outputSchema: sessionReplySchema,
    rest: { method: 'POST', path: `/${domain}/session_validate` },
    filePath: 'test/events.integration.test.ts',
    concurrency: 'on-demand',
    permissions: [],
    visibility: 'internal',
    print: defaultPrint,
});

declare global {
    interface IServiceToolRegistry {
        'partsession.session_validate': { params: { token: string }; returns: SessionReply };
    }
}

const boxedEvent = defineEvent('eventstest.boxed', z.object({
    tenantId: z.string(),
    box: z.string().optional(),
}), { scopedBy: 'tenantId', permissions: ['partsession'] });

const memberOnlyEvent = defineEvent('eventstest.memberonly', z.object({
    tenantId: z.string(),
}), { scopedBy: 'tenantId', permissions: ['member'] });

declare module '@flybyme/mesh' {
    interface EventRegistry {
        'eventstest.started': z.infer<typeof startedEvent.schema>;
        'eventstest.boxed': z.infer<typeof boxedEvent.schema>;
        'eventstest.memberonly': z.infer<typeof memberOnlyEvent.schema>;
    }
}

/** One open subscription: collects the raw stream until told what to wait for. */
interface Subscription {
    readonly status: number;
    readonly body: string;
    waitFor(text: string, ms?: number): Promise<string>;
    received(): string;
    close(): void;
}

async function subscribe(query: string, token?: string): Promise<Subscription> {
    const controller = new AbortController();
    const res = await fetch(`${ORIGIN}/api/events${query}`, {
        headers: token !== undefined ? { authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
    });
    if (!res.ok || res.body === null) {
        const body = await res.text();
        return { status: res.status, body, waitFor: async () => '', received: () => '', close: () => {} };
    }

    let text = '';
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) return;
                text += decoder.decode(value, { stream: true });
            }
        } catch {
            // Aborted by close().
        }
    })();

    return {
        status: res.status,
        body: '',
        async waitFor(expected, ms = 2000) {
            const until = Date.now() + ms;
            while (!text.includes(expected)) {
                if (Date.now() > until) throw new Error(`stream never contained ${JSON.stringify(expected)}; got:\n${text}`);
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            return text;
        },
        received: () => text,
        close: () => controller.abort(),
    };
}

const settle = (ms = 200): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('/api/events', () => {
    let app: MeshApp;
    let broker: IServiceBroker;
    let operatorToken = '';
    let memberToken = '';
    let apiId = '';
    let orgId = '';

    beforeAll(async () => {
        const uri = process.env.MONGODB_URI ?? 'mongodb://localhost:27017';
        const client = new MongoClient(uri);
        await client.connect();
        await client.db(DB_NAME).dropDatabase();
        await client.close();

        process.env.API_PORT = String(API_PORT);

        app = new MeshApp({ nodeID: 'events-node', logger: new Logger(LogLevel.ERROR) });
        app.use(new RegistryModule({ implementation: PlacementRegistry }));
        app.use(new NetworkModule({ transports: [new WSTransport(new JSONSerializer(), WS_PORT, '127.0.0.1')] }));
        app.use(new DatabaseModule({ uri, dbName: DB_NAME }));
        app.use(new BrokerModule());
        await app.start();
        broker = app.getProvider<IServiceBroker>('broker');

        for (const domain of CATALOG_DOMAINS) await broker.loadDomain(domain, {}, { resolve: resolveHandler });
        await broker.loadDomain('identity', {}, { resolve: resolveHandler });
        await broker.loadDomain('serve.api', {}, { resolve: resolveHandler });
        await broker.loadDomain('serve.expose', {}, { resolve: resolveHandler });

        await broker.call('identity.role.ensureBuiltins', {});

        await broker.call('identity.role.create', {
            key: 'partsession',
            name: 'Part Session',
            scope: 'organization',
            builtin: false,
            inherits: [],
            permissions: [],
        });

        const operator = await broker.call('identity.user.create', {
            email: 'op@events.invalid', displayName: 'Op', passwordHash: await hashPassword(PASSWORD),
            roles: ['operator'], provisional: false,
        });
        const org = await broker.call('identity.organization.create', { slug: 'platform', name: 'Platform', ownerId: operator.id });
        orgId = org.id;
        await ensureBootstrapApi(broker);
        const api = await broker.call('serve.api.resolveByHost', { apiHost: 'api.localhost' });
        if (api === undefined) throw new Error('bootstrap api was not created');
        apiId = api.id;

        const member = await broker.call('identity.user.create', {
            email: 'member@events.invalid', displayName: 'Member', passwordHash: await hashPassword(PASSWORD),
            roles: [], provisional: false,
        });
        await broker.call('identity.membership.create', {
            userId: member.id, organizationId: org.id, roleKey: 'member', joinedAt: new Date(),
        }, { meta: { user: { id: member.id, tenant_id: '', organizationId: org.id } } });

        const meta = { meta: { tenant_id: org.id } };
        await broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'serve.part.failed', role: 'operator' }, meta);
        await broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'eventstest.started', public: true }, meta);
        await broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'eventstest.boxed', role: 'partsession' }, meta);
        await broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'eventstest.memberonly', role: 'member' }, meta);

        broker.registerContract(sessionValidateContract('partsession'), async (input) => {
            if (input.token === 'token-box-a') {
                return {
                    valid: true,
                    role: 'partsession',
                    subjectId: 'sub-a',
                    organizationId: org.id,
                    fields: { box: 'a' },
                };
            }

            if (input.token === 'token-box-b') {
                return {
                    valid: true,
                    role: 'partsession',
                    subjectId: 'sub-b',
                    organizationId: org.id,
                    fields: { box: 'b' },
                };
            }

            return { valid: false };
        });

        for (const [email, target] of [['op@events.invalid', 'operator'], ['member@events.invalid', 'member']] as const) {
            const res = await fetch(`${ORIGIN}/api/identity/ticket`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ email, password: PASSWORD }),
            });
            const ticket = await res.json() as { token: string };
            if (target === 'operator') operatorToken = ticket.token; else memberToken = ticket.token;
        }
    }, 40000);

    afterAll(async () => {
        await app.stop();
        const client = new MongoClient(process.env.MONGODB_URI ?? 'mongodb://localhost:27017');
        await client.connect();
        await client.db(DB_NAME).dropDatabase();
        await client.close();
    });

    const lifecycle = (tenantId: string, key: string): { tenantId: string; partId: string; key: string; nodeID: string } =>
        ({ tenantId, partId: `p-${key}`, key, nodeID: 'events-node' });

    it('refuses to expose an event nobody could ever be sent, and says why', async () => {
        const meta = { meta: { tenant_id: orgId } };
        await expect(broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'eventstest.unscoped' }, meta))
            .rejects.toThrow(/declares no scopedBy/);
        await expect(broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'nobody.defines.this' }, meta))
            .rejects.toThrow(/no module loaded on this node defines it/);
    });

    it('advertises its events, with their gates, in the descriptor', async () => {
        const descriptor = await (await fetch(`${ORIGIN}/api/_describe`)).json() as { events: unknown[]; calls: Array<{ key: string }> };
        // Its two rows, among the events the bootstrap api streams by their definitions' gates.
        // Each with its payload described, so a client types what it receives (10-23).
        expect(descriptor.events).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'serve.part.failed', gate: { kind: 'role', role: 'operator' }, payload: expect.objectContaining({ type: 'object' }) }),
            expect.objectContaining({ name: 'eventstest.started', payload: expect.objectContaining({ type: 'object' }) }),
        ]));
        // An event row is never routed as a call.
        expect(descriptor.calls.map((call) => call.key)).not.toContain('serve.part.failed');
    });

    // An operator-only event is the platform's own business: an operator gets it from every organization.
    it('streams to an operator every tenant\'s operator-only events', async () => {
        const stream = await subscribe('?events=serve.part.failed', operatorToken);
        expect(stream.status).toBe(200);
        await stream.waitFor(': open');

        broker.emit('serve.part.failed', { ...lifecycle(orgId, 'mine'), error: 'boom' });
        broker.emit('serve.part.failed', { ...lifecycle('another-org', 'theirs'), error: 'bang' });

        const text = await stream.waitFor('"key":"theirs"');
        expect(text).toContain('event: serve.part.failed');
        expect(text).toContain('"key":"mine"');
        stream.close();
    });

    // 2026-12-20: an operator's console viewing one organization got another's wiki page, its whole
    // text. An event a member can receive is its organization's alone, operators included.
    it('streams to an operator only its own organization\'s member events', async () => {
        const stream = await subscribe('?events=eventstest.started', operatorToken);
        expect(stream.status).toBe(200);
        await stream.waitFor(': open');

        broker.emit('eventstest.started', lifecycle('another-org', 'not-the-operators'));
        broker.emit('eventstest.started', lifecycle(orgId, 'the-operators'));

        await stream.waitFor('"key":"the-operators"');
        await settle();
        expect(stream.received()).not.toContain('not-the-operators');
        stream.close();
    });

    it('streams to a member only their own organization\'s events, and names what it left out', async () => {
        const stream = await subscribe('', memberToken);
        expect(stream.status).toBe(200);
        await stream.waitFor('event: subscription.omitted');
        expect(stream.received()).toContain('requires role \\"operator\\"');

        broker.emit('eventstest.started', lifecycle('another-org', 'not-yours'));
        broker.emit('eventstest.started', lifecycle(orgId, 'yours'));

        await stream.waitFor('"key":"yours"');
        await settle();
        expect(stream.received()).not.toContain('not-yours');
        stream.close();
    });

    it('says when a signed-in caller\'s stream opens and when it ends, once each, for "online" (boards SUR-178)', async () => {
        const said: { event: string; payload: { tenantId: string; userId: string; host: string; stream: string } }[] = [];
        const offs = [
            broker.on('serve.stream.opened', (payload) => { said.push({ event: 'opened', payload }); }),
            broker.on('serve.stream.closed', (payload) => { said.push({ event: 'closed', payload }); }),
        ];

        // Streams of earlier tests may still be ending: this one is followed by its own id.
        const stream = await subscribe('', memberToken);
        await stream.waitFor(': open');
        await vi.waitFor(() => expect(said.filter((s) => s.event === 'opened')).toHaveLength(1));

        const opened = said.find((s) => s.event === 'opened')?.payload;
        const mine = (): string[] => said.filter((s) => s.payload.stream === opened?.stream).map((s) => s.event);
        expect(opened).toMatchObject({ tenantId: orgId, host: 'api.localhost' });
        expect(opened?.userId).not.toBe('');
        expect(opened?.stream).toMatch(/^[0-9a-f-]{36}$/);
        expect(mine()).toEqual(['opened']);

        stream.close();
        await vi.waitFor(() => expect(mine()).toEqual(['opened', 'closed']));
        expect(said.find((s) => s.event === 'closed' && s.payload.stream === opened?.stream)?.payload).toEqual(opened);

        // Nobody signed in is nobody: an anonymous stream says nothing.
        const before = said.filter((s) => s.event === 'opened').length;
        const anonymous = await subscribe('?events=eventstest.started');
        await anonymous.waitFor(': open');
        await settle();
        anonymous.close();
        await settle();
        expect(said.filter((s) => s.event === 'opened')).toHaveLength(before);

        for (const off of offs) off();
    });

    it('refuses outright a subscription that could never deliver anything', async () => {
        const member = await subscribe('?events=serve.part.failed', memberToken);
        expect(member.status).toBe(403);
        expect(member.body).toMatch(/requires role \\?"operator\\?"/);

        const anonymous = await subscribe('?events=serve.part.failed');
        expect(anonymous.status).toBe(401);

        const unknown = await subscribe('?events=nothing.here', operatorToken);
        expect(unknown.status).toBe(403);
        expect(unknown.body).toContain('not streamed on this api');
    });

    it('delivers an event with no readable scope to nobody, operator included', async () => {
        const stream = await subscribe('?events=eventstest.started', operatorToken);
        await stream.waitFor(': open');

        // The definition says tenantId; this payload has none. A disagreement means nobody.
        broker.emit('eventstest.started', { partId: 'p-x', key: 'no-tenant', nodeID: 'events-node', tenantId: '' });
        broker.emit('eventstest.started', lifecycle(orgId, 'after'));

        await stream.waitFor('"key":"after"');
        expect(stream.received()).not.toContain('no-tenant');
        stream.close();
    });

    it('streams an event with box: a only to the session with box: a, and one with no box to neither', async () => {
        const streamA = await subscribe('?events=eventstest.boxed', 'token-box-a');

        expect(streamA.status).toBe(200);

        await streamA.waitFor(': open');

        const streamB = await subscribe('?events=eventstest.boxed', 'token-box-b');

        expect(streamB.status).toBe(200);

        await streamB.waitFor(': open');

        broker.emit('eventstest.boxed', { tenantId: orgId, box: 'a' });

        await streamA.waitFor('"box":"a"');

        await settle();

        expect(streamB.received()).not.toContain('"box":"a"');

        broker.emit('eventstest.boxed', { tenantId: orgId });

        broker.emit('eventstest.boxed', { tenantId: orgId, box: 'b' });

        await streamB.waitFor('"box":"b"');

        await settle();

        expect(streamA.received()).not.toContain('"box":"b"');

        expect(streamA.received()).not.toContain(`{"tenantId":"${orgId}"}`);

        expect(streamB.received()).not.toContain(`{"tenantId":"${orgId}"}`);

        streamA.close();

        streamB.close();
    });

    it('refuses a session an event gated on a role it does not have, and on operator', async () => {
        const onOperator = await subscribe('?events=serve.part.failed', 'token-box-a');

        expect(onOperator.status).toBe(403);

        expect(onOperator.body).toMatch(/requires role \\?"operator\\?"/);

        const onMember = await subscribe('?events=eventstest.memberonly', 'token-box-a');

        expect(onMember.status).toBe(403);

        expect(onMember.body).toMatch(/requires role \\?"member\\?"/);
    });

    // Last: it exposes more events, which the tests above list exactly.
    it('asks identity once per role, not once per event, before the stream opens', async () => {
        const meta = { meta: { tenant_id: orgId } };
        await broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'serve.part.stopped', role: 'operator' }, meta);
        await broker.call('serve.expose.add', { apiId, kind: 'event', contract: 'serve.part.updated', role: 'operator' }, meta);

        const call = broker.call.bind(broker);
        let asked = 0;
        const spy = vi.spyOn(broker, 'call').mockImplementation(((action: string, ...rest: unknown[]) => {
            if (action === 'identity.hasRole') asked++;
            return (call as (a: string, ...r: unknown[]) => unknown)(action, ...rest);
        }) as typeof broker.call);
        try {
            // Three operator-gated events, one public; and whether the subscriber is an operator.
            // At most once: the answer may still be kept from the tests above.
            const stream = await subscribe('', operatorToken);
            await stream.waitFor(': open');
            expect(asked).toBeLessThanOrEqual(1);
            // The two rows exposed a moment ago are streamed at once: adding them cleared the
            // exposure the gateway had kept.
            broker.emit('serve.part.stopped', lifecycle(orgId, 'just-exposed'));
            await stream.waitFor('"key":"just-exposed"');
            stream.close();
        } finally {
            spy.mockRestore();
        }
    });

    it('reuses who the caller is and what they hold: a second call asks identity nothing', async () => {
        const whoami = (): Promise<Response> => fetch(`${ORIGIN}/api/identity/whoami`, { headers: { authorization: `Bearer ${operatorToken}` } });
        expect((await whoami()).status).toBe(200);

        const call = broker.call.bind(broker);
        const asked: string[] = [];
        const spy = vi.spyOn(broker, 'call').mockImplementation(((action: string, ...rest: unknown[]) => {
            asked.push(action);
            return (call as (a: string, ...r: unknown[]) => unknown)(action, ...rest);
        }) as typeof broker.call);
        // The gateway calls the exposed contract itself by name (callNamed, mesh v4.12).
        const callNamed = broker.callNamed.bind(broker);
        const namedSpy = vi.spyOn(broker, 'callNamed').mockImplementation((action, params, options) => {
            asked.push(action);
            return callNamed(action, params, options);
        });
        try {
            expect((await whoami()).status).toBe(200);
            expect(asked.filter((a) => a.startsWith('identity.ticket') || a.startsWith('identity.apiToken') || a === 'identity.hasRole'
                || a.startsWith('serve.api') || a.startsWith('serve.expose'))).toEqual([]);
            expect(asked).toContain('identity.whoami');
        } finally {
            spy.mockRestore();
            namedSpy.mockRestore();
        }
    });

    // Last: it ends the member's ticket.
    it('forgets a signed-out ticket at once, not after the moment it is kept', async () => {
        // Sign-out is exposed by the bootstrap api itself since 10-10 (public, as issue and renew).
        const whoami = (): Promise<Response> => fetch(`${ORIGIN}/api/identity/whoami`, { headers: { authorization: `Bearer ${memberToken}` } });
        expect((await whoami()).status).toBe(200);
        const out = await fetch(`${ORIGIN}/api/identity/signOut`, {
            method: 'POST', headers: { authorization: `Bearer ${memberToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ token: memberToken }),
        });
        expect(out.status).toBe(200);
        expect((await whoami()).status).not.toBe(200);
    });
});
