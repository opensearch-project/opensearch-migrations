package org.opensearch.migrations.bulkload.version_os_2_11;

import java.time.Clock;
import java.util.function.Consumer;

import org.opensearch.migrations.bulkload.workcoordination.AbstractedHttpClient;
import org.opensearch.migrations.bulkload.workcoordination.OpenSearchWorkCoordinator;

import com.fasterxml.jackson.databind.JsonNode;

public class OpenSearchWorkCoordinator_OS_2_11 extends OpenSearchWorkCoordinator {    
        public OpenSearchWorkCoordinator_OS_2_11(
            AbstractedHttpClient httpClient,
            String indexNameSuffix,
            long tolerableClientServerClockDifferenceSeconds,
            String workerId
        ) {
            super(httpClient, indexNameSuffix, tolerableClientServerClockDifferenceSeconds, workerId);
        }

        public OpenSearchWorkCoordinator_OS_2_11(
            AbstractedHttpClient httpClient,
            String indexNameSuffix,
            long tolerableClientServerClockDifferenceSeconds,
            String workerId,
            Clock clock,
            Consumer<WorkItemAndDuration> workItemConsumer
        ) {
            super(httpClient,
                indexNameSuffix,
                tolerableClientServerClockDifferenceSeconds,
                workerId,
                clock,
                workItemConsumer);
        }

        protected String getCoordinationIndexSettingsBody(){
            return "{\n"
            + "  \"settings\": {\n"
            + "   \"index\": {"
            + "    \"number_of_shards\": 1,\n"
            + "    \"number_of_replicas\": 1,\n"
            + "    \"refresh_interval\": \"30s\"\n"
            + "   }\n"
            + "  },\n"
            + "  \"mappings\": {\n"
            + "    \"properties\": {\n"
            + "      \"" + EXPIRATION_FIELD_NAME + "\": {\n"
            + "        \"type\": \"long\"\n"
            + "      },\n"
            + "      \"" + COMPLETED_AT_FIELD_NAME + "\": {\n"
            + "        \"type\": \"long\"\n"
            + "      },\n"
            + "      \"leaseHolderId\": {\n"
            + "        \"type\": \"keyword\",\n"
            + "        \"norms\": false\n"
            + "      },\n"
            + "      \"status\": {\n"
            + "        \"type\": \"keyword\",\n"
            + "        \"norms\": false\n"
            + "      },\n"
            + "     \"" + SUCCESSOR_ITEMS_FIELD_NAME + "\": {\n"
            + "       \"type\": \"keyword\",\n"
            + "        \"norms\": false\n"
            + "      },\n"
            + "      \"" + REQUIRED_MEMORY_TIER_FIELD_NAME + "\": {\n"
            + "        \"type\": \"long\"\n"
            + "      },\n"
            + "      \"" + LEASE_ACQUIRED_AT_FIELD_NAME + "\": {\n"
            + "        \"type\": \"long\"\n"
            + "      },\n"
            + "      \"" + LEASE_ABANDONED_FIELD_NAME + "\": {\n"
            + "        \"type\": \"boolean\"\n"
            + "      },\n"
            + COMMITTED_METRICS_MAPPING
            + "    }\n"
            + "  }\n"
            + "}\n";
        }

        protected String getPathForUpdates(String workItemId) {
            return indexName + "/_update/" + workItemId + "?refresh=true";
        }

        protected String getPathForBulkUpdates() {
            return indexName + "/_bulk?refresh=true";
        }

        protected String getPathForSingleDocumentUpdateByQuery() { return indexName + "/_update_by_query?refresh=true&max_docs=1"; }

        protected String getPathForGets(String workItemId) {
            return indexName + "/_doc/" + workItemId;
        }

        protected String getPathForSearches() {
            return indexName + "/_search";
        }

        protected int getTotalHitsFromSearchResponse(JsonNode searchResponse) {
            return searchResponse.path("hits").path("total").path("value").asInt();
        }


}
