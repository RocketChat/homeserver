# Rocket.Chat Homeserver

A Matrix Federation homeserver implementation for server-to-server communication.

## License

This project is licensed under the GNU Affero General Public License v3.0 (AGPL-3.0) - see the [LICENSE](LICENSE) file for details.

### Network Interaction & Source Availability

As required by AGPL-3.0 Section 13, if you run a modified version of this software on a network server, you must provide users interacting with it remotely an opportunity to receive the Corresponding Source of your modified version.

For information on how to comply with this requirement:
- The source code is available at: https://github.com/RocketChat/homeserver
- When deploying modifications, ensure users can access your modified source code
- Consider implementing a "Source" link in your server's API responses or documentation


## Installation

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.0.30. [Bun](https://bun.sh) is a fast all-in-one JavaScript runtime.


## Test encrypted federation

Use a fresh, disposable MongoDB replica set. Encrypted event delivery requires
transactions, and the integration tests create and drop test databases. Do not
connect the test runner to an existing workspace. The SDK rejects unmarked
Matrix delivery data and unapproved restores at startup.

```shell
bun run build
bun lint
bun tsc --noEmit
export MONGO_URL='mongodb://127.0.0.1:27017/?directConnection=true'
MONGO_URI="$MONGO_URL" RUN_MONGO_TESTS=1 bun test:coverage
```

The SDK stores public device keys, delivers encrypted events and maintains
encrypted backups. Clients encrypt and decrypt message bodies. To test that
boundary, use two federated clients and confirm that each can read the other's
messages in an encrypted private room.

## Run locally with Rocket.Chat

### Run at homeserver side

```shell
bun run bundle:sdk
```

### Run at Rocket.Chat side

```shell
yarn link ../homeserver/federation-bundle
```
