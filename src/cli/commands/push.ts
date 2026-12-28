import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { Command as CommanderCommand } from 'commander';
import { z } from '@flybyme/mesh';

import { BaseCommand } from '../core/BaseCommand.js';
import { ApiError, callApi, describeApi } from '../core/apiClient.js';
import { isLive, readSession } from '../core/session.js';
import { artifactFolder } from '../../catalog/methods/artifacts.js';
import { buildPart, buildService, type BuiltOutput } from '../../catalog/methods/build.js';
import { newUploadId, sendFile } from '../../catalog/methods/importPieces.js';
import type { ImportFinishInput } from '../../catalog/contracts/artifact.contract.js';
import type { ExposureDescriptor } from '../../api/methods/descriptor.js';

const run = promisify(execFile);

/** Where a job finds its mesh: the api's origin and an api token issued on it (identity.apiToken.issue). */
const API_ENV = 'MESH_API';
const TOKEN_ENV = 'MESH_TOKEN';

const pushInputSchema = z.object({
    part: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/, 'A part key, like platform/notes'),
    kind: z.enum(['service', 'application']),
    entry: z.string().min(1),
    path: z.string().min(1),
    external: z.array(z.string()),
    site: z.string().regex(/^[a-z0-9.-]+$/).optional(),
});
type PushInput = z.infer<typeof pushInputSchema>;

const Row = z.object({ id: z.string() });
const PartRow = Row.extend({ key: z.string(), kind: z.string() });
const SiteRow = Row.extend({ host: z.string(), application: z.string() });
const ArtifactRow = Row.extend({ status: z.string(), hash: z.string().optional() });
const Held = z.object({ status: z.literal('held') });

/** The calls push makes that a token's call is held on: allowed once per organization (serve.hold.allow). */
export const PUSH_CALLS = ['serve.artifact.import_piece', 'serve.artifact.import_finish', 'serve.composition.compose', 'serve.cdn.deploy'] as const;

interface Target {
    readonly apiUrl: string;
    readonly token: string;
    readonly descriptor: ExposureDescriptor;
}

/** MESH_API and MESH_TOKEN when a job sets them; else the signed-in session. */
async function target(): Promise<Target> {
    const fromEnv = process.env[API_ENV];
    const tokenEnv = process.env[TOKEN_ENV];
    if (fromEnv !== undefined && fromEnv !== '') {
        if (tokenEnv === undefined || tokenEnv === '') throw new Error(`${API_ENV} is set but ${TOKEN_ENV} is not: a job pushes with an api token of the mesh it names.`);

        const apiUrl = /^https?:\/\//.test(fromEnv) ? fromEnv : `https://${fromEnv}`;

        return { apiUrl, token: tokenEnv, descriptor: await describeApi(apiUrl) };
    }

    const session = await readSession();
    if (session.apiUrl === undefined || session.token === undefined || !isLive(session)) {
        throw new Error(`No live session: run \`mesh-serve login\`, or set ${API_ENV} and ${TOKEN_ENV}.`);
    }

    return { apiUrl: session.apiUrl, token: session.token, descriptor: await describeApi(session.apiUrl) };
}

/** One call by its key, its answer read with `schema`. */
async function ask<S extends z.ZodTypeAny>(t: Target, key: string, input: Record<string, unknown>, schema: S): Promise<z.infer<S>> {
    const call = t.descriptor.calls.find((c) => c.key === key);
    if (call === undefined) throw new Error(`"${key}" is not exposed on ${t.descriptor.host}: push needs it.`);

    const raw = await callApi(t.apiUrl, call, input, t.token);

    // A destructive call made with an api token waits for a person (a 202 with the hold): nothing was done. 12-28 the
    // first pushes read the hold's id as the build's and said "pinned" while nothing was stored.
    if (Held.safeParse(raw).success) {
        throw new Error(`${key} was held for a person's decision, not run: allow ${PUSH_CALLS.join(', ')} for this organization's tokens (serve.hold.allow) for jobs to push.`);
    }

    const answer = schema.safeParse(raw);
    if (!answer.success) throw new Error(`${key} answered what push cannot read: ${answer.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);

    return answer.data;
}

/** This checkout's HEAD, refused when the tree has changes: a build is of a commit, never of what is lying around. */
async function head(): Promise<string> {
    const { stdout: status } = await run('git', ['status', '--porcelain', '--untracked-files=no']);
    if (status.trim() !== '') throw new Error('This checkout has changes: commit them, then push the commit.');

    const { stdout } = await run('git', ['rev-parse', 'HEAD']);

    return stdout.trim();
}

/**
 * The build in the store as import_finish takes it: every file sent in pieces (import_piece), then brought in as
 * a successful build of the part, pinned.
 */
async function hand(t: Target, partId: string, commit: string, built: BuiltOutput): Promise<z.infer<typeof ArtifactRow>> {
    const source = artifactFolder(built.hash);
    const uploadId = newUploadId();
    const files: ImportFinishInput['files'] = [];

    for (const asset of built.assets) {
        const content = await fs.readFile(path.join(source, ...asset.url.split('/')));
        files.push(await sendFile(uploadId, asset.url, content, (piece) => ask(t, 'serve.artifact.import_piece', { ...piece }, z.unknown())));
    }

    return ask(t, 'serve.artifact.import_finish', {
        uploadId, partId, ref: commit, commit, hash: built.hash, wants: built.wants, pin: true, files,
    }, ArtifactRow);
}

/**
 * The site's next release from the build just pinned: the composition keyed by the part is composed, and the site
 * that serves that part moves to it. Both are found, never made: set up once, by an operator.
 */
async function release(t: Target, input: PushInput, host: string): Promise<string> {
    const site = await ask(t, 'serve.cdn.find_one', { query: { host } }, SiteRow.optional().nullable());
    if (site === undefined || site === null) throw new Error(`No site "${host}" on ${t.descriptor.host}.`);
    if (site.application !== input.part) throw new Error(`The site "${host}" serves "${site.application}", not "${input.part}".`);

    const composition = await ask(t, 'serve.composition.find_one', { query: { key: input.part } }, Row.optional().nullable());
    if (composition === undefined || composition === null) throw new Error(`No composition "${input.part}" for the site "${host}".`);

    const composed = await ask(t, 'serve.composition.compose', { id: composition.id }, Row);
    await ask(t, 'serve.cdn.deploy', { siteId: site.id, releaseId: composed.id }, z.unknown());

    return composed.id;
}

export async function push(input: PushInput, say: (line: string) => void): Promise<void> {
    const t = await target();
    const commit = await head();
    say(`> ${input.part} at ${commit.slice(0, 8)}, onto ${t.descriptor.host}`);

    const part = await ask(t, 'serve.part.find_one', { query: { key: input.part } }, PartRow.optional().nullable());
    if (part === undefined || part === null) throw new Error(`No part "${input.part}" on ${t.descriptor.host}: an operator makes it once (serve.part.create).`);
    if (part.kind !== input.kind) throw new Error(`"${input.part}" is a ${part.kind} part, not ${input.kind}.`);

    // The builder keys its checkouts by the repo's id; this folder, by its path, stands in for one.
    const folder = process.cwd();
    const repo = { id: `push-${crypto.createHash('sha256').update(folder).digest('hex').slice(0, 16)}`, url: folder };
    const where = { path: input.path, entryPoint: input.entry };
    const built = input.kind === 'service' ? await buildService(where, repo, commit) : await buildPart(where, repo, commit, input.external);
    say(`  built ${built.hash.slice(0, 12)} (${built.assets.length} files)`);

    const artifact = await hand(t, part.id, commit, built);
    say(`  ${input.part} pinned to ${artifact.id}${input.kind === 'service' ? ': the mesh restarts it on this build' : ''}`);

    if (input.site !== undefined) {
        const releaseId = await release(t, input, input.site);
        say(`  ${input.site} serves release ${releaseId}`);
    }
}

/**
 * Builds this checkout's commit and puts it on a mesh: what a team's deploy job runs (owner 12-27: the repo does
 * not run the server; the normal deploy workflow deploys the part to its mesh). The build is made here and sent, so
 * the mesh never clones the repo and needs no credential for it.
 */
export class PushCommand extends BaseCommand {
    public readonly name = 'push';
    public readonly description = `Build this checkout's commit and deploy it to a mesh: the session's, or ${API_ENV} with ${TOKEN_ENV}`;

    public register(program: CommanderCommand): void {
        program.command(this.name).description(this.description)
            .requiredOption('--part <key>', 'The part this is a build of, e.g. platform/notes')
            .requiredOption('--kind <kind>', 'service or application')
            .option('--entry <path>', 'Its entry point (default: src/register.ts for a service, src/index.ts for an application)')
            .option('--path <dir>', 'Its folder inside the repo', '.')
            .option('--external <specifiers...>', 'An application: other parts\' imports left out of it', ['@flybyme/mesh-web'])
            .option('--site <host>', 'An application: the site that serves it, moved to the new release')
            .action(async (opts: { part: string; kind: string; entry?: string; path: string; external: string[]; site?: string }) => {
                const entry = opts.entry ?? (opts.kind === 'service' ? 'src/register.ts' : 'src/index.ts');
                const parsed = pushInputSchema.safeParse({ ...opts, entry });
                if (!parsed.success) {
                    this.logger.error(parsed.error.issues.map((i) => `--${i.path.join('.')}: ${i.message}`).join('\n'));
                    process.exitCode = 1;
                    return;
                }
                await this.execute(parsed.data);
            });
    }

    protected async execute(input: PushInput): Promise<void> {
        try {
            await push(input, (line) => console.log(line));
        } catch (err) {
            this.logger.error(err instanceof ApiError || err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
        }
    }
}
