/**
 * A call over the api refuses a key its input does not take (boards SUR-180).
 *
 * A contract's input is a zod object, and zod drops a key it does not name without a word. So
 * `board.item_create` sent `includes` (the field is `include`) made the item with no repo, and its run
 * failed later for a reason nobody could see (11-17). An agent writes its calls from its own words, so
 * a misspelt key has to come back as an error that teaches: what was wrong, the likely right name, and
 * every name the call takes.
 *
 * Only the top level is checked, and only for an input whose JSON Schema closes it
 * (`additionalProperties: false`, what every zod object gives). An input that takes any key
 * (`additionalProperties: true`, OpenAI's chat body) is left alone. In-process callers (`ctx.call`)
 * never pass through here.
 */

/** The keys an input takes, or `undefined` when it takes any. A union takes what any of its options takes. */
export function keysTaken(schema: unknown): ReadonlySet<string> | undefined {
    if (typeof schema !== 'object' || schema === null) return undefined;

    const options = 'anyOf' in schema ? schema.anyOf : 'oneOf' in schema ? schema.oneOf : undefined;

    if (Array.isArray(options)) {
        const all = new Set<string>();

        for (const option of options) {
            const keys = keysTaken(option);

            if (keys === undefined) return undefined;

            for (const key of keys) all.add(key);
        }

        return all;
    }

    if (!('additionalProperties' in schema) || schema.additionalProperties !== false) return undefined;

    const properties = 'properties' in schema ? schema.properties : undefined;

    if (typeof properties !== 'object' || properties === null) return new Set();

    return new Set(Object.keys(properties));
}

/** How many single-letter edits turn one word into the other. */
function distance(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);

    for (let i = 1; i <= a.length; i++) {
        const current = [i];

        for (let j = 1; j <= b.length; j++) {
            const swap = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);

            current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, swap));
        }

        previous = current;
    }

    return previous[b.length] ?? 0;
}

/** The name most likely meant: a close spelling, or one that contains the other ("item" for "items"). */
export function closestKey(wrong: string, taken: Iterable<string>): string | undefined {
    const lower = wrong.toLowerCase();
    let best: { key: string; score: number } | undefined;

    for (const key of taken) {
        const other = key.toLowerCase();
        const near = distance(lower, other);
        const contains = lower.includes(other) || other.includes(lower);
        const score = contains ? Math.min(near, 1) : near;

        if (score > Math.max(2, Math.floor(other.length / 3))) continue;

        if (best === undefined || score < best.score) best = { key, score };
    }

    return best?.key;
}

/**
 * What is wrong with an input's keys, as the caller should read it, or `undefined` when every key is one
 * the call takes. `given` are keys the gateway itself put there (a route's path parameters).
 */
export function unknownKeyProblem(call: string, input: Record<string, unknown>, schema: unknown, given: Iterable<string> = []): string | undefined {
    const taken = keysTaken(schema);

    if (taken === undefined) return undefined;

    const allowed = new Set([...taken, ...given]);
    const unknown = Object.keys(input).filter((key) => !allowed.has(key));

    if (unknown.length === 0) return undefined;

    const names = [...taken];
    const each = unknown.map((key) => {
        const meant = closestKey(key, names);

        return meant === undefined ? `\`${key}\`` : `\`${key}\` (did you mean \`${meant}\`?)`;
    });
    const takes = names.length === 0 ? 'It takes no input.' : `It takes: ${names.join(', ')}.`;

    return `No ${each.join(', ')} on ${call}. ${takes}`;
}
