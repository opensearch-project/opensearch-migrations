# RFC — Replay OpenSearch traffic under mapped IAM identities

Let customers configure “requests signed by source `SearchReader` replay as target `ReplayReader`” once, across credential refreshes. The proxy records what it can verify at the end of each request. With a verified signature and a mapping, the replayer can dispatch immediately, even for a `DELETE` the source later denies. With less evidence, a replay policy can consult the captured source response before the first target attempt. The target evaluates permissions for the selected target credentials.

## Client and capture proxy changes

Select the level of client participation. In `passive` mode, clients need only sign their requests to OpenSearch with SigV4a. Successful requests on IAM-authenticated routes can establish a public key, and an optional proxy lookup can label it with the owning AWS account. `sts-pair` adds two client-signed `GetCallerIdentity` probes at credential refresh to establish a full principal before the first request to OpenSearch. Both modes can serve a mixed fleet under the default forwarding policy. The STS path works independently of the managed domain’s engine version and fine-grained access control (FGAC) settings.

### Request flow

Each request uses the same listener. The proxy finishes reading the headers and validates `Host` **before** it hands any bytes to the Kafka capture handler or a downstream. The two probes and the first request to OpenSearch can reach three different replicas.
```mermaid
flowchart LR
    C[Client] -->|STS probe 1| A[Proxy A]
    C -->|STS probe 2| B[Proxy B]
    C -->|OpenSearch request| P[Proxy C]
    A -->|GetCallerIdentity| S[Regional STS]
    B -->|GetCallerIdentity| S
    A -.->|Store first proof| T[(Shared enrollment table)]
    B -.->|Read proof and commit binding| T
    P -.->|Read on miss and publish new evidence| T
    P -.->|Optional GetAccessKeyInfo signed by proxy pod| S
    P -->|Original request| O[Source OpenSearch]
    O -->|OpenSearch response| P
    P -->|OpenSearch response| C
    P -->|Optional re-enroll response| C
    P -->|Captured request and response, auth evidence on request EOM| K[(Kafka)]
```

Both client probes and the proxy’s optional account lookup go only to regional STS. The proxy consumes enrollment metadata and returns probe responses to the client. These STS exchanges produce zero Kafka records and zero source-cluster requests. An admitted OpenSearch request goes to **both Kafka and the source** under the existing capture-before-forward rules. Its EOM records the signature verdict and best available identity. An opt-in local recovery rejection occurs before admission.

| Proxy option | Behavior |
| --- | --- |
| `--aws-sigv4a-verified-identity=off\|passive\|sts-pair` (proposed) | Defaults to `off`. `passive` enables request verification and learning from eligible source responses. `sts-pair` also enables the STS probe route. Configure which source routes require IAM authentication before using their responses as key evidence. |
| `--aws-sigv4a-account-lookup=off\|sts` (proposed) | In either enabled mode, `sts` allows the proxy pod to resolve an observed access key ID to an account. Defaults to `off`. |
| `--aws-sigv4a-on-missing-enrollment=forward\|require-enrollment` (proposed) | Defaults to `forward`. `require-enrollment` applies to eligible SigV4a requests to OpenSearch on a source configured for `sts-pair`. A client must support the recovery response described below. |
| `--aws-sigv4a-binding-deadline` (proposed duration) | Short, configurable budget for a shared-table lookup or a pending binding to become visible. Also bounds publication and confirmation after the second successful STS response. Set from measured cross-replica latency within the live replay budget. |
| `--aws-sts-endpoint https://sts.us-east-2.amazonaws.com` (proposed) | Defaults to the AWS regional STS endpoint for the configured Region and partition. An operator may override it with a trusted HTTPS STS origin, including an appropriate AWS-provided VPC endpoint DNS name. The client signs that authority. The proxy matches the inbound `Host`, dials this fixed destination, verifies TLS for its hostname and preserves the signed `Host`. Private DNS allows the standard regional name to work without an override. |
| `--max-incomplete-request-header-bytes 65536` (existing) | Example override for a 64 KiB aggregate limit per request. The current default is 10 MiB. In verification mode count the wire bytes of **all** header fields, including delimiters through the final blank line, across all reads. The request line has its own parser limit and the body is outside this count. Reject an over-limit block before dispatch or capture. |

### Buffer all request headers before forwarding

**In every verification mode, the proxy holds the request line and every header through the blank line ending the HTTP/1.1 header section. It writes the first byte of the request downstream only after validating `Host` against the configured route.** This applies to every request on a reused connection, including requests whose headers and first body bytes arrive in the same Netty read.

1. **Read the original headers.** Today `LoggingHttpHandler` uses `PassThruHttpHeaders` to keep framing fields and configured capture-predicate fields. In verification mode, collect all fields from inbound plaintext, before header overrides or other transformations. Retain the original byte slices across reads, including repeated fields in wire order. Bound the request line and headers by size and deadline. While the block is incomplete, continue reading. Reject an oversized or timed-out block locally.
2. **Build the canonical headers.** The header-signed request carries `SignedHeaders=…` inside `Authorization`. Any named field can precede or follow `Authorization`. Once the block is complete, look up every listed name case-insensitively, including `host`. Construct the `CanonicalHeaders` block from lowercase, sorted names and AWS-normalized values, combining repeated values in their received order. Construct the semicolon-delimited `SignedHeaders` line from the signed names. Both are inputs the verifier builds locally. A missing listed field or omitted `host` makes the signature ineligible for `AUTHENTICATED`. [AWS canonical request format](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html#create-canonical-request)
3. **Validate the destination and admit the request.** Require exactly one valid `Host` matching a configured source authority or, in `sts-pair`, the configured regional STS authority. Preserve its original value, including any explicit port, for signing and forwarding. Reject a missing, ambiguous or unrecognized authority locally. For a request to OpenSearch, start the session lookup here. With `forward`, release the buffered bytes in order through capture-before-forward and stream the body. With `require-enrollment`, complete the admission check below first and apply read backpressure while waiting. The signature verdict goes on EOM after the payload check. STS probes also require the operation checks below.

### Enroll through regional STS on the capture port

On refresh, sign both probes with the **same AWS credentials** the client uses for OpenSearch. Sign two native `POST /` requests for service `sts` with body `Action=GetCallerIdentity&Version=2011-06-15`. Sign the configured STS `Host` and the intended capture source. The first successful enrollment response includes a challenge. The client signs that challenge in the second request, which makes the two messages distinct even within one second. Connect to the same capture listener used for OpenSearch, verify TLS for the capture hostname, and send the signed STS host.

**ALB configuration.** If the existing listener already forwards the STS hostname to the proxy target group through its default action, it needs no additional rule. If it forwards only configured OpenSearch hostnames, add the exact regional STS host to a rule forwarding to that same group. Use HTTP/1.1 from ALB to proxy and preserve the signed host and request target. On a standard `443` listener, the default behavior preserves an ordinary hostname with no explicit port. Set `routing.http.preserve_host_header.enabled=true` to preserve an explicitly signed port or avoid appending the listener’s nonstandard port. Check for host or URL rewrites on matching rules. [Listener rules](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-rules.html) · [Host header preservation](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html#host-header-preservation)

**Route each HTTP request.** Today `FrontsideHandler.channelActive` acquires a source connection before reading, and `ProxyChannelInitializer` installs the capture handler ahead of it. In verification mode place the routing decision ahead of both handlers. If one read spans two HTTP messages, pass only the current message’s bytes to its selected path. Keep STS responses on the enrollment path and return responses to the client in HTTP request order. An ALB can reuse one backend connection for requests from different clients. [ALB backend connections](https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html#http-connections)

| Complete request headers | Where the bytes go |
| --- | --- |
| Admitted request to OpenSearch | Release the original headers to the existing source path, then stream the body under existing capture and backpressure rules. The proxy can route on headers alone. |
| Configured STS host with SigV4a `sts` scope | Validate the method, target, enrollment fields and small, exact `GetCallerIdentity` form body. Forward the original signed inputs to the fixed regional STS endpoint over TLS verified for that endpoint. Reject conflicting host/service selectors or an invalid probe locally. |

On EKS, reuse the cluster’s existing regional STS egress or interface VPC endpoint if reachable from the capture proxy pod. `GetCallerIdentity` requires no IAM grant, even when an identity policy explicitly denies it. A **customer-managed policy attached to an STS interface VPC endpoint** can independently block the call through that endpoint. The default endpoint policy permits it. For example, an endpoint policy allowing only `AssumeRole` blocks `GetCallerIdentity` there. Because the client signs the probe, principal conditions apply to the original caller. [GetCallerIdentity](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html) · [AWS’s STS endpoint policy example](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sts_vpc_endpoint_policies.html#reference_sts_vpc_endpoint_policies_example_actions)

**Supported principals.** Validate the STS response’s `Account`, `Arn` and `UserId` together. For `arn:<partition>:sts::<account>:assumed-role/<role-name>/<session-name>`, require a matching account and the same session name in `<role-id>:<session-name>`. Store the partition, account, stable role ID and display name. The assumed-role ARN omits the IAM role path. For `arn:<partition>:iam::<account>:user/<path-and-name>`, store the full user ARN. In the first release, an account root ARN, an STS `federated-user` ARN, any other ARN type, or inconsistent response fields produce a local enrollment error. The proxy publishes no binding for that attempt. A federated **assumed-role session** is supported when STS returns the `assumed-role` form. [IAM ARN formats](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-arns) · [STS example responses](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html)

STS identifies the signer even if the source would deny that principal every operation. The replay table selects which source principals can use target roles. This enrollment is service-independent. Extending signature verification to other AWS services requires a source that accepts SigV4a and a verifier that implements that service’s canonicalization and payload-signing rules. Requests signed with HMAC SigV4 still receive the `SIGV4` verdict.

**Live verification, December 8, 2026.** 

The managed-domain study found that `authinfo` returned a stable role ARN on the FGAC-enabled OpenSearch 2.17 and Elasticsearch 6.7.0, 6.8.0 and 7.10.2 domains. On the FGAC-disabled 7.10.2 domain, both `authinfo` paths returned `404` even though `GET /` accepted the same SigV4a credentials. STS supplied the identity in that configuration.

A local TLS relay also exercised the native route on one listening port. Two signed POSTs reached regional STS and a signed GET on another connection reached the managed domain. All returned `200`. In a separate HTTP/1.1 serialization check, botocore 1.44.20 with urllib3 2.8.0 emitted `Host` fifth at byte offset 157 for a SigV4a STS probe with content-type and challenge headers.

### Shared enrollment table

Look up one row by the **full AWS access key ID** within the capture tenant and source. All proxy replicas for that source use the same namespace. A credential refresh that issues a new access key ID starts a separate row. The public key and friendly identity can arrive in either order.

| Column | Value stored | When written |
| --- | --- | --- |
| `accessKeyId` (key) | The access key ID in the signed request. | At row creation. |
| `accountId` | Optional 12-digit AWS account ID. | Fill once from `GetAccessKeyInfo` or a completed `GetCallerIdentity` enrollment, whichever arrives first. |
| `callerArn` | Optional full `Arn` returned by STS, preserving the IAM user path or the assumed-role **session** ARN. | Fill once when the two STS probes complete for the same caller. Publish it atomically with the matching account and verified public key. |
| `roleId` | The unique ID IAM assigns when it creates the role. For an assumed role, take the part before the colon in `GetCallerIdentity.UserId`. [IAM RoleId](https://docs.aws.amazon.com/IAM/latest/APIReference/API_Role.html) | Fill alongside `callerArn` for an assumed role. An IAM user needs only its ARN. |
| `publicKey` | Optional 33-byte compressed P-256 public verification key. | Fill once when exactly one key verifies two distinct qualifying signatures for this credential. Passive verification can fill this before the proxy knows the account or caller. |
| `sessionTokenHash` | SHA-256 of the session token, or an explicit “no token” for a long-lived credential. | Set from the first qualifying signed request. Leave unset if only an account lookup has succeeded. Subsequent samples must agree. |
| `expiresAt` | UTC time when the proxy stops using the row. At the first successful insert, add the maximum row age configured for that access key type to the shared store’s current time. | Set once. An account lookup, a second signature, completed enrollment or a cache hit keeps the original deadline. |

For example, with a two-hour maximum age, a row created at 12:00 UTC expires at 14:00 UTC even if enrollment completes at 12:15. The same deadline applies in Valkey and in each proxy’s local cache. AWS returns the actual temporary credential `Expiration` to the client at issuance. The proxy’s `GetCallerIdentity` and `GetAccessKeyInfo` calls omit it, and `X-Amz-Date` gives only the request signing time. If a future integration supplies a trusted issuer expiration for the same access key ID at row creation, use the earlier of that timestamp and the configured deadline. [STS credentials](https://docs.aws.amazon.com/STS/latest/APIReference/API_Credentials.html) · [GetCallerIdentity](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html) · [GetAccessKeyInfo](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetAccessKeyInfo.html)

Choose the maximum row age by access key ID prefix, which is available even before the proxy knows the caller ARN. The prefix selects only a retention policy. [AWS access key ID types](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetAccessKeyInfo.html)

- **Temporary credentials (`ASIA`).** For clients using `AssumeRole`, 12 hours covers the longest session that API lets a caller request. If IAM users sign with temporary credentials from `GetSessionToken`, use 36 hours to cover its longest IAM user session. Each fresh issuance has a new access key ID and starts a new row. The proxy measures age from first observation, so a row can outlive its session. [AssumeRole](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html) · [GetSessionToken](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetSessionToken.html)
- **Long-term IAM user keys (`AKIA`).** Configure a separate finite age based on how often the proxy should require fresh evidence. An IAM user access key has no scheduled expiration. SigV4a derives the same public key for as long as the access key ID and secret stay the same. IAM key rotation creates a new ID and secret, so the replacement gets its own public key and row. Both rows can coexist during rotation. Disabling the old key takes effect in AWS, but its cached public key can still verify signatures mathematically. [IAM access keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html) · [SigV4a key derivation](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html#derive-signing-key)

**The EOM carries the most specific identity available.** When `accountId` and `callerArn` are both empty, use the raw `accessKeyId`. With `accountId` alone, emit the account. With `callerArn`, emit the full IAM user ARN or the existing `stsRole` fields for an assumed role. For example, STS might return `arn:aws:sts::111111111111:assumed-role/SearchReader/run-42`. With `UserId` equal to `AROA1234567890EXAMPLE:run-42`, the EOM carries `SearchReader` for display and `AROA1234567890EXAMPLE` as the `roleId`. When STS issues fresh credentials for `SearchReader`, the new `ASIA…` access key ID starts a new enrollment row. The replay rule still matches the same partition, account and `roleId`. Deleting and recreating `SearchReader` gives it a new role ID. Adding the ARN leaves `accountId` intact. The EOM signature verdict is computed separately for each request.

**Signature samples are temporary.** A sample consists of the 32-byte SHA-256 digest of the SigV4a string to sign and the original DER signature. Admit it only after correlating a qualifying `200` to that request. The two requests can reach different proxies.

| Temporary column | What a second proxy needs | When discarded |
| --- | --- | --- |
| `firstSourceSample` | First qualifying OpenSearch sample and its short expiry. The proxy receiving a second distinct sample uses both to derive `publicKey`. The second sample can stay in memory through the conditional write. | Clear when the key is published or the sample expires. |
| `pendingStsProbe` | First STS sample, the returned `Account`, `Arn` and `UserId`, signed source scope, challenge and challenge expiry. The second proxy checks the same caller and signed challenge, then verifies the pair or confirms both signatures with an already pinned key. | Clear on completed enrollment or challenge expiry. A pending STS probe survives a concurrent passive key discovery. |
| `completedChallengeHash` | Digest of the accepted challenge and a short retry deadline, so any replica can recognize a repeated second probe after a lost reply. | Clear at the retry deadline. |

For example, an account lookup can fill `accountId` first. Two successful signed OpenSearch requests then add `publicKey`, allowing the next verified request to carry `AUTHENTICATED + accountId`. Later, STS enrollment adds `callerArn` and, for a role, `roleId`. Future verified requests carry the full identity. If enrollment finishes first, its STS result can fill all those columns at once.

Apply each update atomically against the live row and the sample or challenge used. A retry with the same digest contributes one sample. Reasserting an identical value preserves the expiry. A conflict in a populated account, principal, public key or token hash rejects the update and leaves the established values intact. After row expiry, discard its contents and start fresh.

Each proxy uses the same lookup key for its bounded LRU. Coalesce concurrent reads and honor `expiresAt` locally. Recheck partial entries after a short interval. In `sts-pair`, read the primary within the binding deadline when the local entry lacks the key or full principal, so another replica’s completed enrollment is immediately discoverable.

**Store and node-loss behavior.** Start with Valkey in the Kubernetes cluster. Install a primary, two replicas and three Sentinel voters spread across separate workers, with persistent volumes and append-only persistence for the data pods. Put discovery and data endpoints behind internal Services, restrict connections to the proxy fleet, and use a Sentinel-aware client. Use native key expiry and `noeviction` on the shared store. The independently sized LRU in each proxy holds only its working set. [Valkey Helm chart](https://github.com/valkey-io/valkey-helm) · [Sentinel](https://valkey.io/topics/sentinel/) · [Persistence](https://valkey.io/topics/persistence/)

After each client-probe mutation, issue `WAIT 1 <remaining-ms>` on the same primary connection, outside the atomic update, and check the replica count. Use a positive timeout while budget remains. Sentinel can promote a surviving replica after a node failure. `WAIT` confirms receipt in replica memory. `WAITAOF` can also wait for disk flushes with AOF enabled, at a cost to refresh latency. Failover can still lose an acknowledged write. Recover missing state from subsequent eligible traffic or client re-enrollment. On an uncertain write or reconnect, read the current row, validate the evidence, and conditionally reassert the equivalent value with its original expiry before obtaining a new replication acknowledgment. Kafka carries the captured OpenSearch traffic. [Replication acknowledgments](https://valkey.io/commands/wait/) · [AOF acknowledgments](https://valkey.io/commands/waitaof/)

### When the proxy learns a key or an account

| Event | Proxy action and what the client waits for |
| --- | --- |
| OpenSearch request reaches EOM | Hash the body while the asynchronous table read is in flight. Use any usable key and identity available within the binding deadline, then publish the verdict and best label on the existing EOM. A known mismatch gets `NOT_AUTHENTICATED`. A missing key gets `PUBLIC_KEY_UNKNOWN`, even when the account is known. Preserve observation order. For a critical mutation, EOM acknowledgment can delay the final downstream bytes under the existing capture protocol. |
| OpenSearch returns a response | Retain the request’s signature, digest of the string to sign, key ID, token fingerprint and request/response correlation until the final source response or a bounded expiry. Forward the response on its normal path. A correlated **HTTP 200** from the trusted source on a configured route that requires AWS to authenticate this signature qualifies as one proof. After the second distinct qualifying response for this credential, a background worker derives and conditionally publishes the key if still missing. Work on other replicas follows the same row update rules. Anonymous/public successes, redirects, 4xx/5xx, lost responses and incomplete signing inputs supply no proof. |
| Proxy account lookup is enabled | On a parseable key ID with no cached account or principal, enqueue one `GetAccessKeyInfo(AccessKeyId)` using the **proxy pod’s credentials**. Cache the account in the same row and LRU as the public key, even if the key is still unknown. Use a bounded, rate-limited queue, coalesce duplicate lookups and back off on errors. EOM uses whatever is available at publication. The proxy can publish the request EOM and forward the OpenSearch response while STS lookup, key derivation or a table write is in progress. |
| Client probe 1 reaches A | Validate the correlated STS `200` and supported principal. Conditionally store the first proof and a fresh challenge. Return the challenge after replication acknowledgment. A retry by the same authenticated session reuses its live challenge. |
| Client probe 2 reaches B | Check the signed challenge and source scope. After **STS returns `200`**, check both callers, token fingerprints and distinct digests. Derive the key, or verify against an already pinned key, and publish the full binding. **Hold back the client’s second success until the shared write is acknowledged and the binding is readable on the primary.** Charge derivation, publication and confirmation to the binding deadline after the STS response. If it expires, return a retryable enrollment error. Keep the completed challenge fingerprint for a short retry window so another replica can confirm a lost reply against the same binding. An STS error contributes no proof. |

The first two qualifying requests to OpenSearch may both carry `PUBLIC_KEY_UNKNOWN`. Their successes can enable immediate verification **starting with a later request**. Bound the number, bytes and lifetime of outstanding proof candidates per connection and across the fleet’s proxies. If a response is lost, the work queue is full or a proxy restarts, discard that candidate and learn from a later pair. Published EOMs are immutable.

**Account lookup permissions.** When `--aws-sigv4a-account-lookup=sts`, configure the EKS Pod Identity association for the capture proxy’s service account and grant its role `sts:GetAccessKeyInfo` on `Resource: "*"`. The action has no resource-level ARN. Allow that action for the pod role in any restrictive STS endpoint policy and provide a route to the regional endpoint. The proxy signs this separate request with its own credentials. Budget lookups in the **proxy role’s** account and Region. An access denial or throttle leaves the earlier evidence intact and increments an error metric. STS returns the owner account of the supplied key ID. Establishing the signer still requires authentication of the original request. The key can be inactive or deleted. [GetAccessKeyInfo](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetAccessKeyInfo.html) · [IAM action and resource support](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awssecuritytokenservice.html)

### Opt-in client recovery after enrollment loss

With the default `forward` policy, a client can omit either probe or continue after a binding expires. The client’s request reaches OpenSearch, the EOM carries the evidence available, and the replayer applies its configured policy. Choose `require-enrollment` on sources whose clients can handle the following exchange.

1. At header completion, look for both an unexpired pinned key and the full STS principal. On a miss, pause reads and coalesce a primary lookup. Allow a pending enrollment until the binding deadline to become visible. An account-only row is still partial. Proceed as soon as the binding is ready.
2. If the store confirms absence, expiry or incomplete enrollment through the deadline, return a proxy-generated `409 Conflict` with machine code `EnrollmentRequired` **before any bytes reach the source or its Kafka capture path**. Set a reserved response header, `Migration-Enrollment: required`, only on this local error and strip it from upstream replies in this mode. Drain the locally rejected HTTP message safely or close its connection. A store outage or indeterminate read gets a distinct retryable `503 EnrollmentStoreUnavailable`. A known signature mismatch follows the normal rejection verdict.
3. On the marked `EnrollmentRequired` response, the client invalidates its local “already enrolled” flag and coalesces one fresh probe pair for this source and the same still-valid credentials. After the second success, re-sign and retry the original operation once if its body can be reproduced. Surface the error for non-replayable bodies or repeated failure. For `503`, back off with jitter. If a probe response is lost, retry the probe idempotently. If the proxy forwards a request to OpenSearch and the response is lost, the client still cannot tell whether OpenSearch completed the operation.

The binding deadline covers the publication path as well as the next cold proxy’s admission check. It is a maximum wait, with no fixed sleep after successful replication. A missing enrollment can therefore be repaired before the client’s next scheduled credential refresh.

### Session sizes and load

| Field | Size and placement |
| --- | --- |
| Session lookup ID | The temporary **access key ID** is commonly 20 ASCII bytes. The STS API accepts 16–128 characters. The session token is a separate variable-length value. Persist only its 32-byte SHA-256 fingerprint. The client’s secret access key stays with the client. [STS credentials](https://docs.aws.amazon.com/STS/latest/APIReference/API_Credentials.html) |
| P-256 public key and pending proof | A binary SEC 1 point takes **33 bytes compressed** or **65 bytes uncompressed**. Store the compressed point once per bound credential. The first proof needs a 32-byte digest and a DER signature of up to 72 bytes, plus row metadata and, for client enrollment, its challenge and identity. [EC point encoding](https://www.rfc-editor.org/rfc/rfc5480#section-2.2) |
| Identity on each request EOM | STS documents `Arn` as 20–2,048 **characters**. Encode strings as UTF-8. An IAM user carries the full ARN. The 48-byte `arn:aws:iam::111111111111:user/apps/SearchReader` adds **54 bytes** to EOM with the `AUTHENTICATED` status and protobuf framing below. An assumed role carries the four `stsRole` fields. With `aws`, a 12-digit account, a 21-byte example role ID and `SearchWriter`, it adds **62 bytes**. A 20-byte raw access key ID with `PUBLIC_KEY_UNKNOWN` adds **26 bytes**. These counts exclude enclosing traffic-record framing and Kafka compression. [STS response limits](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html) · [IAM role field limits](https://docs.aws.amazon.com/IAM/latest/APIReference/API_Role.html) |

At **5,000 new sessions/minute**, two probes per session average **167 STS calls/s**, **167 table writes/s** and **83 pending-item reads/s**, before retries. Table reads for requests to OpenSearch depend on local cache misses, so measure them separately under replica churn. One hour of binding retention gives **300,000 live bindings**. At an illustrative 256–512 bytes per binding, that is **73–146 MiB** of logical record data, plus pending rows, storage overhead, replication and local caches. Measure serialized item sizes and burst rates before provisioning.

Account augmentation adds about **83 proxy-signed STS calls/s** at that rate if every new credential needs one lookup, before retries and cross-proxy duplicates. An enrolled client making `N` requests to OpenSearch per credential sends `N + 2` requests through the proxy. A short-lived Lambda doing one operation pays for three round trips. Passive verification removes those two client round trips, with more requests initially dependent on captured responses for replay.

**STS throttling.** For credential-signed calls to a regional STS endpoint, the default quota is **600 requests/s per calling account per Region**, shared with `AssumeRole` and other STS operations. AWS publishes no separate quota by source IP or distinct identity for `GetCallerIdentity`. The proxy forwards the original signature, so all sessions for roles in one account draw on that account’s quota. Sessions for roles in different accounts retain separate quotas even when they share one egress IP. At 5,000 sessions/minute evenly spread in one account and Region, probes alone consume **28%** of the default. If those same sessions enroll in ten seconds, the probes average **1,000 requests/s** before retries or other STS traffic. Size for the busiest second in each account and Region, stagger refreshes where possible, and back off with jitter when STS throttles a probe. [AWS STS request quotas](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html#iam-quotas-sts)

### Switch the client signer and enroll on refresh

Sign requests in the OpenSearch client’s **data-plane transport**. Keep the existing AWS credential provider. Select `AWS4-ECDSA-P256-SHA256`, service `es` for a managed domain, and a signed `X-Amz-Region-Set` covering the source Region. For STS enrollment, sign with service `sts` and the same signing credentials. Preserve each signed host through the proxy. Inspect a request to OpenSearch on the wire to catch transports that still instantiate their SigV4 signer.

For `sts-pair`, put the hook where the signer receives resolved credentials. On cold start and every refresh, resolve the signing credentials once and hold the access key ID, secret access key and session token together. Coalesce concurrent callers into one enrollment per source and access key ID. Pass those credentials directly to the signer for both probes to avoid recursively invoking the hook or mixing two issuances. Release the credentials to the OpenSearch signer after the proxy confirms the binding. Retry a failed enrollment on the next resolution. For SDKs with background refresh, a provider wrapper observes a new credential on **first use**. If enrollment must happen while the client is idle, invoke the same hook from the component that publishes refreshed credentials. For a static IAM user key, run the first-use check when the client loads a replacement key. If the shared row expires while the same key is still active, `EnrollmentRequired` triggers enrollment again with that same ID in recovery mode. In `forward` mode, requests continue with the evidence available while the proxy rebuilds the row.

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
2. **Compute the digest for signature verification.** Hash the original entity bytes after HTTP transfer framing and before content decoding. Check any declared `X-Amz-Content-Sha256` against that hash. Apply the service’s canonicalization rules to the received method, URI, query parameters (including repeated names and empty values), signed headers (including the Region set), signed header names and payload hash. Compute the lowercase hex SHA-256 of that canonical request. Feed the algorithm, request timestamp, credential scope and this hex hash into SHA-256 in order, with a single LF between fields and no trailing LF. The proxy can stream those fields directly into the hash. Keep the resulting 32-byte digest and hex-decode the request’s signature to its DER representation for verification. [AWS string-to-sign format](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html#create-string-to-sign) · [SigV4a test fixtures](https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4a/get-vanilla)
3. **Recover the public key once per credential.** Once two distinct signed messages have qualifying responses, recover candidate P-256 keys from one signature and the SHA-256 digest of its string to sign. Verify the other digest and signature against those candidates. Pin the key only when exactly one verifies both samples, the token fingerprints agree, and both proofs meet the applicable source or STS checks. Duplicate digests, including retries of the same signed message, count once. Discard expired or conflicting evidence. [Public-key recovery API](https://ecdsa.readthedocs.io/en/latest/ecdsa.keys.html#ecdsa.keys.VerifyingKey.from_public_key_recovery_with_digest)
4. **Verify each OpenSearch request independently.** Pass this request’s digest, its signature and the bound public key to a P-256 ECDSA verifier that accepts a precomputed SHA-256 digest. Successful verification establishes that the signature covers the signed fields and payload checked in step 2. Check service, Region set, timestamp, token fingerprint when applicable, and payload coverage. For the initial header-signed client path, classify malformed signatures, unsupported signing forms (including presigned URLs and streaming signatures), and bodies whose integrity the verifier cannot establish as verifier rejections. A `403` from OpenSearch alone cannot distinguish a bad signature from a permissions denial.

For `sts-pair`, reconstruct each probe using its signed STS host, exact form body and `YYYYMMDD/sts/aws4_request` scope. Reconstruct subsequent OpenSearch requests using the `es` scope. The public verification key follows the credentials across these services.

**Fixture check.** In AWS’s `get-vanilla` fixture, the header-signed request yielded two candidate public keys. Checking the fixture’s independently query-signed request left one. Its coordinates matched AWS’s published public key exactly. This exercises recovery and verification independently of OpenSearch endpoint behavior. [Requests, signatures and expected public key](https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4a/get-vanilla)

**What is kept for later**

| Lifetime | Data to retain |
| --- | --- |
| Through header parsing and route selection | The original request line and all header fields, including fields outside the capture predicate. |
| From route selection through request EOM | Original request target, canonical headers, signed names, signing fields and the incremental payload hash. |
| From request EOM through the OpenSearch response | If key evidence is needed, retain the compact proof candidate and its request correlation. Release body buffers and canonical header values after hashing. Only a qualifying response promotes the candidate into the shared table. |
| Across requests | Retain qualifying proofs until key recovery finishes or times out. Cache the public key, token fingerprint and available identity columns under the source-scoped access key ID until `expiresAt`. |
| Durable capture | Existing read observations already contain captured HTTP bytes, which can include authorization headers and tokens. Add the verdict and identity to the request EOM. |

Extend `commitEndOfHttpMessageIndicator` and the serializer’s length calculation to write the new field on `TrafficObservation.endOfMessageIndicator` in the existing `TrafficStream`. The proxy writes EOM on the existing acknowledgement path without waiting for that request’s response or issuing an extra Kafka write. Critical mutations keep their capture-before-forward ordering.

`AUTHENTICATED` records a successful local signature check against a key bound by eligible source responses or STS. AWS can revoke credentials or change an access policy afterward. Record signature status independently of identity granularity. An account lookup can succeed for an invalidly signed request. An enrolled principal on such a request identifies the credential named in the request, and the negative verdict prevents using it as the verified caller.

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
    string accountId = 5;    // Twelve digits from STS, scoped to the source partition
  }
}

message StsRoleIdentity {
  string partition = 1;
  string accountId = 2;
  string roleId = 3;
  string roleName = 4;
}
```

Emit the enrolled STS role or IAM user when available, otherwise the resolved account or, failing that, the parseable access key ID. Leave the slot absent when none is available. Passive verification can produce `AUTHENTICATED + accountId` or `AUTHENTICATED + accessKeyId`. Either label can also accompany `PUBLIC_KEY_UNKNOWN`. Older captures with no `requestAuthentication`, and new EOMs that initially leave it empty, provide unspecified evidence.

## Replayer changes

### Run the auth transform before the first target attempt

A trusted auth transform receives the original captured request, the configured source, typed EOM evidence, and a response input of `notRequested`, `complete(capturedSourceResponse)` or `unavailable`. It can select a configured target identity, keep the workflow’s explicitly configured target auth, suppress the request with a reason, or throw `SourceResponseRequired` when the identity or verification status is insufficient. Keep the evidence and decision outside the mutable HTTP message. Trust EOM metadata only from authorized capture producers or trusted imports. Run ordinary request transforms once and apply target signing to the final request.

1. Run the auth transform as soon as the request is complete. Evaluate the auth transform’s rules with the original request and EOM evidence. A rule that matches a verified principal can select target credentials immediately.
2. On `SourceResponseRequired`, block the request’s position within its connection queue and wait for the response to arrive. Reuse the source-response input currently used for target retries, including its deterministic Kafka-record boundary and terminal `unavailable` result. While waiting, hold no target-attempt permit and send zero target bytes. Invoke **only the auth transform** once more with the same original request, its immutable EOM and the captured response or `unavailable`. An already available response takes this path immediately. A second request for evidence is terminal.  This implies that the transform API will also need the original source request and an optional source response.
3. On the second pass, keep the original EOM verdict and match the captured source response alongside it. A matching send rule selects the target credentials. If the required mapping is still missing, skip the request. A later response, after the response timeout window, may complete the result tuple but cannot reverse a terminal replay decision. [Source-response window and whole-record commit rules](./captureAndReplayArchitecture.md#10-target-replay-and-durable-tuples)

**Suppression already has an execution path.** The request filter and `RequestFilteredException` can finish preparation as `SKIPPED`. The existing end-to-end test asserts zero target requests, a result tuple and a committed Kafka offset. Expose that outcome to auth transforms and other request transforms. Record the policy reason (for example `SOURCE_NON_2XX`, `RESPONSE_UNAVAILABLE`, `SIGNATURE_MISMATCH` or `UNMAPPED_IDENTITY`), available evidence and source status, zero target attempts and an absent target response. Preserve the durable tuple and existing whole-record commit accounting. Sending `GET /` or dropping the tuple would defeat this contract. [Existing request-filter test](../../TrafficCapture/trafficReplayer/src/test/java/org/opensearch/migrations/replay/e2etests/RequestFilterE2ETest.java)

### Match capture evidence to target credentials

The stock auth transform takes one ordered `rules` list per source and target. Each rule has a `when` and a `then`. All fields in `when` must match. A list of values for one field matches any listed value. Evaluate from the top and take the first match. `then` selects target credentials, requests the source response (`waitForResponse`), or skips the request (`suppress`). An unmatched request is `SKIPPED`, with zero target attempts.

| `when` field | What it matches |
| --- | --- |
| `eomStatus` | The proxy’s verdict for this request. A complete request with absent or empty EOM auth metadata matches `UNSPECIFIED`. Incomplete requests follow the existing capture reconstruction and expiration rules. |
| `identity` | The typed source identity. Match an IAM user by full ARN, an STS role by partition, account and stable role ID, an account-only label by partition and account ID, or a key by exact access key ID. The selector matches the identity type as well as its value. A role in account A does not match an account-only selector for A. |
| `sigv4KeyId` or `basicUser` | The access key ID in the original SigV4 `Authorization` header or the original HTTP Basic username. These selectors become available only after a captured final `2xx` from a route configured in the replayer to require and authenticate that same credential. This also works for legacy captures. A public route that accepts anonymous requests supplies neither selector. |
| `response` | `notRequested` on the first pass. On the second pass, match a final status by exact code (e.g., `200`) or class (e.g., `2xx`), or match `unavailable`. |

A rule that selects credentials by source identity requires evidence that binds that identity to this request. The transform accepts a proxy-verified signature, successful authentication of the original credential on a configured source route, or an authoritative identity extracted from that request’s source response. Request headers added by clients or later request transforms cannot supply that evidence.

`waitForResponse` applies only on the first pass and raises `SourceResponseRequired`. When the response is complete or unavailable, evaluate the same rules from the top with that additional evidence. A known `NOT_AUTHENTICATED` verdict suppresses the request immediately. After a wait, unavailable and non-2xx responses also suppress. For a target-rejection test, an explicit rule for one of those failures may select unsigned or deliberately invalid target auth. Future unrecognized verdicts do not qualify as verified evidence.

Two common policies have workflow shorthand. Each expands to ordinary rules in the same transformer parameter object. Supplying an explicit `rules` list replaces the shorthand expansion, so a broad fallback applies only if the operator includes it.

| Shorthand | Rules it supplies |
| --- | --- |
| `source-success` | `response: notRequested` → `waitForResponse`, then `response: 2xx` → `workflowAuth`. This uses the target credentials already configured in the workflow, including for a `204` with an empty body. |
| `verified-mapping` | For each configured source identity and target, `eomStatus: AUTHENTICATED` + that identity → that target. A match can send immediately even if the source later denies the operation. |

For a mixed capture, the following explicit rules replay verified IAM identities immediately. When the EOM auth evidence is missing or partial, a later rule can match the original credential together with the captured response.
Use `roleId` as the source role’s mapping key so the rule survives credential refreshes and only matches the original role if its name is reused. [IAM unique identifiers](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_identifiers.html#identifiers-unique-ids)

```yaml
- authTransform:
    rules:
      - when: {eomStatus: AUTHENTICATED, identity: {iamUserArn: "arn:aws:iam::111111111111:user/apps/SearchReader"}}
        then: {podIdentity: true}
      - when: {eomStatus: AUTHENTICATED, identity: {stsRole: {partition: aws, accountId: "111111111111", roleId: AROA1234567890EXAMPLE}}}
        then: {assumeRoleArn: "arn:aws:iam::222222222222:role/replay/ReplayWriter"}

      - when: {eomStatus: AUTHENTICATED, identity: {account: {partition: aws, accountId: "333333333333"}}}
        then: {assumeRoleArn: "arn:aws:iam::222222222222:role/replay/AccountReader"}

      - when: {eomStatus: [UNSPECIFIED, SIGV4, MISSING_SIGNATURE, PUBLIC_KEY_UNKNOWN], response: notRequested}
        then: waitForResponse
      - when: {eomStatus: PUBLIC_KEY_UNKNOWN, identity: {account: {partition: aws, accountId: "333333333333"}}, response: 200}
        then: {assumeRoleArn: "arn:aws:iam::222222222222:role/replay/AccountReader"}
      - when: {eomStatus: [UNSPECIFIED, SIGV4], sigv4KeyId: AKIAIOSFODNN7EXAMPLE, response: 200}
        then: {basicAuthSecretRef: replay-reader}
      - when: {eomStatus: [UNSPECIFIED, MISSING_SIGNATURE], basicUser: ingest, response: 2xx}
        then: {assumeRoleArn: "arn:aws:iam::222222222222:role/replay/ReplayIngest"}
      - when: {eomStatus: [UNSPECIFIED, MISSING_SIGNATURE], basicUser: dashboard, response: 2xx}
        then: {basicAuthSecretRef: replay-dashboard}
```

For the example SigV4 key, a captured `200` on an IAM-authenticated route selects the HTTP Basic credentials in `replay-reader`. A `204` skips because that rule specifies `200` exactly. The source response establishes that the route accepted the presented key. The EOM verdict remains `SIGV4` or `UNSPECIFIED`. For Basic auth, `MISSING_SIGNATURE` means the request had no **AWS** signature. Only the username enters the transform’s identity context.

To require source success for the account mapping in this example, give that account two rules. Match `response: notRequested` to wait, then match the same evidence plus `response: 2xx` to select `AccountReader`. Using an account-only label with `PUBLIC_KEY_UNKNOWN` to select credentials requires a successful response from a configured route that authenticated the submitted AWS credential. An ordinary `2xx` from a public route can select an explicitly fixed workflow target. Inferring a principal from a response body requires a trusted identity extractor configured for that route. Keep the extracted identity and its provenance in the transform context alongside the original EOM verdict.

### Apply the selected target credentials

Strip source Basic credentials or AWS signing material before applying the selected target auth. `workflowAuth` uses the target auth explicitly configured in the workflow. `basicAuthSecretRef` resolves the target HTTP username and password from a secret. Keep passwords, tokens and secret values out of rule parameters, EOM auth metadata, decision reasons and tuple annotations. `podIdentity: true` signs with the replayer pod’s AWS credentials. For `assumeRoleArn`, grant the replayer role `sts:AssumeRole` on the named target roles and configure their trust policies. Lazily create one refreshing provider per role, coalesce concurrent first uses and unload idle providers after in-flight users release them.

Expose wait, suppression and target selection through a typed SPI using `TransformationLoader`’s provider discovery pattern. Extend `IAuthTransformerFactory` at request preparation to pass the selected credentials to the existing Basic and SigV4 implementations. Existing static-auth workflows can continue to select one target without enabling the auth transform. [Transformer configuration](../../transformation/transformationPlugins/jsonMessageTransformers/jsonMessageTransformerLoaders/src/main/java/org/opensearch/migrations/transform/TransformationLoader.java) · [Existing auth factory](../../TrafficCapture/trafficReplayer/src/main/java/org/opensearch/migrations/transform/IAuthTransformerFactory.java)

### Optional issuer-side identity resolution

Follow `TransformationLoader`’s `ServiceLoader` discovery and configuration pattern. A trusted identity transform receives the source scope and access key ID and returns a principal, miss or conflict in the typed context. Start with immediate local lookups. External or long-running lookups depend on async transform support, also needed for external document-ID mappings.

A CloudTrail-backed cache can consume newly seen access key IDs from Kafka and match the **issued** ID in STS issuance records to the role ARN. Configure audit access in each issuing account, which may differ from the domain and replay accounts. Process each refreshed ID and export resolved bindings with moved captures. Audit delivery has no ten-second bound, so live replay uses enrollment or an already populated cache.

## Acceptance

- Alternate STS probes and OpenSearch requests on one connection. Split `Host` and the final blank line across reads and coalesce the end of an OpenSearch request with the start of an STS probe. Assert zero STS bytes in Kafka or at the source and exactly one copy of the OpenSearch request at each destination. Exercise an invalid host and header blocks exactly at and one byte over the configured limit.
- Force probe 1 to A, probe 2 to B, and the first OpenSearch request to a cold C. Lose a replica after its write but before the reply. Exercise duplicate probes, conflicts, missing rows, failover and store timeouts. In strict admission, verify a local recovery rejection sends zero source bytes, one coalesced re-enrollment permits one safe retry, and an outage never causes a probe storm.
- Put two qualifying `200` responses from OpenSearch on different proxies, interleave a `403`, a public-route `200`, a lost response and a duplicate signed digest. Only qualifying distinct proofs may pin the key. Stall background derivation and STS account lookup and verify the client still receives OpenSearch responses. Deliver account and full-identity updates in both orders, exercise a partial LRU on a third replica, and verify earlier EOMs stay immutable.
- Exercise first-match rule order with absent or empty EOM auth metadata, every signature verdict, and raw, account and full labels. On a legacy capture from an IAM-authenticated route, verify that the example SigV4 key waits once, selects target Basic auth on `200`, and skips on `204`, `403` or an unavailable response. The same request and `200` from a public route must skip under that rule. Cover immediate send, first-pass suppression and late responses. Verify zero target attempts on suppression, a reason in the durable tuple, per-connection ordering, and commit after tuple durability. Exercise Basic-to-role, Basic-to-Basic and account mappings, a spoofed identity header and a verified source-denied operation. Compare reordered headers, repeated values and a changed payload with the signing fixtures.
- At the expected refresh burst rate, measure table writes, cold reads and local hit rate. Report p95/p99 EOM wait and critical-mutation forwarding delay separately from source-arrival-to-target-dispatch latency, skipped requests and ten-second deadline misses.

The capture and replay protocols define publication order, capture-before-forward and whole-record accounting. [Proxy protocol](./proxyCaptureProtocol.md) · [Capture and replay architecture](./captureAndReplayArchitecture.md)

## Staged implementation

| Stage | Deliverable and exit condition |
| --- | --- |
| 1. EOM and auth transform | Add the optional protobuf field, serializer sizing and backward-compatible decoding. Leave auth info empty. Ship ordered rules for waiting, using workflow auth or suppressing, the `source-success` shorthand, the pre-send `SourceResponseRequired` path, and reasoned `SKIPPED` tuples. Demonstrate that a legacy capture sends on `204`, skips on `403` or missing response, and commits normally in each case. No store or client change is required. |
| 2. Passive SigV4a verification | Install the shared store. Add full-header handling, signed-payload checks, request/response correlation, asynchronous key derivation from two qualifying `200` responses from OpenSearch, LRU reads and immutable EOM verdicts. Demonstrate verification across replicas with only the client’s signer switched to SigV4a. |
| 3. Account resolution | Ship `GetAccessKeyInfo` as the first identity lookup, including the proxy’s Pod Identity grant, endpoint configuration, partial EOM label, caching, throttling and merge rules. Demonstrate account-only labels both before and after a key becomes verifiable. |
| 4. Target identity mappings | Add identity and original-credential selectors to the same rules, the `verified-mapping` shorthand, trusted response extraction, target credential references and the role-session cache. Exercise SigV4-to-Basic and Basic-to-role rewrites after source success, and immediate account and full-principal mappings. |
| 5. STS enrollment and client recovery | Add the STS probe route, refresh hooks, cross-replica challenge and full-principal publication before the second reply. Ship opt-in `EnrollmentRequired`, client interception and bounded retry. Demonstrate full evidence on the first OpenSearch request and recovery after loss of an acknowledged binding. |

These stages cover replay with an unmodified client, a SigV4a-only client, and one that actively enrolls. An issuer-side CloudTrail cache and support for long-running external transform lookups remain follow-on work. A live dispatch within ten seconds is measurable for immediately usable evidence. A policy that requires a lost or late source response can end in a durable skip.
