package org.opensearch.migrations.trafficcapture.proxyserver;

import java.util.List;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

public class CaptureProxySuppressIfHeaderMissingArgsTest {

    @Test
    public void defaultsToEmpty() {
        var params = CaptureProxy.parseArgs(new String[]{
            "--destinationUri", "http://localhost:9200",
            "--listenPort", "80",
            "--noCapture"
        });
        Assertions.assertEquals(List.of(), params.suppressCaptureIfHeadersMissing);
    }

    @Test
    public void acceptsRepeatedFlags() {
        var params = CaptureProxy.parseArgs(new String[]{
            "--destinationUri", "http://localhost:9200",
            "--listenPort", "80",
            "--noCapture",
            "--suppressCaptureIfHeaderMissing", "Host",
            "--suppressCaptureIfHeaderMissing", "Authorization"
        });
        Assertions.assertEquals(List.of("Host", "Authorization"), params.suppressCaptureIfHeadersMissing);
    }

    @Test
    public void acceptsInlineJsonArray() {
        // This is the form the migration workflow passes to the proxy container.
        var params = CaptureProxy.parseArgs(new String[]{
            "---INLINE-JSON",
            "{\"destinationUri\":\"http://localhost:9200\",\"listenPort\":80,\"noCapture\":true,"
                + "\"suppressCaptureIfHeaderMissing\":[\"Host\",\"Authorization\"]}"
        });
        Assertions.assertEquals(List.of("Host", "Authorization"), params.suppressCaptureIfHeadersMissing);
    }
}
