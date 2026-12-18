package org.opensearch.migrations.trafficcapture.proxyserver;

import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLException;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.IntConsumer;
import java.util.function.Supplier;

import org.opensearch.migrations.jcommander.EnvVarParameterPuller;
import org.opensearch.migrations.jcommander.JsonCommandLineParser;
import org.opensearch.migrations.jcommander.NoSplitter;
import org.opensearch.migrations.tracing.ActiveContextTracker;
import org.opensearch.migrations.tracing.ActiveContextTrackerByActivityType;
import org.opensearch.migrations.tracing.CompositeContextTracker;
import org.opensearch.migrations.tracing.OtelCollectorEndpoints;
import org.opensearch.migrations.tracing.RootOtelContext;
import org.opensearch.migrations.trafficcapture.CodedOutputStreamHolder;
import org.opensearch.migrations.trafficcapture.IConnectionCaptureFactory;
import org.opensearch.migrations.trafficcapture.IConnectionCaptureReadiness;
import org.opensearch.migrations.trafficcapture.IOrderlyRetirableCaptureFactory;
import org.opensearch.migrations.trafficcapture.StreamChannelConnectionCaptureSerializer;
import org.opensearch.migrations.trafficcapture.StreamLifecycleManager;
import org.opensearch.migrations.trafficcapture.kafkaoffloader.KafkaCaptureFactory;
import org.opensearch.migrations.trafficcapture.kafkaoffloader.KafkaConfig;
import org.opensearch.migrations.trafficcapture.kafkaoffloader.KafkaConfig.KafkaParameters;
import org.opensearch.migrations.trafficcapture.netty.CaptureFailurePolicy;
import org.opensearch.migrations.trafficcapture.netty.CaptureProcessState;
import org.opensearch.migrations.trafficcapture.netty.HeaderValueFilteringCapturePredicate;
import org.opensearch.migrations.trafficcapture.netty.IncompleteRequestLimits;
import org.opensearch.migrations.trafficcapture.netty.RequestCapturePredicate;
import org.opensearch.migrations.trafficcapture.proxyserver.netty.BacksideConnectionPool;
import org.opensearch.migrations.trafficcapture.proxyserver.netty.HeaderAdderHandler;
import org.opensearch.migrations.trafficcapture.proxyserver.netty.HeaderRemoverHandler;
import org.opensearch.migrations.trafficcapture.proxyserver.netty.NettyScanningHttpProxy;
import org.opensearch.migrations.trafficcapture.proxyserver.netty.ProxyChannelInitializer;
import org.opensearch.migrations.utils.ProcessHelpers;
import org.opensearch.migrations.utils.URIHelper;

import com.beust.jcommander.IStringConverter;
import com.beust.jcommander.Parameter;
import com.beust.jcommander.ParameterException;
import com.beust.jcommander.ParametersDelegate;
import com.google.protobuf.CodedOutputStream;
import io.netty.buffer.ByteBuf;
import io.netty.buffer.ByteBufAllocator;
import io.netty.buffer.Unpooled;
import io.netty.channel.socket.SocketChannel;
import io.netty.handler.ssl.SslContext;
import io.netty.handler.ssl.SslContextBuilder;
import io.netty.handler.ssl.util.InsecureTrustManagerFactory;
import lombok.NonNull;
import lombok.extern.slf4j.Slf4j;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.logging.log4j.LogManager;

@Slf4j
public class CaptureProxy {
    static final int CAPTURE_FAILURE_EXIT_CODE = 78;
    static final Duration CAPTURE_FAILURE_LOG_FLUSH_TIMEOUT = Duration.ofSeconds(5);
    static final Duration ORDERLY_NATURAL_DRAIN = Duration.ofSeconds(60);
    static final Duration ORDERLY_RETIREMENT_DEADLINE = Duration.ofSeconds(240);
    static final Duration ORDERLY_SHUTDOWN_HOOK_COMPLETION = Duration.ofSeconds(270);
    static final Duration ORDERLY_SHUTDOWN_HARD_STOP = Duration.ofSeconds(300);

    public static class CaptureFailurePolicyConverter implements IStringConverter<CaptureFailurePolicy> {
        @Override
        public CaptureFailurePolicy convert(String value) {
            return switch (value.toLowerCase(java.util.Locale.ROOT)) {
                case "fail-open" -> CaptureFailurePolicy.FAIL_OPEN;
                case "fail-closed" -> CaptureFailurePolicy.FAIL_CLOSED;
                default -> throw new ParameterException(
                    "--capture-failure-policy must be fail-open or fail-closed"
                );
            };
        }
    }

    static final String DEFAULT_SSL_PROTOCOLS = "TLSv1.3,TLSv1.2";
    private static final Set<String> SUPPORTED_SSL_PROTOCOLS = Set.of("TLSv1.3", "TLSv1.2", "TLSv1.1", "TLSv1");
    private static final Set<String> LEGACY_SSL_PROTOCOLS = Set.of("TLSv1.1", "TLSv1");

    public static class Parameters {
        @Parameter(required = false,
            names = { "--noCapture" },
            arity = 0,
            description = "If enabled, Does NOT capture traffic to ANY sink.")
        public boolean noCapture;
        @Parameter(required = false,
            names = { "--sslCertChainFile" },
            arity = 1,
            description = "Path to PEM certificate chain file for TLS. Use with --sslKeyFile.")
        public String sslCertChainFilePath;
        @Parameter(required = false,
            names = { "--sslKeyFile" },
            arity = 1,
            description = "Path to PEM private key file for TLS. Use with --sslCertChainFile.")
        public String sslKeyFilePath;
        @Parameter(required = false,
            names = { "--sslTrustCertFile" },
            arity = 1,
            description = "Path to PEM trusted CA certificate file for mutual TLS. Optional, used with --sslCertChainFile.")
        public String sslTrustCertFilePath;
        @Parameter(required = false,
            names = { "--sslTrustCertPemEnvVar" },
            arity = 1,
            description = "Name of an environment variable containing PEM trusted CA certificates for mutual TLS.")
        public String sslTrustCertPemEnvVar;
        @Parameter(required = false,
            names = { "--requireClientAuth" },
            arity = 0,
            description = "Require clients to present a valid TLS certificate (mutual TLS) when connecting to the proxy. "
                + "Must be used with --sslTrustCertFile or --sslTrustCertPemEnvVar to specify the trusted CA for client certificates.")
        public boolean requireClientAuth;
        @Parameter(required = false,
            names = { "--sslProtocols" },
            arity = 1,
            description = "Comma-separated TLS protocols the proxy accepts from clients. Defaults to TLSv1.3,TLSv1.2. "
                + "Enabling TLSv1.1 or TLSv1 is insecure, is intended only for legacy clients, and also requires the JVM "
                + "property jdk.tls.disabledAlgorithms to permit those protocols.")
        public String sslProtocols = DEFAULT_SSL_PROTOCOLS;
        @Parameter(required = false,
            names = { "--maxTrafficBufferSize" },
            arity = 1,
            description = "The maximum number of bytes that will be written to a single TrafficStream.")
        public int maximumTrafficStreamSize = 1024 * 1024;
        @Parameter(required = false,
            names = { "--insecureDestination" },
            arity = 0,
            description = "Do not check the destination server's certificate")
        public boolean allowInsecureConnectionsToBackside;
        @Parameter(required = true,
            names = { "--destinationUri" },
            arity = 1,
            description = "URI of the server that the proxy is capturing traffic for.")
        public String backsideUriString;
        @Parameter(required = true,
            names = { "--listenPort" },
            arity = 1,
            description = "Exposed port for clients to connect to this proxy.")
        public int frontsidePort = 0;
        @Parameter(required = false,
            names = { "--numThreads" },
            arity = 1,
            description = "How many threads netty should create in its event loop group. "
                + "A value of 0 will use the default number of threads (2 * number of available processors).")
        public int numThreads = 0;
        @Parameter(required = false,
            names = { "--destinationConnectionPoolSize" },
            arity = 1,
            description = "Number of socket connections that should be maintained to the destination server "
                + "to reduce the perceived latency to clients.  Each thread will have its own cache, so the "
                + "total number of outstanding warm connections will be multiplied by numThreads.")
        public int destinationConnectionPoolSize = 0;
        @Parameter(required = false,
            names = { "--destinationConnectionPoolTimeout" },
            arity = 1,
            description = "Of the socket connections maintained by the destination connection pool, "
                + "how long after connection should the be recycled "
                + "(closed with a new connection taking its place)")
        public String destinationConnectionPoolTimeout = "PT30S";
        @Parameter(
            required = false,
            names = { "--otelTraceCollectorEndpoint", "--otel-trace-collector-endpoint" },
            arity = 1,
            description = "Endpoint for the OpenTelemetry Collector to which traces should be forwarded. " +
                "Omit this option to disable trace export.")
        public String otelTraceCollectorEndpoint;

        @Parameter(
            required = false,
            names = { "--otelMetricsCollectorEndpoint", "--otel-metrics-collector-endpoint" },
            arity = 1,
            description = "Endpoint for the OpenTelemetry Collector to which metrics should be forwarded. " +
                "Omit this option to disable metric export.")
        public String otelMetricsCollectorEndpoint;
        @Parameter(required = false,
            names = "--setHeader",
            splitter = NoSplitter.class,
            arity = 2,
            description = "[header-name header-value] Set an HTTP header (first argument) with to the specified value" +
                " (second argument).  Any existing headers with that name will be removed.")
        public List<String> headerOverrides = new ArrayList<>();
        @Parameter(required = false,
            names = "--suppressCaptureForHeaderMatch",
            splitter = NoSplitter.class,
            arity = 2,
            description = "The header name (which will be interpreted in a case-insensitive manner) and a regex "
                + "pattern.  When the incoming request has a header that matches the regex, it will be passed "
                + "through to the service but will NOT be captured.  E.g. user-agent 'healthcheck'.")
        public List<String> suppressCaptureHeaderPairs = new ArrayList<>();
        @Parameter(required = false,
            names = "--suppressCaptureIfHeaderMissing",
            arity = 1,
            description = "A header name (interpreted case-insensitively).  When an incoming request does not have "
                + "this header, it will be passed through to the service but will NOT be captured.  A header that "
                + "is present with an empty value counts as present.  May be repeated; a request missing any of "
                + "the listed headers is not captured.  E.g. 'Host'.")
        public List<String> suppressCaptureIfHeadersMissing = new ArrayList<>();
        @Parameter(required = false,
            names = "--suppressCaptureForMethod",
            arity = 1,
            description = "The regex pattern to test against the METHOD value of the incoming HTTP request.  "
                + "When the incoming request has the method that matches the regex, it will be passed "
                + "through to the service but will NOT be captured.  " +
                "E.g. 'GET' to ignore capturing GET requests.")
        public String suppressMethod;
        @Parameter(required = false,
            names = "--suppressCaptureForUriPath",
            description = "The regex pattern to test against the PATH value of the incoming HTTP request.  "
                + "When the incoming request has a path that matches the regex, it will be passed "
                + "through to the service but will NOT be captured.  " +
                "E.g. '/_cat/*' to ignore capturing traffic that doesn't begin with the path '/_cat/'.")
        public String suppressUriPath;
        @Parameter(required = false,
            names = "--suppressMethodAndPath",
            description = "The regex pattern to test against the HTTP method and uri path of the incoming HTTP request.  "
                + "When the incoming request has a METHOD and PATH that matches the regex, it will be passed "
                + "through to the service but will NOT be captured.  " +
                "E.g. '(.* /ephemeral/*|GET /_cat/.*)' to ignore capturing all traffic for '/ephemeral' AND " +
                "all GET requests to /_cat/.*")
        public String suppressMethodAndPath;
        @Parameter(required = false,
            names = { "--kafkaTopic" },
            arity = 1,
            description = "Name of the topic to write captured traffic to.")
        public String kafakTopicName = KafkaCaptureFactory.DEFAULT_TOPIC_NAME_FOR_TRAFFIC;
        @Parameter(required = false,
            names = { "--minimumKafkaTopicPartitions" },
            arity = 1,
            description = "Minimum required partition count for the existing Kafka traffic topic. "
                + "Before opening its listener, the proxy reads the topic metadata and, when the topic has fewer "
                + "partitions, uses the Kafka Admin API to increase the partition count to this value; partitions "
                + "are never removed. The Kafka principal must have permission to alter the topic. Retriable errors "
                + "delay startup; a permanent partition-increase failure terminates the proxy under the default "
                + "fail-closed policy, while fail-open starts the proxy without capture. Set to 0 to disable "
                + "partition provisioning.")
        public int minimumKafkaTopicPartitions;
        @Parameter(required = false,
            names = { "--traffic-stream-flush-interval-seconds" },
            arity = 1,
            description = "Fixed maximum age of each nonempty connection-local TrafficStream before detachment.")
        public int trafficStreamFlushIntervalSeconds =
            Math.toIntExact(KafkaCaptureFactory.DEFAULT_TRAFFIC_STREAM_FLUSH_INTERVAL.toSeconds());
        @Parameter(required = false,
            names = { "--heartbeat-interval-seconds" },
            arity = 1,
            description = "Interval between writer-partition heartbeats.")
        public int heartbeatIntervalSeconds =
            Math.toIntExact(KafkaCaptureFactory.DEFAULT_HEARTBEAT_INTERVAL.toSeconds());
        @Parameter(required = false,
            names = { "--heartbeat-expiration-interval-seconds" },
            arity = 1,
            description = "Maximum accepted local and broker-time interval between heartbeats.")
        public int heartbeatExpirationIntervalSeconds =
            Math.toIntExact(KafkaCaptureFactory.DEFAULT_HEARTBEAT_EXPIRATION_INTERVAL.toSeconds());
        @Parameter(required = false,
            names = { "--max-request-assembly-duration-seconds" },
            arity = 1,
            description = "Maximum duration for assembling one incomplete request.")
        public long maximumRequestAssemblyDurationSeconds =
            IncompleteRequestLimits.DEFAULT_MAXIMUM_ASSEMBLY_DURATION.toSeconds();
        @Parameter(required = false,
            names = { "--max-connection-duration-seconds" },
            arity = 1,
            description = "Maximum lifetime of one source TCP connection.")
        public long maximumConnectionDurationSeconds =
            org.opensearch.migrations.trafficcapture.netty.LoggingHttpHandler
                .DEFAULT_MAXIMUM_CONNECTION_DURATION
                .toSeconds();
        @Parameter(required = false,
            names = { "--max-incomplete-request-header-bytes" },
            arity = 1,
            description = "Maximum aggregate header bytes for one incomplete request.")
        public long maximumIncompleteRequestHeaderBytes =
            IncompleteRequestLimits.DEFAULT_MAXIMUM_HEADER_BYTES;
        @Parameter(required = false,
            names = { "--max-incomplete-request-total-bytes" },
            arity = 1,
            description = "Maximum aggregate wire bytes for one incomplete request.")
        public long maximumIncompleteRequestTotalBytes =
            IncompleteRequestLimits.DEFAULT_MAXIMUM_TOTAL_BYTES;
        @Parameter(required = false,
            names = { "--capture-failure-policy" },
            arity = 1,
            converter = CaptureFailurePolicyConverter.class,
            description = "Behavior when required request capture fails: fail-closed or fail-open.")
        public CaptureFailurePolicy captureFailurePolicy = CaptureFailurePolicy.FAIL_CLOSED;
        @ParametersDelegate
        public KafkaParameters kafkaParameters = new KafkaParameters();
    }

    static Parameters parseArgs(String[] args) {
        Parameters p = EnvVarParameterPuller.injectFromEnv(new Parameters(), "CAPTURE_PROXY_");
        var parser = JsonCommandLineParser.newBuilder().addObject(p).build();
        try {
            parser.parse(args);
            p.kafkaParameters.validateKafkaAuthFlags();
            if (p.trafficStreamFlushIntervalSeconds <= 0) {
                throw new ParameterException("--traffic-stream-flush-interval-seconds must be positive");
            }
            if (p.heartbeatIntervalSeconds <= 0) {
                throw new ParameterException("--heartbeat-interval-seconds must be positive");
            }
            if (p.heartbeatExpirationIntervalSeconds <= p.heartbeatIntervalSeconds) {
                throw new ParameterException(
                    "--heartbeat-expiration-interval-seconds must be greater than "
                        + "--heartbeat-interval-seconds"
                );
            }
            if (p.maximumRequestAssemblyDurationSeconds <= 0) {
                throw new ParameterException("--max-request-assembly-duration-seconds must be positive");
            }
            if (p.maximumConnectionDurationSeconds <= 0) {
                throw new ParameterException("--max-connection-duration-seconds must be positive");
            }
            if (p.maximumIncompleteRequestHeaderBytes <= 0
                || p.maximumIncompleteRequestHeaderBytes > Integer.MAX_VALUE) {
                throw new ParameterException(
                    "--max-incomplete-request-header-bytes must be positive and no greater than Integer.MAX_VALUE"
                );
            }
            if (p.maximumIncompleteRequestTotalBytes < p.maximumIncompleteRequestHeaderBytes) {
                throw new ParameterException(
                    "--max-incomplete-request-total-bytes must be at least "
                        + "--max-incomplete-request-header-bytes"
                );
            }
            if ((p.kafkaParameters.kafkaBrokers != null) == p.noCapture) {
                throw new ParameterException(
                    "Expected exactly one of '--kafkaBrokers'/'--kafkaConnection' or '--noCapture' to be set"
                );
            }
            return p;
        } catch (ParameterException e) {
            System.err.println(e.getMessage());
            System.err.println("Got args: " + String.join("; ", args));
            parser.getJCommander().usage();
            System.exit(2);
            return null;
        }
    }

    protected static <T> IConnectionCaptureFactory<T> getNullConnectionCaptureFactory() {
        return ctx -> new StreamChannelConnectionCaptureSerializer<>(
            null,
            ctx.getConnectionId(),
            new StreamLifecycleManager<T>() {
                @Override
                public CodedOutputStreamHolder createStream() {
                    return new CodedOutputStreamHolder() {
                        final CodedOutputStream nullOutputStream = CodedOutputStream.newInstance(
                            OutputStream.nullOutputStream()
                        );

                        @Override
                        public int getOutputStreamBytesLimit() {
                            return -1;
                        }

                        @Override
                        public @NonNull CodedOutputStream getOutputStream() {
                            return nullOutputStream;
                        }
                    };
                }

                @Override
                public CompletableFuture<T> closeStream(CodedOutputStreamHolder outputStreamHolder, int index) {
                    return CompletableFuture.completedFuture(null);
                }
            }
        );
    }

    protected static String newCaptureActivationId() {
        return UUID.randomUUID().toString();
    }


    protected static IConnectionCaptureFactory<?> getConnectionCaptureFactory(
        Parameters params,
        RootCaptureContext rootContext,
        CaptureProcessState captureProcessState,
        @NonNull String captureActivationId
    ) throws IOException {
        if (params.kafkaParameters.kafkaBrokers != null) {
            KafkaProducer<String, byte[]> producer = null;
            try {
                var kafkaProperties = KafkaConfig.buildKafkaProperties(params.kafkaParameters);
                producer = new KafkaProducer<>(
                    kafkaProperties
                );
                var membershipConsumer = new KafkaConsumer<String, byte[]>(
                    KafkaConfig.buildMembershipConsumerProperties(
                        params.kafkaParameters,
                        params.kafakTopicName
                    )
                );
                return new KafkaCaptureFactory(
                    rootContext,
                    captureActivationId,
                    producer,
                    membershipConsumer,
                    params.kafakTopicName,
                    params.maximumTrafficStreamSize,
                    Duration.ofSeconds(params.trafficStreamFlushIntervalSeconds),
                    Duration.ofSeconds(params.heartbeatIntervalSeconds),
                    Duration.ofSeconds(params.heartbeatExpirationIntervalSeconds),
                    params.minimumKafkaTopicPartitions > 0
                        ? KafkaConfig.buildAdminProperties(params.kafkaParameters)
                        : null,
                    params.minimumKafkaTopicPartitions,
                    captureProcessState::requiredCaptureFailed,
                    captureProcessState::unstableProcessFailed
                );
            } catch (RuntimeException | IOException e) {
                if (producer != null) {
                    producer.close(Duration.ZERO);
                }
                captureProcessState.requiredCaptureFailed(e);
                if (captureProcessState.isPassThrough()) {
                    return getNullConnectionCaptureFactory();
                }
                throw e;
            }
        } else if (params.noCapture) {
            System.err.println("Capture is disabled.  Forwarding without a capture sink.");
            return getNullConnectionCaptureFactory();
        } else {
            throw new IllegalStateException("Must specify some connection capture factory options");
        }
    }

    // Utility method for converting uri string to an actual URI object. Similar logic is placed in the trafficReplayer
    // module: TrafficReplayer.java
    protected static URI convertStringToUri(String uriString) {
        try {
            return URIHelper.parseUriWithDefaultPort(uriString);
        } catch (IllegalArgumentException e) {
            System.err.println("Exception parsing URI string: " + uriString);
            System.err.println(e.getMessage());
            System.exit(3);
            return null;
        }
    }

    protected static SslContext loadBacksideSslContext(URI serverUri, boolean allowInsecureConnections)
        throws SSLException {
        if (serverUri.getScheme().equalsIgnoreCase("https")) {
            var sslContextBuilder = SslContextBuilder.forClient();
            if (allowInsecureConnections) {
                sslContextBuilder.trustManager(InsecureTrustManagerFactory.INSTANCE);
            }
            return sslContextBuilder.build();
        } else {
            return null;
        }
    }

    /**
     * Load an SSLEngine supplier from PEM files directly via Netty, without requiring the OpenSearch security plugin.
     * This is the preferred path for K8s deployments where cert-manager provides PEM-encoded secrets.
     */
    protected static Supplier<SSLEngine> loadSslEngineFromPem(
        String certChainPath, String keyPath, String trustCertPath, boolean requireClientAuth
    ) throws SSLException {
        return loadSslEngineFromPem(certChainPath, keyPath, trustCertPath, null, requireClientAuth);
    }

    protected static Supplier<SSLEngine> loadSslEngineFromPem(
        String certChainPath, String keyPath, String trustCertPath, String trustCertPem, boolean requireClientAuth
    ) throws SSLException {
        return loadSslEngineFromPem(
            certChainPath, keyPath, trustCertPath, trustCertPem, requireClientAuth, DEFAULT_SSL_PROTOCOLS);
    }

    protected static String[] parseSslProtocols(String protocols) {
        var parsed = Arrays.stream(protocols == null ? new String[0] : protocols.split(","))
            .map(String::trim)
            .filter(p -> !p.isEmpty())
            .distinct()
            .toArray(String[]::new);
        if (parsed.length == 0) {
            throw new ParameterException("--sslProtocols must list at least one protocol.");
        }
        for (var protocol : parsed) {
            if (!SUPPORTED_SSL_PROTOCOLS.contains(protocol)) {
                throw new ParameterException(
                    "Unsupported --sslProtocols value '" + protocol + "'. Supported values: " + SUPPORTED_SSL_PROTOCOLS);
            }
            if (LEGACY_SSL_PROTOCOLS.contains(protocol)) {
                log.atWarn().setMessage("Enabling legacy TLS protocol {} on the proxy listener is insecure").addArgument(protocol).log();
            }
        }
        return parsed;
    }

    protected static Supplier<SSLEngine> loadSslEngineFromPem(
        String certChainPath,
        String keyPath,
        String trustCertPath,
        String trustCertPem,
        boolean requireClientAuth,
        String sslProtocols
    ) throws SSLException {
        var builder = SslContextBuilder.forServer(new File(certChainPath), new File(keyPath))
            .protocols(parseSslProtocols(sslProtocols));
        var hasTrustCertPath = trustCertPath != null && !trustCertPath.isEmpty();
        var hasTrustCertPem = trustCertPem != null && !trustCertPem.isEmpty();
        if (hasTrustCertPath && hasTrustCertPem) {
            throw new ParameterException("Only one of --sslTrustCertFile or --sslTrustCertPemEnvVar may be specified.");
        }

        if (hasTrustCertPath) {
            builder.trustManager(new File(trustCertPath));
            if (requireClientAuth) {
                builder.clientAuth(io.netty.handler.ssl.ClientAuth.REQUIRE);
            }
        } else if (hasTrustCertPem) {
            builder.trustManager(new ByteArrayInputStream(trustCertPem.getBytes(StandardCharsets.UTF_8)));
            if (requireClientAuth) {
                builder.clientAuth(io.netty.handler.ssl.ClientAuth.REQUIRE);
            }
        } else if (requireClientAuth) {
            throw new ParameterException(
                "--sslTrustCertFile or --sslTrustCertPemEnvVar is required when --requireClientAuth is specified.");
        }
        var sslContext = builder.build();
        return () -> sslContext.newEngine(ByteBufAllocator.DEFAULT);
    }

    private static String readTrustCertPemFromEnv(String envVarName) {
        if (envVarName == null || envVarName.isEmpty()) {
            return null;
        }
        var pem = System.getenv(envVarName);
        if (pem == null || pem.isEmpty()) {
            throw new ParameterException("Environment variable " + envVarName
                + " is required by --sslTrustCertPemEnvVar but was not set or was empty.");
        }
        return pem;
    }

    protected static Map<String, String> convertPairListToMap(List<String> list) {
        if (list == null) {
            return Map.of();
        }
        var map = new LinkedHashMap<String, String>();
        for (int i = 0; i < list.size(); i += 2) {
            map.put(list.get(i), list.get(i + 1));
        }
        return map;
    }

    /**
     * Build the SSL engine supplier based on the provided parameters.
     * Uses PEM files (--sslCertChainFile + --sslKeyFile) to load certs directly via Netty.
     * Returns null when no TLS is configured.
     */
    protected static Supplier<SSLEngine> buildSslEngineSupplier(Parameters params) throws SSLException {
        boolean hasPemConfig = params.sslCertChainFilePath != null && !params.sslCertChainFilePath.isEmpty();

        if (hasPemConfig) {
            if (params.sslKeyFilePath == null || params.sslKeyFilePath.isEmpty()) {
                throw new ParameterException("--sslKeyFile is required when --sslCertChainFile is specified.");
            }
            log.info("Loading TLS from PEM files: cert={}, key={}", params.sslCertChainFilePath, params.sslKeyFilePath);
            return loadSslEngineFromPem(params.sslCertChainFilePath, params.sslKeyFilePath,
                params.sslTrustCertFilePath, readTrustCertPemFromEnv(params.sslTrustCertPemEnvVar),
                params.requireClientAuth, params.sslProtocols);
        }

        return null;
    }

    public static void main(String[] args) throws InterruptedException, IOException {
        run(args, LogManager::shutdown, code -> Runtime.getRuntime().halt(code));
    }

    /**
     * Runs the proxy with explicit fatal diagnostic-flush and process-termination boundaries.
     *
     * <p>The production entry point flushes Log4j2 and calls {@link Runtime#halt(int)}. An in-process
     * host supplies actions scoped to itself, because both production actions are JVM-wide.
     */
    public static void run(
        String[] args,
        @NonNull Runnable flushCaptureFailureDiagnostics,
        @NonNull IntConsumer haltProcess
    ) throws InterruptedException, IOException {
        System.err.println("Got args: " + String.join("; ", args));
        var processId = ProcessHelpers.getNodeInstanceName();
        var captureActivationId = newCaptureActivationId();

        var params = parseArgs(args);
        logStartupSummary(params, processId, captureActivationId);
        var backsideUri = convertStringToUri(params.backsideUriString);

        var ctx = new RootCaptureContext(
            RootOtelContext.initializeOpenTelemetryWithCollectorsOrAsNoop(
                new OtelCollectorEndpoints(params.otelTraceCollectorEndpoint, params.otelMetricsCollectorEndpoint),
                "capture",
                processId),
            new CompositeContextTracker(new ActiveContextTracker(), new ActiveContextTrackerByActivityType()),
            RootCaptureContext.SCOPE_NAME,
            processId,
            captureActivationId
        );

        var sslEngineSupplier = buildSslEngineSupplier(params);
        var captureProcessState = new CaptureProcessState(
            params.captureFailurePolicy,
            ctx.captureProcessMetrics::recordTransition
        );
        captureProcessState.addTerminationListener(
            new CaptureFailureTerminator(
                CAPTURE_FAILURE_EXIT_CODE,
                CAPTURE_FAILURE_LOG_FLUSH_TIMEOUT,
                flushCaptureFailureDiagnostics,
                haltProcess
            )
        );
        var proxy = new NettyScanningHttpProxy(
            params.frontsidePort,
            captureProcessState::unstableProcessFailed
        );
        var connectionCaptureFactory = getConnectionCaptureFactory(
            params,
            ctx,
            captureProcessState,
            captureActivationId
        );
        awaitCaptureReadiness(connectionCaptureFactory, captureProcessState);
        try {
            var pooledConnectionTimeout = params.destinationConnectionPoolSize == 0
                ? Duration.ZERO
                : Duration.parse(params.destinationConnectionPoolTimeout);
            var backsideConnectionPool = new BacksideConnectionPool(
                backsideUri,
                loadBacksideSslContext(backsideUri, params.allowInsecureConnectionsToBackside),
                params.destinationConnectionPoolSize,
                pooledConnectionTimeout
            );
            var headerCapturePredicate = HeaderValueFilteringCapturePredicate.builder()
                .methodPattern(params.suppressMethod)
                .pathPattern(params.suppressUriPath)
                .methodAndPathPattern(params.suppressMethodAndPath)
                .protocolPattern("HTTP/2.*")
                .suppressCaptureHeaderPairs(convertPairListToMap(params.suppressCaptureHeaderPairs))
                .suppressCaptureIfHeadersMissing(params.suppressCaptureIfHeadersMissing)
                .build();
            var proxyChannelInitializer =
                buildProxyChannelInitializer(ctx, backsideConnectionPool, sslEngineSupplier, headerCapturePredicate,
                    params.headerOverrides, connectionCaptureFactory,
                    new IncompleteRequestLimits(
                        Duration.ofSeconds(params.maximumRequestAssemblyDurationSeconds),
                        params.maximumIncompleteRequestHeaderBytes,
                        params.maximumIncompleteRequestTotalBytes
                    ),
                    Duration.ofSeconds(params.maximumConnectionDurationSeconds),
                    captureProcessState);
            proxy.start(proxyChannelInitializer, params.numThreads);
        } catch (Exception e) {
            closeCaptureFactory(connectionCaptureFactory);
            log.atError().setCause(e).setMessage("Caught exception while setting up the server and rethrowing").log();
            throw e;
        }
        var shutdownHook = new Thread(() -> {
            var watchdogExecutor = Executors.newSingleThreadScheduledExecutor(runnable -> {
                var thread = new Thread(runnable, "proxy-orderly-shutdown-watchdog");
                thread.setDaemon(true);
                return thread;
            });
            ScheduledFuture<?> watchdog = watchdogExecutor.schedule(
                () -> {
                    logShutdownSummary("hard_stop", processId, captureActivationId);
                    System.err.println(
                        "Orderly proxy shutdown exceeded its hard-stop deadline; halting now"
                    );
                    System.err.flush();
                    Runtime.getRuntime().halt(CAPTURE_FAILURE_EXIT_CODE);
                },
                ORDERLY_SHUTDOWN_HARD_STOP.toNanos(),
                TimeUnit.NANOSECONDS
            );
            var shutdownCompleted = false;
            try {
                System.err.println("Received shutdown signal.  Trying to shutdown cleanly");
                shutdownCompleted = performOrderlyShutdown(
                    proxy,
                    connectionCaptureFactory,
                    ORDERLY_NATURAL_DRAIN,
                    ORDERLY_RETIREMENT_DEADLINE,
                    ORDERLY_SHUTDOWN_HOOK_COMPLETION,
                    CaptureProxy::emitOrderlyShutdownDiagnostics
                );
                System.err.println("Done stopping the proxy.");
            } catch (InterruptedException e) {
                log.atError()
                    .setCause(e)
                    .setMessage(
                        "event=capture_shutdown_interrupted processId={} captureActivationId={}"
                    )
                    .addArgument(processId)
                    .addArgument(captureActivationId)
                    .log();
                System.err.println("Caught InterruptedException while shutting down, resetting interrupt status: " + e);
                Thread.currentThread().interrupt();
            } catch (RuntimeException e) {
                log.atError()
                    .setCause(e)
                    .setMessage(
                        "event=capture_shutdown_failed processId={} captureActivationId={}"
                    )
                    .addArgument(processId)
                    .addArgument(captureActivationId)
                    .log();
            } finally {
                logShutdownSummary(
                    shutdownCompleted ? "completed" : "incomplete",
                    processId,
                    captureActivationId
                );
                if (shutdownCompleted) {
                    watchdog.cancel(false);
                    watchdogExecutor.shutdownNow();
                }
            }
        });
        Runtime.getRuntime().addShutdownHook(shutdownHook);
        // This loop just gives the main() function something to do while the netty event loops
        // work in the background.
        try {
            proxy.waitForClose();
        } catch (InterruptedException e) {
            stopInterruptedInProcessRun(proxy, connectionCaptureFactory);
            throw e;
        } finally {
            try {
                Runtime.getRuntime().removeShutdownHook(shutdownHook);
            } catch (IllegalStateException ignored) {
                // JVM shutdown has already started and owns execution of the registered hook.
            }
        }
    }

    static void logStartupSummary(
        @NonNull Parameters params,
        @NonNull String processId,
        @NonNull String captureActivationId
    ) {
        log.atInfo()
            .setMessage(
                "event=capture_startup_summary processId={} captureActivationId={} listenPort={} "
                    + "captureMode={} kafkaTopic={} failurePolicy={} traceExportEnabled={} metricExportEnabled={}"
            )
            .addArgument(processId)
            .addArgument(captureActivationId)
            .addArgument(params.frontsidePort)
            .addArgument(params.noCapture ? "disabled" : "kafka")
            .addArgument(params.noCapture ? "none" : params.kafakTopicName)
            .addArgument(params.captureFailurePolicy.name().toLowerCase(java.util.Locale.ROOT))
            .addArgument(isConfigured(params.otelTraceCollectorEndpoint))
            .addArgument(isConfigured(params.otelMetricsCollectorEndpoint))
            .log();
    }

    static void logShutdownSummary(
        @NonNull String outcome,
        @NonNull String processId,
        @NonNull String captureActivationId
    ) {
        log.atInfo()
            .setMessage(
                "event=capture_shutdown_summary outcome={} processId={} captureActivationId={}"
            )
            .addArgument(outcome)
            .addArgument(processId)
            .addArgument(captureActivationId)
            .log();
    }

    private static boolean isConfigured(String endpoint) {
        return endpoint != null && !endpoint.isBlank();
    }

    private static void stopInterruptedInProcessRun(
        NettyScanningHttpProxy proxy,
        IConnectionCaptureFactory<?> connectionCaptureFactory
    ) {
        try {
            proxy.stopAcceptingNewConnections();
            proxy.disconnectActiveConnections().join();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (RuntimeException e) {
            log.atWarn().setCause(e).setMessage("Unable to close proxy connections after interruption").log();
        } finally {
            try {
                closeCaptureFactory(connectionCaptureFactory);
            } finally {
                try {
                    proxy.stopEventLoops();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }

    static void awaitCaptureReadiness(
        IConnectionCaptureFactory<?> connectionCaptureFactory,
        CaptureProcessState captureProcessState
    ) {
        if (!(connectionCaptureFactory instanceof IConnectionCaptureReadiness readiness)) {
            return;
        }
        try {
            readiness.readyForConnections().join();
        } catch (java.util.concurrent.CompletionException e) {
            if (captureProcessState.isPassThrough()) {
                return;
            }
            throw new IllegalStateException(
                "Capture did not become ready before opening the source listener",
                e.getCause() == null ? e : e.getCause()
            );
        }
    }

    static boolean performOrderlyShutdown(
        NettyScanningHttpProxy proxy,
        IConnectionCaptureFactory<?> connectionCaptureFactory,
        Duration naturalDrain,
        Duration retirementDeadline,
        Duration shutdownHookCompletion,
        Runnable retirementDeadlineAction
    ) throws InterruptedException {
        requirePositive(naturalDrain, "naturalDrain");
        requirePositive(retirementDeadline, "retirementDeadline");
        requirePositive(shutdownHookCompletion, "shutdownHookCompletion");
        if (naturalDrain.compareTo(retirementDeadline) >= 0
            || retirementDeadline.compareTo(shutdownHookCompletion) >= 0) {
            throw new IllegalArgumentException(
                "Orderly shutdown requires naturalDrain < retirementDeadline < shutdownHookCompletion"
            );
        }

        var startNanos = System.nanoTime();
        proxy.stopAcceptingNewConnections();
        var retirement = connectionCaptureFactory instanceof IOrderlyRetirableCaptureFactory retirable
            ? retirable.retireForOrderlyShutdown()
            : CompletableFuture.<Void>completedFuture(null);
        var drained = CompletableFuture.allOf(retirement, proxy.whenNoActiveConnections());
        var failed = false;
        try {
            if (!awaitUntil(drained, startNanos, naturalDrain)) {
                log.atWarn()
                    .setMessage(
                        "Natural proxy connection drain expired; disconnecting {} remaining connections"
                    )
                    .addArgument(proxy.activeConnectionCount())
                    .log();
                proxy.disconnectActiveConnections();
                if (!awaitUntil(drained, startNanos, retirementDeadline)) {
                    retirementDeadlineAction.run();
                }
            }
        } catch (ExecutionException e) {
            failed = true;
            log.atError()
                .setCause(e.getCause())
                .setMessage("Orderly proxy retirement failed; proceeding with bounded cleanup")
                .log();
            proxy.disconnectActiveConnections();
        }

        var cleanup = new CompletableFuture<Void>();
        var cleanupThread = new Thread(() -> {
            try {
                closeCaptureFactory(connectionCaptureFactory);
                proxy.stopEventLoops();
                cleanup.complete(null);
            } catch (Throwable t) {
                cleanup.completeExceptionally(t);
            }
        }, "proxy-orderly-shutdown-cleanup");
        cleanupThread.setDaemon(true);
        cleanupThread.start();

        try {
            if (!awaitUntil(cleanup, startNanos, shutdownHookCompletion)) {
                log.atError()
                    .setMessage(
                        "Orderly proxy cleanup did not finish before the shutdown hook completion boundary"
                    )
                    .log();
                return false;
            }
            return !failed;
        } catch (ExecutionException e) {
            log.atError()
                .setCause(e.getCause())
                .setMessage("Orderly proxy resource cleanup failed")
                .log();
            return false;
        }
    }

    private static boolean awaitUntil(
        CompletableFuture<?> future,
        long startNanos,
        Duration deadline
    ) throws InterruptedException, ExecutionException {
        var remainingNanos = deadline.toNanos() - (System.nanoTime() - startNanos);
        if (remainingNanos <= 0) {
            return future.isDone() && !future.isCompletedExceptionally();
        }
        try {
            future.get(remainingNanos, TimeUnit.NANOSECONDS);
            return true;
        } catch (TimeoutException e) {
            return false;
        }
    }

    private static void emitOrderlyShutdownDiagnostics() {
        log.atError()
            .setMessage(
                "Orderly proxy retirement missed its deadline; emitting thread diagnostics and flushing logs"
            )
            .log();
        Thread.getAllStackTraces().forEach((thread, stack) -> {
            System.err.println("THREAD " + thread.getName() + " state=" + thread.getState());
            for (var frame : stack) {
                System.err.println("    at " + frame);
            }
        });
        System.err.flush();
        LogManager.shutdown();
    }

    private static void requirePositive(@NonNull Duration value, String name) {
        if (value.isZero() || value.isNegative()) {
            throw new IllegalArgumentException(name + " must be positive");
        }
    }

    private static void closeCaptureFactory(IConnectionCaptureFactory<?> connectionCaptureFactory) {
        if (connectionCaptureFactory instanceof AutoCloseable closeable) {
            try {
                closeable.close();
            } catch (Exception e) {
                log.atWarn().setCause(e).setMessage("Unable to close the capture factory cleanly").log();
            }
        }
    }

    @SuppressWarnings("java:S4030") // Collections removeStrings and addBufs are incorrectly reported as being unused
    static <T> ProxyChannelInitializer<T> buildProxyChannelInitializer(RootCaptureContext rootContext,
                                                                BacksideConnectionPool backsideConnectionPool,
                                                                Supplier<SSLEngine> sslEngineSupplier,
                                                                @NonNull RequestCapturePredicate headerCapturePredicate,
                                                                List<String> headerOverridesArgs,
                                                                IConnectionCaptureFactory<T> connectionFactory,
                                                                IncompleteRequestLimits incompleteRequestLimits,
                                                                Duration maximumConnectionDuration,
                                                                CaptureProcessState captureProcessState)
    {
        var headers = new ArrayList<>(convertPairListToMap(headerOverridesArgs).entrySet());
        Collections.reverse(headers);
        final var addBufs = new ArrayList<ByteBuf>(headers.size());

        for (var kvp : headers) {
            addBufs.add(
                Unpooled.unreleasableBuffer(
                    Unpooled.wrappedBuffer(
                        (kvp.getKey() + ": " + kvp.getValue()).getBytes(StandardCharsets.UTF_8))));
        }

        return new ProxyChannelInitializer<>(
            rootContext,
            backsideConnectionPool,
            sslEngineSupplier,
            connectionFactory,
            getNullConnectionCaptureFactory(),
            headerCapturePredicate,
            incompleteRequestLimits,
            maximumConnectionDuration,
            captureProcessState
        ) {
            @Override
            protected void initChannel(@NonNull SocketChannel ch) throws IOException {
                super.initChannel(ch);
                final var pipeline = ch.pipeline();
                int i = 0;
                for (var kvp : headers) {
                    pipeline.addAfter(ProxyChannelInitializer.CAPTURE_HANDLER_NAME, "AddHeader-" + kvp.getKey(),
                        new HeaderAdderHandler(addBufs.get(i++)));
                }

                for (var kvp : headers) {
                    pipeline.addAfter(ProxyChannelInitializer.CAPTURE_HANDLER_NAME, "RemoveHeader-" + kvp.getKey(),
                        new HeaderRemoverHandler(kvp.getKey() + ":"));
                }
            }
        };
    }
}
