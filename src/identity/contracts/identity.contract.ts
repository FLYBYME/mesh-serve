import { defineContract, z } from '@flybyme/mesh';

export const whoamiInputSchema = z.object({}).describe('No input; the caller is read from the ticket');

export const whoamiOutputSchema = z.object({
    userId: z.string().describe('The caller\'s id'),
    email: z.string().describe('The caller\'s email'),
    displayName: z.string().describe('The caller\'s display name'),
    emailVerified: z.boolean().describe('Whether the account proved it reads its address (identity.user.verify_complete); until then it cannot invite anyone'),
    roles: z.array(z.string()).describe('Cluster-scoped roles held directly on the account'),
    organizations: z.array(z.object({
        organizationId: z.string().describe('The organization\'s id'),
        name: z.string().describe('The organization\'s display name'),
        slug: z.string().describe('The organization\'s slug, fixed when it was made; the platform\'s own is "platform" -- a page tells it by this, never by its name'),
        roleKey: z.string().describe('The caller\'s role in this organization'),
    })).describe('Every organization the caller belongs to, and their role in each'),
}).describe('Who the caller is');

export const whoamiContract = defineContract({
    domain: 'identity',
    action: 'whoami',
    description: 'Who the caller is, and which organizations they belong to.',
    inputSchema: whoamiInputSchema,
    outputSchema: whoamiOutputSchema,
    rest: { method: 'GET', path: '/identity/whoami' },
    dependencies: ['identity.user', 'identity.membership', 'identity.organization'],
    visibility: 'public',
    filePath: 'src/identity/tools/whoami.ts', concurrency: 'on-demand', permissions: [],
    print: (o) => `${o.displayName} <${o.email}>`,
});

export type WhoamiInput = z.infer<typeof whoamiContract.inputSchema>;
export type WhoamiOutput = z.infer<typeof whoamiContract.outputSchema>;

export const peopleInputSchema = z.object({}).describe('No input; the organization is the caller\'s');

export const peopleOutputSchema = z.object({
    people: z.array(z.object({
        id: z.string().describe('Their user id'),
        name: z.string().describe('Their display name'),
        email: z.string(),
        role: z.string().describe('Their role in this organization'),
    })).describe('Everyone in the caller\'s organization, by name'),
}).describe('The people in the caller\'s organization');

/**
 * The people a member works with, by name: what a member may know of the others in their own
 * organization (to assign work, to see who changed something). identity.user.list is the operator's,
 * across every organization; this is one organization's, for its members (11-12, boards).
 */
export const peopleContract = defineContract({
    domain: 'identity',
    action: 'people',
    description: 'The people in your organization: each one\'s name, email and role.',
    inputSchema: peopleInputSchema,
    outputSchema: peopleOutputSchema,
    rest: { method: 'GET', path: '/identity/people' },
    dependencies: ['identity.user', 'identity.membership'],
    visibility: 'public',
    filePath: 'src/identity/tools/people.ts', concurrency: 'on-demand', permissions: ['member'],
    print: (o) => o.people.map((p) => `${p.name} <${p.email}>  ${p.role}`).join('\n'),
});

export type PeopleInput = z.infer<typeof peopleContract.inputSchema>;
export type PeopleOutput = z.infer<typeof peopleContract.outputSchema>;

export const resolveMemberInputSchema = z.object({
    userIds: z.array(z.string().min(1)).min(1).max(100).describe('The accounts to say, by user id: a message\'s mentions, a record\'s author'),
}).describe('Who these accounts are, in your organization');

export const resolveMemberOutputSchema = z.object({
    members: z.array(z.object({
        userId: z.string(),
        name: z.string().describe('Their display name'),
        kind: z.enum(['person', 'agent']).describe('An agent account (identity.agent.ensure, or hired on a board), or a person'),
        role: z.string().describe('Their role in this organization: owner, admin, member, agent'),
        joinedAt: z.coerce.date(),
        email: z.string().optional().describe('A person\'s; an agent has none worth saying'),
    })).describe('Each one asked for that is a member here, in the order asked'),
    missing: z.array(z.string()).describe('The ids asked for that are no member of this organization: nothing more is said of them'),
});

/**
 * Who some accounts are (12-10, the owner: "identity.membership.resolveMember should be a contract"): a member asks of
 * the ids a record carries (a message's mentions, its author) and is told each one's name, whether it is an agent, and
 * its role, for those in their own organization only. A membership alone carries only a user id; the user collection
 * is every account on the platform and is never read by members.
 */
export const resolveMemberContract = defineContract({
    domain: 'identity.membership',
    action: 'resolve_member',
    description: 'Who these accounts are in your organization, by user id: each one\'s name, whether it is an agent or a person, its role, and a person\'s email. Ids that are no member here are listed as missing.',
    inputSchema: resolveMemberInputSchema,
    outputSchema: resolveMemberOutputSchema,
    rest: { method: 'POST', path: '/identity/memberships/resolve' },
    dependencies: ['identity.user', 'identity.membership'],
    visibility: 'public',
    filePath: 'src/identity/tools/resolveMember.ts', concurrency: 'on-demand', permissions: ['member'],
    print: (o) => [...o.members.map((m) => `${m.name}  ${m.kind}  ${m.role}`), ...o.missing.map((id) => `${id}  not a member`)].join('\n'),
});

export type ResolveMemberInput = z.infer<typeof resolveMemberContract.inputSchema>;
export type ResolveMemberOutput = z.infer<typeof resolveMemberContract.outputSchema>;

export const permitsInputSchema = z.object({
    userId: z.string().min(1).describe('The account making the call'),
    contract: z.string().min(1).describe('The contract key being called, e.g. serve.expose.create'),
    organizationId: z.string().optional().describe('The organization this call is happening in, if any -- account roles are king: an org-scoped role only ever comes from identity.membership, and can never stand in for a global one'),
}).describe('Whether this account may call a contract, in this organization context; roles are resolved fresh, never trusted from a caller-supplied list');

export const permitsOutputSchema = z.object({
    permitted: z.boolean().describe('True only on an explicit grant; anything else is a refusal'),
}).describe('Whether the call is permitted');

export const permitsContract = defineContract({
    domain: 'identity',
    action: 'permits',
    description: 'Whether this account may call a contract, in this organization.',
    inputSchema: permitsInputSchema,
    outputSchema: permitsOutputSchema,
    rest: { method: 'POST', path: '/identity/permits' },
    dependencies: ['identity.role', 'identity.membership', 'identity.user'],
    filePath: 'src/identity/tools/permits.ts', concurrency: 'on-demand', permissions: [],
    print: (o) => (o.permitted ? 'permitted' : 'denied'),
});

export type PermitsInput = z.infer<typeof permitsContract.inputSchema>;
export type PermitsOutput = z.infer<typeof permitsContract.outputSchema>;

export const hasRoleInputSchema = z.object({
    userId: z.string().min(1).describe('The account to check'),
    role: z.string().min(1).describe('The role key required'),
    organizationId: z.string().optional().describe('The organization this call is happening in, if any'),
}).describe('Whether this account effectively holds a role, in this organization context');

export const hasRoleOutputSchema = z.object({
    granted: z.boolean().describe('True if the account holds this role directly or via same-scope inheritance'),
}).describe('Whether the role is held');

export const hasRoleContract = defineContract({
    domain: 'identity',
    action: 'hasRole',
    description: 'Whether this account effectively holds a role, in this organization.',
    inputSchema: hasRoleInputSchema,
    outputSchema: hasRoleOutputSchema,
    rest: { method: 'POST', path: '/identity/hasRole' },
    dependencies: ['identity.role', 'identity.membership', 'identity.user'],
    filePath: 'src/identity/tools/hasRole.ts', concurrency: 'on-demand', permissions: [],
    print: (o) => (o.granted ? 'granted' : 'denied'),
});

export type HasRoleInput = z.infer<typeof hasRoleContract.inputSchema>;
export type HasRoleOutput = z.infer<typeof hasRoleContract.outputSchema>;
