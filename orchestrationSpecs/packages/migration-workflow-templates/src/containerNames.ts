/**
 * Container names for migration workloads.
 *
 * The CloudWatch dashboard generators under deployment/k8s/scripts use these names in their queries.
 */
export const CONTAINER_NAMES = {
    BULK_LOADER: "bulk-loader",
    REPLAYER: "replayer",
    PROXY: "proxy",
} as const;
