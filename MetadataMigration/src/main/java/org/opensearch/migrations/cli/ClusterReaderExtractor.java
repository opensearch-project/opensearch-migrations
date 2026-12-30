package org.opensearch.migrations.cli;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;

import org.opensearch.migrations.Flavor;
import org.opensearch.migrations.MigrateOrEvaluateArgs;
import org.opensearch.migrations.Version;
import org.opensearch.migrations.bulkload.common.AzureRepo;
import org.opensearch.migrations.bulkload.common.FileSystemRepo;
import org.opensearch.migrations.bulkload.common.GcsRepo;
import org.opensearch.migrations.bulkload.common.GcsUri;
import org.opensearch.migrations.bulkload.common.RepoUri;
import org.opensearch.migrations.bulkload.common.S3Repo;
import org.opensearch.migrations.bulkload.common.S3Uri;
import org.opensearch.migrations.bulkload.common.SourceRepo;
import org.opensearch.migrations.bulkload.common.http.ConnectionContext;
import org.opensearch.migrations.bulkload.solr.SolrBackupLayout;
import org.opensearch.migrations.bulkload.solr.SolrSchemaXmlParser;
import org.opensearch.migrations.bulkload.solr.SolrSnapshotReader;
import org.opensearch.migrations.cluster.ClusterReader;
import org.opensearch.migrations.cluster.SnapshotReaderRegistry;

import com.beust.jcommander.ParameterException;
import com.fasterxml.jackson.databind.JsonNode;
import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.extern.slf4j.Slf4j;

@Slf4j
@AllArgsConstructor
public class ClusterReaderExtractor {
    private final MigrateOrEvaluateArgs arguments;
    @Getter
    private final List<String> warnings = new ArrayList<>();

    public ClusterReader extractClusterReader() {
        if (arguments.repoUri == null && arguments.sourceArgs.host == null) {
            throw new ParameterException("No details on the source cluster found, please supply a connection details or a snapshot");
        }

        RepoUri parsedUri = arguments.repoUri != null ? RepoUri.parse(arguments.repoUri) : null;

        switch (parsedUri) {
            case RepoUri.S3RepoUri s -> {
                if (arguments.s3Region == null || arguments.localDir == null) {
                    throw new ParameterException("If an s3 repo is being used, --s3-region and --local-dir must be set");
                }
            }
            case RepoUri.GcsRepoUri g -> {
                if (arguments.localDir == null) {
                    throw new ParameterException("If a GCS repo is being used, --local-dir must be set");
                }
            }
            case RepoUri.AzureRepoUri a -> {
                if (arguments.localDir == null) {
                    throw new ParameterException("If an Azure repo is being used, --local-dir must be set");
                }
                if (arguments.azureStorageAccountKey != null && arguments.azureStorageSasToken != null) {
                    throw new ParameterException("Supply either --azure-storage-account-key or --azure-storage-sas-token, not both.");
                }
            }
            case RepoUri.FileRepoUri f -> { /* no additional arguments required */ }
            // A null repoUri is valid here: the remote-source path is checked below.
            // Required because a switch over a null selector throws NPE without it.
            case null -> { /* fall through to the remote-source and version checks */ }
        }

        // Solr backup: prefer snapshot over remote when snapshot args are provided
        if (arguments.sourceVersion != null && arguments.sourceVersion.getFlavor() == Flavor.SOLR && parsedUri != null) {
            return getSolrSnapshotReader(parsedUri);
        }

        if (arguments.sourceArgs != null && arguments.sourceArgs.host != null) {
            return getRemoteReader(arguments.sourceArgs.toConnectionContext());
        }

        if (arguments.sourceVersion == null) {
            throw new ParameterException("Unable to read from snapshot without --source-version parameter");
        }

        // Solr backup: read metadata from backup directory
        if (arguments.sourceVersion.getFlavor() == Flavor.SOLR) {
            return getSolrSnapshotReader(parsedUri);
        }

        // ES/OS snapshot path
        var fileFinder = SnapshotReaderRegistry.getSnapshotFileFinder(arguments.sourceVersion, true);

        SourceRepo repo = switch (parsedUri) {
            case RepoUri.FileRepoUri f -> new FileSystemRepo(Path.of(f.path()), fileFinder);
            case RepoUri.GcsRepoUri g -> GcsRepo.create(
                Path.of(arguments.localDir),
                new GcsUri(g.rawUri()),
                arguments.endpoint,
                fileFinder
            );
            case RepoUri.AzureRepoUri a -> AzureRepo.create(
                Path.of(arguments.localDir),
                a.azureUri(),
                arguments.endpoint,
                arguments.azureStorageAccountKey,
                arguments.azureStorageSasToken,
                fileFinder
            );
            case RepoUri.S3RepoUri s -> S3Repo.create(
                Path.of(arguments.localDir),
                s.s3Uri(),
                arguments.s3Region,
                Optional.ofNullable(arguments.endpoint).map(URI::create).orElse(null),
                fileFinder
            );
            case null -> throw new ParameterException("Unable to find valid resource provider");
        };

        return getSnapshotReader(arguments.sourceVersion, repo);
    }

    private ClusterReader getSolrSnapshotReader(RepoUri parsedUri) {
        final Path backupDir;
        List<String> collectionNames;
        var dataDirByCollection = new LinkedHashMap<String, String>();
        Function<String, List<String>> listLayoutEntries;
        switch (parsedUri) {
            case RepoUri.FileRepoUri f -> {
                backupDir = Path.of(f.path());
                listLayoutEntries = dataDir -> SolrBackupLayout.listEntryNames(
                    SolrBackupLayout.resolveCollectionDataDir(backupDir.resolve(dataDir)));
                var bare = SolrBackupLayout.classifyBareBackup(backupDir);
                if (bare != null && bare.collectionName() != null) {
                    collectionNames = List.of(bare.collectionName());
                    dataDirByCollection.put(bare.collectionName(), bare.dataPath());
                } else {
                    collectionNames = discoverFileSystemCollections(backupDir);
                }
            }
            case RepoUri.S3RepoUri s -> {
                var s3Repo = createSolrS3Repo(s);
                backupDir = s3Repo.getRepoRootDir();
                listLayoutEntries = dataDir -> listS3LayoutEntries(s3Repo, dataDir);
                var bare = s3Repo.detectBareSolrLayout();
                if (bare != null && bare.collectionName() != null) {
                    collectionNames = List.of(bare.collectionName());
                    dataDirByCollection.put(bare.collectionName(), bare.dataPath());
                    downloadZkBackupForDataDir(s3Repo, bare.dataPath());
                } else {
                    if (bare != null) {
                        // Incremental backups have no backup.properties to name the collection, so check the root itself.
                        validateSolrVersion("Backup root", s3Repo.listSubDirectories(bare.dataPath()));
                    }
                    collectionNames = s3Repo.listTopLevelDirectories();
                    for (var collection : collectionNames) {
                        downloadZkBackupForCollection(s3Repo, collection);
                    }
                }
            }
            default -> throw new ParameterException("Solr snapshot requires --repo-uri with file:// or s3:// scheme");
        }

        validateSolrVersions(collectionNames, dataDirByCollection, listLayoutEntries);
        return buildSolrSnapshotReader(backupDir, collectionNames, dataDirByCollection);
    }

    void validateSolrVersions(
        List<String> collectionNames, Map<String, String> dataDirByCollection,
        Function<String, List<String>> listLayoutEntries
    ) {
        var allowlist = arguments.dataFilterArgs.indexAllowlist;
        for (var name : collectionNames) {
            if (!allowlist.isEmpty() && !allowlist.contains(name)) {
                continue;
            }
            validateSolrVersion("Collection '" + name + "'",
                listLayoutEntries.apply(dataDirByCollection.getOrDefault(name, name)));
        }
    }

    private void validateSolrVersion(String location, List<String> entryNames) {
        try {
            SolrBackupLayout.validateVersionAgainstLayout(entryNames, arguments.sourceVersion).forEach(warning -> {
                var message = location + ": " + warning;
                log.warn(message);
                warnings.add(message);
            });
        } catch (IllegalArgumentException e) {
            throw new ParameterException(location + ": " + e.getMessage(), e);
        }
    }

    /** Subdirectories are enough here, since every incremental backup has {@code shard_backup_metadata/}. */
    List<String> listS3LayoutEntries(S3Repo s3Repo, String dataDir) {
        var resolved = SolrBackupLayout.resolveCollectionDataPrefix(dataDir, s3Repo::listSubDirectories);
        return s3Repo.listSubDirectories(resolved == null ? dataDir : resolved.joinWith(dataDir));
    }

    private List<String> discoverFileSystemCollections(Path backupDir) {
        try {
            return SolrSnapshotReader.discoverCollections(backupDir);
        } catch (IOException e) {
            throw new ParameterException("Failed to list backup directory: " + backupDir + ": " + e.getMessage());
        }
    }

    private S3Repo createSolrS3Repo(RepoUri.S3RepoUri s3RepoUri) {
        var backupS3Uri = arguments.snapshotName != null
            ? SolrBackupLayout.buildBackupS3Uri(s3RepoUri.s3Uri(), arguments.snapshotName)
            : s3RepoUri.rawUri();
        return S3Repo.createRaw(
            Path.of(arguments.localDir),
            new S3Uri(backupS3Uri),
            arguments.s3Region,
            Optional.ofNullable(arguments.endpoint).map(URI::create).orElse(null)
        );
    }

    /**
     * Download the latest zk_backup_N for a collection from S3, handling both the flat
     * and two-level Solr 8 backup layouts.
     *
     * Solr 8 may produce either:
     *   {@code <snap>/<collection>/zk_backup_N/} (flat), or
     *   {@code <snap>/<collection>/<innerName>/zk_backup_N/} (two-level, Solr 8 incremental).
     *
     * Delegates layout resolution to {@link SolrBackupLayout#resolveCollectionDataPrefix}.
     */
    void downloadZkBackupForCollection(S3Repo s3Repo, String collection) {
        var resolved = SolrBackupLayout.resolveCollectionDataPrefix(collection, s3Repo::listSubDirectories);
        if (resolved == null) {
            log.warn("No zk_backup directories found for collection '{}' in S3", collection);
            return;
        }
        s3Repo.downloadPrefix(resolved.joinWith(collection) + "/" + resolved.latestZkBackupName());
    }

    void downloadZkBackupForDataDir(S3Repo s3Repo, String dataDir) {
        var zkName = SolrBackupLayout.findLatestZkBackupName(s3Repo.listSubDirectories(dataDir));
        if (zkName == null) {
            log.warn("No zk_backup found at bare Solr backup root '{}'", dataDir);
            return;
        }
        s3Repo.downloadPrefix(SolrBackupLayout.joinPrefix(dataDir, zkName));
    }

    private ClusterReader buildSolrSnapshotReader(
        Path backupDir, List<String> collectionNames, Map<String, String> dataDirByCollection
    ) {
        var schemas = new LinkedHashMap<String, JsonNode>();
        for (var name : collectionNames) {
            var dataDir = dataDirByCollection.getOrDefault(name, name);
            schemas.put(name, SolrSchemaXmlParser.findAndParse(backupDir.resolve(dataDir)));
        }

        if (!arguments.dataFilterArgs.indexAllowlist.isEmpty()) {
            schemas.keySet().retainAll(arguments.dataFilterArgs.indexAllowlist);
        }

        log.atInfo().setMessage("Solr snapshot reader: found {} collection(s) in {}").addArgument(schemas.size()).addArgument(backupDir).log();
        return new SolrSnapshotReader(arguments.sourceVersion, backupDir, schemas, dataDirByCollection);
    }

    ClusterReader getRemoteReader(ConnectionContext connection) {
        return SnapshotReaderRegistry.getRemoteReader(connection, arguments.versionStrictness.allowLooseVersionMatches);
    }

    ClusterReader getSnapshotReader(Version sourceVersion, SourceRepo repo) {
        return SnapshotReaderRegistry.getSnapshotReader(sourceVersion, repo, arguments.versionStrictness.allowLooseVersionMatches);
    }
}
