import { resolveCallerTenant, type IServiceContext } from '@flybyme/mesh';

import type { AgentRemoveInput, AgentRemoveOutput } from '../contracts/agent.contract.js';
import { agentEmail } from './ensureAgent.js';
import { remove as removeUser } from './removeUser.js';

/** identity.agent.remove -- one of the caller's organization's agents deleted (contracts/agent.contract.ts). */
export async function remove(input: AgentRemoveInput, ctx: IServiceContext): Promise<AgentRemoveOutput> {
    const organizationId = resolveCallerTenant(ctx);

    // Its address names its organization, and its record says whose it is: another organization's agent is never found.
    const user = await ctx.db('identity.user').findOne({ query: { email: agentEmail(organizationId, input.name) } });
    if (user === undefined || user.kind !== 'agent' || user.agentOf !== organizationId) {
        return { removed: false, name: input.name, memberships: 0, apiTokens: 0 };
    }

    const done = await removeUser({ userId: user.id }, ctx);

    return { removed: true, name: input.name, email: done.email, memberships: done.memberships, apiTokens: done.apiTokens };
}
