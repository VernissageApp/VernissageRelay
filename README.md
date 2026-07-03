# Vernissage Relay

[![Node.js 20](https://img.shields.io/badge/Node.js-20-5FA04E.svg?style=flat)](https://nodejs.org/)
[![Platforms macOS | Linux | Windows](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-lightgray.svg?style=flat)](https://nodejs.org/)

Small HTTP service used by **Vernissage Mobile** to relay encrypted WebPush notifications to Apple's Push Notification service.

The service is designed for native iOS clients that register themselves in Vernissage Server as normal WebPush subscribers. Vernissage Server and Vernissage Push do not need Apple credentials and do not need a separate APNs-specific subscription model. They keep sending regular WebPush messages to the subscription endpoint. When that endpoint points to Vernissage Relay, this service forwards the encrypted payload to APNs.

This design is inspired by WebPush-to-APNs relays used by Mastodon clients, including `metatext-apns` and `toot-relay`.

## Highlights

- Simple Express-based service with a single write endpoint: `POST /push/:environment/:deviceToken`
- Stateless design: APNs device tokens are carried in the WebPush endpoint URL
- No database and no user/account storage
- The relay does not decrypt WebPush payloads
- Encrypted WebPush payloads are forwarded through APNs custom payload fields
- Suitable for local development, Docker deployments, and Fly.io-style hosting

## How It Fits Into Vernissage

Runtime registration flow:

1. The iOS app asks the user for push notification permission.
2. The iOS app registers with APNs and receives a device token.
3. The iOS app generates WebPush encryption material: `p256dh`, `auth`, and the matching private key.
4. The iOS app builds a WebPush endpoint pointing to this service.
5. The iOS app sends that endpoint, `p256dh`, and `auth` to Vernissage Server through the existing `/api/v1/push-subscriptions` endpoint.

Runtime delivery flow:

1. Vernissage Server creates a notification, for example after a favourite.
2. Vernissage Server sends a WebPush request to Vernissage Push.
3. Vernissage Push sends an encrypted WebPush request to the subscription endpoint.
4. This service receives that encrypted WebPush request and wraps it into an APNs notification.
5. APNs delivers the notification to the device.
6. The iOS notification service extension decrypts the WebPush payload and replaces the fallback notification content.

Because the service is stateless, it does not store subscriptions, queue notifications, or manage users. Those responsibilities stay in Vernissage Server and the iOS app.

## Architecture

The codebase is intentionally small:

- `server.js` - Express server, WebPush receiver endpoint, APNs payload mapping, and APNs delivery
- `package.json` - runtime dependencies and start script
- `Dockerfile` - container build for production-style deployment

At runtime the service does four things:

1. accepts a raw WebPush request body,
2. copies the encrypted WebPush body and selected WebPush headers into APNs custom payload fields,
3. sends an APNs alert with `mutable-content` set to `1`,
4. returns a WebPush-compatible HTTP response to the sender.

## Requirements

- Node.js 20 or newer
- npm
- Apple Push Notification provider credentials:
  - APNs auth key (`.p8`)
  - APNs key id
  - Apple team id
  - APNs topic, usually the app bundle id
- An iOS app with:
  - Push Notifications entitlement
  - Notification Service Extension
  - WebPush payload decryption support

## Getting Started

Install dependencies:

```bash
$ npm install
```

Set APNs credentials:

```bash
$ export APNS_KEY_ID=ABC123DEFG
$ export APPLE_TEAM_ID=TEAM123456
$ export APNS_TOPIC=photos.vernissage.ios
$ export APNS_AUTH_KEY_PATH=/secure/path/AuthKey_ABC123DEFG.p8
```

You can also provide the key directly:

```bash
$ export APNS_AUTH_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

Or as Base64:

```bash
$ export APNS_AUTH_KEY_BASE64="$(base64 -i AuthKey_ABC123DEFG.p8)"
```

Start the service:

```bash
$ npm start
```

The server listens on `http://localhost:3000`.

Health checks:

- `GET /`
- `GET /health`

## API

### WebPush Relay Endpoint

```http
POST /push/:environment/:deviceToken
Content-Type: application/octet-stream
```

Optional account/install identifier:

```http
POST /push/:environment/:deviceToken/:subscriptionId
```

Path parameters:

| Field | Required | Description |
| --- | --- | --- |
| `environment` | yes | `production`, `development`, or `sandbox` |
| `deviceToken` | yes | Hex-encoded APNs device token returned by iOS |
| `subscriptionId` | no | Optional identifier copied to APNs payload as `i` |

The request body must be the encrypted WebPush payload sent by a WebPush sender such as Vernissage Push.

Supported WebPush headers:

| Header | Usage |
| --- | --- |
| `Content-Encoding` | Copied to APNs payload as `e`; defaults to `aes128gcm` |
| `Encryption` | Salt is copied to APNs payload as `s` when present |
| `Crypto-Key` | Server public key is copied to APNs payload as `k` when present |
| `TTL` | Converted to APNs expiration |
| `Urgency` | Converted to APNs priority |
| `Topic` | Converted to APNs collapse id |

APNs custom payload fields:

| Field | Description |
| --- | --- |
| `e` | WebPush content encoding |
| `m` | Encrypted WebPush request body encoded as URL-safe Base64 |
| `s` | WebPush salt when present in request headers |
| `k` | WebPush server public key when present in request headers |
| `i` | Optional subscription/account identifier from the endpoint URL |

The APNs `aps.alert` uses the fallback localization key `apns-default-message` by default. The iOS notification service extension should decrypt the payload and replace the notification content before it is shown.

### Response Behavior

- `201 Created` when APNs accepts the notification
- `400 Bad Request` when the relay request is malformed
- `410 Gone` when APNs rejects the device token as stale or invalid
- `413 Payload Too Large` when the APNs payload would exceed the configured size limit
- `424 Failed Dependency` when APNs returns a delivery failure
- `500 Internal Server Error` for unexpected relay errors

## Configuration

| Environment variable | Required | Default | Description |
| --- | --- | --- | --- |
| `APNS_KEY_ID` | yes | - | Apple Push Notification auth key id |
| `APPLE_TEAM_ID` | yes | - | Apple Developer Team id |
| `APNS_TOPIC` | yes | - | APNs topic, usually the bundle id |
| `APNS_AUTH_KEY` | conditional | - | APNs `.p8` key text; escaped `\n` sequences are supported |
| `APNS_AUTH_KEY_BASE64` | conditional | - | Base64-encoded APNs `.p8` key |
| `APNS_AUTH_KEY_PATH` | conditional | - | Path to APNs `.p8` key |
| `APNS_FALLBACK_LOC_KEY` | no | `apns-default-message` | Localization key used for fallback notification text |
| `APNS_DEFAULT_SOUND` | no | `default` | APNs sound value; set to `none` to omit sound |
| `APNS_PAYLOAD_MAX_BYTES` | no | `4096` | Maximum compiled APNs payload size |
| `LOG_FULL_DEVICE_TOKENS` | no | `false` | Set to `true` temporarily to include full APNs device tokens in relay logs |
| `PAYLOAD_LIMIT` | no | `16kb` | Maximum incoming WebPush request body size |
| `PORT` | no | `3000` | HTTP port |

At least one of `APNS_AUTH_KEY`, `APNS_AUTH_KEY_BASE64`, or `APNS_AUTH_KEY_PATH` must be set.

## iOS Client Contract

The iOS app is responsible for:

1. obtaining the APNs device token,
2. generating WebPush `p256dh` and `auth`,
3. storing the matching private key for the notification service extension,
4. registering the relay endpoint in Vernissage Server as a normal WebPush subscription,
5. decrypting the payload received in APNs custom fields.

Example endpoint registered in Vernissage Server:

```text
https://relay.example.com/push/production/0123456789abcdef...
```

If the app needs to identify an account or key without trying all local keys, it can append an optional identifier:

```text
https://relay.example.com/push/production/0123456789abcdef.../account-uuid
```

## Development Notes

- The relay intentionally does not authenticate WebPush senders. The endpoint URL should be treated as a bearer capability.
- Use HTTPS in production. Reverse proxy TLS termination is recommended.
- Avoid logging full request URLs in production because the URL contains the APNs device token.
- The service masks device tokens in its own logs unless `LOG_FULL_DEVICE_TOKENS=true` is enabled for temporary diagnostics.
- APNs device tokens are environment-specific. Use `/push/development/...` or `/push/sandbox/...` for Debug builds installed from Xcode, and `/push/production/...` for TestFlight/App Store builds.
- This service forwards encrypted WebPush payloads and does not inspect notification titles, bodies, or badge counts.
- The iOS fallback string for `apns-default-message` should be generic, for example `New Vernissage notification`.

## Docker

Build the image locally:

```bash
$ docker build -t vernissage-relay .
```

Run the container:

```bash
$ docker run --rm -p 3000:3000 \
  -e APNS_KEY_ID=ABC123DEFG \
  -e APPLE_TEAM_ID=TEAM123456 \
  -e APNS_TOPIC=photos.vernissage.ios \
  -e APNS_AUTH_KEY_BASE64="$(base64 -i AuthKey_ABC123DEFG.p8)" \
  vernissage-relay
```

## Related Projects

- [metabolist/metatext-apns](https://github.com/metabolist/metatext-apns) - WebPush-to-APNs relay for Metatext.
- [DagAgren/toot-relay](https://github.com/DagAgren/toot-relay) - WebPush-to-APNs relay for Toot!.

## License

This project is licensed under the Apache License 2.0.
