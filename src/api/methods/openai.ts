/**
 * An api whose protocol is `openai` (SUR-92): its rows' REST paths served as they are, with no
 * /api before them (an OpenAI client's base URL ends in /v1, and it asks /v1/chat/completions), its
 * errors in OpenAI's shape, and a chat completion asked for as a stream sent back as OpenAI's
 * server-sent chunks. What the service answers is already OpenAI's JSON; only how it is written
 * differs. The service answers whole: the stream is that answer, in the chunks a client reads.
 */

/** OpenAI's error body: what its SDKs read a failure's message from. */
export function openaiError(status: number, message: string): { error: { message: string; type: string; code: string | null } } {
    let type = 'server_error';

    if (status === 400 || status === 404 || status === 409 || status === 413 || status === 422) type = 'invalid_request_error';
    else if (status === 401) type = 'authentication_error';
    else if (status === 403) type = 'permission_error';
    else if (status === 429) type = 'rate_limit_error';

    return { error: { message, type, code: null } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One server-sent event's lines: `data: <json>` and the blank line that ends it. */
export function sseData(value: unknown): string {
    return `data: ${JSON.stringify(value)}\n\n`;
}

/** The line that ends an OpenAI stream. */
export const SSE_DONE = 'data: [DONE]\n\n';

/**
 * A whole chat completion as the chunks a streaming client reads: the role and the content, each
 * tool call whole at its index, then the finish reason and the usage. Not a chat completion (some
 * other answer): nothing, and the caller writes it as JSON.
 */
export function completionChunks(result: unknown): string[] | undefined {
    if (!isRecord(result) || result['object'] !== 'chat.completion' || !Array.isArray(result['choices'])) return undefined;

    const base = { id: result['id'], object: 'chat.completion.chunk', created: result['created'], model: result['model'] };
    const chunks: string[] = [];

    for (const choice of result['choices']) {
        if (!isRecord(choice) || !isRecord(choice['message'])) continue;

        const message = choice['message'];
        const index = typeof choice['index'] === 'number' ? choice['index'] : 0;
        const content = typeof message['content'] === 'string' ? message['content'] : '';
        const calls = Array.isArray(message['tool_calls']) ? message['tool_calls'] : [];

        chunks.push(sseData({ ...base, choices: [{ index, delta: { role: 'assistant', content }, finish_reason: null }] }));

        calls.forEach((call, at) => {
            if (!isRecord(call)) return;

            chunks.push(sseData({ ...base, choices: [{ index, delta: { tool_calls: [{ index: at, id: call['id'], type: 'function', function: call['function'] }] }, finish_reason: null }] }));
        });

        chunks.push(sseData({ ...base, choices: [{ index, delta: {}, finish_reason: choice['finish_reason'] ?? 'stop' }] }));
    }

    if (result['usage'] !== undefined) chunks.push(sseData({ ...base, choices: [], usage: result['usage'] }));

    chunks.push(SSE_DONE);

    return chunks;
}
