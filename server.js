const fs = require("fs");
const express = require("express");
const apn = require("@parse/node-apn");

const app = express();
const providers = new Map();
let apnsConfigurationStatus;

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const host = process.env.HOST ?? "0.0.0.0";
const payloadLimit = process.env.PAYLOAD_LIMIT ?? "16kb";
const payloadMaxBytes = Number.parseInt(process.env.APNS_PAYLOAD_MAX_BYTES ?? "4096", 10);
const fallbackLocKey = process.env.APNS_FALLBACK_LOC_KEY ?? "apns-default-message";
const defaultSound = process.env.APNS_DEFAULT_SOUND ?? "default";
const logFullDeviceTokens = isEnabled(process.env.LOG_FULL_DEVICE_TOKENS);

app.use("/push", preserveWebPushContentEncoding, express.raw({ type: "*/*", limit: payloadLimit }));

app.get("/", (_req, res) => {
    const configurationStatus = getApnsConfigurationStatus();
    res.status(200).json({
        status: "ok",
        service: "Vernissage Relay",
        apnsConfigured: configurationStatus.configured
    });
});

app.get("/health", (_req, res) => {
    const configurationStatus = getApnsConfigurationStatus();
    res.status(configurationStatus.configured ? 200 : 503).json({
        status: configurationStatus.configured ? "ok" : "configurationInvalid",
        service: "Vernissage Relay",
        apnsConfigured: configurationStatus.configured,
        configurationError: configurationStatus.error
    });
});

app.post([
    "/push/:environment/:deviceToken",
    "/push/:environment/:deviceToken/:subscriptionId"
], async (req, res) => {
    try {
        const environment = normalizeEnvironment(req.params.environment);
        const deviceToken = normalizeDeviceToken(req.params.deviceToken);
        const subscriptionId = req.params.subscriptionId;

        if (!environment) {
            return res.status(400).json({ error: "Unsupported APNs environment." });
        }

        if (!deviceToken) {
            return res.status(400).json({ error: "Invalid APNs device token." });
        }

        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: "Missing WebPush request body." });
        }

        const notification = createApnsNotification(req, subscriptionId);
        const payloadBytes = Buffer.byteLength(notification.compile(), "utf8");
        if (payloadBytes > payloadMaxBytes) {
            console.warn(`[Relay] Refused oversized payload (${payloadBytes} bytes) for token ${deviceTokenLogValue(deviceToken)}.`);
            return res.status(413).json({ error: "APNs payload is too large." });
        }

        const provider = providerForEnvironment(environment);
        const result = await provider.send(notification, deviceToken);

        if (result.sent?.length > 0) {
            console.info(`[Relay] Forwarded WebPush to APNs (${environment.name}) for token ${deviceTokenLogValue(deviceToken)}.`);
            return res.status(201).json({ success: true });
        }

        const failures = normalizeFailures(result.failed);
        const status = responseStatusForFailures(failures);
        console.warn(`[Relay] APNs rejected notification (${environment.name}) for token ${deviceTokenLogValue(deviceToken)}: ${JSON.stringify(failures)}.`);

        return res.status(status).json({
            success: false,
            failures
        });
    } catch (error) {
        console.error("[Relay] Unexpected error while forwarding notification.", error);
        return res.status(500).json({ error: "Unexpected relay error." });
    }
});

function createApnsNotification(req, subscriptionId) {
    const contentEncoding = req.webPushContentEncoding ?? req.get("Content-Encoding") ?? "aes128gcm";
    const encryptionParameters = parseHeaderParameters(req.get("Encryption"));
    const cryptoKeyParameters = parseHeaderParameters(req.get("Crypto-Key"));

    const payload = {
        e: contentEncoding,
        m: toBase64Url(req.body)
    };

    if (encryptionParameters.salt) {
        payload.s = encryptionParameters.salt;
    }

    if (cryptoKeyParameters.dh) {
        payload.k = cryptoKeyParameters.dh;
    }

    if (subscriptionId) {
        payload.i = subscriptionId;
    }

    const notification = new apn.Notification();
    notification.topic = requireEnvironmentValue("APNS_TOPIC");
    notification.pushType = "alert";
    notification.mutableContent = 1;
    notification.alert = { "loc-key": fallbackLocKey };
    notification.payload = payload;
    notification.expiry = expiryFromTTL(req.get("TTL"));
    notification.priority = priorityFromUrgency(req.get("Urgency"));

    const collapseId = collapseIdFromTopic(req.get("Topic"));
    if (collapseId) {
        notification.collapseId = collapseId;
    }

    if (defaultSound.toLowerCase() !== "none") {
        notification.sound = defaultSound;
    }

    return notification;
}

function preserveWebPushContentEncoding(req, _res, next) {
    const contentEncoding = req.headers["content-encoding"];
    if (contentEncoding) {
        req.webPushContentEncoding = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
        req.headers["content-encoding"] = "identity";
    }

    next();
}

function providerForEnvironment(environment) {
    const key = environment.production ? "production" : "development";
    const existingProvider = providers.get(key);
    if (existingProvider) {
        return existingProvider;
    }

    const provider = new apn.Provider({
        token: {
            key: readApnsAuthKey(),
            keyId: requireEnvironmentValue("APNS_KEY_ID"),
            teamId: requireEnvironmentValue("APPLE_TEAM_ID")
        },
        production: environment.production
    });

    providers.set(key, provider);
    return provider;
}

function readApnsAuthKey() {
    if (process.env.APNS_AUTH_KEY_BASE64) {
        return Buffer.from(process.env.APNS_AUTH_KEY_BASE64, "base64").toString("utf8");
    }

    if (process.env.APNS_AUTH_KEY_PATH) {
        return fs.readFileSync(process.env.APNS_AUTH_KEY_PATH, "utf8");
    }

    if (process.env.APNS_AUTH_KEY) {
        return process.env.APNS_AUTH_KEY.replace(/\\n/g, "\n");
    }

    throw new Error("Missing APNS_AUTH_KEY, APNS_AUTH_KEY_BASE64, or APNS_AUTH_KEY_PATH.");
}

function isApnsConfigured() {
    return getApnsConfigurationStatus().configured;
}

function getApnsConfigurationStatus() {
    if (apnsConfigurationStatus) {
        return apnsConfigurationStatus;
    }

    const missingVariables = [
        "APNS_TOPIC",
        "APNS_KEY_ID",
        "APPLE_TEAM_ID"
    ].filter((name) => !process.env[name]);

    if (!process.env.APNS_AUTH_KEY && !process.env.APNS_AUTH_KEY_BASE64 && !process.env.APNS_AUTH_KEY_PATH) {
        missingVariables.push("APNS_AUTH_KEY, APNS_AUTH_KEY_BASE64, or APNS_AUTH_KEY_PATH");
    }

    if (missingVariables.length > 0) {
        apnsConfigurationStatus = {
            configured: false,
            error: `Missing environment variable: ${missingVariables.join(", ")}.`
        };
        return apnsConfigurationStatus;
    }

    try {
        const provider = new apn.Provider({
            token: {
                key: readApnsAuthKey(),
                keyId: requireEnvironmentValue("APNS_KEY_ID"),
                teamId: requireEnvironmentValue("APPLE_TEAM_ID")
            },
            production: false
        });
        provider.shutdown();

        apnsConfigurationStatus = { configured: true };
    } catch (error) {
        console.error("[Relay] Invalid APNs configuration.", error);
        apnsConfigurationStatus = {
            configured: false,
            error: "APNs provider credentials could not be loaded or parsed."
        };
    }

    return apnsConfigurationStatus;
}

function requireEnvironmentValue(name) {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Missing ${name} environment variable.`);
    }

    return value;
}

function normalizeEnvironment(value) {
    const normalizedValue = value?.toLowerCase();
    if (normalizedValue === "production") {
        return { name: "production", production: true };
    }

    if (normalizedValue === "development" || normalizedValue === "sandbox") {
        return { name: "development", production: false };
    }

    return undefined;
}

function normalizeDeviceToken(value) {
    const normalizedValue = value?.replace(/[<>\s]/g, "").toLowerCase();
    if (!normalizedValue || !/^[a-f0-9]{32,256}$/.test(normalizedValue)) {
        return undefined;
    }

    return normalizedValue;
}

function parseHeaderParameters(value) {
    if (!value) {
        return {};
    }

    return value
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .reduce((parameters, part) => {
            const separatorIndex = part.indexOf("=");
            if (separatorIndex === -1) {
                return parameters;
            }

            const key = part.slice(0, separatorIndex).trim();
            const parameterValue = part.slice(separatorIndex + 1).trim().replace(/^"|"$/g, "");
            if (key && parameterValue) {
                parameters[key] = parameterValue;
            }

            return parameters;
        }, {});
}

function toBase64Url(buffer) {
    return Buffer
        .from(buffer)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

function expiryFromTTL(value) {
    const ttl = Number.parseInt(value ?? "2419200", 10);
    if (!Number.isFinite(ttl) || ttl < 0) {
        return Math.floor(Date.now() / 1000) + 2419200;
    }

    return Math.floor(Date.now() / 1000) + ttl;
}

function priorityFromUrgency(value) {
    const urgency = value?.toLowerCase();
    return urgency === "very-low" || urgency === "low" ? 5 : 10;
}

function collapseIdFromTopic(value) {
    if (!value) {
        return undefined;
    }

    const trimmedValue = value.trim();
    if (!trimmedValue) {
        return undefined;
    }

    return trimmedValue.length <= 64 ? trimmedValue : trimmedValue.slice(0, 64);
}

function normalizeFailures(failures) {
    return (failures ?? []).map((failure) => ({
        status: failure.status,
        reason: failure.response?.reason ?? failure.error?.message ?? "unknown"
    }));
}

function responseStatusForFailures(failures) {
    if (failures.some((failure) => ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"].includes(failure.reason))) {
        return 410;
    }

    if (failures.some((failure) => failure.status >= 400 && failure.status < 500)) {
        return 400;
    }

    return 424;
}

function maskToken(token) {
    if (token.length <= 12) {
        return "[redacted]";
    }

    return `${token.slice(0, 6)}...${token.slice(-6)}`;
}

function deviceTokenLogValue(token) {
    if (!logFullDeviceTokens) {
        return maskToken(token);
    }

    return `${maskToken(token)} (deviceToken=${token})`;
}

function isEnabled(value) {
    return ["1", "true", "yes", "on"].includes(value?.toLowerCase());
}

function shutdownProviders() {
    for (const provider of providers.values()) {
        provider.shutdown();
    }
}

function startServer() {
    process.on("SIGTERM", () => {
        shutdownProviders();
        process.exit(0);
    });

    process.on("SIGINT", () => {
        shutdownProviders();
        process.exit(0);
    });

    return app.listen(port, host, () => {
        console.log(`Vernissage Relay started on ${host}:${port}.`);
    });
}

if (require.main === module) {
    startServer();
}

module.exports = {
    app,
    startServer
};
