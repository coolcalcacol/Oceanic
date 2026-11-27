/** @module HTTPInteractions */
import { createPublicKey, verify, type KeyObject } from "node:crypto";

import { InteractionResponseTypes, InteractionTypes } from "../Constants";
import Interaction from "../structures/Interaction";

import type Client from "../Client";
import type * as Types from "../types/namespaced";

/** DER prefix that turns a raw 32-byte Ed25519 public key into an SPKI structure `node:crypto` can import. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX_REGEX = /^[\da-f]+$/i;
/** How long a timed-out interaction is remembered, so a late response call fails clearly instead of reaching the callback endpoint. Matches the interaction token's lifetime. */
const EXPIRED_RETENTION = 15 * 60 * 1000;
const DEFAULT_RESPONSE_TIMEOUT = 2500;

let lastKey: { hex: string; key: KeyObject } | undefined;

/** @hidden */
export type HTTPInteractionResponder = (response: Types.Interactions.RawHTTPInteractionResponseBody, files?: Array<Types.RequestHandler.File>) => Promise<Types.Interactions.InteractionCallbackResponse>;

/**
 * Verify the signature of an HTTP interaction request from Discord.
 * @param body The raw request body, exactly as received.
 * @param signature The value of the `X-Signature-Ed25519` header.
 * @param timestamp The value of the `X-Signature-Timestamp` header.
 * @param publicKey The application's public key, in hex.
 * @returns `true` if the signature is valid. Malformed input returns `false` rather than throwing.
 * @see [Security and Authorization](https://discord.com/developers/docs/interactions/overview#setting-up-an-endpoint-validating-security-request-headers)
 */
export function verifyInteraction(body: string | Uint8Array, signature: string, timestamp: string, publicKey: string): boolean {
    if (typeof signature !== "string" || typeof timestamp !== "string" || typeof publicKey !== "string" || (typeof body !== "string" && !(body instanceof Uint8Array))) {
        return false;
    }
    if (publicKey.length !== 64 || signature.length !== 128 || !HEX_REGEX.test(publicKey) || !HEX_REGEX.test(signature)) {
        return false;
    }
    try {
        let key: KeyObject;
        if (lastKey?.hex === publicKey) {
            key = lastKey.key;
        } else {
            key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "hex")]), format: "der", type: "spki" });
            lastKey = { hex: publicKey, key };
        }
        const message = Buffer.concat([Buffer.from(timestamp, "utf8"), typeof body === "string" ? Buffer.from(body, "utf8") : body]);
        return verify(null, message, key, Buffer.from(signature, "hex"));
    } catch {
        return false;
    }
}

/** @hidden Implementation of {@link Client#handleHTTPInteraction | Client#handleHTTPInteraction}. */
export async function handleHTTPInteraction(client: Client, request: Types.Interactions.HTTPInteractionRequest, options: Types.Interactions.HTTPInteractionOptions = {}): Promise<Types.Interactions.HTTPInteractionResponse> {
    const application = client["_application"];
    const publicKey = options.publicKey ?? (application && "verifyKey" in application && typeof application.verifyKey === "string" ? application.verifyKey : undefined);
    if (!publicKey) {
        throw new TypeError("No public key to verify HTTP interactions with. Pass the publicKey option, or enable rest mode so client.application.verifyKey is loaded.");
    }
    if (!verifyInteraction(request.body, request.signature, request.timestamp, publicKey)) {
        return { status: 401 };
    }

    let data: Types.Interactions.RawInteraction;
    try {
        data = JSON.parse(typeof request.body === "string" ? request.body : Buffer.from(request.body).toString("utf8")) as Types.Interactions.RawInteraction;
    } catch {
        return { status: 400 };
    }

    if (data.type === InteractionTypes.PING) {
        return { status: 200, body: { type: InteractionResponseTypes.PONG } };
    }

    const timeout = options.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT;
    const responders = client.rest.interactions["_httpResponders"];
    const interaction = Interaction.from(data, client);
    return new Promise((resolve) => {
        const done = (result: Types.Interactions.HTTPInteractionResponse): void => {
            clearTimeout(timer);
            responders.delete(interaction.id);
            resolve(result);
        };
        const timer = setTimeout(() => {
            responders.set(interaction.id, async () => {
                // The response method marked it acknowledged before calling the route; it never will be now.
                interaction.acknowledged = false;
                throw new Error(`The HTTP response for interaction ${interaction.id} timed out after ${timeout}ms, so it can no longer be responded to. Respond (or defer) sooner, or raise the responseTimeout option.`);
            });
            setTimeout(() => {
                responders.delete(interaction.id);
            }, EXPIRED_RETENTION).unref();
            resolve({ status: 500, error: new Error(`No initial response was made for interaction ${interaction.id} within ${timeout}ms.`) });
        }, timeout);

        responders.set(interaction.id, async (response, files) => {
            done({ status: 200, body: response, files: files && files.length !== 0 ? files : undefined });
            // Let the caller send the HTTP response before the handler continues (e.g. to editOriginal).
            await new Promise(r => setImmediate(r));
            return { interaction: { id: interaction.id, type: interaction.type } };
        });

        try {
            client.emit("interactionCreate", interaction as Types.Interactions.AnyInteractionGateway);
        } catch (err) {
            if (responders.has(interaction.id)) {
                done({ status: 500, error: err instanceof Error ? err : new Error(String(err)) });
            }
        }
    });
}
