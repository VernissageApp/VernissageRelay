const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

const { app } = require("../server");

test("accepts aes128gcm as WebPush payload encoding metadata", async () => {
    const server = http.createServer(app);
    await listen(server);

    try {
        const body = Buffer.from("encrypted payload");
        const response = await post(server, "/push/invalid/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", body, {
            "Content-Type": "application/octet-stream",
            "Content-Encoding": "aes128gcm",
            "Content-Length": body.length
        });

        assert.equal(response.statusCode, 400);
        assert.match(response.body, /Unsupported APNs environment/);
    } finally {
        await close(server);
    }
});

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });
}

function close(server) {
    return new Promise((resolve, reject) => {
        server.close((error) => {
            if (error) {
                reject(error);
                return;
            }

            resolve();
        });
    });
}

function post(server, path, body, headers) {
    const { port } = server.address();

    return new Promise((resolve, reject) => {
        const request = http.request({
            hostname: "127.0.0.1",
            method: "POST",
            path,
            port,
            headers
        }, (response) => {
            const chunks = [];

            response.on("data", (chunk) => {
                chunks.push(chunk);
            });

            response.on("end", () => {
                resolve({
                    statusCode: response.statusCode,
                    body: Buffer.concat(chunks).toString("utf8")
                });
            });
        });

        request.on("error", reject);
        request.end(body);
    });
}
