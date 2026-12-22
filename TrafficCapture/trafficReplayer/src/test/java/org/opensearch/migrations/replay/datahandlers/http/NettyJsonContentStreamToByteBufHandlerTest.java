package org.opensearch.migrations.replay.datahandlers.http;

import java.nio.charset.StandardCharsets;

import io.netty.buffer.Unpooled;
import io.netty.channel.embedded.EmbeddedChannel;
import io.netty.handler.codec.http.DefaultHttpContent;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class NettyJsonContentStreamToByteBufHandlerTest {

    private static HttpJsonRequestWithFaultingPayload fixedLengthRequestHeaders() {
        var request = new HttpJsonRequestWithFaultingPayload();
        request.setMethod("POST");
        request.setPath("/index/_doc");
        request.setProtocol("HTTP/1.1");
        request.setHeaders(new ListKeyAdaptingCaseInsensitiveHeadersMap(new StrictCaseInsensitiveHttpHeadersMap()));
        request.headers().put("Content-Type", "application/json");
        return request;
    }

    @Test
    void releasesBufferedFixedLengthContentWhenThePipelineIsTornDownEarly() {
        var channel = new EmbeddedChannel(new NettyJsonContentStreamToByteBufHandler());
        var partialBody = Unpooled.copiedBuffer("{\"field\":", StandardCharsets.UTF_8);

        channel.writeInbound(fixedLengthRequestHeaders());
        // A body that is not chunked is buffered until its last content arrives.
        channel.writeInbound(new DefaultHttpContent(partialBody));
        Assertions.assertEquals(1, partialBody.refCnt(), "the handler should still be holding the partial body");

        // Serialization failed before the last content, so the pipeline is torn down.
        channel.finishAndReleaseAll();
        channel.close();

        Assertions.assertEquals(0, partialBody.refCnt(), "the buffered partial body must be released");
    }
}
