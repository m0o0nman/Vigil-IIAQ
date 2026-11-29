const https = require("https");
const fs = require("fs");
const path = require("path");
const { performance } = require("node:perf_hooks");

const HOST = "192.168.0.108";
const PORT = 8443;
const MAX_BODY = 32768;

const connections = new Map();
let requestId = 0;

const ms = n => n.toFixed(2);
const peer = socket =>
    `${socket.remoteAddress}:${socket.remotePort}`;

function reply(res, status, data) {
    if (res.destroyed || res.writableEnded) return;

    const body = Buffer.isBuffer(data)
        ? data
        : Buffer.from(JSON.stringify(data));

    res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": body.length,
        "Cache-Control": "no-store"
    });

    res.end(body);
}

const server = https.createServer({
    key: fs.readFileSync(path.join(__dirname, "server.key")),
    cert: fs.readFileSync(path.join(__dirname, "server.crt")),
    minVersion: "TLSv1.2"
}, async (req, res) => {

    const id = ++requestId;
    const started = performance.now();

    let stage = "headers";
    let size = 0;
    let bodyMs = 0;
    let backendMs = 0;
    let responseMs = 0;

    res.once("finish", () => {
        console.log(
            `[VIGIL-GATEWAY] ID=${id}` +
            ` HTTP=${res.statusCode}` + ` Peer=${peer(req.socket)}` +
            ` InputBytes=${size}` +
            ` BodyMs=${ms(bodyMs)}` +
            ` BackendMs=${ms(backendMs)}` +
            ` ResponseMs=${ms(responseMs)}` +
            ` TotalMs=${ms(performance.now()-started)}`
        );
    });

    res.once("close", () => {
        if (!res.writableFinished) {
            console.warn(
                `[VIGIL-DISCONNECT] ID=${id}` +
                ` Stage=${stage}` +
                ` TimeMs=${ms(performance.now()-started)}`
            );
        }
    });

    if (req.method === "GET" && req.url === "/") {
        return reply(res, 200, {
            service: "VIGIL Local Gateway",
            status: "online"
        });
    }

    if (req.url !== "/api/ingest")
        return reply(res, 404, { error: "Not found" });

    if (req.method !== "POST")
        return reply(res, 405, { error: "Method not allowed" });

    const secret = req.headers["x-device-secret"];

    if (!secret || typeof secret !== "string")
        return reply(res, 401, {
            error: "Invalid device identity"
        });

    try {
        stage = "payload";
        const chunks = [];

        for await (const chunk of req) {
            size += chunk.length;

            if (size > MAX_BODY)
                return reply(res, 413, {
                    error: "Payload too large"
                });

            chunks.push(chunk);
        }

        bodyMs = performance.now() - started;

        stage = "backend";
        const backendStart = performance.now();

        const upstream = await fetch(
            "http://127.0.0.1:3000/api/ingest",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Device-Secret": secret
                },
                body: Buffer.concat(chunks),
                redirect: "error",
                signal: AbortSignal.timeout(20000)
            }
        );

        backendMs = performance.now() - backendStart;

        stage = "response";
        const responseStart = performance.now();

        const body = Buffer.from(
            await upstream.arrayBuffer()
        );

        responseMs = performance.now() - responseStart;

        reply(res, upstream.status, body);

    } catch (error) {
        console.warn(
            `[VIGIL-GATEWAY-ERROR] ID=${id}` +
            ` Stage=${stage}` +
            ` Name=${error.name}` +
            ` Code=${error.cause?.code || error.code || "NA"}` +
            ` TimeMs=${ms(performance.now()-started)}`
        );

        if (!res.headersSent) {
            reply(res, 502, {
                error: "Local backend unavailable"
            });
        } else {
            res.destroy();
        }
    }
});

server.on("connection", socket => {
    const key = peer(socket);
    const entry = { started: performance.now() };

    connections.set(key, entry);

    socket.once("close", () => {
        if (connections.get(key) === entry)
            connections.delete(key);
    });
});

server.on("secureConnection", socket => {
    const entry = connections.get(peer(socket));

    console.log(
        `[VIGIL-TLS] Peer=${peer(socket)}` +
        ` Protocol=${socket.getProtocol()}` +
        ` HandshakeMs=${entry
            ? ms(performance.now()-entry.started)
            : "NA"}` +
        ` Reused=${socket.isSessionReused()}`
    );
});

server.on("tlsClientError", (error, socket) => {
    console.warn(
        `[VIGIL-TLS-ERROR] Peer=${peer(socket)}` +
        ` Code=${error.code || "NA"}` +
        ` Name=${error.name}`
    );
});

server.keepAliveTimeout = 30000;
server.headersTimeout = 60000;

server.listen(PORT, HOST, () => {
    console.log("========================================");
    console.log(" VIGIL INSTRUMENTED HTTPS GATEWAY");
    console.log(" https://" + HOST + ":" + PORT);
    console.log(" Backend: http://127.0.0.1:3000");
    console.log(" Status: ONLINE");
    console.log("========================================");
});