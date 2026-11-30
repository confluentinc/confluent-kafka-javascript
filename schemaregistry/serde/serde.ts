import {match} from './wildcard-matcher';
import {
  Client,
  Rule,
  RuleMode, RulePhase,
  RuleSet,
  SchemaInfo,
  SchemaMetadata,
  minimize
} from "../schemaregistry-client";
import {RuleRegistry} from "./rule-registry";
import {ClientConfig} from "../rest-service";
import {RestError} from "../rest-error";
import {BufferWrapper, MAX_VARINT_LEN_64} from "./buffer-wrapper";
import type {IHeaders} from "@confluentinc/kafka-javascript/types/kafkajs";
import type {Registry} from "@bufbuild/protobuf";
import {LRUCache} from "lru-cache";
import stringify from "json-stringify-deterministic";

/**
 * Key identifying a schema in a parsed-schema cache.
 *
 * The whole schema, not just its text. Parsing resolves the schema's references
 * and inlines what they contain, so two schemas whose text is identical but
 * whose references point at different subjects or versions parse to different
 * things - and inline validation rules can come entirely from a referenced
 * schema. Keying on the text alone would hand the second schema the first one's
 * resolution.
 *
 * Minimized first: callers routinely hand in a SchemaMetadata, whose id and
 * version would otherwise split one schema across several cache entries.
 */
export function schemaCacheKey(info: SchemaInfo): string {
  return stringify(minimize(info))
}

export enum SerdeType {
  KEY = 'KEY',
  VALUE = 'VALUE'
}

export const MAGIC_BYTE = Buffer.alloc(1)
export const MAGIC_BYTE_V0 = MAGIC_BYTE
export const MAGIC_BYTE_V1 = Buffer.alloc(1, 1)

export const KEY_SCHEMA_ID_HEADER = '__key_schema_id'
export const VALUE_SCHEMA_ID_HEADER = '__value_schema_id'

const byteToHex: string[] = [];
for (let i = 0; i < 256; ++i) {
  byteToHex.push((i + 0x100).toString(16).slice(1));
}

export class SchemaId {
  schemaType: string
  id?: number
  guid?: string
  messageIndexes?: number[]

  constructor(schemaType: string, id?: number, guid?: string, messageIndexes?: number[]) {
    this.schemaType = schemaType
    this.id = id
    this.guid = guid
    this.messageIndexes = messageIndexes
  }

  fromBytes(payload: Buffer): number {
    let totalBytesRead = 0
    const magicByte = payload.subarray(0, 1)
    if (magicByte.equals(MAGIC_BYTE_V0)) {
      this.id = payload.subarray(1, 5).readInt32BE(0)
      totalBytesRead = 5
    } else if (magicByte.equals(MAGIC_BYTE_V1)) {
      this.guid = this.stringifyUuid(payload.subarray(1, 17))
      totalBytesRead = 17
    } else {
      throw new SerializationError(
        `Unknown magic byte ${JSON.stringify(magicByte)}`
      )
    }
    if (this.schemaType == "PROTOBUF") {
      const [bytesRead, msgIndexes] = this.readMessageIndexes(payload.subarray(totalBytesRead))
      this.messageIndexes = msgIndexes
      totalBytesRead += bytesRead
    }
    return totalBytesRead
  }

  stringifyUuid(arr: Uint8Array, offset = 0) {
    return (byteToHex[arr[offset + 0]] +
      byteToHex[arr[offset + 1]] +
      byteToHex[arr[offset + 2]] +
      byteToHex[arr[offset + 3]] +
      '-' +
      byteToHex[arr[offset + 4]] +
      byteToHex[arr[offset + 5]] +
      '-' +
      byteToHex[arr[offset + 6]] +
      byteToHex[arr[offset + 7]] +
      '-' +
      byteToHex[arr[offset + 8]] +
      byteToHex[arr[offset + 9]] +
      '-' +
      byteToHex[arr[offset + 10]] +
      byteToHex[arr[offset + 11]] +
      byteToHex[arr[offset + 12]] +
      byteToHex[arr[offset + 13]] +
      byteToHex[arr[offset + 14]] +
      byteToHex[arr[offset + 15]]).toLowerCase();
  }

  idToBytes() : Buffer {
    if (this.id == null) {
      throw new SerializationError('Schema id is not set')
    }
    const idBuffer = Buffer.alloc(4)
    idBuffer.writeInt32BE(this.id!, 0)
    if (this.messageIndexes != null) {
      return Buffer.concat([MAGIC_BYTE_V0, idBuffer, this.writeMessageIndexes(this.messageIndexes)])
    }
    return Buffer.concat([MAGIC_BYTE_V0, idBuffer])
  }

  guidToBytes() : Buffer {
    if (this.guid == null) {
      throw new SerializationError('Schema guid is not set')
    }
    const guidBuffer = Buffer.from(this.parseUuid(this.guid!))
    if (this.messageIndexes != null) {
      return Buffer.concat([MAGIC_BYTE_V1, guidBuffer, this.writeMessageIndexes(this.messageIndexes)])
    }
    return Buffer.concat([MAGIC_BYTE_V1, guidBuffer])
  }

  parseUuid(uuid: string): Uint8Array {
    let v;
    return Uint8Array.of(
      (v = parseInt(uuid.slice(0, 8), 16)) >>> 24,
      (v >>> 16) & 0xff,
      (v >>> 8) & 0xff, v & 0xff,
      (v = parseInt(uuid.slice(9, 13), 16)) >>> 8, v & 0xff,
      (v = parseInt(uuid.slice(14, 18), 16)) >>> 8, v & 0xff,
      (v = parseInt(uuid.slice(19, 23), 16)) >>> 8, v & 0xff,
      ((v = parseInt(uuid.slice(24, 36), 16)) / 0x10000000000) & 0xff,
      (v / 0x100000000) & 0xff, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }

  readMessageIndexes(payload: Buffer): [number, number[]] {
    const bw = new BufferWrapper(payload)
    const count = bw.readVarInt()
    if (count == 0) {
      return [1, [0]]
    }
    // A negative count means the first byte was a protobuf field tag rather than a
    // valid varint count; the message index bytes are absent or malformed.
    if (count < 0) {
      throw new SerializationError('message indexes are absent or malformed')
    }
    const msgIndexes: number[] = []
    for (let i = 0; i < count; i++) {
      if (bw.pos >= payload.length) {
        // Buffer exhausted before all indexes were read; indexes are malformed.
        throw new SerializationError('message indexes are absent or malformed')
      }
      const idx = bw.readVarInt()
      // A negative index is impossible in a valid Confluent wire format; the
      // payload does not contain valid message index bytes.
      if (idx < 0) {
        throw new SerializationError('message indexes are absent or malformed')
      }
      msgIndexes.push(idx)
    }
    return [bw.pos, msgIndexes]
  }

  writeMessageIndexes(msgIndexes: number[]): Buffer {
    if (msgIndexes.length === 1 && msgIndexes[0] === 0) {
      const buffer = Buffer.alloc(1)
      buffer.writeUInt8(0, 0)
      return buffer
    }
    const buffer = Buffer.alloc((1 + msgIndexes.length) * MAX_VARINT_LEN_64)
    const bw = new BufferWrapper(buffer)
    bw.writeVarInt(msgIndexes.length)
    for (let i = 0; i < msgIndexes.length; i++) {
      bw.writeVarInt(msgIndexes[i])
    }
    return buffer.subarray(0, bw.pos)
  }
}

/**
 * SerializationError represents a serialization error
 */
export class SerializationError extends Error {
  cause?: unknown

  constructor(message?: string, options?: { cause?: unknown }) {
    super(message)
    if (options?.cause !== undefined) {
      this.cause = options.cause
    }
  }
}

export enum SubjectNameStrategyType {
  NONE = 'NONE',
  TOPIC = 'TOPIC',
  RECORD = 'RECORD',
  TOPIC_RECORD = 'TOPIC_RECORD',
  ASSOCIATED = 'ASSOCIATED',
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * ClusterIdResolver returns the id of the Kafka cluster a client is connected to.
 * It is handed to a serde by the Kafka client that owns it, and may wait on
 * broker metadata, so a serde must only invoke it when it actually needs the id.
 * Concurrent invocations share a single resolution in the client, so a serde
 * need not deduplicate them itself.
 */
export type ClusterIdResolver = () => Promise<string>

interface SubjectNameStrategyInterface {
  setClusterIdResolver(resolver: ClusterIdResolver): void
  subjectNameStrategy(topic: string, serdeType: SerdeType, info?: SchemaInfo): Promise<string>
}

export interface SerdeConfig {
  // useLatestVersion specifies whether to use the latest schema version
  useLatestVersion?: boolean
  // useLatestWithMetadata specifies whether to use the latest schema with metadata
  useLatestWithMetadata?: { [key: string]: string };
  // cacheCapacity specifies the cache capacity
  cacheCapacity?: number,
  // cacheLatestTtlSecs specifies the cache latest TTL in seconds
  cacheLatestTtlSecs?: number
  // ruleConfig specifies configuration options to the rules
  ruleConfig?: { [key: string]: string };
  // subjectNameStrategyType specifies the type of subject name strategy
  subjectNameStrategyType?: SubjectNameStrategyType
  // subjectNameStrategyConfig specifies configuration options for the subject name strategy
  subjectNameStrategyConfig?: { [key: string]: string };
  // subjectNameStrategy specifies a function to generate a subject name
  subjectNameStrategy?: SubjectNameStrategyFunc
}

export type RefResolver = (client: Client, info: SchemaInfo) => Promise<Map<string, string>>

/**
 * Serde represents a serializer/deserializer
 */
export abstract class Serde {
  client: Client
  serdeType: SerdeType
  conf: SerdeConfig
  fieldTransformer: FieldTransformer | null = null
  ruleRegistry: RuleRegistry
  private subjectNameStrategyInterface: SubjectNameStrategyInterface | null = null
  private ownsClient = false

  protected constructor(client: Client, serdeType: SerdeType, conf: SerdeConfig, ruleRegistry?: RuleRegistry) {
    this.client = client
    this.serdeType = serdeType
    this.conf = conf
    this.ruleRegistry = ruleRegistry ?? RuleRegistry.getGlobalInstance()
  }

  abstract config(): SerdeConfig

  /**
   * Marks the Schema Registry client as owned by this serde, so that it is
   * closed together with it. Only meant to be called by the Kafka serde
   * builders, for a client they created themselves.
   */
  ownSchemaRegistryClient(): void {
    this.ownsClient = true
  }

  /**
   * Releases the resources this serde created for itself. A Schema Registry
   * client supplied by the application is left alone. Safe to call more than once.
   */
  async close(): Promise<void> {
    if (!this.ownsClient) {
      return
    }
    this.ownsClient = false
    await this.client.close()
  }

  /**
   * **EXPERIMENTAL**: subject to change or removal.
   *
   * Hands over the resolver for the id of the Kafka cluster this serde is used
   * with. Only the associated subject name strategy needs it; other strategies
   * ignore it. The resolver is not invoked here: the strategy calls it lazily,
   * on the first subject lookup that misses its cache.
   */
  setClusterIdResolver(resolver: ClusterIdResolver): void {
    if (this.subjectNameStrategyInterface != null) {
      this.subjectNameStrategyInterface.setClusterIdResolver(resolver)
    }
  }

  /**
   * Returns the protobuf registry describing the message types this serde handles, or
   * undefined for formats that have none. CEL resolves field access on a protobuf
   * message through a registry, so executors need it to evaluate rules against one.
   */
  protoRegistry(): Registry | undefined {
    return undefined
  }

  async subjectName(topic: string, info?: SchemaInfo): Promise<string> {
    const strategy = this.conf.subjectNameStrategy!
    return await strategy(topic, this.serdeType, info)
  }

  /**
   * Configures the subject name strategy based on the strategy type.
   * Defaults to ASSOCIATED (with TOPIC fallback) when no type is specified.
   * @param strategyType - the type of subject name strategy
   * @param config - configuration options for the strategy
   * @param getRecordName - function to extract record name from schema
   */
  configureSubjectNameStrategy(
    strategyType: SubjectNameStrategyType | null | undefined,
    config: { [key: string]: string },
    getRecordName: RecordNameFunc
  ): void {
    // If the user supplied a custom subjectNameStrategy function and didn't
    // explicitly request a built-in strategy type, preserve their function.
    if (strategyType == null && this.conf.subjectNameStrategy != null) {
      return
    }
    const effectiveType = strategyType ?? SubjectNameStrategyType.ASSOCIATED
    // ASSOCIATED requires special handling with client and config
    if (effectiveType === SubjectNameStrategyType.ASSOCIATED) {
      this.subjectNameStrategyInterface =
        new AssociatedNameStrategyImpl(this.client, config, getRecordName);
      this.conf.subjectNameStrategy = this.subjectNameStrategyInterface.subjectNameStrategy.bind(this.subjectNameStrategyInterface);
      return
    }
    const strategy = strategyFromType(effectiveType, getRecordName)
    if (strategy != null) {
      this.conf.subjectNameStrategy = strategy
    }
  }

  async resolveReferences(client: Client, schema: SchemaInfo, deps: Map<string, string>, format?: string): Promise<void> {
    let references = schema.references
    if (references == null) {
      return
    }
    for (let ref of references) {
      let metadata = await client.getSchemaMetadata(ref.subject, ref.version, true, format)
      deps.set(ref.name, metadata.schema)
      await this.resolveReferences(client, metadata, deps)
    }
  }

  async executeRules(subject: string, topic: string, ruleMode: RuleMode,
                     source: SchemaInfo | null, target: SchemaInfo | null, msg: any,
                     inlineTags: Map<string, Set<string>> | null,
                     depSchemas?: string[]): Promise<any> {
    return await this.executeRulesWithPhase(
      subject, topic, RulePhase.DOMAIN, ruleMode, source, target, msg, inlineTags, depSchemas)
  }

  async executeRulesWithPhase(subject: string, topic: string, rulePhase: RulePhase, ruleMode: RuleMode,
                              source: SchemaInfo | null, target: SchemaInfo | null, msg: any,
                              inlineTags: Map<string, Set<string>> | null,
                              depSchemas?: string[]): Promise<any> {
    if (msg == null || target == null) {
      return msg
    }
    let enabledEnv: string | undefined
    let rules: Rule[] | undefined
    switch (ruleMode) {
      case RuleMode.UPGRADE:
        enabledEnv = target.ruleSet?.enableAt
        rules = target.ruleSet?.migrationRules
        break
      case RuleMode.DOWNGRADE:
        enabledEnv = source?.ruleSet?.enableAt
        rules = source?.ruleSet?.migrationRules?.map(x => x).reverse()
        break
      default:
        enabledEnv = target.ruleSet?.enableAt
        if (rulePhase === RulePhase.ENCODING) {
          rules = target.ruleSet?.encodingRules
        } else {
          rules = target.ruleSet?.domainRules
        }
        if (ruleMode === RuleMode.READ) {
          // Execute read rules in reverse order for symmetry
          rules = rules?.map(x => x).reverse()
        }
        break
    }
    if (rules == null) {
      return msg
    }
    for (let i = 0; i < rules.length; i++ ) {
      let rule = rules[i]
      let ctx = new RuleContext(enabledEnv, source, target, subject, topic,
        this.serdeType === SerdeType.KEY, ruleMode, rule, i, rules, inlineTags, this.fieldTransformer!,
        this.protoRegistry(), depSchemas)
      if (this.isDisabled(ctx, rule)) {
        continue
      }
      let mode = rule.mode
      switch (mode) {
        case RuleMode.WRITEREAD:
          if (ruleMode !== RuleMode.WRITE && ruleMode !== RuleMode.READ) {
            continue
          }
          break
        case RuleMode.UPDOWN:
          if (ruleMode !== RuleMode.UPGRADE && ruleMode !== RuleMode.DOWNGRADE) {
            continue
          }
          break
        default:
          if (mode !== ruleMode) {
            continue
          }
          break
      }
      let ruleExecutor = this.ruleRegistry.getExecutor(rule.type)
      if (ruleExecutor == null) {
        await this.runAction(ctx, ruleMode, rule, this.getOnFailure(rule), msg,
          new Error(`could not find rule executor of type ${rule.type}`), 'ERROR')
        return msg
      }
      try {
        let result = await ruleExecutor.transform(ctx, msg)
        switch (rule.kind) {
          case 'CONDITION':
            if (result === false) {
              throw new RuleConditionError(rule)
            }
            break
          case 'TRANSFORM':
            msg = result
            break
        }
        await this.runAction(ctx, ruleMode, rule, msg != null
            ? this.getOnSuccess(rule) : this.getOnFailure(rule),
          msg, null, msg != null ? 'NONE' : 'ERROR')
      } catch (error) {
        if (error instanceof SerializationError) {
          throw error
        }
        await this.runAction(ctx, ruleMode, rule, this.getOnFailure(rule), msg, error as Error, 'ERROR')
      }
    }
    return msg
  }

  getOnSuccess(rule: Rule): string | undefined {
    let override = this.ruleRegistry.getOverride(rule.type)
    if (override != null && override.onSuccess != null) {
      return override.onSuccess
    }
    return rule.onSuccess
  }

  getOnFailure(rule: Rule): string | undefined {
    let override = this.ruleRegistry.getOverride(rule.type)
    if (override != null && override.onFailure != null) {
      return override.onFailure
    }
    return rule.onFailure
  }

  isDisabled(ctx: RuleContext, rule: Rule): boolean | undefined {
    let override = this.ruleRegistry.getOverride(rule.type)
    if (override != null && override.disabled != null) {
      return override.disabled
    }
    let enabledEnv = ctx.enabledEnv ?? 'ALL'
    if (enabledEnv !== 'ALL' && enabledEnv !== 'CLIENT') {
      return true
    }
    return rule.disabled
  }

  async runAction(ctx: RuleContext, ruleMode: RuleMode, rule: Rule, action: string | undefined,
            msg: any, err: Error | null, defaultAction: string): Promise<void> {
    let actionName = this.getRuleActionName(rule, ruleMode, action)
    if (actionName == null) {
      actionName = defaultAction
    }
    let ruleAction = this.getRuleAction(ctx, actionName)
    if (ruleAction == null) {
      throw new RuleError(`Could not find rule action of type ${actionName}`)
    }
    try {
      await ruleAction.run(ctx, msg, err)
    } catch (error) {
      if (error instanceof SerializationError) {
        throw error
      }
      console.warn("could not run post-rule action %s: %s", actionName, error)
    }
  }

  getRuleActionName(rule: Rule, ruleMode: RuleMode, actionName: string | undefined): string | null {
    if (actionName == null || actionName === '') {
      return null
    }
    if ((rule.mode === RuleMode.WRITEREAD || rule.mode === RuleMode.UPDOWN) && actionName.includes(',')) {
      let parts = actionName.split(',')
      switch (ruleMode) {
        case RuleMode.WRITE:
        case RuleMode.UPGRADE:
          return parts[0]
        case RuleMode.READ:
        case RuleMode.DOWNGRADE:
          return parts[1]
      }
    }
    return actionName
  }

  getRuleAction(ctx: RuleContext, actionName: string): RuleAction | undefined {
    if (actionName === 'ERROR') {
      return new ErrorAction();
    } else if (actionName === 'NONE') {
      return new NoneAction()
    }
    return this.ruleRegistry.getAction(actionName)
  }
}

/**
 * SerializerConfig represents a serializer configuration
 */
export interface SerializerConfig extends SerdeConfig {
  // autoRegisterSchemas determines whether to automatically register schemas
  autoRegisterSchemas?: boolean
  // useSchemaID specifies a schema ID to use
  useSchemaId?: number
  // normalizeSchemas determines whether to normalize schemas
  normalizeSchemas?: boolean
  // schemaIdSerializer determines how to serialize schema IDs
  schemaIdSerializer?: SchemaIdSerializerFunc
  // validationRulesExecution determines when inline validation rules run,
  // relative to domain rule transformations. Defaults to DISABLED.
  validationRulesExecution?: ValidationRulesExecution
  // validationRulesFailFast stops validation at the first failed rule and reports only
  // that violation. When false (default), every node is visited and all violations are
  // reported.
  validationRulesFailFast?: boolean
  // validationRuleExecutor overrides the executor used to evaluate inline validation
  // rules. Defaults to CelValidator.
  validationRuleExecutor?: ValidationRuleExecutor
}

/**
 * Serializer represents a serializer
 */
export abstract class Serializer extends Serde {
  protected constructor(client: Client, serdeType: SerdeType, conf: SerializerConfig, ruleRegistry?: RuleRegistry) {
    super(client, serdeType, conf, ruleRegistry)
  }

  override config(): SerializerConfig {
    return this.conf as SerializerConfig
  }

  /**
   * Serialize serializes a message
   * @param topic - the topic
   * @param msg - the message
   * @param headers - optional headers
   */
  abstract serialize(topic: string, msg: any, headers?: IHeaders): Promise<Buffer>

  // GetSchemaID returns a schema ID for the given schema
  async getSchemaId(schemaType: string, topic: string, msg: any, info?: SchemaInfo, format?: string): Promise<[SchemaId, SchemaInfo]> {
    let autoRegister = this.config().autoRegisterSchemas
    let useSchemaId = this.config().useSchemaId
    let useLatestWithMetadata = this.config().useLatestWithMetadata
    let useLatest = this.config().useLatestVersion
    let normalizeSchema = this.config().normalizeSchemas

    let metadata: SchemaMetadata
    let subject = await this.subjectName(topic, info)
    if (autoRegister) {
      metadata = await this.client.registerFullResponse(subject, info!, Boolean(normalizeSchema))
    } else if (useSchemaId != null && useSchemaId >= 0) {
      info = await this.client.getBySubjectAndId(subject, useSchemaId, format)
      metadata = await this.client.getIdFullResponse(subject, info!, Boolean(normalizeSchema))
    } else if (useLatestWithMetadata != null && Object.keys(useLatestWithMetadata).length !== 0) {
      metadata = await this.client.getLatestWithMetadata(subject, useLatestWithMetadata, true, format)
      info = metadata
    } else if (useLatest) {
      metadata = await this.client.getLatestSchemaMetadata(subject, format)
      info = metadata
    } else {
      metadata = await this.client.getIdFullResponse(subject, info!, Boolean(normalizeSchema))
    }
    let schemaId = new SchemaId(schemaType, metadata.id, metadata.guid)
    return [schemaId, info!]
  }

  serializeSchemaId(topic: string, payload: Buffer, schemaId: SchemaId, headers?: IHeaders): Buffer {
    const serializer = this.config().schemaIdSerializer ?? PrefixSchemaIdSerializer
    return serializer(topic, this.serdeType, payload, schemaId, headers)
  }

  /**
   * Returns true when inline validation rules should run at the given phase.
   *
   * Pass no phase when there is a single validation point — a serialization path that
   * applies no domain rules has nothing to run before or after, so any enabled mode
   * validates there.
   * @param phase - the phase to check, or undefined for "any enabled mode"
   */
  validationEnabled(phase?: ValidationRulesExecution): boolean {
    const execution = this.config().validationRulesExecution ?? ValidationRulesExecution.DISABLED
    if (phase == null) {
      return execution !== ValidationRulesExecution.DISABLED
    }
    return execution === phase
  }

  /**
   * Returns the executor used to evaluate inline validation rules, defaulting to the
   * CEL-backed one. Imported lazily so the CEL machinery is only loaded once validation
   * is actually enabled.
   */
  validationRuleExecutor(): ValidationRuleExecutor {
    let executor = this.config().validationRuleExecutor
    if (executor == null) {
      // Required lazily: cel-validator imports from this module, so a static import
      // would introduce a cycle, and the CEL machinery is only needed once validation
      // is actually enabled.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { CelValidator } = require('../rules/cel/cel-validator')
      executor = new CelValidator() as ValidationRuleExecutor
      this.config().validationRuleExecutor = executor
    }
    return executor
  }

  /**
   * Throws a single SerializationError aggregating every violation found.
   * @param violations - the violations to report
   */
  raiseValidationViolations(violations: ValidationRuleError[]): void {
    if (violations.length === 0) {
      return
    }
    const count = violations.length
    const lines = [`Validation rule failed (${count} violation${count === 1 ? '' : 's'}):`]
    for (const violation of violations) {
      lines.push(`  - ${violation}`)
    }
    throw new SerializationError(lines.join('\n'))
  }
}

/**
 * DeserializerConfig represents a deserializer configuration
 */
export interface DeserializerConfig extends SerdeConfig {
  // schemaIdDeserializer determines how to deserialize schema IDs
  schemaIdDeserializer?: SchemaIdDeserializerFunc
}


/**
 * Migration represents a migration
 */
export interface Migration {
  ruleMode: RuleMode
  source: SchemaMetadata | null
  target: SchemaMetadata | null
}

/**
 * Deserializer represents a deserializer
 */
export abstract class Deserializer extends Serde {
  protected constructor(client: Client, serdeType: SerdeType, conf: DeserializerConfig, ruleRegistry?: RuleRegistry) {
    super(client, serdeType, conf, ruleRegistry)
  }

  override config(): DeserializerConfig {
    return this.conf as DeserializerConfig
  }

  /**
   * Deserialize deserializes a message
   * @param topic - the topic
   * @param payload - the payload
   * @param headers - optional headers
   */
  abstract deserialize(topic: string, payload: Buffer, headers?: IHeaders): Promise<any>

  deserializeSchemaId(topic: string, payload: Buffer, schemaId: SchemaId, headers?: IHeaders): number {
    const deserializer = this.config().schemaIdDeserializer ?? DualSchemaIdDeserializer
    return deserializer(topic, this.serdeType, payload, schemaId, headers)
  }

  async getWriterSchema(topic: string, payload: Buffer, schemaId: SchemaId, headers?: IHeaders, format?: string): Promise<[SchemaInfo, number]> {
    const bytesRead = this.deserializeSchemaId(topic, payload, schemaId, headers)
    let info: SchemaInfo
    if (schemaId.id != null) {
      let subject = await this.subjectName(topic)
      info = await this.client.getBySubjectAndId(subject, schemaId.id!, format)
    } else if (schemaId.guid != null) {
      info = await this.client.getByGuid(schemaId.guid!, format)
    } else {
      throw new SerializationError("Invalid schema ID")
    }
    return [info, bytesRead]
  }

  async getReaderSchema(subject: string, format?: string): Promise<SchemaMetadata | null> {
    let useLatestWithMetadata = this.config().useLatestWithMetadata
    let useLatest = this.config().useLatestVersion
    if (useLatestWithMetadata != null && Object.keys(useLatestWithMetadata).length !== 0) {
      return await this.client.getLatestWithMetadata(subject, useLatestWithMetadata, true, format)
    }
    if (useLatest) {
      return await this.client.getLatestSchemaMetadata(subject, format)
    }
    return null
  }

  hasRules(ruleSet: RuleSet, phase: RulePhase, mode: RuleMode): boolean {
    if (ruleSet == null) {
      return false
    }
    let rules: Rule[] | undefined
    switch (phase) {
      case RulePhase.MIGRATION:
        rules = ruleSet.migrationRules
        break
      case RulePhase.DOMAIN:
        rules = ruleSet.domainRules
        break
      case RulePhase.ENCODING:
        rules = ruleSet.encodingRules
    }
    switch (mode) {
      case RuleMode.UPGRADE:
      case RuleMode.DOWNGRADE:
        return this.checkRules(rules, (ruleMode: RuleMode): boolean =>
          ruleMode === mode || ruleMode === RuleMode.UPDOWN)
      case RuleMode.UPDOWN:
        return this.checkRules(rules, (ruleMode: RuleMode): boolean =>
          ruleMode === mode)
      case RuleMode.WRITE:
      case RuleMode.READ:
        return this.checkRules(rules, (ruleMode: RuleMode): boolean =>
          ruleMode === mode || ruleMode === RuleMode.WRITEREAD)
      case RuleMode.WRITEREAD:
        return this.checkRules(rules, (ruleMode: RuleMode): boolean =>
          ruleMode === mode)
    }
  }

  checkRules(rules: Rule[] | undefined, filter: (ruleMode: RuleMode) => boolean): boolean {
    if (rules == null) {
      return false
    }
    for (let rule of rules) {
      let ruleMode = rule.mode
      if (ruleMode && filter(ruleMode)) {
        return true
      }
    }
    return false
  }

  async getMigrations(subject: string, sourceInfo: SchemaInfo,
                target: SchemaMetadata, format?: string): Promise<Migration[]> {
    let version = await this.client.getVersion(subject, sourceInfo, false, true)
    let source: SchemaMetadata = {
      id: 0,
      guid: "",
      version:    version,
      schema: sourceInfo.schema,
      references: sourceInfo.references,
      metadata: sourceInfo.metadata,
      ruleSet: sourceInfo.ruleSet,
    }
    let migrationMode: RuleMode
    let migrations: Migration[] = []
    let first: SchemaMetadata
    let last: SchemaMetadata
    if (source.version! < target.version!) {
      migrationMode = RuleMode.UPGRADE
      first = source
      last = target
    } else if (source.version! > target.version!) {
      migrationMode = RuleMode.DOWNGRADE
      first = target
      last = source
    } else {
      return migrations
    }
    let previous: SchemaMetadata | null = null
    let versions = await this.getSchemasBetween(subject, first, last, format)
    for (let i = 0; i < versions.length; i++) {
      let version = versions[i]
      if (i === 0) {
        previous = version
        continue
      }
      if (version.ruleSet != null && this.hasRules(version.ruleSet, RulePhase.MIGRATION, migrationMode)) {
        let m: Migration
        if (migrationMode === RuleMode.UPGRADE) {
          m = {
            ruleMode: migrationMode,
            source: previous,
            target: version,
          }
        } else {
          m = {
            ruleMode: migrationMode,
            source: version,
            target: previous,
          }
        }
        migrations.push(m)
      }
      previous = version
    }
    if (migrationMode === RuleMode.DOWNGRADE) {
      migrations = migrations.reverse()
    }
    return migrations
  }

  async getSchemasBetween(subject: string, first: SchemaMetadata,
                    last: SchemaMetadata, format?: string): Promise<SchemaMetadata[]> {
    if (last.version!-first.version! <= 1) {
      return [first, last]
    }
    let version1 = first.version!
    let version2 = last.version!
    let result = [first]
    for (let i = version1 + 1; i < version2; i++) {
      let meta = await this.client.getSchemaMetadata(subject, i, true, format)
      result.push(meta)
    }
    result.push(last)
    return result
  }

  async executeMigrations(migrations: Migration[], subject: string, topic: string, msg: any): Promise<any> {
    for (let migration of migrations) {
      // TODO fix source, target?
      msg = await this.executeRulesWithPhase(
        subject, topic, RulePhase.MIGRATION, migration.ruleMode,
        migration.source, migration.target, msg, null)
    }
    return msg
  }
}

/**
 * SubjectNameStrategyFunc determines the subject from the given parameters
 */
export type SubjectNameStrategyFunc = (
  topic: string,
  serdeType: SerdeType,
  schema?: SchemaInfo,
) => string | Promise<string>

/**
 * RecordNameFunc extracts the record name from a schema
 */
export type RecordNameFunc = (
  schema?: SchemaInfo
) => Promise<string>

/**
 * RecordNameStrategy creates a subject name from the record name.
 * @param getRecordName - function to extract record name from schema
 */
export const RecordNameStrategy = (getRecordName: RecordNameFunc): SubjectNameStrategyFunc => {
  return async (topic: string, serdeType: SerdeType, schema?: SchemaInfo): Promise<string> => {
    if (schema == null) {
      return ''
    }
    return await getRecordName(schema)
  }
}

/**
 * TopicRecordNameStrategy creates a subject name from the topic and record name.
 * @param getRecordName - function to extract record name from schema
 */
export const TopicRecordNameStrategy = (getRecordName: RecordNameFunc): SubjectNameStrategyFunc => {
  return async (topic: string, serdeType: SerdeType, schema?: SchemaInfo): Promise<string> => {
    if (schema == null) {
      return ''
    }
    const recordName = await getRecordName(schema)
    return topic + '-' + recordName
  }
}

/**
 * Converts a SubjectNameStrategyType to a SubjectNameStrategyFunc.
 * This helper centralizes strategy resolution logic.
 *
 * @param type - the strategy type
 * @param getRecordName - optional function to extract record name from schema (required for RECORD/TOPIC_RECORD)
 * @returns the corresponding strategy function, or null for NONE
 */
export function strategyFromType(
  type: SubjectNameStrategyType,
  getRecordName?: RecordNameFunc
): SubjectNameStrategyFunc | null {
  switch (type) {
    case SubjectNameStrategyType.NONE:
      return null
    case SubjectNameStrategyType.TOPIC:
      return TopicNameStrategy
    case SubjectNameStrategyType.RECORD:
      if (getRecordName == null) {
        throw new SerializationError('RecordNameFunc is required for RECORD strategy')
      }
      return RecordNameStrategy(getRecordName)
    case SubjectNameStrategyType.TOPIC_RECORD:
      if (getRecordName == null) {
        throw new SerializationError('RecordNameFunc is required for TOPIC_RECORD strategy')
      }
      return TopicRecordNameStrategy(getRecordName)
    default:
      return TopicNameStrategy
  }
}

/**
 * Configuration key for the Kafka cluster ID.
 * If set, this value will be passed as the resource namespace to schema registry.
 */
export const KAFKA_CLUSTER_ID = 'subject.name.strategy.kafka.cluster.id'

/**
 * Wildcard value for namespace when kafka cluster ID is not configured.
 */
export const NAMESPACE_WILDCARD = '-'

/**
 * Configuration key for the fallback subject name strategy type.
 * Valid values: TOPIC, RECORD, TOPIC_RECORD, NONE.
 * Defaults to TOPIC if not specified.
 */
export const FALLBACK_TYPE = 'subject.name.strategy.fallback.type'

/**
 * Default cache capacity for the subject name cache.
 */
const DEFAULT_CACHE_CAPACITY = 1000

class AssociatedNameStrategyImpl implements SubjectNameStrategyInterface {
  private subjectNameCache: LRUCache<string, string>
  private client: Client
  private fallbackStrategy: SubjectNameStrategyFunc | null
  private kafkaClusterId: string | null
  private clusterIdResolver: ClusterIdResolver | null = null

  constructor(
      client: Client,
      config: { [key: string]: string },
      getRecordName?: RecordNameFunc) {
    // Parse configuration. An empty cluster id counts as not configured.
    const configuredClusterId = config[KAFKA_CLUSTER_ID]
    this.kafkaClusterId = configuredClusterId != null && configuredClusterId !== '' ? configuredClusterId : null
    const fallbackTypeStr = config[FALLBACK_TYPE]?.toUpperCase() ?? 'TOPIC'

    // Parse fallback type string to enum
    const fallbackTypeEnum = SubjectNameStrategyType[fallbackTypeStr as keyof typeof SubjectNameStrategyType]
    if (fallbackTypeEnum == null) {
      throw new SerializationError(
        `Invalid value for ${FALLBACK_TYPE}: ${fallbackTypeStr}`
      )
    }
    if (fallbackTypeEnum === SubjectNameStrategyType.ASSOCIATED) {
      throw new SerializationError(
        `ASSOCIATED cannot be used as fallback strategy`
      )
    }

    // Determine fallback strategy using helper
    this.fallbackStrategy = strategyFromType(fallbackTypeEnum, getRecordName)
    this.client = client
    this.subjectNameCache = new LRUCache<string, string>({ max: DEFAULT_CACHE_CAPACITY })
  }

  private makeCacheKey(topic: string, isKey: boolean, schema?: SchemaInfo): string {
    return stringify({ topic, isKey, schema: schema?.schema })
  }

  /**
   * Resolves the namespace the topic is looked up under: the configured cluster
   * id when there is one, otherwise the one the Kafka client reports, otherwise
   * the wildcard. The resolved id is not cached here on purpose: the subject
   * name cache already keeps lookups rare, librdkafka caches the id itself, and a
   * failed resolution is retried on the next lookup.
   */
  private async resolveClusterId(): Promise<string> {
    if (this.kafkaClusterId != null) {
      return this.kafkaClusterId
    }
    const resolver = this.clusterIdResolver
    if (resolver == null) {
      return NAMESPACE_WILDCARD
    }
    let clusterId: string
    try {
      clusterId = await resolver()
    } catch (err) {
      throw new SerializationError(
        'associated name strategy: could not resolve the Kafka cluster id, which typically means ' +
        `the client has not reached a broker yet; set ${KAFKA_CLUSTER_ID} to supply it explicitly: ` +
        `${err instanceof Error ? err.message : String(err)}`,
        { cause: err })
    }
    if (clusterId == null || clusterId === '') {
      throw new SerializationError(
        'associated name strategy: the Kafka cluster id resolved to an empty string; ' +
        `set ${KAFKA_CLUSTER_ID} to supply it explicitly`)
    }
    return clusterId
  }

  private async loadSubjectName(
    topic: string,
    serdeType: SerdeType,
    schema?: SchemaInfo
  ): Promise<string> {
    const isKey = serdeType === SerdeType.KEY
    const resourceNamespace = await this.resolveClusterId()
    const associationType = isKey ? 'key' : 'value'

    let associations: Awaited<ReturnType<typeof this.client.getAssociationsByResourceName>>
    try {
      associations = await this.client.getAssociationsByResourceName(
        topic,
        resourceNamespace,
        'topic',
        [associationType],
        null,
        0,
        -1
      )
    } catch (err) {
      if (err instanceof RestError && err.status === 404) {
        associations = []
      } else {
        throw err
      }
    }

    if (associations.length > 1) {
      throw new SerializationError(`Multiple associated subjects found for topic ${topic}`)
    } else if (associations.length === 1) {
      return associations[0].subject
    } else if (this.fallbackStrategy != null) {
      return await this.fallbackStrategy(topic, serdeType, schema)
    } else {
      throw new SerializationError(`No associated subject found for topic ${topic}`)
    }
  }

  async subjectNameStrategy(topic: string, serdeType: SerdeType, schema?: SchemaInfo): Promise<string> {
    if (topic == null) {
      throw new SerializationError('Topic cannot be null')
    }

    const isKey = serdeType === SerdeType.KEY
    const cacheKey = this.makeCacheKey(topic, isKey, schema)

    const cached = this.subjectNameCache.get(cacheKey)
    if (cached != null) {
      return cached
    }

    const subjectName = await this.loadSubjectName(topic, serdeType, schema)
    this.subjectNameCache.set(cacheKey, subjectName)
    return subjectName
  }

  /* An explicitly configured cluster id wins; otherwise the latest resolver is kept. */
  setClusterIdResolver(resolver: ClusterIdResolver): void {
    if (this.kafkaClusterId != null) {
      return
    }
    this.clusterIdResolver = resolver
  }
}

/**
 * AssociatedNameStrategy returns a strategy that retrieves the associated subject name from schema registry.
 * The topic is passed as the resource name to schema registry. If there is a configuration property
 * named "subject.name.strategy.kafka.cluster.id", then its value will be passed as the resource namespace;
 * otherwise, if a cluster id resolver was supplied (see setClusterIdResolver, which the Kafka client
 * integration sets to the id of the connected cluster), the resolved id will be passed;
 * otherwise the wildcard value "-" will be passed as the resource namespace.
 * If more than one subject is returned from the query, an exception will be thrown.
 * If no subjects are returned from the query, then the behavior will fall back to TopicNameStrategy,
 * unless the configuration property "subject.name.strategy.fallback.type" is set to "RECORD",
 * "TOPIC_RECORD", or "NONE".
 *
 * @param client - the schema registry client
 * @param config - configuration options
 * @param getRecordName - optional function to extract record name from schema (required for RECORD/TOPIC_RECORD fallback)
 */
export const AssociatedNameStrategy = (
  client: Client,
  config: { [key: string]: string },
  getRecordName?: RecordNameFunc
): SubjectNameStrategyFunc => {
  const ret = new AssociatedNameStrategyImpl(client, config, getRecordName);
  return ret.subjectNameStrategy.bind(ret);
}

/**
 * TopicNameStrategy creates a subject name by appending -[key|value] to the topic name.
 * @param topic - the topic name
 * @param serdeType - the serde type
 */
export const TopicNameStrategy: SubjectNameStrategyFunc = (topic: string, serdeType: SerdeType) => {
  let suffix = '-value'
  if (serdeType === SerdeType.KEY) {
    suffix = '-key'
  }
  return topic + suffix
}

/**
 * SchemaIdSerializerFunc serializes a schema ID/GUID
 */
export type SchemaIdSerializerFunc = (
  topic: string,
  serdeType: SerdeType,
  payload: Buffer,
  schemaId: SchemaId,
  headers?: IHeaders,
) => Buffer

export const HeaderSchemaIdSerializer: SchemaIdSerializerFunc = (
  topic: string,
  serdeType: SerdeType,
  payload: Buffer,
  schemaId: SchemaId,
  headers?: IHeaders) => {
  if (headers == null) {
    throw new SerializationError('Missing Headers')
  }
  let headerKey = serdeType === SerdeType.KEY ? KEY_SCHEMA_ID_HEADER : VALUE_SCHEMA_ID_HEADER
  headers![headerKey] = schemaId.guidToBytes()
  return payload
}

export const PrefixSchemaIdSerializer: SchemaIdSerializerFunc = (
  topic: string,
  serdeType: SerdeType,
  payload: Buffer,
  schemaId: SchemaId,
  headers?: IHeaders) => {
  return Buffer.concat([schemaId.idToBytes(), payload])
}

/**
 * SchemaIdDeserializerFunc serializes a schema ID/GUID
 */
export type SchemaIdDeserializerFunc = (
  topic: string,
  serdeType: SerdeType,
  payload: Buffer,
  schemaId: SchemaId,
  headers?: IHeaders,
) => number

export const DualSchemaIdDeserializer: SchemaIdDeserializerFunc = (
  topic: string,
  serdeType: SerdeType,
  payload: Buffer,
  schemaId: SchemaId,
  headers?: IHeaders) => {
  let headerKey = serdeType === SerdeType.KEY ? KEY_SCHEMA_ID_HEADER : VALUE_SCHEMA_ID_HEADER
  // get header with headerKey from headers
  if (headers != null) {
    let headerValues = headers![headerKey]
    let buf: Buffer | null
    if (headerValues != null) {
      if (Array.isArray(headerValues)) {
        let headerValue = headerValues.length > 0 ? headerValues[headerValues.length - 1] : null
        if (typeof headerValue === 'string') {
          buf = Buffer.from(headerValue, 'utf8');
        } else {
          buf = headerValue
        }
      } else if (typeof headerValues === 'string') {
        buf = Buffer.from(headerValues, 'utf8');
      } else {
        buf = headerValues
      }
      if (buf != null) {
        schemaId.fromBytes(buf)
        return 0
      }
    }
  }
  return schemaId.fromBytes(payload)
}

export const PrefixSchemaIdDeserializer: SchemaIdDeserializerFunc = (
  topic: string,
  serdeType: SerdeType,
  payload: Buffer,
  schemaId: SchemaId,
  headers?: IHeaders) => {
  return schemaId.fromBytes(payload)
}

/**
 * RuleContext represents a rule context
 */
export class RuleContext {
  enabledEnv: string | undefined
  source: SchemaInfo | null
  target: SchemaInfo
  subject: string
  topic: string
  isKey: boolean
  ruleMode: RuleMode
  rule: Rule
  index: number
  rules: Rule[]
  inlineTags: Map<string, Set<string>> | null
  fieldTransformer: FieldTransformer
  /**
   * The protobuf registry describing the message types being (de)serialized, when the
   * format has one. Rule executors need it to evaluate expressions against protobuf
   * messages, whose field access is resolved through the registry.
   */
  registry?: Registry
  /**
   * The schema texts the target's references resolve to, when the format has references.
   *
   * A field's *declared* type is what the Avro CEL conversions need - a decimal's scale and a
   * timestamp's unit live in the schema, not in the value - and a tagged field can be declared
   * in a referenced schema: `getInlineTags` collects tags from the dependencies, so the walk
   * reaches such a field. With only the root text to look it up in, the lookup missed and the
   * field arrived as raw bytes or a raw epoch, so `decimal(value)` failed on it. The inline
   * validation path already carried these (`wrapAvroDeclaredFieldForCel` takes `depSchemas`);
   * this is the same information for the `CEL_FIELD` walk.
   */
  depSchemas?: string[]
  private fieldContexts: FieldContext[]

  constructor(enabledEnv: string | undefined, source: SchemaInfo | null, target: SchemaInfo, subject: string, topic: string,
              isKey: boolean, ruleMode: RuleMode, rule: Rule, index: number, rules: Rule[],
              inlineTags: Map<string, Set<string>> | null, fieldTransformer: FieldTransformer,
              registry?: Registry, depSchemas?: string[]) {
    this.enabledEnv = enabledEnv
    this.source = source
    this.target = target
    this.subject = subject
    this.topic = topic
    this.isKey = isKey
    this.ruleMode = ruleMode
    this.rule = rule
    this.index = index
    this.rules = rules
    this.inlineTags = inlineTags
    this.fieldTransformer = fieldTransformer
    this.registry = registry
    this.depSchemas = depSchemas
    this.fieldContexts = []
  }

  getParameter(name: string): string | null {
    const params = this.rule.params
    if (params != null) {
      let value = params[name]
      if (value != null) {
        return value
      }
    }
    let metadata = this.target.metadata
    if (metadata != null && metadata.properties != null) {
      let value = metadata.properties[name]
      if (value != null) {
        return value
      }
    }
    return null
  }

  getInlineTags(name: string): Set<string> {
    let tags = this.inlineTags?.get(name)
    if (tags != null) {
      return tags
    }
    return new Set<string>()
  }

  currentField(): FieldContext | null {
    let size = this.fieldContexts.length
    if (size === 0) {
      return null
    }
    return this.fieldContexts[size - 1]
  }

  enterField(containingMessage: any, fullName: string, name: string, fieldType: FieldType,
             tags: Set<string> | null, fieldDescriptor?: any): FieldContext {
    let allTags = new Set<string>(tags ?? this.getInlineTags(fullName))
    for (let v of this.getTags(fullName)) {
      allTags.add(v)
    }
    // ANY is one value, so when its own tags do not match the rule it takes the enclosing
    // field's, as in the reference; a tag on the parent then reaches it.
    const parent = this.currentField()
    const ruleTags = this.rule.tags ?? []
    if (fieldType === FieldType.ANY && parent != null && ruleTags.length > 0
        && !ruleTags.some(tag => allTags.has(tag))) {
      for (let v of parent.tags) {
        allTags.add(v)
      }
    }
    let fieldContext = new FieldContext(
      containingMessage,
      fullName,
      name,
      fieldType,
      allTags,
      fieldDescriptor
    )
    this.fieldContexts.push(fieldContext)
    return fieldContext
  }

  getTags(fullName: string): Set<string> {
    let tags = new Set<string>()
    let metadata = this.target.metadata
    if (metadata?.tags != null) {
      for (let [k, v] of Object.entries(metadata.tags)) {
        if (match(fullName, k)) {
          for (let tag of v) {
            tags.add(tag)
          }
        }
      }
    }
    return tags
  }

  leaveField(): void {
    let size = this.fieldContexts.length - 1
    this.fieldContexts = this.fieldContexts.slice(0, size)
  }
}

export interface RuleBase {
  configure(clientConfig: ClientConfig, config: Map<string, string>): void

  type(): string;

  close(): void
}

/**
 * RuleExecutor represents a rule executor
 */
export interface RuleExecutor extends RuleBase {
  transform(ctx: RuleContext, msg: any): Promise<any>
}

/**
 * FieldTransformer represents a field transformer
 */
export type FieldTransformer = (ctx: RuleContext, fieldTransform: FieldTransform, msg: any) => any;

/**
 * FieldTransform represents a field transform
 */
export interface FieldTransform {
  transform(ctx: RuleContext, fieldCtx: FieldContext, fieldValue: any): Promise<any>;
}

/**
 * FieldRuleExecutor represents a field rule executor
 */
export abstract class FieldRuleExecutor implements RuleExecutor {
  config: Map<string, string> | null = null

  abstract configure(clientConfig: ClientConfig, config: Map<string, string>): void

  abstract type(): string;

  abstract newTransform(ctx: RuleContext): FieldTransform;

  async transform(ctx: RuleContext, msg: any): Promise<any> {
    // TODO preserve source
    switch (ctx.ruleMode) {
      case RuleMode.WRITE:
      case RuleMode.UPGRADE:
        for (let i = 0; i < ctx.index; i++) {
          let otherRule = ctx.rules[i]
          if (areTransformsWithSameTag(ctx.rule, otherRule)) {
            // ignore this transform if an earlier one has the same tag
            return msg
          }
        }
        break
      case RuleMode.READ:
      case RuleMode.DOWNGRADE:
        for (let i = ctx.index + 1; i < ctx.rules.length; i++) {
          let otherRule = ctx.rules[i]
          if (areTransformsWithSameTag(ctx.rule, otherRule)) {
            // ignore this transform if a later one has the same tag
            return msg
          }
        }
        break
    }
    let fieldTransform = this.newTransform(ctx)
    return ctx.fieldTransformer(ctx, fieldTransform, msg)
  }

  abstract close(): void
}

function areTransformsWithSameTag(rule1: Rule, rule2: Rule): boolean {
  return rule1.tags != null && rule1.tags.length > 0
    && rule1.kind === 'TRANSFORM'
    && rule1.kind === rule2.kind
    && rule1.mode === rule2.mode
    && rule1.type === rule2.type
    && rule1.tags === rule2.tags
}

/**
 * FieldContext represents a field context
 */
export class FieldContext {
  containingMessage: any
  fullName: string
  name: string
  type: FieldType
  tags: Set<string>
  /**
   * The producer's own handle on the field, for formats that have one: a protobuf
   * DescField. Undefined for Avro and JSON Schema, whose walks carry no such object.
   *
   * `name` and `fullName` are the *registered schema's* names for the field, which can
   * differ from the producer's under a compatible rename, and FieldType collapses
   * distinctions the format makes - uint32/uint64 onto INT and LONG, int32 onto INT. So
   * anything that has to present the value faithfully goes through this rather than
   * re-deriving the field from a name.
   */
  fieldDescriptor?: any

  constructor(containingMessage: any, fullName: string, name: string, fieldType: FieldType,
              tags: Set<string>, fieldDescriptor?: any) {
    this.containingMessage = containingMessage
    this.fullName = fullName
    this.name = name
    this.type = fieldType
    this.tags = new Set<string>(tags)
    this.fieldDescriptor = fieldDescriptor
  }

  isPrimitive(): boolean {
    let t = this.type
    return t === FieldType.STRING || t === FieldType.BYTES || t === FieldType.INT
      || t === FieldType.LONG || t === FieldType.FLOAT || t === FieldType.DOUBLE
      || t === FieldType.BOOLEAN || t === FieldType.NULL
  }

  typeName(): string {
    return this.type.toString()
  }
}

export enum FieldType {
  RECORD = 'RECORD',
  ENUM = 'ENUM',
  ARRAY = 'ARRAY',
  MAP = 'MAP',
  COMBINED = 'COMBINED',
  FIXED = 'FIXED',
  STRING = 'STRING',
  BYTES = 'BYTES',
  INT = 'INT',
  LONG = 'LONG',
  FLOAT = 'FLOAT',
  DOUBLE = 'DOUBLE',
  BOOLEAN = 'BOOLEAN',
  NULL = 'NULL',
  // Any value, as an untyped JSON Schema ({}, true or value constraints only) accepts. Not primitive.
  ANY = 'ANY',
}

/**
 * RuleAction represents a rule action
 */
export interface RuleAction extends RuleBase {
  run(ctx: RuleContext, msg: any, err: Error | null): Promise<void>
}

/**
 * ErrorAction represents an error action
 */
export class ErrorAction implements RuleAction {
  configure(clientConfig: ClientConfig, config: Map<string, string>): void {
  }

  type(): string {
    return 'ERROR'
  }

  async run(ctx: RuleContext, msg: any, err: Error): Promise<void> {
    throw new SerializationError(`rule ${ctx.rule.name} failed: ${err.message}`)
  }

  close(): void {
  }
}

/**
 * NoneAction represents a no-op action
 */
export class NoneAction implements RuleAction {
  configure(clientConfig: ClientConfig, config: Map<string, string>): void {
  }

  type(): string {
    return 'NONE'
  }

  async run(ctx: RuleContext, msg: any, err: Error): Promise<void> {
    return
  }

  close(): void {
  }
}

/**
 * ValidationRulesExecution determines when inline validation rules run, relative to
 * domain rule transformations.
 */
export enum ValidationRulesExecution {
  DISABLED = 'DISABLED',
  BEFORE_DOMAIN_RULES = 'BEFORE_DOMAIN_RULES',
  AFTER_DOMAIN_RULES = 'AFTER_DOMAIN_RULES',
}

/**
 * ValidationRule represents an inline validation rule (a CHECK constraint) declared on
 * a schema, either on a record/message/object or on one of its fields.
 */
export interface ValidationRule {
  name?: string
  doc?: string
  expr?: string
  sql?: string
}

/**
 * ValidationRuleError represents a single inline validation rule failure, located at
 * fieldPath within the message that was validated.
 */
export class ValidationRuleError {
  rule: ValidationRule
  fieldPath: string
  /**
   * Optional dynamic error message returned by the rule itself — set when the rule
   * expression returned a non-empty string explaining the failure (e.g.
   * `x > 0 ? '' : 'x must be positive'`). Undefined when the failure was a plain
   * false or a CEL evaluation error.
   */
  message?: string
  cause?: Error

  constructor(rule: ValidationRule, fieldPath: string, message?: string, cause?: Error) {
    this.rule = rule
    this.fieldPath = fieldPath
    this.message = message
    this.cause = cause
  }

  toString(): string {
    const path = this.fieldPath ? this.fieldPath : '<root>'
    const name = this.rule?.name ? this.rule.name : 'unnamed'
    // Prefer the dynamic message returned by the rule itself; fall back to the rule's
    // authored doc / SQL / CEL expression in that order.
    let detail: string | undefined
    if (this.message) {
      detail = this.message
    } else if (this.rule?.doc) {
      detail = this.rule.doc
    } else if (this.rule?.sql) {
      detail = this.rule.sql
    } else {
      detail = this.rule?.expr
    }
    let result = `${path}: ${name}: ${detail}`
    if (this.cause != null) {
      result += ` (caused by: ${this.cause.message})`
    }
    return result
  }
}

/**
 * ValidationRuleExecutor evaluates a single inline validation rule against a value.
 *
 * Implementations return either a boolean (false meaning the rule failed) or a string
 * (non-empty meaning the rule failed, with that string as the failure message).
 */
export interface ValidationRuleExecutor {
  execute(rule: ValidationRule, schema: any, msg: any): Promise<any>
}

/**
 * Parses the `confluent:rules` property value — a list of objects with name/doc/expr/sql
 * keys. A value that is not such a list yields no rules, and entries that are not objects
 * are skipped.
 *
 * An object entry is kept even when it declares no expression: a rule present in the
 * schema but malformed is reported as a violation by the executor rather than silently
 * dropped, which is also what the other clients do.
 */
export function parseValidationRules(propValue: any): ValidationRule[] {
  if (!Array.isArray(propValue)) {
    return []
  }
  const rules: ValidationRule[] = []
  for (const entry of propValue) {
    if (entry != null && typeof entry === 'object' && !Array.isArray(entry)) {
      rules.push({ name: entry.name, doc: entry.doc, expr: entry.expr, sql: entry.sql })
    }
  }
  return rules
}

/**
 * Evaluates one inline validation rule, appending a ValidationRuleError to `out` when it
 * fails. A rule that throws RuleError is itself recorded as a violation so the walk can
 * continue; a rule resolving to something other than a boolean or string is a
 * programming error and propagates.
 */
export async function evaluateValidationRule(
  executor: ValidationRuleExecutor,
  rule: ValidationRule,
  schema: any,
  value: any,
  path: string,
  out: ValidationRuleError[],
): Promise<void> {
  let result: any
  try {
    result = await executor.execute(rule, schema, value)
  } catch (e) {
    if (e instanceof RuleError) {
      out.push(new ValidationRuleError(rule, path, undefined, e))
      return
    }
    throw e
  }
  if (typeof result === 'boolean') {
    if (result === false) {
      out.push(new ValidationRuleError(rule, path, undefined, undefined))
    }
  } else if (typeof result === 'string') {
    if (result.length > 0) {
      out.push(new ValidationRuleError(rule, path, result, undefined))
    }
  } else {
    throw new SerializationError(
      `Validation rule '${rule.name ?? 'unnamed'}' resolved to an unexpected type: ` +
      `${typeof result}`)
  }
}

/**
 * RuleError represents a rule error
 */
export class RuleError extends Error {

  /**
   * Creates a new rule error.
   * @param message - The error message.
   */
  constructor(message?: string) {
    super(message)
  }
}

/**
 * RuleConditionError represents a rule condition error
 */
export class RuleConditionError extends RuleError {
  rule: Rule

  /**
   * Creates a new rule condition error.
   * @param rule - The rule.
   */
  constructor(rule: Rule) {
    super(RuleConditionError.error(rule))
    this.rule = rule
  }

  static error(rule: Rule): string {
    let errMsg = rule.doc
    if (!errMsg) {
      if (rule.expr !== '') {
        return `Expr failed: '${rule.expr}'`
      }
      return `Condition failed: '${rule.name}'`
    }
    return errMsg
  }
}
