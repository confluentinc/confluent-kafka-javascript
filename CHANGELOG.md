# Unreleased

## Enhancements
1. Drop support for Node.js 18, 20 and 21, as all have reached end of life.

## Fixes
1. Reject `max.poll.interval.ms` above 12 hours in the promisified consumer with a clear `ERR__INVALID_ARG` error, as the value is doubled before being passed to librdkafka (#574)
2. Fix security vulnerabilities in dependencies. @mapbox/node-pre-gyp is now installed from GitHub instead of the npm registry, because 3.0.0 is not published to npm yet. (#591, #604)

# confluent-kafka-javascript 1.11.1

## Enhancements
1. References librdkafka 2.16.0. Refer to the [librdkafka 2.16.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.16.0) for more information.
2. Add prebuilt binaries for Node.js 26 (#566)

# confluent-kafka-javascript 1.11.0

## Enhancements
1. Support generating a JSON Schema title from a JSON payload (#505)
2. Add support for saving Azure key version with DEK (#507)
3. Pass context when clients make KEK calls to DEK Registry (#508)
4. Add support for inline validation rules (#522)
5. Add Variant, Decimal, and Timestamp CEL functions (#524)
6. Add prebuilt binaries for linux-s390x (IBM Z), for both glibc and musl (#527)
7. Integrate the Schema Registry serdes with the promisified Kafka clients (#543). The serde integration and `clusterId()` are added on an experimental basis and may change or be removed in a future release.
   - Add `clusterId` to the producer, consumer and admin clients to fetch the id of the cluster the client is connected to. It is available on both the node-rdkafka API and the promisified API.
   - Add the `js.key.serializer.builder` / `js.value.serializer.builder` producer properties and the `js.key.deserializer.builder` / `js.value.deserializer.builder` consumer properties, taking the new `kafka{Avro,Json,Protobuf}{Serializer,Deserializer}Builder()` builders. The client builds the serdes while connecting, applies them to every key and value, and closes them when it disconnects. A builder can either create a Schema Registry client from a `ClientConfig` (owned and closed together with the serde) or be given one with `setSchemaRegistryClient` (never closed by the serde). `build(config, isKey)` is handed a copy of the full client configuration and returns the serde together with the configuration it did not consume; the client is created with the properties every builder left in place, so a property consumed by any builder never reaches librdkafka.
   - The ASSOCIATED subject name strategy (the default of the builders) resolves the Kafka cluster id lazily, on the first subject lookup, through a resolver the client hands the serde once connected (`setClusterIdResolver`): connecting no longer waits on it and an explicit `subject.name.strategy.kafka.cluster.id` still takes precedence. Concurrent resolutions share a single call into librdkafka, so however many serdes or in-flight sends need the id at once, only one native worker waits on it.
   - `send()` rejects an invalid topic or messages list before serializing, and reports serializer failures as `KeySerializationError` / `ValueSerializationError` (with the original error as `cause`). Deserializer failures are reported on the message, as `deserializedKey.error` / `deserializedValue.error` (`KeyDeserializationError` / `ValueDeserializationError`), so that the record is still delivered.
8. The promisified (KafkaJS-compatible) `producer.connect()` and `consumer.connect()`
   now retry on transient connection errors instead of failing on the first one,
   controlled by `retry.retries` (default 5). Each attempt is bounded by the
   connection-setup timeout (`connectionTimeout` + `authenticationTimeout`) plus a
   small margin rather than a fixed 30s, and the wait between attempts grows
   exponentially from `retry.initialRetryTime` up to `retry.maxRetryTime` (with
   jitter), as in KafkaJS. `retry.initialRetryTime`/`retry.maxRetryTime` now also
   map to `reconnect.backoff.ms`/`reconnect.backoff.max.ms`, so the reconnection
   attempts librdkafka makes within each connect attempt follow the same backoff.
   Note: this changes the default behavior of `connect()` — against a
   persistently-unreachable broker it now makes up to `retries` + 1 attempts before
   rejecting, instead of rejecting after a single attempt. Set `retry: { retries: 0 }`
   to restore the single-attempt behavior. Only transient connection errors are
   retried (transport failures, all brokers down, name resolution failures and
   timeouts); any other error, such as an authentication or configuration error,
   fails fast. Concurrent `connect()` calls on the same client now share a single
   in-flight connection attempt rather than the second call throwing.


# confluent-kafka-javascript 1.10.1

## Enhancements
1. References librdkafka 2.15.1. Refer to the [librdkafka 2.15.1 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.15.1) for more information.


## Fixes
1. Preserve HTTP status on Schema Registry error responses (#519)
2. Upgrade transitive dependencies in package-lock.json for security patches (#525)
3. Store a message as last consumed offset only after processing `eachMessage` or resolving offsets in `eachBatch`, at the same time when it's stored for being committed (#525)
4. Avoid a single message duplicate when seeking back for reprocessing a message or batch (#525)
5. Fix a crash when an admin operation fails before its result event is received, caused by the event being uninitialized in the admin workers (#525)


# confluent-kafka-javascript 1.10.0

v1.10.0 is a feature release. It is supported for all usage.

## Enhancements
1. References librdkafka v2.15.0. Refer to the [librdkafka v2.15.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.15.0) for more information.
2. Support for union-of-pools/auto-pool mapping for schema registry (#500)

## Fixes
1. Handle non-HTTP errors during retries (#499)


# confluent-kafka-javascript 1.9.1

v1.9.1 is a maintenance release. It is supported for all usage.

## Enhancements
1. References librdkafka v2.14.2. Refer to the [librdkafka v2.14.2 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.14.2) for more information.

## Fixes
1. Handle anyOf/allOf in JSON transforms (#479)
2. Preserve custom subjectNameStrategy in serde constructors (#482)
3. Correct the TypeScript return type of `admin.fetchTopicMetadata` to `Promise<Array<ITopicMetadata>>` (#367)
4. Correct the TypeScript `MemberDescription` shape returned by `admin.describeGroups` so `assignment`/`targetAssignment` wrap a `topicPartitions` array and `memberAssignment`/`memberMetadata` are nullable (#487)
5. Correct the TypeScript `FetchOffsetsPartition.error` type returned by `admin.fetchOffsets` to `LibrdKafkaError | null`, matching the runtime which always populates the field. It never returnes undefined. (#489)
6. Correct broken "types" path so TS consumers get types (#484)
7. Resolve IHeaders import for installed clients (#492)
8. Fix error callback passing and object to the logger instead of a string (#483)
9. Fix security vulnerabilities in dependencies (#478)
10. Handle missing Protobuf message index bytes in ProtobufDeserializer (#481)


# confluent-kafka-javascript 1.9.0

v1.9.0 is a feature release. It is supported for all usage.

## Enhancements
1. References librdkafka v2.14.0. Refer to the [librdkafka v2.14.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.14.0) for more information.
2. Add AssociatedNameStrategy (#454).
3. Add enableAt to RuleSet (#470).


# confluent-kafka-javascript 1.8.2

v1.8.2 is a maintenance release. It is supported for all usage.

## Enhancements

1. Minor enhancement to JSON Schema validation reporting (#434)
2. Minor upgrade axios to 1.13.5 (#447)

## Fixes

1. Fix security vulnerabilities in dependencies (#437)
2. Process Avro arrays sequentially to avoid race conditions (#445)
3. Add NULL checks to prevent segfaults when Kafka metadata contains NULL values during broker restarts. This fix adds comprehensive NULL safety checks for node pointers, partition leaders, ISR arrays, and replica arrays in the native C++ code, JavaScript wrapper, and TypeScript definitions.

There was no v1.8.1 release.

# confluent-kafka-javascript 1.8.0

v1.8.0 is a feature release. It is supported for all usage.

## Enhancements

1. References librdkafka v2.13.0. Refer to the [librdkafka v2.13.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.13.0) for more information.
2. Export CelExecutor/CelFieldExecutor in schemaregistry index.ts (#412).
3. Minor improvement to rule failure message (#419).
4. Prevent a condition that causes fetch failures when max
   batch size is set or the default one and there's a low consumption 
   rate (#418 @LucioFranco, #424).

## Fixes

1. fix(deps): update dependency validator to v13.15.22 [security] (#413).
2. Prevent max message cache size reaching zero by having a minimum of 1 message per worker after the round up (#424).

# confluent-kafka-javascript 1.7.0

v1.7.0 is a feature release. It is supported for all usage.

### Enhancements

1. References librdkafka v2.12.1. Refer to the [librdkafka v2.12.1 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.12.1) for more information.
2. Configurable batch size through the `js.consumer.max.batch.size` property 
   and cache size through the `js.consumer.max.cache.size.per.worker.ms` 
   property (#393).
3. Statistics callback now available when using the promisified API with all
   client types (#399).
4. Fix for at-least-once guarantee not ensured in case a seek happens on one
partition and there are messages being fetched about other partitions (#393).
5. Avoid returning a negative lag in case there is no cached offset for 
   the HWM (#406).

# confluent-kafka-javascript 1.6.0

v1.6.0 is a feature release. It is supported for all usage.

### [KIP-848](https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol) – General Availability
Starting with __confluent-kafka-javascript 1.6.0__, the next generation consumer group rebalance protocol defined in **[KIP-848](https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol)** is **production-ready**. Please refer to the following [migration guide](md-docs/kip-848-migration-guide.md) for moving from `classic` to `consumer` protocol.

**Note:** The new consumer group protocol defined in [KIP-848](https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol) is not enabled by default. There are a few contract changes associated with the new protocol and they might cause breaking changes. `group.protocol` configuration property dictates whether to use the new `consumer` protocol or older `classic` protocol. It defaults to `classic` if not provided.


### Enhancements

1. References librdkafka v2.12.0. Refer to the [librdkafka v2.12.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.12.0) for more information.
2. OAuth OIDC method example for Kafka metadata based authentication with
  an Azure IMDS endpoint using an attached managed identity as principal (#377).


# confluent-kafka-javascript 1.5.0

v1.5.0 is a feature release. It is supported for all usage.

### Enhancements

1. Adds support for `highWatermark`, `offsetLag()`, and `offsetLagLow()` in `eachBatch` callback (#317).


## Fixes

1. Fix issue of delay of up to 5s in receiving messages after pause and resume, or seek (#285, #363).


# confluent-kafka-javascript v1.4.1

v1.4.1 is a maintenance release. It is supported for all usage.

## Enhancements

1. References librdkafka v2.11.1. Refer to the [librdkafka v2.11.1 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.11.1) for more information.


# confluent-kafka-javascript v1.4.0

v1.4.0 is a feature release. It is supported for all usage.

## Enhancements

1. References librdkafka v2.11.0. Refer to the [librdkafka v2.11.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.11.0) for more information.
2. [KIP-848] `describeGroups()` now supports KIP-848 introduced `consumer` groups. Two new fields for consumer group type and target assignment have also been added. Type defines whether this group is a `classic` or `consumer` group. Target assignment is only valid for the `consumer` protocol and it defaults to being undefined (#329).
3. [KIP-848] Admin API for listing consumer groups now has an optional filter to return only groups of given types (#328).
4. Add support for Node v24 pre-built binaries (@weyert, #307, #337).


# confluent-kafka-javascript v1.3.2

v1.3.2 is a maintenance release. It is supported for all usage.

## Enhancements

1. References librdkafka v2.10.1. Refer to the [librdkafka v2.10.1 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.10.1) for more information.
2. Support for schema id in header (#303)
3. Add CEL support for Data Quality rules (#313)

## Fixes

1. Fix missing await during JSON deserialization (#301)
2. Fix possible NPE in CSFLE executor (#305)


# confluent-kafka-javascript v1.3.1

v1.3.1 is a maintenance release. It is supported for all usage.

## Fixes

1. Avoid a race condition that causes 100% usage of a CPU core when
   consuming with `partitionsConsumedConcurrently > 1` and all messages
   are consumed (#300)
2. Fix type definition for `Kafka()` constructor and for passing topic configurations
   to the `producer()` and `consumer()` in the promisified API (@davidkhala, #297, #321).


# confluent-kafka-javascript v1.3.0

v1.3.0 is a feature release. It is supported for all usage.

## Enhancements

1. References librdkafka v2.10.0. Refer to the [librdkafka v2.10.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.10.0) for more information.

## Fixes

1. Support Protobuf oneof fields in Data Contract rules (#261)
2. Ensure use of DEK object is thread-safe (#268)
3. Fix token fetch to return after successful request (#278)
4. Add loose OAuth authorization (#289)


# confluent-kafka-javascript v1.2.0

v1.2.0 is a feature release. It is supported for all usage.

## Enhancements

1. Add support for an Admin API to fetch topic offsets by timestamp (#206).
2. References librdkafka v2.8.0. Refer to the [librdkafka v2.8.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.8.0) for more information.

## Fixes

1. Fixes an issue where the `eachBatch` callback was being called for the same partition concurrently (#224).
2. Uses a Debian based builder instead of an Ubuntu based builder to ensure compatibility with older, but supported versions of Linux (#228).


# confluent-kafka-javascript v1.1.0

v1.1.0 is a feature release. It is supported for all usage.

## Fixes

1. Ensure algorithm query param is passed for CSFLE (#230)
2. Handle records nested in arrays/maps when searching for tags (#231)


# confluent-kafka-javascript v1.0.0

v1.0.0 is a feature release. It is supported for all usage.

## Enhancements

1. Add support for an Admin API to fetch topic offsets (#156).
2. Add support for Node v23 pre-built binaries (#158).
3. Add KafkaJS-compatible errors to promisified Admin API (createTopics, deleteGroups, deleteTopicRecords) (#159).
4. Include error types within Type definitions for promisified API (#210).

## Fixes

1. Fixes an issue where `uv_async_init` was being called off the event loop thread,
   causing the node process to hang (#190).


# confluent-kafka-javascript v0.6.1

v0.6.1 is a limited availability maintenance release. It is supported for all usage.

## Fixes

### Schema Registry

1. Sync aws-sdk packages to the same versioning.

2. Minor enhancement to allow AWS profile to be specified.

3. Add ability to override disable flag and actions on a rule.

# confluent-kafka-javascript v0.6.0

v0.6.0 is a limited availability maintenance release. It is supported for all usage.

## Fixes

### Schema Registry

1. Add AWS AssumeRole support to AWS KMS. You can now specify a role arn, and optional
role session name and optional role external id.

2. Ensure different key ids use different client instances.

# confluent-kafka-javascript v0.5.2

v0.5.2 is a limited availability maintenance release. It is supported for all usage.

Note: v0.5.2 has no code changes from v0.5.1, version is bumped to sync with @confluentinc/schemaregistry.


# confluent-kafka-javascript v0.5.1

v0.5.1 is a limited availability maintenance release. It is supported for all usage.

## Fixes

1. Fix an issue where `sendOffsets` wasn't working correctly in the transactional
   producer (#172).


# confluent-kafka-javascript v0.5.0

v0.5.0 is a limited availability feature release. It is supported for all usage.

Note: v0.5.0 was not released because of the bug mentioned in v0.5.1 section. Instead,
      v0.5.1 was released with the fix directly.

## Enhancements

1. Add support for an Admin API to delete records.(#141).
2. Add support for an Admin API to describe topics.(#155).
3. Add support for dependent Admin client (#153).
4. References librdkafka v2.6.1. Refer to the [librdkafka v2.6.1 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.6.1) for more information.

## Fixes

1. Fixes an issue with unresolved raced Promises leaking in the consumer (#151).
2. Removes schemaregistry dependencies from root package.json to prevent issues with Node 18 (#162).


# confluent-kafka-javascript v0.4.0

v0.4.0 is a limited availability feature release. It is supported for all usage.

## Enhancements

1. Fixes an issue where headers were not passed correctly to the `eachBatch` callback (#130).
2. Add support for an Admin API to list a consumer group's offsets (#49).
3. Reduce consumer poll timeout to nil and add wakeups for new messages. This improves
   the consumer efficiency, and resolves issues while running multiple consumers within
   the same node process (#135).
4. Add pre-built binaries for macOS (Intel).


# confluent-kafka-javascript v0.3.0

v0.3.0 is a limited availability feature release. It is supported for all usage.

## Enhancements

1. References librdkafka v2.6.0. Refer to the [librdkafka v2.6.0 release notes](https://github.com/confluentinc/librdkafka/releases/tag/v2.6.0) for more information.
1. Minor optimization to reduce schema ID lookups (#123).


# confluent-kafka-javascript v0.2.1

v0.2.1 is a limited availability release. It is supported for all usage.

## Features

1. Update README, docs, and examples for Confluent's Schema Registry client.


# confluent-kafka-javascript v0.2.0

v0.2.0 is a limited availability release. It is supported for all usage.

## Features

1. Switch to using `librdkafka` on the latest released tag `v2.5.3` instead of `master`.


# confluent-kafka-javascript v0.1.17-devel

v0.1.17-devel is a pre-production, early-access release.

## Features

1. Add a commitCb method to the callback-based API which allows committing asynchronously.
2. Pass assign/unassign functions to the rebalance callback in the promisified API, allowing
   the user to control the assignment of partitions, or pause just after a rebalance.
3. Remove store from promisified API and let the library handle all the stores.
4. Add JavaScript-level debug logging to the client for debugging issues within the binding.
5. Various fixes for performance and robustness of the consumer cache.
6. Remove `consumerGroupId` argument from the `sendOffsets` method of the transactional producer,
   and instead, only allow using a `consumer`.

## Fixes

1. Do not modify RegExps which don't start with a ^, instead, throw an error so
   that there is no unexpected behaviour for the user (Issue [#64](https://github.com/confluentinc/confluent-kafka-javascript/issues/64)).
2. Do not mutate arguments in run, pause and resume (Issue [#61](https://github.com/confluentinc/confluent-kafka-javascript/issues/61)).
3. Fix a segmentation fault in `listGroups` when passing `matchConsumerGroupStates` as undefined.


# confluent-kafka-javascript v0.1.16-devel

v0.1.16-devel is a pre-production, early-access release.

## Features

1. Add per-partition concurrency to consumer.
2. Add true `eachBatch` support to consumer.
3. Add a `leaderEpoch` field to the topic partitions where required (listing, committing, etc.).


# confluent-kafka-javascript v0.1.15-devel

v0.1.15-devel is a pre-production, early-access release.

## Features

1. Add Node v22 builds and bump librdkafka version on each version bump of this library.


# confluent-kafka-javascript v0.1.14-devel

v0.1.14-devel is a pre-production, early-access release.

## Features

1. Add metadata to offset commit and offset store (non-promisified API).
2. Add types for logger and loglevel to configuration.
3. Add Producer polling from background thread. This improves performance for cases when send is awaited on.
4. Enable consume optimization from v0.1.13-devel (Features #2) by default for the promisified API.

## Bug Fixes

1. Fix issues with the header conversions from promisified API to the non-promisified API to match
   the type signature and allow Buffers to be passed as header values in the C++ layer.


# confluent-kafka-javascript v0.1.13-devel

v0.1.13-devel is a pre-production, early-access release.

## Features

1. Add support for `storeOffsets` in the consumer API.
2. Add optimization while consuming, in cases where the size of messages pending in our subscription is less than the consumer cache size.

## Bug Fixes

1. Fix memory leak in incremental assign (@martijnimhoff, #35).
2. Fix various issues with typings, and reconcile typings, JavaScript code, and MIGRATION.md to be consistent.


# confluent-kafka-javascript v0.1.12-devel

v0.1.12-devel is a pre-production, early-access release.

## Features

1. Add support for `listTopics` in the Admin API.
2. Add support for OAUTHBEARER token refresh callback for both promisified and non promisified API.

## Bug Fixes

1. Fix aliasing bug between `NodeKafka::Conf` and `RdKafka::ConfImpl`.
2. Fix issue where `assign/unassign` were called instead of `incrementalAssign/incrementalUnassign` while using
   the Cooperative Sticky assigner, and setting the `rebalance_cb` as a boolean rather than as a function.
3. Fix memory leaks in Dispatcher and Conf (both leaked memory at client close).
4. Fix type definitions and make `KafkaJS` and `RdKafka` separate namespaces, while maintaining compatibility
   with node-rdkafka's type definitions.


# confluent-kafka-javascript v0.1.11-devel

v0.1.11-devel is a pre-production, early-access release.

## Features

1. Add support for `eachBatch` in the Consumer API (partial support for API compatibility).
2. Add support for `listGroups`, `describeGroups` and `deleteGroups` in the Admin API.


# confluent-kafka-javascript v0.1.10-devel

v0.1.10-devel is a pre-production, early-access release.

## Features

1. Pre-built binaries for Windows (x64) added on an experimental basis.


# confluent-kafka-javascript v0.1.9-devel

v0.1.9-devel is a pre-production, early-access release.

## Features

1. Pre-built binaries for Linux (both amd64 and arm64, both musl and glibc), for macOS (m1), for node versions 18, 20 and 21.
2. Promisified API for Consumer, Producer and Admin Client.
3. Allow passing topic configuration properties via the global configuration block.
4. Remove dependencies with security issues.
5. Support for the Cooperative Sticky assignor.
