/**
 * identity.membership.resolve_member: who some accounts are, by user id, for a member of the caller's own organization
 * only: name, person or agent, role, and a person's email; ids that are no member there are only listed as missing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoClient } from 'mongodb';
import { BrokerModule, DatabaseModule, Logger, LogLevel, MeshApp, PlacementRegistry, RegistryModule } from '@flybyme/mesh';
import type { IServiceBroker } from '@flybyme/mesh';

import { resolveHandler } from '../src/catalog/methods/resolveHandler.js';
import '../src/identity/contracts/user.contract.js';
import '../src/identity/contracts/organization.contract.js';
import '../src/identity/contracts/membership.contract.js';
import '../src/identity/contracts/role.contract.js';
import '../src/identity/contracts/identity.contract.js';

const DB_NAME = 'mesh-serve-resolve-member-integration-test';

const as = (userId: string, organizationId: string): { meta: { user: { id: string; tenant_id: string; organizationId: string } } } =>
    ({ meta: { user: { id: userId, tenant_id: organizationId, organizationId } } });

describe('identity.membership.resolve_member', () => {
    let app: MeshApp;
    let broker: IServiceBroker;
    const ids: Record<string, string> = {};
    const id = (key: string): string => ids[key] ?? '';

    beforeAll(async () => {
        const uri = process.env.MONGODB_URI ?? 'mongodb://localhost:27017';
        const client = new MongoClient(uri);
        await client.connect();
        await client.db(DB_NAME).dropDatabase();
        await client.close();

        app = new MeshApp({ nodeID: 'resolve-member-node', logger: new Logger(LogLevel.ERROR) });
        app.use(new RegistryModule({ implementation: PlacementRegistry }));
        app.use(new DatabaseModule({ uri, dbName: DB_NAME }));
        app.use(new BrokerModule());
        await app.start();
        broker = app.getProvider<IServiceBroker>('broker');

        await broker.loadDomain('identity', {}, { resolve: resolveHandler });
        await broker.call('identity.role.ensureBuiltins', {});

        for (const { key, name } of [{ key: 'ann', name: 'Ann Lee' }, { key: 'cat', name: 'Cat Day' }]) {
            ids[key] = (await broker.call('identity.user.create', { email: `${key}@members.invalid`, displayName: name, passwordHash: 'x', roles: [], provisional: false })).id;
        }

        ids['orgA'] = (await broker.call('identity.organization.create', { slug: 'org-a', name: 'A', ownerId: id('ann') })).id;
        ids['orgB'] = (await broker.call('identity.organization.create', { slug: 'org-b', name: 'B', ownerId: id('cat') })).id;

        // An agent hired in A: an agent account, a member there.
        ids['peggy'] = (await broker.call('identity.user.create', { email: `hire-peggy@${id('orgA')}.agents.invalid`, displayName: 'Peggy', roles: [], kind: 'agent', agentOf: id('orgA') })).id;
        await broker.call('identity.membership.create', { userId: id('peggy'), organizationId: id('orgA'), roleKey: 'member', joinedAt: new Date() }, as(id('peggy'), id('orgA')));
    }, 40000);

    afterAll(async () => {
        await app.stop();
        const client = new MongoClient(process.env.MONGODB_URI ?? 'mongodb://localhost:27017');
        await client.connect();
        await client.db(DB_NAME).dropDatabase();
        await client.close();
    });

    it('says who each member asked for is: name, agent or person, role, and a person\'s email only', async () => {
        const answer = await broker.call('identity.membership.resolve_member', { userIds: [id('peggy'), id('ann'), id('peggy')] }, as(id('ann'), id('orgA')));

        expect(answer.members).toEqual([
            { userId: id('peggy'), name: 'Peggy', kind: 'agent', role: 'member', joinedAt: expect.any(Date) },
            { userId: id('ann'), name: 'Ann Lee', kind: 'person', role: 'owner', joinedAt: expect.any(Date), email: 'ann@members.invalid' },
        ]);
        expect(answer.missing).toEqual([]);
    });

    it('says nothing of an account that is no member of the caller\'s organization, only that it is missing', async () => {
        const answer = await broker.call('identity.membership.resolve_member', { userIds: [id('cat'), 'no-such-user'] }, as(id('ann'), id('orgA')));

        expect(answer).toEqual({ members: [], missing: [id('cat'), 'no-such-user'] });
    });

    it('refuses a caller who is no member of the organization', async () => {
        await expect(broker.call('identity.membership.resolve_member', { userIds: [id('ann')] }, as(id('cat'), id('orgA')))).rejects.toThrow(/own members/);
    });
});
