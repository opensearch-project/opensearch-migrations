# Glossary

This glossary defines the domain and technical terms used across OpenSearch Migration Assistant. Contributors, reviewers, and
users should all use the same words for the same concepts.
- [How to use this glossary](#how-to-use-this-glossary)
- [Terms and definitions](#terms-and-definitions)

## How to use this glossary

The glossary says *what a word means*, and not *how it works*. Keep entries short.

### What an entry contains

Each entry is a row in the `Term | Definition` table under [Terms and definitions](#terms-and-definitions). It has:

- **The term** in the *Term* column. This is the canonical name that new code, configuration, and docs should use. Put
  `<a id="term-name"></a>` before it (lowercase, with hyphens for spaces) so that other entries and documents can link
  to this row with `#term-name`.
- **A definition** in the *Definition* column, in a few short sentences. Keep it source-agnostic by describing the concept,
  not how one source technology implements it. Anything longer goes below the table.
- **Source nuances** (optional, below the table): if the concept behaves differently for Elasticsearch/OpenSearch, Solr, or another
  source or component, describe the difference here, under the same term. Do not create a competing term for it.
- **Also known as** (optional, below the table): synonyms, abbreviations, and historical or legacy names that already exist in schemas,
  code, CLIs, or docs, mapped back to the canonical term. Mark names that should not be used in new work as
  *legacy*.
- **See** (optional, below the table): one link to the design doc or schema where the concept is specified in detail.

### When a term needs an entry

Add or update an entry when a change:

- introduces a new user-facing configuration field, CLI command, custom resource kind, or documented concept.
- adds support for a new source or target technology that has its own word for an existing concept (for example, Solr
  "backup" for a snapshot). In this case, add a source nuance to the existing entry instead of a new term.
- renames a concept, so the old name can be recorded under *Also known as*.
- uses a word that already appears here with a different meaning. Either use the existing meaning, or discuss the
  change in an issue first.

Internal names (private classes, local variables) do not need entries.

### Who maintains it

The whole project maintains the glossary. Anyone changing terminology updates the glossary in the same pull request,
and reviewers check new schema fields and terms against it. See
[CONTRIBUTING.md](../CONTRIBUTING.md#using-the-project-glossary).

## Terms and definitions

| Term | Definition                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- |--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| <a id="snapshot"></a>Snapshot | A captured, point-in-time representation of source data selected for migration. Contains one or more source items. Each snapshot configuration independently defines whether it is created (the workflow performs the capture itself) or imported (a pre-existing snapshot is referenced and prepared for use). This is a property of the individual snapshot configuration, not of the source type, and every source type supports either mode. |

**Source nuances:**

| Source | Native name | Created via | Imported via |
| --- | --- | --- | --- |
| Elasticsearch / OpenSearch | snapshot | `snapshotInfo.snapshots.<label>.config.createSnapshotConfig` | `snapshotInfo.snapshots.<label>.config.externallyManagedSnapshotName` |
| Solr | backup | `snapshotInfo.backups.<label>.createBackupConfig` | `snapshotInfo.backups.<label>.externalBackupName` |

Solr calls this a *backup* because that is Solr's own term for the feature. In Migration Assistant it plays exactly the
same role as an Elasticsearch/OpenSearch snapshot. Use "snapshot" in new project-level code and docs, and say
"Solr backup" only when referring to the Solr-native artifact or API. The config transformer maps Solr `backups` onto
the same `snapshots` model, so shared concepts use "snapshot" for both: the `DataSnapshot` and `SnapshotMigration`
resources, the `CreateSnapshot` tool, and `console snapshot`. Some Solr-specific internals still say "backup" (for
example, `solrExternalBackupName`).

Other Solr differences:

- A Solr backup's name is also its directory name under the repository path.
- Importing an existing Solr backup still runs a workflow step (`mode: import`) that checks the backup is accessible
  without creating a new one ([#3132](https://github.com/opensearch-project/opensearch-migrations/pull/3132)). For
  standalone Solr, it also adds any missing schema files, so the source must still be running.

**Also known as:** backup (Solr); `DataSnapshot` (custom resource kind); `snapshotName`, `--snapshot-name`;
`mode: create | import` (workflow-internal).

Not to be confused with a **working state backup**: `console backfill stop` saves backfill progress to a JSON file
before removing the working state index from the target cluster. That is unrelated to source snapshots.

**See:** `SNAPSHOT_INFO`, `ELASTICSEARCH_SNAPSHOT_INFO`, and `SOLR_SNAPSHOT_INFO` in
[`userSchemas.ts`](../orchestrationSpecs/packages/schemas/src/userSchemas.ts);
[`SolrBackupLayouts.md`](SolrBackupLayouts.md); [`CreateSnapshot/README.md`](../CreateSnapshot/README.md).
