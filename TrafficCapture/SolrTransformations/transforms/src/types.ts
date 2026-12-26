/**
 * Type definitions for the IJsonTransformer request/response contract.
 *
 * These types mirror the Java-side JsonKeysForHttpMessage (v2) schema
 * used by the Solr request/response transforms through
 * `IJsonTransformer.transformJson(Object) → Object`.
 *
 * @see IJsonTransformer — the single-method interface
 * @see JsonKeysForHttpMessage — canonical key definitions for v2 schema
 */

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/**
 * HTTP message payload — at most one body key will be present.
 *
 * @see JsonKeysForHttpMessage.INLINED_JSON_BODY_DOCUMENT_KEY
 * @see JsonKeysForHttpMessage.INLINED_TEXT_BODY_DOCUMENT_KEY
 * @see JsonKeysForHttpMessage.INLINED_NDJSON_BODIES_DOCUMENT_KEY
 * @see JsonKeysForHttpMessage.INLINED_BINARY_BODY_DOCUMENT_KEY
 * @see JsonKeysForHttpMessage.INLINED_BASE64_BODY_DOCUMENT_KEY
 */
export interface Payload {
  inlinedJsonBody?: unknown;
  inlinedTextBody?: string;
  inlinedJsonSequenceBodies?: unknown[];
  inlinedBinaryBody?: unknown;
  inlinedBase64Body?: string;
}

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

/**
 * HTTP header map. Values are string (single) or string[] (multi-valued).
 *
 * In the v2 schema (request transforms), headers are nested under a
 * `"headers"` key as a case-insensitive map.
 *
 * @see JsonKeysForHttpMessage.HEADERS_KEY
 * @see ListKeyAdaptingCaseInsensitiveHeadersMap
 */
export interface HttpHeaders {
  [key: string]: string | string[];
}

// ---------------------------------------------------------------------------
// Request message — v2 schema (JsonKeysForHttpMessage)
// ---------------------------------------------------------------------------

/**
 * An HTTP request as seen by request transforms.
 *
 * Matches the v2 schema from {@link HttpJsonRequestWithFaultingPayload}.
 * The GraalVM bridge passes this to `transformJson()` for request transforms.
 *
 * @see JsonKeysForHttpMessage.METHOD_KEY — "method"
 * @see JsonKeysForHttpMessage.URI_KEY — "URI"
 * @see JsonKeysForHttpMessage.PROTOCOL_KEY — "protocol"
 * @see JsonKeysForHttpMessage.HEADERS_KEY — "headers"
 * @see JsonKeysForHttpMessage.PAYLOAD_KEY — "payload"
 * @see JsonKeysForHttpMessage.HTTP_MESSAGE_SCHEMA_VERSION_KEY — "transformerMessageVersion"
 * @see JsonKeysForHttpMessage.PRESERVE_KEY — "preserve"
 */
export interface HttpRequestMessage {
  method: string;
  URI: string;
  protocol?: string;
  headers?: HttpHeaders;
  payload?: Payload;
  transformerMessageVersion?: number;
  preserve?: string[];
}

/**
 * An HTTP response as seen by request transforms.
 *
 * Matches the v2 schema from {@link HttpJsonResponseWithFaultingPayload}.
 *
 * Note: `code` is a string in Java (`HttpJsonResponseWithFaultingPayload.code()`
 * returns String).
 *
 * @see JsonKeysForHttpMessage.STATUS_CODE_KEY — "code"
 * @see JsonKeysForHttpMessage.STATUS_REASON_KEY — "reason"
 */
export interface HttpResponseMessage {
  code: string;
  reason?: string;
  protocol?: string;
  headers?: HttpHeaders;
  payload?: Payload;
  transformerMessageVersion?: number;
  preserve?: string[];
}

// ---------------------------------------------------------------------------
// Transform function — mirrors IJsonTransformer.transformJson(Object)
// ---------------------------------------------------------------------------

/**
 * A transform function.
 *
 * Mirrors `IJsonTransformer.transformJson(Object) → Object`. The input
 * is fully dynamic — it may be an {@link HttpRequestMessage} or an
 * {@link HttpResponseMessage}. The transformer inspects the shape to decide
 * what to do.
 *
 * @see IJsonTransformer.transformJson
 */
export type TransformFn = (msg: unknown) => unknown;
