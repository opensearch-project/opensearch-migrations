# Project Glossary

This glossary defines the domain and technical terminology used across **OpenSearch Migration Assistant**. Its goal is to give contributors, reviewers, and users a shared, unambiguous vocabulary as the project supports multiple source technologies (such as Elasticsearch, OpenSearch, and Apache Solr) and migration workflows.

## Maintenance and Expectations

- **Who maintains it**: This is a living document maintained collectively by the project community (contributors, reviewers, and maintainers) alongside code, schema, and documentation changes.
- **When to add or update an entry**:
  - Whenever a new domain concept, workflow stage, or schema-level term is introduced.
  - Whenever an existing concept is adapted for a new source technology or component. Check this glossary first to see whether an existing canonical term applies—and document any source-specific differences as nuances under that term rather than inventing a parallel competing term.
- **What belongs in an entry**:
  - **Term**: The canonical name used across documentation, schemas, and new code.
  - **Definition**: A concise, source-agnostic definition of the underlying concept.
  - **Source-specific nuances**: Where behavior, storage layout, or native terminology differs by source technology or component, document those differences under the same canonical term.
  - **Related / superseded terms**: Historical, source-native, or legacy schema/code names mapped to the canonical term so readers and developers can connect existing identifiers to the standard vocabulary.

---

## Terms

### Backfill (Reindex-from-Snapshot)

- **Definition**: The process of migrating existing historical data from a _snapshot_ to the target cluster without placing read load on the live source cluster.
- **Source-specific nuances**:
  - *Elasticsearch / OpenSearch / Apache Solr*: Executed by Reindex-from-Snapshot (RFS) workers reading from the captured snapshot data.
- **Related / superseded terms**: `RFS`, `Reindex-from-Snapshot`.

### Capture and Replay

- **Definition**: A workflow for recording live client traffic sent to the source cluster and replaying it against the target cluster to validate compatibility, performance, and data parity.
- **Source-specific nuances**:
  - *Elasticsearch / OpenSearch*: Supported for live traffic capture and replay.
  - *Apache Solr / Elasticsearch 1.x–2.x*: Not supported (these sources use backfill-only migrations).

### Live Traffic Routing

- **Definition**: Switching live client request traffic between the source and target clusters with zero downtime while keeping services operational and allowing rollback if needed.
- **Related / superseded terms**: `Client Traffic Swinging`.

### Metadata Migration

- **Definition**: Migrating cluster-level configuration and schema artifacts—such as index settings, templates, and aliases—from the source cluster to the target cluster.

### Snapshot

- **Definition**: A captured, point-in-time representation of source data selected for migration. A snapshot contains one or more _source items_. Each snapshot configuration independently defines whether it is **created** (the workflow performs the capture itself) or **imported** (a pre-existing snapshot is referenced and prepared for use)—this is a property of the individual snapshot configuration, not of the source type, and supported source types allow either mode.
- **Source-specific nuances**:
  - *Elasticsearch / OpenSearch*: Stored as an Elasticsearch or OpenSearch snapshot in a snapshot repository (for example, S3, GCS, or a shared filesystem).
  - *Apache Solr*: Often referred to as a **backup** in Solr's native tooling and in some existing schema/configuration surfaces, but represents the same point-in-time capture concept. See [Solr Backup Layouts](SolrBackupLayouts.md) for supported backup directory structures.
- **Related / superseded terms**: `backup` (Solr-native term; mapped in existing schema fields such as `SOLR_SNAPSHOT_INFO.backups`, `createBackupConfig`, and `externalBackupName` alongside `ELASTICSEARCH_SNAPSHOT_INFO.snapshots`, `createSnapshotConfig`, and `externallyManagedSnapshotName`).

### Source Item

- **Definition**: A discrete, addressable unit of data within a _snapshot_ (and on a source cluster) that is migrated to the target cluster.
- **Source-specific nuances**:
  - *Elasticsearch / OpenSearch*: An **index**.
  - *Apache Solr*: A **collection** (in SolrCloud mode) or a **core** (in standalone/user-managed mode), depending on deployment mode.
- **Related / superseded terms**: `index`, `collection`, `core`.
