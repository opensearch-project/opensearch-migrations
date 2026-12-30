package org.opensearch.migrations.utils.kafka;

import java.io.BufferedReader;
import java.io.InputStreamReader;

import org.opensearch.migrations.trafficcapture.kafkaoffloader.KafkaConfig;

import com.beust.jcommander.JCommander;
import com.beust.jcommander.Parameter;
import com.beust.jcommander.ParameterException;
import com.beust.jcommander.ParametersDelegate;
import lombok.extern.slf4j.Slf4j;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.common.TopicPartition;

@Slf4j
public class KafkaLoaderFromFile {
    public static final String DEFAULT_TOPIC_NAME = "logging-traffic-topic";
    public static final int DEFAULT_BATCH_SIZE = 500;

    public static class Parameters {
        @Parameter(required = false,
                names = { "--inputFile", "input-file" },
                arity = 1,
                description = "The gzip compressed file containing Capture Proxy produced traffic streams.")
        public String inputFile;
        @Parameter(required = false,
                names = { "--stdin" },
                description = "Read uncompressed records from stdin instead of a file.")
        public boolean stdin = false;
        @Parameter(required = false,
                names = { "--topicName", "topic-name" },
                arity = 1,
                description = "The Kafka topic name to use.")
        public String topicName = DEFAULT_TOPIC_NAME;
        @Parameter(required = false,
                names = { "--batchSize", "batch-size" },
                arity = 1,
                description = "The number of records to batch when sending to Kafka.")
        public int batchSize = DEFAULT_BATCH_SIZE;
        @Parameter(required = false,
                names = { "--consumerGroupProgress" },
                arity = 1,
                description = "Describe offset and replay-time progress for this consumer group.")
        public String consumerGroupProgress;
        @Parameter(required = false,
                names = { "--skipRecordConsumerGroup" },
                arity = 1,
                description = "Advance this inactive consumer group past one record. Requires "
                    + "--skipRecordTopic, --skipRecordPartition, and --skipRecordExpectedOffset.")
        public String skipRecordConsumerGroup;
        @Parameter(required = false,
                names = { "--skipRecordTopic" },
                arity = 1,
                description = "Topic of the record to skip.")
        public String skipRecordTopic;
        @Parameter(required = false,
                names = { "--skipRecordPartition" },
                arity = 1,
                description = "Partition of the record to skip.")
        public Integer skipRecordPartition;
        @Parameter(required = false,
                names = { "--skipRecordExpectedOffset" },
                arity = 1,
                description = "Offset of the record to skip. The group's committed offset must equal it.")
        public Long skipRecordExpectedOffset;
        @ParametersDelegate
        public KafkaConfig.KafkaParameters kafkaParameters = new KafkaConfig.KafkaParameters();
    }

    static Parameters parseArgs(String[] args) {
        Parameters p = new Parameters();
        JCommander jCommander = new JCommander(p);
        try {
            jCommander.parse(args);
            if (p.kafkaParameters.kafkaBrokers == null) {
                throw new ParameterException("Missing required parameter: --kafkaBrokers");
            }
            validateSkipRecordArgs(p);
            if (p.skipRecordConsumerGroup != null) {
                return p;
            }
            if (p.consumerGroupProgress != null && (p.stdin || p.inputFile != null)) {
                throw new ParameterException(
                        "--consumerGroupProgress cannot be combined with --inputFile or --stdin");
            }
            if (p.consumerGroupProgress == null && !p.stdin && p.inputFile == null) {
                throw new ParameterException("Must specify either --inputFile or --stdin");
            }
            if (p.stdin && p.inputFile != null) {
                throw new ParameterException("Cannot specify both --inputFile and --stdin");
            }
            return p;
        } catch (ParameterException e) {
            log.error(e.getMessage());
            log.error("Got args: {}", String.join("; ", args));
            jCommander.usage();
            System.exit(2);
            return null;
        }
    }

    private static void validateSkipRecordArgs(Parameters p) {
        var skipArgsGiven = p.skipRecordTopic != null || p.skipRecordPartition != null
            || p.skipRecordExpectedOffset != null;
        if (p.skipRecordConsumerGroup == null) {
            if (skipArgsGiven) {
                throw new ParameterException(
                        "--skipRecordTopic, --skipRecordPartition, and --skipRecordExpectedOffset require "
                            + "--skipRecordConsumerGroup");
            }
            return;
        }
        if (p.skipRecordTopic == null || p.skipRecordPartition == null || p.skipRecordExpectedOffset == null) {
            throw new ParameterException(
                    "--skipRecordConsumerGroup requires --skipRecordTopic, --skipRecordPartition, and "
                        + "--skipRecordExpectedOffset");
        }
        if (p.consumerGroupProgress != null || p.stdin || p.inputFile != null) {
            throw new ParameterException(
                    "--skipRecordConsumerGroup cannot be combined with --consumerGroupProgress, --inputFile, "
                        + "or --stdin");
        }
    }

    /** Exit code when a skip request is refused before any offset changes. */
    static final int SKIP_RECORD_REFUSED_EXIT_CODE = 3;

    public static void main(String[] args) throws Exception {
        var params = parseArgs(args);
        if (params.skipRecordConsumerGroup != null) {
            try (var admin = Admin.create(KafkaConfig.buildAdminProperties(params.kafkaParameters))) {
                System.out.print(KafkaConsumerGroupRecordSkip.render(KafkaConsumerGroupRecordSkip.skip(
                        admin,
                        params.skipRecordConsumerGroup,
                        new TopicPartition(params.skipRecordTopic, params.skipRecordPartition),
                        params.skipRecordExpectedOffset)));
            } catch (KafkaConsumerGroupRecordSkip.RefusedException e) {
                System.out.println("Refused: " + e.getMessage());
                System.out.flush();
                System.exit(SKIP_RECORD_REFUSED_EXIT_CODE);
            }
            return;
        }
        if (params.consumerGroupProgress != null) {
            try (var admin = Admin.create(KafkaConfig.buildAdminProperties(params.kafkaParameters))) {
                System.out.print(KafkaConsumerGroupProgress.render(
                        KafkaConsumerGroupProgress.query(admin, params.consumerGroupProgress)));
            }
            return;
        }
        var kafkaLoader = new KafkaLoader(
                params.kafkaParameters.kafkaPropertyFile,
                params.kafkaParameters.kafkaBrokers,
                params.kafkaParameters.kafkaClientId,
                Boolean.TRUE.equals(params.kafkaParameters.legacyEnableMSKAuth)
        );
        if (params.stdin) {
            kafkaLoader.loadRecordsToKafkaFromReader(
                    new BufferedReader(new InputStreamReader(System.in)),
                    params.topicName,
                    params.batchSize
            );
        } else {
            kafkaLoader.loadRecordsToKafkaFromCompressedFile(
                    params.inputFile,
                    params.topicName,
                    params.batchSize
            );
        }
    }
}
