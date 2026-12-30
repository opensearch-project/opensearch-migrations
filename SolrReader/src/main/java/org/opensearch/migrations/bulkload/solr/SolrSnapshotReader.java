package org.opensearch.migrations.bulkload.solr;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import org.opensearch.migrations.Flavor;
import org.opensearch.migrations.Version;
import org.opensearch.migrations.bulkload.models.GlobalMetadata;
import org.opensearch.migrations.bulkload.models.IndexMetadata;
import org.opensearch.migrations.cluster.ClusterReader;

import com.fasterxml.jackson.databind.JsonNode;
import lombok.extern.slf4j.Slf4j;

/**
 * ClusterReader that reads Solr metadata from a backup directory.
 * Used by the metadata migration to avoid requiring a live Solr cluster.
 */
@Slf4j
public class SolrSnapshotReader implements ClusterReader {
    private final Version version;
    private final Path backupDir;
    private final Map<String, JsonNode> schemas;
    private final Map<String, String> dataDirByCollection;
    private final Map<String, Integer> shardCountByCollection;

    /**
     * Discover Solr collection names from a backup directory.
     * A valid collection directory contains backup_0.properties or an index/ subdirectory.
     * Solr 6/7 backups use backup.properties (no numeric suffix) and snapshot.shardN/ dirs.
     */
    public static List<String> discoverCollections(Path backupDir) throws IOException {
        var collections = new ArrayList<String>();
        try (var dirs = Files.list(backupDir)) {
            dirs.filter(Files::isDirectory)
                .filter(d -> Files.exists(d.resolve("backup_0.properties"))
                    || Files.exists(d.resolve("backup.properties"))
                    || Files.exists(d.resolve("index"))
                    || hasSegmentsFile(d)
                    || hasSnapshotShardDir(d))
                .map(p -> p.getFileName().toString())
                .forEach(collections::add);
        }
        log.info("Discovered {} collection(s) in backup dir {}: {}", collections.size(), backupDir, collections);
        return collections;
    }

    private static boolean hasSegmentsFile(Path dir) {
        try (var stream = Files.list(dir)) {
            return stream.anyMatch(p -> p.getFileName().toString().startsWith("segments_"));
        } catch (IOException e) {
            return false;
        }
    }

    private static boolean hasSnapshotShardDir(Path dir) {
        try (var stream = Files.list(dir)) {
            return stream.anyMatch(p -> Files.isDirectory(p)
                && p.getFileName().toString().startsWith("snapshot."));
        } catch (IOException e) {
            return false;
        }
    }

    public SolrSnapshotReader(Version version, Path backupDir, Map<String, JsonNode> schemas) {
        this(version, backupDir, schemas, Map.of(), Map.of());
    }

    public SolrSnapshotReader(
        Version version, Path backupDir, Map<String, JsonNode> schemas,
        Map<String, String> dataDirByCollection, Map<String, Integer> shardCountByCollection
    ) {
        this.version = version;
        this.backupDir = backupDir;
        this.schemas = schemas;
        this.dataDirByCollection = dataDirByCollection;
        this.shardCountByCollection = shardCountByCollection;
        log.info("Created SolrSnapshotReader for {} collection(s) from {}", schemas.size(), backupDir);
    }

    @Override
    public boolean compatibleWith(Version version) {
        return version.getFlavor() == Flavor.SOLR;
    }

    @Override
    public boolean looseCompatibleWith(Version version) {
        return compatibleWith(version);
    }

    @Override
    public Version getVersion() {
        return version;
    }

    @Override
    public GlobalMetadata.Factory getGlobalMetadata() {
        return new SolrGlobalMetadataFactory();
    }

    @Override
    public IndexMetadata.Factory getIndexMetadata() {
        return new SolrBackupIndexMetadataFactory(backupDir, schemas, null, dataDirByCollection, shardCountByCollection);
    }

    @Override
    public String getFriendlyTypeName() {
        return "Solr Backup Snapshot";
    }
}
