package org.opensearch.migrations.replay;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;

import org.opensearch.migrations.jcommander.JsonCommandLineParser;
import org.opensearch.migrations.transform.TransformerConfigUtils;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class RequestTupleTransformerConfigTest {
    @TempDir
    Path directory;

    @Test
    void loadsInlineEncodedAndFileTupleConfigurationUsingExistingConfigurationRules() throws Exception {
        var config = "[{\"JsonJSTransformerProvider\":{\"initializationScript\":\"() => tuple => tuple\"}}]";
        var file = directory.resolve("request-tuple.json");
        Files.writeString(file, config);
        for (var arguments : new String[][] {
            {"--request-tuple-transformer-config", config},
            {"--request-tuple-transformer-config-encoded",
                Base64.getEncoder().encodeToString(config.getBytes(StandardCharsets.UTF_8))},
            {"--request-tuple-transformer-config-file", file.toString()}
        }) {
            var tupleParameters = new TrafficReplayer.RequestTupleTransformationParams();
            JsonCommandLineParser.newBuilder().addObject(tupleParameters).build().parse(arguments);
            Assertions.assertEquals(config, TransformerConfigUtils.getTransformerConfig(tupleParameters));

            var allParameters = new TrafficReplayer.Parameters();
            Assertions.assertDoesNotThrow(() ->
                JsonCommandLineParser.newBuilder().addObject(allParameters).build().parse(arguments));
        }
    }

    @Test
    void tupleStageIsOptInAndConflictingConfigurationSourcesAreRejected() {
        var parameters = new TrafficReplayer.RequestTupleTransformationParams();
        Assertions.assertNull(TransformerConfigUtils.getTransformerConfig(parameters));
        JsonCommandLineParser.newBuilder().addObject(parameters).build().parse(new String[] {
            "--request-tuple-transformer-config", "[]",
            "--request-tuple-transformer-config-file", "request-tuple.json"
        });
        Assertions.assertThrows(TransformerConfigUtils.TooManyTransformationConfigSourcesException.class,
            () -> TransformerConfigUtils.getTransformerConfig(parameters));
    }
}
