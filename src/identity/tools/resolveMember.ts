import { MeshError, resolveCallerTenant } from '@flybyme/mesh';
import type { IServiceContext } from '@flybyme/mesh';

import type { ResolveMemberInput, ResolveMemberOutput } from '../contracts/identity.contract.js';

/**
 * identity.membership.resolve_member: who some accounts are, for a member of the caller's organization. Each id is
 * looked up among the organization's memberships (the scoped collection: the caller's organization only); only for one
 * found there is its account read, and of it only its name and kind, and a person's email. An id that is no member here
 * is said to be missing, and nothing more. A caller who is no member is refused, as identity.people refuses.
 */
export async function resolveMember(input: ResolveMemberInput, ctx: IServiceContext): Promise<ResolveMemberOutput> {
    const callerId = ctx.meta?.user?.id ?? '';

    if (callerId === '') throw new MeshError({ message: 'No caller.', code: 'UNAUTHENTICATED', status: 401 });

    const organizationId = resolveCallerTenant(ctx);
    const memberships = ctx.db('identity.membership');
    const caller = await memberships.findOne({ query: { organizationId, userId: callerId } });

    if (caller === undefined) throw new MeshError({ message: 'Only the organization\'s own members may ask who its members are.', code: 'FORBIDDEN', status: 403 });

    const asked = [...new Set(input.userIds)];
    const found = await Promise.all(asked.map(async (userId) => {
        const membership = await memberships.findOne({ query: { organizationId, userId } });

        if (membership === undefined) return { userId, member: undefined };

        const user = await ctx.db('identity.user').resolve({ id: userId });

        if (user === undefined) return { userId, member: undefined };

        const kind = user.kind === 'agent' ? 'agent' : 'person';

        return {
            userId,
            member: {
                userId,
                name: user.displayName,
                kind,
                role: membership.roleKey,
                joinedAt: membership.joinedAt,
                ...(kind === 'person' ? { email: user.email } : {}),
            } satisfies ResolveMemberOutput['members'][number],
        };
    }));

    return {
        members: found.flatMap((f) => (f.member === undefined ? [] : [f.member])),
        missing: found.filter((f) => f.member === undefined).map((f) => f.userId),
    };
}
