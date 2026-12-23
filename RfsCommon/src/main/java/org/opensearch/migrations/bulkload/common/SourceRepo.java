package org.opensearch.migrations.bulkload.common;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;


public interface SourceRepo {
    public Path getRepoRootDir();

    public Path getSnapshotRepoDataFilePath();

    public Path getGlobalMetadataFilePath(String snapshotId);

    public Path getSnapshotMetadataFilePath(String snapshotId);

    public Path getIndexMetadataFilePath(String indexId, String indexFileId);

    public Path getShardDirPath(String indexId, int shardId);

    public Path getShardMetadataFilePath(String snapshotId, String indexId, int shardId);

    public Path getBlobFilePath(String indexId, int shardId, String blobName);

    /**
     * Release a remote repository's local shard cache after its readers close.
     * Filesystem repositories retain the default no-op: those files are the source, not a cache.
     * Remote implementations must never delete objects in the remote repository.
     */
    default void releaseShardFiles(String indexId, int shardId) {}

    static void deleteCachedShard(Path cacheRoot, Path shardDirectory) {
        var root = cacheRoot.toAbsolutePath().normalize();
        var shard = shardDirectory.toAbsolutePath().normalize();
        if (shard.equals(root) || !shard.startsWith(root)) {
            throw new IllegalArgumentException("Shard cache must be below its owned cache root");
        }
        if (!Files.exists(shard)) {
            return;
        }
        try (var paths = Files.walk(shard)) {
            for (var path : paths.sorted(Comparator.reverseOrder()).toList()) {
                Files.deleteIfExists(path);
            }
        } catch (IOException e) {
            throw new UncheckedIOException("Cannot release local shard cache", e);
        }
    }
}
