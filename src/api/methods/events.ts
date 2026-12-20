import type http from 'node:http';

import { scopeOfOccurrence } from '@flybyme/mesh';
import type { IServiceBroker } from '@flybyme/mesh';

/**
 * `/events`: an api's exposed events, streamed to a subscriber as Server-Sent Events.
 *
 * Restored from the stream mesh-serve had before the Sep 11 rebuild (`49442ca`, removed in
 * `c68e4c0`), keeping the rule it was built around: **an event that cannot be scoped is delivered
 * to nobody.** Which scope an event belongs to comes from its definition (mesh `core/EventScope`),
 * never from the api's own record; a payload that disagrees with its definition goes to nobody,
 * operators included -- the version before that one read a disagreement as "send to everybody" and
 * put one organization's data on every connected browser.
 *
 * **An organization's events go only to streams for that organization**, operators included
 * (owner, 2026-12-20). An operator's stream used to get every organization's: a console viewing
 * Peera showed another organization's builds arriving live, and a test stream got a customer's
 * wiki page, its whole text, from an organization the operator was no member of. A call never let
 * an operator read across organizations; now the stream doesn't either.
 *
 * The one exception is the platform's own business: an event only an operator may receive at all
 * (its gate names `operator` -- a customer's part failing, a server's status) still reaches an
 * operator from every organization, or the operator pages would not see a customer's app crash.
 * Nothing a member can receive is such an event, so no organization's own data crosses.
 *
 * The wire format is what mesh-web's `net/eventsource.ts` reads: `event: <name>` + one JSON `data:`
 * line per event, `:` comments as keep-alives, and a refusal as a non-2xx with the reason as text.
 */

/** Who is listening, as delivery needs to know them. */
export interface Subscriber {
    /** The organization this subscription is for -- the api's own tenant. */
    readonly scope: string;
    /**
     * Only for an operator: the operator-only events it gets from every organization (those whose
     * gate names `operator`). Every other event is its scope's alone.
     */
    readonly everyOrganization?: ReadonlySet<string>;
    /** A part session's own fields (optional, only for a session). */
    readonly fields?: Record<string, string>;
}

export type Delivery =
    | { readonly deliver: true }
    | { readonly deliver: false; readonly reason: 'unscopable' | 'out-of-scope' };

export function decideDelivery(name: string, payload: unknown, subscriber: Subscriber): Delivery {
    const occurrence = scopeOfOccurrence(name, payload);
    if (occurrence === undefined) {
        return { deliver: false, reason: 'unscopable' };
    }

    const inScope = 'global' in occurrence
        || occurrence.scope === subscriber.scope
        || (subscriber.everyOrganization?.has(name) ?? false);
    if (inScope === false) {
        return { deliver: false, reason: 'out-of-scope' };
    }

    if (subscriber.fields !== undefined) {
        if (typeof payload !== 'object' || payload === null) {
            return { deliver: false, reason: 'out-of-scope' };
        }

        for (const [key, value] of Object.entries(subscriber.fields)) {
            const actual = Reflect.get(payload, key);
            if (actual !== value) {
                return { deliver: false, reason: 'out-of-scope' };
            }
        }
    }

    return { deliver: true };
}

/** An event this subscription will not receive, and why -- sent before anything else. */
export interface Omitted {
    readonly name: string;
    readonly reason: string;
}

export const DEFAULT_HEARTBEAT_MS = 20_000;

/**
 * What one stream may hold written but not yet taken by its reader. A reader that stops reading (a
 * page left open behind a proxy that never closed it) made every event pile up in the api's memory:
 * edge1 grew 100 MB an hour on 2026-10-08. 1 MiB is thousands of events -- far more than a reader
 * that is reading ever leaves waiting -- and past it the stream is dropped; the page reconnects.
 */
export const MAX_UNSENT_BYTES = 1024 * 1024;

export interface StreamOptions {
    readonly res: http.ServerResponse;
    readonly events: readonly string[];
    readonly omitted: readonly Omitted[];
    readonly subscriber: Subscriber;
    readonly hub: Pick<EventHub, 'subscribe'>;
    readonly heartbeatMs?: number;
    readonly maxUnsentBytes?: number;
    /** Re-resolves the subscriber each heartbeat; `undefined` means the credential is no longer valid. */
    readonly recheck: () => Promise<Subscriber | undefined>;
}

/**
 * Opens one subscription on `res` and keeps it until the client leaves or its credential stops
 * validating. Everything about the connection lives here; which events and for whom was decided
 * by the caller.
 */
export function openStream(options: StreamOptions): { close(reason?: string): void } {
    const { res, hub } = options;
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    let subscriber = options.subscriber;
    let closed = false;
    let id = 0;

    res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        // A proxy that buffers this delivers a subscription in one lump when it ends -- which is
        // never -- so the stream would look hung while working perfectly.
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
    });
    // Before any event: a client's `open` fires on the first byte, so a quiet stream must still send one.
    res.write(': open\n\n');

    const send = (event: string, data: unknown): void => {
        if (closed) return;
        id += 1;
        res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

        // A reader that is not reading: dropped, which frees what waits for it and its subscriptions.
        if (res.writableLength > (options.maxUnsentBytes ?? MAX_UNSENT_BYTES)) {
            close();
            res.destroy();
        }
    };

    // Before anything is delivered, so a client knows what it will never hear on this connection.
    if (options.omitted.length > 0) send('subscription.omitted', { events: options.omitted });

    const unsubscribes = options.events.map((name) => hub.subscribe(name, (payload) => {
        if (decideDelivery(name, payload, subscriber).deliver) send(name, payload);
    }));

    const close = (reason?: string): void => {
        if (closed) return;
        if (reason !== undefined) send('subscription.closed', { reason });
        closed = true;
        clearInterval(timer);
        for (const unsubscribe of unsubscribes) unsubscribe();
        res.end();
    };

    const timer = setInterval(() => {
        if (closed) return;
        res.write(': keepalive\n\n');
        void options.recheck().then((current) => {
            if (closed) return;
            if (current === undefined) {
                close('the credential is no longer valid');
                return;
            }
            // Not only whether they are still someone, but who: a membership or an operator role can
            // end under a live stream, and delivery follows the current answer.
            subscriber = current;
        }).catch(() => {
            // A failed recheck is the identity service being unwell, not a revocation. Closing every
            // stream on a blip would turn a small outage into a stampede of reconnects.
        });
    }, heartbeatMs);
    timer.unref();

    // A client that went away, or a proxy that gave up. Nothing to report; just stop.
    res.on('close', () => close());

    return { close };
}

/**
 * One broker subscription per event name, shared by every open stream that wants it, and removed
 * when the last one closes. `broker.on` is a plain local listener, so this takes nothing from
 * anyone else subscribed to the same event (a part's own handlers, a projection).
 */
export class EventHub {
    private readonly listeners = new Map<string, { readonly off: () => void; readonly fns: Set<(payload: unknown) => void> }>();

    constructor(private readonly broker: IServiceBroker) {}

    public subscribe(name: string, fn: (payload: unknown) => void): () => void {
        let entry = this.listeners.get(name);
        if (entry === undefined) {
            const fns = new Set<(payload: unknown) => void>();
            const off = this.broker.subscribe(name, (payload) => {
                for (const listener of fns) listener(payload);
            });
            entry = { off, fns };
            this.listeners.set(name, entry);
        }
        entry.fns.add(fn);

        return () => {
            const current = this.listeners.get(name);
            if (current === undefined) return;
            current.fns.delete(fn);
            if (current.fns.size === 0) {
                current.off();
                this.listeners.delete(name);
            }
        };
    }

    /** How many event names currently hold a broker subscription -- for tests. */
    public get size(): number {
        return this.listeners.size;
    }
}
