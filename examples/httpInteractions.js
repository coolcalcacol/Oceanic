// Receive interactions over HTTP (your application's Interactions Endpoint URL) instead of the gateway.
const { Client, InteractionTypes } = require("oceanic.js");
const { createServer } = require("node:http");

const client = new Client({
    // The token is still needed for anything after the initial response (editOriginal, followups, other REST calls).
    auth: "Bot [TOKEN]"
});

// The same listener works for gateway and HTTP interactions.
client.on("interactionCreate", async(interaction) => {
    if (interaction.type === InteractionTypes.APPLICATION_COMMAND && interaction.data.name === "slow") {
        // Over HTTP, the first response (here, the defer) becomes the body of the HTTP response.
        await interaction.defer();
        await new Promise(resolve => setTimeout(resolve, 5000));
        // Later calls go over REST as normal.
        await interaction.editOriginal({ content: "Done!" });
    } else if (interaction.type === InteractionTypes.APPLICATION_COMMAND) {
        await interaction.createMessage({ content: "Pong!" });
    }
});

const server = createServer((req, res) => {
    if (req.method !== "POST") {
        return res.writeHead(405).end();
    }
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async() => {
        const result = await client.handleHTTPInteraction({
            body:      Buffer.concat(chunks), // the raw body: do not parse and re-serialize it
            signature: req.headers["x-signature-ed25519"],
            timestamp: req.headers["x-signature-timestamp"]
        }, {
            // Optional when the client is in rest mode (await client.restMode()), which loads client.application.verifyKey.
            publicKey: "[PUBLIC KEY]"
        });

        if (result.error) {
            console.error(result.error);
        }

        if (!result.body) {
            return res.writeHead(result.status).end();
        }

        if (result.files) {
            // Responses with files are multipart: payload_json plus one part per file.
            const form = new FormData();
            form.set("payload_json", JSON.stringify(result.body));
            // Same part names Oceanic's RequestHandler uses for REST uploads.
            let index = 0;
            for (const file of result.files) {
                index = file.index ?? index + 1;
                form.set(file.field ?? `files[${index}]`, new Blob([file.contents]), file.name);
            }
            const multipart = new Response(form);
            res.writeHead(result.status, { "Content-Type": multipart.headers.get("Content-Type") });
            return res.end(Buffer.from(await multipart.arrayBuffer()));
        }

        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
    });
});

server.listen(8080, () => console.log("Listening on port 8080"));
