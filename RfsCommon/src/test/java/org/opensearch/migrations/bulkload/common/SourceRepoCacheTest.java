package org.opensearch.migrations.bulkload.common;

import java.nio.file.Files;
import java.nio.file.Path;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SourceRepoCacheTest {
    @TempDir
    Path directory;

    @Test
    void releasesOnlyTheSelectedShardAndCanBeRepeated() throws Exception {
        var cache = Files.createDirectory(directory.resolve("cache"));
        var shard = Files.createDirectories(cache.resolve("index/0"));
        Files.writeString(shard.resolve("blob"), "download");
        var sibling = Files.createDirectories(cache.resolve("index/1")).resolve("blob");
        Files.writeString(sibling, "keep");

        SourceRepo.deleteCachedShard(cache, shard);
        SourceRepo.deleteCachedShard(cache, shard);

        assertFalse(Files.exists(shard));
        assertTrue(Files.exists(sibling));
    }

    @Test
    void refusesCacheRootAndPathsOutsideIt() throws Exception {
        var cache = Files.createDirectory(directory.resolve("cache"));
        var original = Files.writeString(directory.resolve("snapshot"), "source");

        assertThrows(IllegalArgumentException.class, () -> SourceRepo.deleteCachedShard(cache, cache));
        assertThrows(IllegalArgumentException.class,
            () -> SourceRepo.deleteCachedShard(cache, cache.resolve("../snapshot")));
        assertTrue(Files.exists(original));
    }
}
