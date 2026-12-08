# RFC — Replay OpenSearch traffic under mapped IAM identities

Let customers configure “requests signed by source `SearchReader` replay as target `ReplayReader`” once, across credential refreshes. The capture proxy verifies the signer of each original request. The replayer signs the transformed operation with the mapped target credentials, and the target makes its own authorization decision. A source-denied `DELETE` can therefore exercise the target’s `DELETE` policy. The live objective is target dispatch within ten seconds of the workload request reaching the source.

## Client and capture proxy changes

Enable verified identity capture per source with `--aws-sigv4a-verified-identity=sts-pair`. The default is `off`. In the first release, regional STS supplies the IAM identity for both enrollment calls. This keeps enrollment independent of the source cluster’s engine version and fine-grained access control (FGAC) settings. A future `passive` mode would support clients that already sign with SigV4a and cannot add a refresh hook.

### Request flow

Each request uses the same listener. The proxy finishes reading the headers and validates `Host` **before** it hands any bytes to the Kafka capture handler or a downstream. The two probes and the first workload request can reach three different replicas.

```mermaid
flowchart LR
    C[Client] -->|STS probe 1| A[Proxy A]
    C -->|STS probe 2| B[Proxy B]
    C -->|Ordinary request| P[Proxy C]
    A -->|GetCallerIdentity| S[Regional STS]
    B -->|GetCallerIdentity| S
    A -.->|Store first proof| T[(Shared enrollment table)]
    B -.->|Read proof and commit binding| T
    P -.->|Read binding on local miss| T
    P -->|Original request| O[Source OpenSearch]
    P -->|Captured traffic with verdict and identity at EOM| K[(Kafka)]
```

STS receives both probe messages. Their requests and responses produce zero Kafka records and zero source-cluster requests. The dotted arrows carry enrollment metadata. Ordinary traffic goes to **both Kafka and the source** under the existing capture-before-forward rules. Its end-of-message (EOM) record carries the verification verdict and available identity.

| Proxy option | Behavior |
| --- | --- |
| `--aws-sts-endpoint https://sts.us-east-2.amazonaws.com` (proposed) | Defaults to the AWS regional STS endpoint for the configured Region and partition. An operator may override it with a trusted HTTPS STS origin, including an appropriate AWS-provided VPC endpoint DNS name. The client signs that authority. The proxy matches the inbound `Host`, dials this fixed destination, verifies TLS for its hostname and preserves the signed `Host`. Private DNS allows the standard regional name to work without an override. |
| `--max-incomplete-request-header-bytes 65536` (existing) | Example override for a 64 KiB aggregate limit per request. The current default is 10 MiB. In verification mode count the wire bytes of **all** header fields, including delimiters through the final blank line, across all reads. The request line has its own parser limit and the body is outside this count. Reject an over-limit block before dispatch or capture. |

### Buffer all request headers before forwarding

**In every verification mode, the proxy holds the request line and every header through the blank line ending the HTTP/1.1 header section. It writes the first byte of the request downstream only after validating `Host` against the configured route.** This applies to every request on a reused connection, including requests whose headers and first body bytes arrive in the same Netty read.

1. **Read the original headers.** Today `LoggingHttpHandler` uses `PassThruHttpHeaders` to keep framing fields and configured capture-predicate fields. In verification mode, collect all fields from inbound plaintext, before header overrides or other transformations. Retain the original byte slices across reads, including repeated fields in wire order. Bound the request line and headers by size and deadline. While the block is incomplete, continue reading. Reject an oversized or timed-out block locally.
2. **Build the canonical headers.** The header-signed request carries `SignedHeaders=…` inside `Authorization`. Any named field can precede or follow `Authorization`. Once the block is complete, look up every listed name case-insensitively, including `host`. Construct the `CanonicalHeaders` block from lowercase, sorted names and AWS-normalized values, combining repeated values in their received order. Construct the semicolon-delimited `SignedHeaders` line from the signed names. Both are inputs the verifier builds locally. A missing listed field or omitted `host` makes the signature ineligible for `AUTHENTICATED`. [AWS canonical request format](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html#create-canonical-request)
3. **Validate the destination and release the bytes.** Require exactly one valid `Host` matching a configured source authority or, in `sts-pair`, the configured regional STS authority. Preserve its original value, including any explicit port, for signing and forwarding. Reject a missing, ambiguous or unrecognized authority locally before writing to either downstream. Once the workload route is known, release the buffered bytes in order through the existing capture-before-forward path and stream the body. The host check establishes the destination. The signature verdict goes on EOM after the verifier has checked payload integrity. STS probes also require the operation checks below.

### Enroll through regional STS on the capture port

On refresh, use the same **AWS signing credentials** for both probes and the workload. Sign two native `POST /` requests for service `sts` with body `Action=GetCallerIdentity&Version=2011-06-15`. Sign the configured STS `Host` and the intended capture source. The first successful enrollment response includes a challenge. The client signs that challenge in the second request, which makes the two messages distinct even within one second. Use the same host override as workload traffic to connect to the capture listener and verify TLS for the capture hostname while sending the signed STS host.

**ALB configuration.** If the existing listener already forwards the STS hostname to the proxy target group through its default action, it needs no additional rule. If it forwards only named workload hosts, add the exact regional STS host to a rule forwarding to that same group. Use HTTP/1.1 from ALB to proxy and preserve the signed host and request target. On a standard `443` listener, the default behavior preserves an ordinary hostname with no explicit port. Set `routing.http.preserve_host_header.enabled=true` to preserve an explicitly signed port or avoid appending the listener’s nonstandard port. Check for host or URL rewrites on matching rules. [Listener rules](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-rules.html) · [Host header preservation](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html#host-header-preservation)

**Route each HTTP request.** Today `FrontsideHandler.channelActive` acquires a source connection before reading, and `ProxyChannelInitializer` installs the capture handler ahead of it. In verification mode place the routing decision ahead of both handlers. If one read spans two HTTP messages, pass only the current message’s bytes to its selected path. Keep STS responses on the enrollment path and return responses to the client in HTTP request order. An ALB can reuse one backend connection for requests from different clients. [ALB backend connections](https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html#http-connections)

| Complete request headers | Where the bytes go |
| --- | --- |
| Workload request on the ordinary source route | Release the original headers to the existing source path, then stream the body under existing capture and backpressure rules. No workload body buffering is needed for routing. |
| Configured STS host with SigV4a `sts` scope | Validate the method, target, enrollment fields and small, exact `GetCallerIdentity` form body. Forward the original signed inputs to the fixed regional STS endpoint over TLS verified for that endpoint. Reject conflicting host/service selectors or an invalid probe locally. |

On EKS, reuse the cluster’s existing regional STS egress or interface VPC endpoint if reachable from the capture proxy pod. `GetCallerIdentity` requires no IAM grant, even when an identity policy explicitly denies it. A **customer-managed policy attached to an STS interface VPC endpoint** can independently block the call through that endpoint. The default endpoint policy permits it. For example, an endpoint policy allowing only `AssumeRole` blocks `GetCallerIdentity` there. Because the client signs the probe, principal conditions apply to the original caller. [GetCallerIdentity](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html) · [AWS’s STS endpoint policy example](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sts_vpc_endpoint_policies.html#reference_sts_vpc_endpoint_policies_example_actions)

**Supported principals.** Validate the STS response’s `Account`, `Arn` and `UserId` together. For `arn:<partition>:sts::<account>:assumed-role/<role-name>/<session-name>`, require a matching account and the same session name in `<role-id>:<session-name>`. Store the partition, account, stable role ID and display name. The assumed-role ARN omits the IAM role path. For `arn:<partition>:iam::<account>:user/<path-and-name>`, store the full user ARN. In the first release, an account root ARN, an STS `federated-user` ARN, any other ARN type, or inconsistent response fields produce a local enrollment error. The proxy publishes no binding for that attempt. A federated **assumed-role session** is supported when STS returns the `assumed-role` form. [IAM ARN formats](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-arns) · [STS example responses](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html)

STS identifies the signer even if the source would deny that principal every operation. The replay table selects which source principals can use target roles. This enrollment is service-independent. Extending workload verification beyond OpenSearch requires a source that accepts SigV4a and a verifier that implements that service’s canonicalization and payload-signing rules. HMAC SigV4 workload requests still receive the `SIGV4` verdict.

**Live verification, December 8, 2026.** 

The managed-domain study found that `authinfo` returned a stable role ARN on the FGAC-enabled OpenSearch 2.17 and Elasticsearch 6.7.0, 6.8.0 and 7.10.2 domains. On the FGAC-disabled 7.10.2 domain, both `authinfo` paths returned `404` even though `GET /` accepted the same SigV4a credentials. STS supplied the identity in that configuration.

A local TLS relay also exercised the native route on one listening port. Two signed POSTs reached regional STS and a signed GET on another connection reached the managed domain. All returned `200`. In a separate HTTP/1.1 serialization check, botocore 1.44.20 with urllib3 2.8.0 emitted `Host` fifth at byte offset 157 for a SigV4a STS probe with content-type and challenge headers.

### Share enrollment across proxy replicas

Use one authoritative regional table for a capture fleet. Key each item by **capture tenant, configured source and full AWS access key ID**. Distribute items by that complete key. Each item has a state, version and logical expiry. Writes must be atomic per item, and an acknowledged binding must be readable immediately from another replica. A DynamoDB base table with conditional writes and strongly consistent `GetItem` satisfies those requirements. Grant the capture proxies read/write access to this table. The replayer receives the verified identity in the EOM. [DynamoDB read consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html) · [Conditional writes](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html)

| Event | What must happen before the client receives success |
| --- | --- |
| Probe 1 reaches A | Forward to STS. After validating the correlated STS success and supported principal, conditionally create `PENDING` with the first signed-message digest and signature, STS identity evidence, session-token fingerprint, random challenge and short expiry. Return the challenge **after the write is acknowledged**. A retry for the same authenticated session reuses the live pending challenge. |
| Probe 2 reaches B | Read the pending item consistently and check the signed challenge. Confirm probe 2 with STS. Require matching STS caller, token fingerprint and two distinct signed-message digests. Use both proofs to derive one verification key. Conditionally replace that exact pending version with `BOUND` containing the public key, principal, fingerprint and expiry. Return enrollment success **after this write is acknowledged**. |
| A write races, times out or a response is lost | Re-read the item consistently. An equivalent committed result makes the retry idempotent. For `BOUND`, confirm the current STS-accepted probe verifies with the stored key and matches the stored identity before acknowledging it. Mismatched evidence or a stale challenge fails that attempt and cannot overwrite a live binding. If the write outcome cannot be confirmed, return a retryable enrollment error. |

The second distinct, STS-confirmed proof triggers derivation. A conditional-write conflict only triggers a re-read. Keep the binding immutable for its lifetime and discard the first proof on promotion. Enforce expiry on reads even while physical cleanup is pending. A fresh enrollment may conditionally replace an expired item with a new version. `GetCallerIdentity` supplies no credential expiration. Cap the binding lifetime by a configured maximum age and any independently known earlier expiry. A still-active client must re-enroll if its binding expires first.

**First workload request on C.** At header completion, look for an unexpired `BOUND` entry in a bounded, process-local cache. On a miss, start a strongly consistent asynchronous read immediately. Coalesce concurrent reads for that key, cache successful bindings until at most their expiry, and allow a new read after a miss or a `PENDING` result. Compute the body hash while the read is in flight. At EOM, wait only for the outstanding lookup and signature check, on a continuation outside the Netty event loop. Apply bounded backpressure to preserve observation order on that connection. Warm requests verify locally.

Give the lookup a bounded deadline within the ten-second replay budget. If the binding is pending, absent, expired or unavailable by the deadline, publish `PUBLIC_KEY_UNKNOWN` and skip mapped replay. Record store timeouts separately from unenrolled credentials. A known key with a mismatching signature or token gets `NOT_AUTHENTICATED`. For a critical mutation, an outstanding lookup can delay its **final downstream bytes** because the existing protocol requires Kafka to acknowledge EOM first. Measure that latency separately from enrollment latency.

If the first write becomes costly, the proxy could put its authenticated first-proof evidence into the opaque challenge the client already echoes. That would save the pending write and read, at the cost of managing a fleet-wide key to authenticate challenges. The third replica would still need the completed binding. The initial design uses the table for both steps.

### Session sizes and load

| Field | Size and placement |
| --- | --- |
| Session lookup ID | The temporary **access key ID** is commonly 20 ASCII bytes. The STS API accepts 16–128 characters. The session token is a separate variable-length value. Persist only its 32-byte SHA-256 fingerprint. The client’s secret access key stays with the client. [STS credentials](https://docs.aws.amazon.com/STS/latest/APIReference/API_Credentials.html) |
| P-256 public key and pending proof | A binary SEC 1 point takes **33 bytes compressed** or **65 bytes uncompressed**. Store the compressed point in `BOUND`. The first proof in `PENDING` needs a 32-byte digest and a DER signature of up to 72 bytes, plus its challenge, identity and record metadata. The public key is stored once per enrolled credential. [EC point encoding](https://www.rfc-editor.org/rfc/rfc5480#section-2.2) |
| Identity on each workload EOM | STS documents `Arn` as 20–2,048 **characters**. Encode strings as UTF-8. An IAM user carries the full ARN. The 48-byte `arn:aws:iam::111111111111:user/apps/SearchReader` adds **54 bytes** to EOM with the `AUTHENTICATED` status and protobuf framing below. An assumed role carries the four `stsRole` fields. With `aws`, a 12-digit account, a 21-byte example role ID and `SearchWriter`, it adds **62 bytes**. A 20-byte raw access key ID with `PUBLIC_KEY_UNKNOWN` adds **26 bytes**. These counts exclude enclosing traffic-record framing and Kafka compression. [STS response limits](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html) · [IAM role field limits](https://docs.aws.amazon.com/IAM/latest/APIReference/API_Role.html) |

At **5,000 new sessions/minute**, two probes per session average **167 STS calls/s**, **167 table writes/s** and **83 pending-item reads/s**, before retries. Workload reads depend on local cache misses, so measure them separately under replica churn. One hour of binding retention gives **300,000 live bindings**. At an illustrative 256–512 bytes per binding, that is **73–146 MiB** of logical record data, plus pending rows, storage overhead, replication and local caches. Measure serialized item sizes and burst rates before provisioning.

**STS throttling.** For credential-signed calls to a regional STS endpoint, the default quota is **600 requests/s per calling account per Region**, shared with `AssumeRole` and other STS operations. AWS publishes no separate quota by source IP or distinct identity for `GetCallerIdentity`. The proxy forwards the original signature, so all sessions for roles in one account draw on that account’s quota. Sessions for roles in different accounts retain separate quotas even when they share one egress IP. At 5,000 sessions/minute evenly spread in one account and Region, probes alone consume **28%** of the default. If those same sessions enroll in ten seconds, the probes average **1,000 requests/s** before retries or other STS traffic. Size for the busiest second in each account and Region, stagger refreshes where possible, and back off with jitter when STS throttles a probe. [AWS STS request quotas](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html#iam-quotas-sts)

### Switch the client signer and enroll on refresh

Use the OpenSearch **data-plane transport** to sign workload requests. Keep the existing AWS credential provider. Select `AWS4-ECDSA-P256-SHA256`, service `es` for a managed domain, and a signed `X-Amz-Region-Set` covering the source Region. For STS enrollment, sign with service `sts` and the same signing credentials. Preserve each signed host through the proxy. Inspect an ordinary request on the wire to catch transports that still instantiate their SigV4 signer.

For `sts-pair`, put the hook where the signer receives resolved credentials. On cold start and every refresh, resolve the signing credentials once and hold the access key ID, secret access key and session token together. Coalesce concurrent callers into one enrollment per source and access key ID. Pass those credentials directly to the signer for both probes to avoid recursively invoking the hook or mixing two issuances. Release the credentials for workload signing after the proxy confirms the binding. Retry a failed enrollment on the next resolution. For SDKs with background refresh, a provider wrapper observes a new credential on **first use**. If enrollment must happen while the client is idle, invoke the same hook from the component that publishes refreshed credentials.

| OpenSearch client language | V4a signing integration | Where to observe refreshed signing credentials |
| --- | --- | --- |
| Java | `AwsSdk2Transport` constructs `AwsV4HttpSigner`. Adapt that signing step to `AwsV4aHttpSigner` with `REGION_SET` and the CRT implementation. [Transport](https://github.com/opensearch-project/opensearch-java/blob/main/java-client/src/main/java/org/opensearch/client/transport/aws/AwsSdk2Transport.java) · [Signer example](https://github.com/aws/aws-sdk-java-v2/blob/master/core/http-auth-aws/src/main/java/software/amazon/awssdk/http/auth/aws/signer/AwsV4aHttpSigner.java) | Wrap `AwsCredentialsProvider.resolveCredentials()` and enroll the returned session credentials. [Provider](https://github.com/aws/aws-sdk-java-v2/blob/master/core/auth/src/main/java/software/amazon/awssdk/auth/credentials/AwsCredentialsProvider.java) |
| Python | Replace the OpenSearch request-auth adapter’s `SigV4Auth` with botocore’s CRT-backed `CrtSigV4AsymAuth`. [Adapter](https://github.com/opensearch-project/opensearch-py/blob/main/opensearchpy/helpers/signer.py) · [Signer](https://github.com/boto/botocore/blob/develop/botocore/crt/auth.py) | Call `get_frozen_credentials()` at signing time and enroll the returned credentials. [Credential refresh and freezing](https://github.com/boto/botocore/blob/develop/botocore/credentials.py) |
| JavaScript / TypeScript | Replace the Node client’s `aws4.sign` step with `SignatureV4a` from `@aws-sdk/signature-v4a`. [Transport and `getCredentials` hook](https://github.com/opensearch-project/opensearch-js/blob/main/lib/aws/shared.js) · [Signer](https://github.com/smithy-lang/smithy-typescript/blob/main/packages/signature-v4a/src/SignatureV4a.ts) | Wrap the async `getCredentials` provider and await enrollment before resolving the new identity. |
| Go | Implement the OpenSearch signer interface with Smithy Go’s public `sigv4a.Signer.SignRequest`. [OpenSearch signer](https://github.com/opensearch-project/opensearch-go/blob/main/signer/awsv2/sdkv2signer.go) · [V4a signer and inputs](https://github.com/aws/smithy-go/blob/main/aws-http-auth/sigv4a/sigv4a.go) | Wrap the effective `aws.CredentialsProvider.Retrieve(ctx)` and use the returned value for both probes. [Provider](https://github.com/aws/aws-sdk-go-v2/blob/main/aws/credentials.go) |
| Ruby | Use `Aws::Sigv4::Signer` with `signing_algorithm: :sigv4a` in the transport. [Signer](https://github.com/aws/aws-sdk-ruby/blob/version-3/gems/aws-sigv4/lib/aws-sigv4/signer.rb) | Wrap the return from `provider.credentials`. `before_refresh` runs before the new credentials exist. [Refresh lifecycle](https://github.com/aws/aws-sdk-ruby/blob/version-3/gems/aws-sdk-core/lib/aws-sdk-core/refreshing_credentials.rb) |
| PHP | Adapt `SigV4Handler` to select SDK signature version `v4a` and install the `awscrt` extension. [Handler](https://github.com/opensearch-project/opensearch-php/blob/main/src/OpenSearch/Handlers/SigV4Handler.php) · [Signer selection](https://github.com/aws/aws-sdk-php/blob/master/src/Signature/SignatureProvider.php) | Chain enrollment onto the credential-provider promise before returning the resolved `CredentialsInterface`. [Provider contract](https://github.com/aws/aws-sdk-php/blob/master/src/Credentials/CredentialProvider.php) |
| .NET | Supply a signing HTTP handler for OpenSearch using the SDK CRT integration. Adapt the transport request to the signer’s request type. [OpenSearch handler](https://github.com/opensearch-project/opensearch-net/blob/main/src/OpenSearch.Net.Auth.AwsSigV4/AwsSigV4HttpClientHandler.cs) · [CRT signer](https://github.com/aws/aws-sdk-net/blob/main/extensions/src/AWSSDK.Extensions.CrtIntegration/CrtAWS4aSigner.cs) | Enroll the `ImmutableCredentials` returned by `AWSCredentials.GetCredentialsAsync()` or its synchronous counterpart. [Provider](https://github.com/aws/aws-sdk-net/blob/main/sdk/src/Core/Amazon.Runtime/Credentials/AWSCredentials.cs) |
| Rust | Adapt the transport’s `v4::SigningParams` to `v4a::SigningParams` with the `aws-sigv4` `sigv4a` feature. [Transport](https://github.com/opensearch-project/opensearch-rs/blob/main/opensearch/src/http/aws_auth.rs) · [Working signing example](https://github.com/smithy-lang/smithy-rs/blob/main/aws/rust-runtime/aws-sigv4/benches/sigv4a.rs) | Wrap `ProvideCredentials::provide_credentials()` and enroll the returned `Credentials` before building the signing identity. [Provider trait](https://github.com/smithy-lang/smithy-rs/blob/main/aws/rust-runtime/aws-credential-types/src/provider/credentials.rs) |

These are integration points in the linked SDKs. Each transport adapter needs a wire-level test with the client and SDK versions the customer deploys.

### What the proxy must retain, recover and verify

1. **Carry the signing inputs forward.** From the complete header block, retain the canonical headers and signed names, plus the algorithm, access key ID, credential scope and signature from `Authorization`. Extract the timestamp, Region set, session token and declared payload hash when present. Check the token against the enrolled session. Release the full header buffer once forwarding and capture release their references.
2. **Reconstruct the bytes that were signed.** Apply AWS canonicalization for `es` to the original method, URI, query parameters (including repeated names and empty values), signed header names and values, and payload hash. Stream SHA-256 over the original entity bytes after HTTP transfer framing and before content decoding. Check any declared `X-Amz-Content-Sha256` against those bytes. Build the four-line string to sign from the algorithm, request timestamp, `YYYYMMDD/es/aws4_request` scope and hex SHA-256 of the canonical request. SigV4a carries its Region set in the signed headers. Decode the wire signature from hex to DER ECDSA `(r,s)`. Use the same routine for probes and workload. [AWS canonical request and string-to-sign fixtures](https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4a/get-vanilla)
3. **Recover the public key once per credential.** Recover candidate P-256 keys from the first STS-confirmed signature and SHA-256 digest of its string to sign. Verify the second distinct digest and signature against the candidates. Publish `BOUND` only when exactly one key verifies both samples and the session identity checks pass. [Public-key recovery API](https://ecdsa.readthedocs.io/en/latest/ecdsa.keys.html#ecdsa.keys.VerifyingKey.from_public_key_recovery_with_digest)
4. **Verify every workload request independently.** Use the bound key to verify ECDSA P-256/SHA-256 over this request’s string to sign. Check service, Region set, timestamp, token fingerprint when applicable, and payload coverage. For the initial header-signed client path, classify malformed signatures, unsupported signing forms (including presigned URLs and streaming signatures), and bodies whose integrity the verifier cannot establish as verifier rejections. A workload `403` by itself says nothing about signature validity.

For `sts-pair`, reconstruct each probe using its signed STS host, exact form body and `YYYYMMDD/sts/aws4_request` scope. Reconstruct subsequent OpenSearch requests using the `es` scope. The public verification key follows the credentials across these services.

**Fixture check.** In AWS’s `get-vanilla` fixture, the header-signed request yielded two candidate public keys. Checking the fixture’s independently query-signed request left one. Its coordinates matched AWS’s published public key exactly. This exercises recovery and verification independently of OpenSearch endpoint behavior. [Requests, signatures and expected public key](https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4a/get-vanilla)

**What is kept for later**

| Lifetime | Data to retain |
| --- | --- |
| Through header parsing and route selection | The original request line and all header fields, including fields outside the capture predicate. |
| From route selection through request EOM | Original request target, canonical headers, signed names, signing fields and the incremental payload hash. |
| Across enrollment and later requests | Keep enrollment digests and signatures only until recovery finishes or times out. Keep the public key, credential ID, STS role identity or IAM user ARN when known, token fingerprint and expiry in the session cache. |
| Durable capture | Existing read observations already contain captured HTTP bytes, which can include authorization headers and tokens. Add only the verdict and identity to the workload EOM. |

Extend `commitEndOfHttpMessageIndicator` and the serializer’s length calculation to write the new field on `TrafficObservation.endOfMessageIndicator` in the existing `TrafficStream`. The proxy writes EOM on the existing acknowledgement path without waiting for that request’s response or issuing an extra Kafka write. Critical mutations keep their capture-before-forward ordering.

`AUTHENTICATED` records a successful local signature check against the credential’s enrolled public key. AWS can revoke a session or change an access policy after enrollment. The target evaluates current permissions for the mapped identity on every replayed operation.

```protobuf
// New field on EndOfMessageIndication, after the two existing length fields
RequestAuthentication requestAuthentication = 3;

message RequestAuthentication {
  enum Status {
    UNSPECIFIED = 0;
    AUTHENTICATED = 1;       // This request verified with its bound public key
    NOT_AUTHENTICATED = 2;   // Signature mismatch or verifier rejection
    MISSING_SIGNATURE = 3;   // No AWS signature
    SIGV4 = 4;               // HMAC signature cannot be checked with a public key
    PUBLIC_KEY_UNKNOWN = 5;  // No usable bound key was available by the lookup deadline
  }
  Status status = 1;
  oneof identity {
    string principalArn = 2;
    string accessKeyId = 3;
    StsRoleIdentity stsRole = 4;
  }
}

message StsRoleIdentity {
  string partition = 1;
  string accountId = 2;
  string roleId = 3;
  string roleName = 4;
}
```

For an enrolled credential, emit the STS role identity or IAM user ARN alongside the workload verdict. A SigV4a workload arriving before enrollment completes gets `PUBLIC_KEY_UNKNOWN` with its raw access key ID when parseable. Once the key is pinned, the next workload that verifies gets `AUTHENTICATED` with the principal. Published EOMs are immutable.

## Replayer changes

### Select the replay path from capture evidence

| Capture mode and per-request evidence | Replayer behavior |
| --- | --- |
| `off` or legacy capture with no authentication field | Existing replay configuration remains available. Identity-mapped replay records a no-send outcome for missing evidence. |
| `sts-pair`, `AUTHENTICATED` + STS role identity or IAM user ARN | Map immediately from the trusted workload EOM. The proxy has already consumed both STS responses. |
| Future `passive` mode, `AUTHENTICATED` + raw access key ID | Resolve the verified credential through the configured identity resolver, then apply the explicit principal mapping. |
| `PUBLIC_KEY_UNKNOWN`, `MISSING_SIGNATURE`, `SIGV4`, `NOT_AUTHENTICATED` or unrecognized verdict | In mapped mode, skip target dispatch and record the reason. Naming the credential later cannot upgrade an individual request’s verdict. |

Carry the principal from trusted EOM metadata in a typed context outside HTTP through transformation and signing. Accept this metadata from authorized capture producers and trusted archive imports. An injected header or generic JSON transform cannot select a target role. Unavailable evidence, conflicting identities or an absent mapping yields a permanent resolution failure in strict mapped replay. Write a durable no-send tuple and use normal whole-record commit accounting. An explicit failure policy can support unsigned or deliberately invalid-identity dispatch to exercise target rejection. A failed lookup never implicitly selects pod credentials.

### Map the principal and manage target sessions

Scope the table to one source and target. For an IAM ARN, match the full ARN, including account and role path. For an STS role, match partition, account and stable role ID and show the role name alongside them. Each row selects exactly one target credential provider.

```yaml
identityMappings:
  "arn:aws:iam::111111111111:user/apps/SearchReader":
    podIdentity: true
stsRoleMappings:
  - source: {partition: aws, accountId: "111111111111", roleName: SearchWriter, roleId: "AROAEXAMPLEID"}
    assumeRoleArn: "arn:aws:iam::222222222222:role/replay/ReplayWriter"
```

Remove source signing material before signing the transformed request for the target. `podIdentity: true` selects the pod’s own credential provider. For `assumeRoleArn`, use the pod identity to call STS `AssumeRole`. Lazily create one refreshing provider per target role, coalesce concurrent first uses, refresh before expiry and evict idle sessions after in-flight users release them.

### Deferred passive enrollment and identity resolution

Clients already using SigV4a could send ordinary workload traffic without a refresh hook. The proxy would need two distinct requests for the same credential and evidence that the source authenticated each request, such as success on a route that requires IAM signing. Once the proxy pins the public key, it can emit a verified raw access key ID. Resolving that credential to a principal requires independent issuer evidence.

Follow `TransformationLoader`’s `ServiceLoader` discovery and configuration pattern. A trusted identity transform receives the source scope and access key ID and returns a principal, miss or conflict in the typed context. Start with immediate local lookups. External or long-running lookups depend on async transform support, also needed for external document-ID mappings.

A CloudTrail-backed cache can consume newly seen access key IDs from Kafka and match the **issued** ID in STS issuance records to the role ARN. Configure audit access in each issuing account, which may differ from the domain and replay accounts. Process each refreshed ID and export resolved bindings with moved captures. Audit delivery has no ten-second bound, so live replay uses enrollment or an already populated cache.

**Acceptance**

- Alternate probes and ordinary requests on one connection. Split `Host` and the final blank line across reads and coalesce the end of a workload request with the start of an STS probe. Assert zero STS bytes in Kafka or at the source and exactly one ordinary request at both destinations. Exercise an invalid host and header blocks exactly at and one byte over the configured limit.
- Force probe 1 to A, probe 2 to B, and the first workload to a cold C immediately after the second success. Restart each enrollment replica after its committed write but before its reply. Exercise duplicate probes, conflicting proofs, expired records and a store timeout at EOM. Verify idempotent recovery, per-connection ordering and zero mapped sends for unknown keys.
- Compare signed headers in different wire orders, repeated values and a changed payload against the signing fixtures. Exercise both target mappings, a spoofed identity header and a source-denied operation evaluated by the target.
- At the expected refresh burst rate, measure table writes, cold reads and local hit rate. Report p95/p99 EOM wait and critical-mutation forwarding delay separately from source-arrival-to-target-dispatch latency, skipped requests and ten-second deadline misses.

**Protocol references.** `docs/captureAndReplay/proxyCaptureProtocol.md` §§4 and 6 cover per-connection publication and commit. `docs/captureAndReplay/captureAndReplayArchitecture.md` §§4 and 9 describe capture-before-forward and whole-record accounting.
