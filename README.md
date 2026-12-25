# trino-typescript

Node.js 22.15+ · [`npm install trino-typescript`][lh-pkg] ·
[Ecosystem][lh-hub]

A TypeScript implementation of Trino's distributed SQL engine interfaces. The
project includes a coordinator, HTTP workers, a connector interface, and the
direct client protocol.

[Quick start](#quick-start) · [Guides](docs/index.md) · [Development](#development) · [License](LICENSE)

## Quick start

Use Node.js 22.15 or later from a checkout:

```sh
npm install
npm run build
npm start
```

The coordinator listens on `http://127.0.0.1:8080`. Run a query over the direct
client protocol:

```sh
curl -sS http://127.0.0.1:8080/v1/statement \
  -H 'X-Trino-User: analyst' \
  -H 'X-Trino-Catalog: memory' \
  -H 'X-Trino-Schema: default' \
  --data 'SELECT value FROM numbers WHERE value >= 2'
```

The [guide](docs/guide.md) covers SQL behavior, catalog configuration,
coordinator and worker setup, and the TypeScript API. See the
[documentation index](docs/index.md) to browse by topic.

## Set branch retention in whole units

```ts
import { retentionMilliseconds, type ConnectorBranchRetention } from 'trino-typescript';

const retention: ConnectorBranchRetention = {
  maxReferenceAgeInMs: retentionMilliseconds(30, 'days'),
  maxSnapshotAgeInMs: retentionMilliseconds(7, 'days'),
  minSnapshotsToKeep: 3,
};
```

Reference age governs when the branch itself becomes eligible for expiry.
Snapshot age governs the history retained for a live branch. The minimum
keeps at least three snapshots when available. Snapshot expiration applies
the policy and respects snapshots protected by other references.

## Development

```sh
npm install
npm test
```

## License

Apache-2.0. See [LICENSE](LICENSE).

[lh-pkg]: https://www.npmjs.com/package/trino-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
