/** @module RatelimitStore */
import SequentialBucket from "./SequentialBucket";

import type * as Types from "../types/namespaced";

/**
 * A per-route ratelimit bucket.
 *
 * {@link SequentialBucket} satisfies this, and is what the default store uses.
 * The interface exists so that a store can supply something else — for example
 * a bucket backed by shared state, so that several processes running one bot
 * do not each track their own limits and collectively exceed Discord's.
 */
export interface RatelimitBucket {
    /** The maximum number of requests allowed in the current window. */
    limit: number;
    /** The number of requests remaining in the current window. */
    remaining: number;
    /** The time, in ms since the epoch, at which the current window resets. */
    reset: number;
    /**
     * Add a request to the queue. `func` is called with a callback that must be
     * invoked when the request has finished.
     * @param func The function to queue.
     * @param priority If true, the item is added to the front of the queue.
     */
    queue(func: (cb: () => void) => unknown, priority?: boolean): void;
}

/**
 * Where ratelimit state lives.
 *
 * The default is {@link MemoryRatelimitStore}, which keeps everything in the
 * process exactly as it always has. Supplying your own is what allows several
 * processes to share one view of Discord's limits.
 */
export interface RatelimitStore {
    /** Whether authenticated requests are currently globally blocked. */
    readonly globalBlocked: boolean;
    /**
     * Block all authenticated requests until the global ratelimit expires.
     * @param retryAfter How long to block for, in milliseconds.
     */
    blockGlobal(retryAfter: number): void;
    /**
     * Get the bucket for a route, creating it if it does not yet exist.
     * @param route The route, as returned by the request handler's route parser.
     */
    getBucket(route: string): RatelimitBucket;
    /**
     * Queue a callback to run once the global block lifts. Only called while
     * {@link RatelimitStore.globalBlocked} is true.
     * @param func The function to run.
     * @param priority If true, the item is added to the front of the queue.
     */
    whenGlobalUnblocked(func: () => void, priority?: boolean): void;
}

/**
 * The default store: one {@link SequentialBucket} per route, held in this
 * process. This is the behaviour Oceanic has always had, and it is what you get
 * if you configure nothing.
 */
export class MemoryRatelimitStore implements RatelimitStore {
    private _globalBlocked = false;
    private _latencyRef: Types.RequestHandler.LatencyRef;
    private _readyQueue: Array<() => void> = [];
    /** The buckets, by route. */
    buckets: Record<string, SequentialBucket> = {};
    constructor(latencyRef: Types.RequestHandler.LatencyRef) {
        this._latencyRef = latencyRef;
    }

    get globalBlocked(): boolean {
        return this._globalBlocked;
    }

    private globalUnblock(): void {
        this._globalBlocked = false;
        while (this._readyQueue.length !== 0) {
            this._readyQueue.shift()!();
        }
    }

    blockGlobal(retryAfter: number): void {
        this._globalBlocked = true;
        setTimeout(this.globalUnblock.bind(this), retryAfter || 1);
    }

    getBucket(route: string): SequentialBucket {
        return this.buckets[route] ??= new SequentialBucket(1, this._latencyRef);
    }

    whenGlobalUnblocked(func: () => void, priority = false): void {
        if (priority) {
            this._readyQueue.unshift(func);
        } else {
            this._readyQueue.push(func);
        }
    }
}
