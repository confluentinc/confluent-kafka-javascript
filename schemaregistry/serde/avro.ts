import {
  Deserializer, DeserializerConfig,
  evaluateValidationRule,
  FieldTransform,
  FieldType, Migration, parseValidationRules, RefResolver,
  RuleConditionError,
  RuleContext, SchemaId, SerdeType, SerializationError,
  Serializer, SerializerConfig,
  ValidationRule, ValidationRuleError, ValidationRuleExecutor, ValidationRulesExecution,
  schemaCacheKey,
} from "./serde";
import {
  Client, RuleMode, RulePhase,
  SchemaInfo
} from "../schemaregistry-client";
import {ClientConfig} from "../rest-service";
import {buildKafkaSerde} from "./kafka-builder";
import avro, {ForSchemaOptions, Type, types} from "avsc";
import UnwrappedUnionType = types.UnwrappedUnionType
import WrappedUnionType = types.WrappedUnionType
import ArrayType = types.ArrayType
import MapType = types.MapType
import RecordType = types.RecordType
import Field = types.Field
import { LRUCache } from 'lru-cache'
import {RuleRegistry} from "./rule-registry";
import stringify from "json-stringify-deterministic";
import type {ConsumerConstructorConfig, IHeaders, ProducerConstructorConfig} from "@confluentinc/kafka-javascript/types/kafkajs";
import { Variant } from "../confluent/type/variant-utils";

export const AVRO_TYPE = "AVRO"

/**
 * The Avro `variant` logical type: a record of two bytes fields (metadata, value) carrying
 * a Spark/Parquet Variant. Decodes to / encodes from a Variant, so serde consumers and CEL
 * rules see a first-class Variant. Counterpart of Java's io.confluent.avro.type
 * .VariantConversion; registered via the `logicalTypes` forSchema option (see below).
 */
export class VariantLogicalType extends types.LogicalType {
  override _fromValue(val: { metadata: Uint8Array; value: Uint8Array }): Variant {
    return new Variant(val.value, val.metadata)
  }

  override _toValue(any: unknown): unknown {
    if (any instanceof Variant) {
      // standaloneValueBytes, not `value`: a navigated sub-variant's own value starts at its
      // position, and `value` is the whole shared buffer - encoding it writes the parent root.
      return {
        metadata: Buffer.from(any.metadata),
        value: Buffer.from(any.standaloneValueBytes()),
      }
    }
    return any
  }

  override _resolve(type: Type): ((val: unknown) => unknown) | undefined {
    if (Type.isType(type, 'logical:variant')) {
      return (val: unknown) => this._fromValue(val as { metadata: Uint8Array; value: Uint8Array })
    }
    return undefined
  }
}

/**
 * Merge the built-in `variant` logical type into forSchema options, keeping the caller's other
 * logical types. The built-in deliberately wins for the `variant` key itself: the serde and CEL
 * layers are written against this exact implementation, and the JVM client does the same - Avro's
 * `addLogicalTypeConversion` is a map put, and `AvroSchemaUtils` installs its own
 * `VariantConversion` unconditionally.
 */
function withVariantLogicalType(opts: AvroSerdeConfig): AvroSerdeConfig {
  return {
    ...opts,
    logicalTypes: { ...opts?.logicalTypes, variant: VariantLogicalType },
  }
}

/**
 * Drop the `variant` logical type from forSchema options, so a variant decodes as its raw
 * `{metadata, value}` record. Encrypted bytes are not a valid Variant until they are decrypted.
 */
function withoutVariantLogicalType(opts: AvroSerdeConfig): AvroSerdeConfig {
  const { variant: _, ...logicalTypes } = opts?.logicalTypes ?? {}
  return { ...opts, logicalTypes }
}

type TypeHook = (schema: avro.Schema, opts: ForSchemaOptions) => Type | undefined

export type AvroSerdeConfig = Partial<ForSchemaOptions>

export interface AvroSerde {
  schemaToTypeCache: LRUCache<string, [avro.Type, Map<string, string>]>
}

/**
 * AvroSerializerConfig is used to configure the AvroSerializer.
 */
export type AvroSerializerConfig = SerializerConfig & AvroSerdeConfig

/**
 * AvroSerializer is used to serialize messages using Avro.
 */
export class AvroSerializer extends Serializer implements AvroSerde {
  schemaToTypeCache: LRUCache<string, [avro.Type, Map<string, string>]>

  /**
   * Create a new AvroSerializer.
   * @param client - the schema registry client
   * @param serdeType - the type of the serializer
   * @param conf - the serializer configuration
   * @param ruleRegistry - the rule registry
   */
  constructor(client: Client, serdeType: SerdeType, conf: AvroSerializerConfig, ruleRegistry?: RuleRegistry) {
    super(client, serdeType, conf, ruleRegistry)
    this.schemaToTypeCache = new LRUCache<string, [Type, Map<string, string>]>({ max: this.conf.cacheCapacity ?? 1000 })
    this.fieldTransformer = async (ctx: RuleContext, fieldTransform: FieldTransform, msg: any) => {
      return await this.fieldTransform(ctx, fieldTransform, msg)
    }
    for (const rule of this.ruleRegistry.getExecutors()) {
      rule.configure(client.config(), new Map<string, string>(Object.entries(conf.ruleConfig ?? {})))
    }
    this.configureSubjectNameStrategy(
      conf.subjectNameStrategyType,
      conf.subjectNameStrategyConfig ?? {},
      this.getRecordName.bind(this)
    )
  }

  /**
   * serialize is used to serialize a message using Avro.
   * @param topic - the topic to serialize the message for
   * @param msg - the message to serialize
   * @param headers - optional headers
   */
  override async serialize(topic: string, msg: any, headers?: IHeaders): Promise<Buffer> {
    if (this.client == null) {
      throw new Error('client is not initialized')
    }
    if (msg == null) {
      throw new Error('message is empty')
    }

    let schema: SchemaInfo | undefined = undefined
    // Don't derive the schema if it is being looked up in the following ways
    if (this.config().useSchemaId == null &&
        !this.config().useLatestVersion &&
        this.config().useLatestWithMetadata == null) {
      const avroSchema = AvroSerializer.messageToSchema(msg)
      schema = {
        schemaType: 'AVRO',
        schema: JSON.stringify(avroSchema),
      }
    }
    const [schemaId, info] = await this.getSchemaId(AVRO_TYPE, topic, msg, schema)
    let avroType: avro.Type
    let deps: Map<string, string>
    [avroType, deps] = await this.toType(info)
    const subject = await this.subjectName(topic, info)
    if (this.validationEnabled(ValidationRulesExecution.BEFORE_DOMAIN_RULES)) {
      await this.validateInlineRules(avroType, info, deps, msg)
    }
    msg = await this.executeRules(
      subject, topic, RuleMode.WRITE, null, info, msg, getInlineTags(info, deps),
      [...deps.values()])
    if (this.validationEnabled(ValidationRulesExecution.AFTER_DOMAIN_RULES)) {
      await this.validateInlineRules(avroType, info, deps, msg)
    }
    avroType.isValid(msg, {errorHook: (path, any, type) => {
      throw new SerializationError(
        `Invalid message at ${path.join('.')}, expected ${type}, got ${describeInvalid(any)}`)
    }})
    let msgBytes = avroType.typeName === 'bytes' ? msg : avroType.toBuffer(msg)
    msgBytes = await this.executeRulesWithPhase(
      subject, topic, RulePhase.ENCODING, RuleMode.WRITE, null, info, msgBytes, null)
    return this.serializeSchemaId(topic, msgBytes, schemaId, headers)
  }

  /**
   * Evaluates the schema's inline validation rules against msg, throwing a single
   * SerializationError listing every violation found.
   * @param avroType - the parsed schema
   * @param info - the schema
   * @param deps - the resolved schema dependencies
   * @param msg - the message to validate
   */
  async validateInlineRules(avroType: Type, info: SchemaInfo, deps: Map<string, string>, msg: any): Promise<void> {
    const violations = await validateAvroMessage(
      this.validationRuleExecutor(),
      avroType,
      getInlineValidationRules(info, deps),
      msg,
      Boolean(this.config().validationRulesFailFast))
    this.raiseValidationViolations(violations)
  }

  async fieldTransform(ctx: RuleContext, fieldTransform: FieldTransform, msg: any): Promise<any> {
    const [schema, ] = await this.toType(ctx.target)
    return await transform(ctx, schema, msg, fieldTransform)
  }

  async toType(info: SchemaInfo): Promise<[Type, Map<string, string>]> {
    return toType(this.client, this.conf as AvroDeserializerConfig, this, info, async (client, info) => {
      const deps = new Map<string, string>()
      await this.resolveReferences(client, info, deps)
      return deps
    })
  }

  async getRecordName(info?: SchemaInfo): Promise<string> {
    if (info == null) {
      return ''
    }
    const [type, ] = await this.toType(info)
    if (type.typeName === 'record') {
      return (type as RecordType).name ?? ''
    }
    return ''
  }

  static messageToSchema(msg: any): avro.Type {
    let enumIndex = 1
    let fixedIndex = 1
    let recordIndex = 1

    const namingHook: TypeHook = (
      avroSchema: avro.Schema,
      opts: ForSchemaOptions,
    ) => {
      let schema = avroSchema as any
      switch (schema.type) {
        case 'enum':
          schema.name = `Enum${enumIndex++}`;
          break;
        case 'fixed':
          schema.name = `Fixed${fixedIndex++}`;
          break;
        case 'record':
          schema.name = `Record${recordIndex++}`;
          break;
        default:
      }
      return undefined
    }

    return Type.forValue(msg, { typeHook: namingHook })
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Builds a Avro serializer for a Kafka producer, to be passed as the
 * `js.key.serializer.builder` or `js.value.serializer.builder` property. The producer
 * calls `build()` while it connects and owns the serializer it gets.
 */
export class KafkaAvroSerializerBuilder<T> {
  #clientConfig?: ClientConfig | null = null
  #schemaRegistryClient?: Client | null = null
  #avroSerializerConfig?: AvroSerializerConfig | null = null
  #serializerInit?: ((serializer: AvroSerializer) => void | Promise<void>) | null = null
  #ruleRegistry?: RuleRegistry | null = null

  /**
   * Configuration for a Schema Registry client the serializer creates and owns.
   * Mutually exclusive with setSchemaRegistryClient.
   */
  setClientConfig(clientConfig: ClientConfig): KafkaAvroSerializerBuilder<T> {
    this.#clientConfig = clientConfig
    return this
  }

  /**
   * A Schema Registry client the application owns; it is never closed by the serializer.
   * Mutually exclusive with setClientConfig.
   */
  setSchemaRegistryClient(client: Client): KafkaAvroSerializerBuilder<T> {
    this.#schemaRegistryClient = client
    return this
  }

  setAvroSerializerConfig(avroSerializerConfig: AvroSerializerConfig): KafkaAvroSerializerBuilder<T> {
    this.#avroSerializerConfig = avroSerializerConfig
    return this
  }

  setRuleRegistry(ruleRegistry: RuleRegistry): KafkaAvroSerializerBuilder<T> {
    this.#ruleRegistry = ruleRegistry
    return this
  }

  setSerializerInit(init: (serializer: AvroSerializer) => void | Promise<void>): KafkaAvroSerializerBuilder<T> {
    this.#serializerInit = init
    return this
  }

  /**
   * Builds the serializer for a Kafka client. No Schema Registry
   * property is read from the client configuration today, so it is handed
   * back unchanged.
   */
  async build(config : ProducerConstructorConfig<unknown, unknown>, isKey: boolean): Promise<[AvroSerializer, ProducerConstructorConfig<unknown, unknown>]> {
    const avroSerializerConfig = this.#avroSerializerConfig ?? {};
    const serdeType = isKey ? SerdeType.KEY : SerdeType.VALUE;
    const serde = await buildKafkaSerde(
      this.#clientConfig,
      this.#schemaRegistryClient,
      (client) => new AvroSerializer(client, serdeType, avroSerializerConfig, this.#ruleRegistry ?? undefined),
      this.#serializerInit)
    return [serde, config]
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Creates a {@link KafkaAvroSerializerBuilder}.
 */
export function kafkaAvroSerializerBuilder<T>(): KafkaAvroSerializerBuilder<T> {
  return new KafkaAvroSerializerBuilder<T>()
}

/**
 * AvroDeserializerConfig is used to configure the AvroDeserializer.
 */
export type AvroDeserializerConfig = DeserializerConfig & AvroSerdeConfig

/**
 * AvroDeserializer is used to deserialize messages using Avro.
 */
export class AvroDeserializer extends Deserializer implements AvroSerde {
  schemaToTypeCache: LRUCache<string, [avro.Type, Map<string, string>]>

  /**
   * Create a new AvroDeserializer.
   * @param client - the schema registry client
   * @param serdeType - the type of the deserializer
   * @param conf - the deserializer configuration
   * @param ruleRegistry - the rule registry
   */
  constructor(client: Client, serdeType: SerdeType, conf: AvroDeserializerConfig, ruleRegistry?: RuleRegistry) {
    super(client, serdeType, conf, ruleRegistry)
    this.schemaToTypeCache = new LRUCache<string, [Type, Map<string, string>]>({ max: this.conf.cacheCapacity ?? 1000 })
    this.fieldTransformer = async (ctx: RuleContext, fieldTransform: FieldTransform, msg: any) => {
      return await this.fieldTransform(ctx, fieldTransform, msg)
    }
    for (const rule of this.ruleRegistry.getExecutors()) {
      rule.configure(client.config(), new Map<string, string>(Object.entries(conf.ruleConfig ?? {})))
    }
    this.configureSubjectNameStrategy(
      conf.subjectNameStrategyType,
      conf.subjectNameStrategyConfig ?? {},
      this.getRecordName.bind(this)
    )
  }

  /**
   * Deserializes a message.
   * @param topic - the topic
   * @param payload - the message payload
   * @param headers - optional headers
   */
  override async deserialize(topic: string, payload: Buffer, headers?: IHeaders): Promise<any> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error('Invalid buffer')
    }
    if (payload.length === 0) {
      return null
    }

    const schemaId = new SchemaId(AVRO_TYPE)
    const [info, bytesRead] = await this.getWriterSchema(topic, payload, schemaId, headers)
    payload = payload.subarray(bytesRead)
    const subject = await this.subjectName(topic, info)
    payload = await this.executeRulesWithPhase(
      subject, topic, RulePhase.ENCODING, RuleMode.READ, null, info, payload, null)
    const readerMeta = await this.getReaderSchema(subject)
    let migrations: Migration[] = []
    if (readerMeta != null) {
      migrations = await this.getMigrations(subject, info, readerMeta)
    }
    let target: SchemaInfo
    if (readerMeta != null) {
      target = readerMeta
    } else {
      target = info
    }
    // Encrypted variant bytes are not a valid Variant, so when domain rules may decrypt them, or
    // the writer's may have encrypted them, variants are decoded raw, as the reference does, and
    // only made Variants after the rules.
    const rawVariants = (hasDomainRules(target) && hasVariant((await this.toType(target))[0]))
      || (hasDomainRules(info) && hasVariant((await this.toType(info))[0]))
    const [writer, deps] = await this.toType(info, rawVariants)

    let msg: any
    const msgBytes = payload
    if (migrations.length > 0) {
      msg = writer.typeName === 'bytes' ? msgBytes : writer.fromBuffer(msgBytes)
      msg = await this.executeMigrations(migrations, subject, topic, msg)
    } else {
      if (writer.typeName === 'bytes') {
        msg = msgBytes
      } else {
        if (readerMeta != null) {
          const [reader, ] = await this.toType(readerMeta, rawVariants)
          if (reader.equals(writer)) {
            msg = reader.fromBuffer(msgBytes)
          } else {
            msg = reader.fromBuffer(msgBytes, reader.createResolver(writer))
          }
        } else {
          msg = writer.fromBuffer(msgBytes)
        }
      }
    }
    msg = await this.executeRules(
      subject, topic, RuleMode.READ, null, target, msg, getInlineTags(info, deps),
      [...deps.values()])
    if (rawVariants) {
      msg = toVariants((await this.toType(target))[0], msg)
    }
    return msg
  }

  async fieldTransform(ctx: RuleContext, fieldTransform: FieldTransform, msg: any): Promise<any> {
    const [schema, ] = await this.toType(ctx.target)
    return await transform(ctx, schema, msg, fieldTransform)
  }

  async toType(info: SchemaInfo, rawVariants: boolean = false): Promise<[Type, Map<string, string>]> {
    return toType(this.client, this.conf as AvroDeserializerConfig, this, info, async (client, info) => {
      const deps = new Map<string, string>()
      await this.resolveReferences(client, info, deps)
      return deps
    }, rawVariants)
  }

  async getRecordName(info?: SchemaInfo): Promise<string> {
    if (info == null) {
      return ''
    }
    const [type, ] = await this.toType(info)
    if (type.typeName === 'record') {
      return (type as RecordType).name ?? ''
    }
    return ''
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Builds a Avro deserializer for a Kafka consumer, to be passed as the
 * `js.key.deserializer.builder` or `js.value.deserializer.builder` property. The consumer
 * calls `build()` while it connects and owns the deserializer it gets.
 */
export class KafkaAvroDeserializerBuilder<T> {
  #clientConfig?: ClientConfig | null = null
  #schemaRegistryClient?: Client | null = null
  #avroDeserializerConfig?: AvroDeserializerConfig | null = null
  #deserializerInit?: ((deserializer: AvroDeserializer) => void | Promise<void>) | null = null
  #ruleRegistry?: RuleRegistry | null = null

  /**
   * Configuration for a Schema Registry client the deserializer creates and owns.
   * Mutually exclusive with setSchemaRegistryClient.
   */
  setClientConfig(clientConfig: ClientConfig): KafkaAvroDeserializerBuilder<T> {
    this.#clientConfig = clientConfig
    return this
  }

  /**
   * A Schema Registry client the application owns; it is never closed by the deserializer.
   * Mutually exclusive with setClientConfig.
   */
  setSchemaRegistryClient(client: Client): KafkaAvroDeserializerBuilder<T> {
    this.#schemaRegistryClient = client
    return this
  }

  setAvroDeserializerConfig(avroDeserializerConfig: AvroDeserializerConfig): KafkaAvroDeserializerBuilder<T> {
    this.#avroDeserializerConfig = avroDeserializerConfig
    return this
  }

  setDeserializerInit(init: (deserializer: AvroDeserializer) => void | Promise<void>): KafkaAvroDeserializerBuilder<T> {
    this.#deserializerInit = init
    return this
  }

  setRuleRegistry(ruleRegistry: RuleRegistry): KafkaAvroDeserializerBuilder<T> {
    this.#ruleRegistry = ruleRegistry
    return this
  }

  /**
   * Builds the deserializer for a Kafka client. No Schema Registry
   * property is read from the client configuration today, so it is handed
   * back unchanged.
   */
  async build(config : ConsumerConstructorConfig<unknown, unknown>, isKey: boolean): Promise<[AvroDeserializer, ConsumerConstructorConfig<unknown, unknown>]> {
    const avroDeserializerConfig = this.#avroDeserializerConfig ?? {};
    const serdeType = isKey ? SerdeType.KEY : SerdeType.VALUE;
    const serde = await buildKafkaSerde(
      this.#clientConfig,
      this.#schemaRegistryClient,
      (client) => new AvroDeserializer(client, serdeType, avroDeserializerConfig, this.#ruleRegistry ?? undefined),
      this.#deserializerInit)
    return [serde, config]
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Creates a {@link KafkaAvroDeserializerBuilder}.
 */
export function kafkaAvroDeserializerBuilder<T>(): KafkaAvroDeserializerBuilder<T> {
  return new KafkaAvroDeserializerBuilder<T>()
}

async function toType(
  client: Client,
  conf: AvroSerdeConfig,
  serde: AvroSerde,
  info: SchemaInfo,
  refResolver: RefResolver,
  rawVariants: boolean = false,
): Promise<[Type, Map<string, string>]> {
  const cacheKey = (rawVariants ? 'raw-variants:' : '') + schemaCacheKey(info)
  const logicalTypes = rawVariants ? withoutVariantLogicalType : withVariantLogicalType
  let tuple = serde.schemaToTypeCache.get(cacheKey)
  if (tuple != null) {
    return tuple
  }

  const deps = await refResolver(client, info)

  const addReferencedSchemas = (userHook?: TypeHook): TypeHook | undefined => (
    schema: avro.Schema,
    opts: ForSchemaOptions,
  ) => {
    const avroOpts = opts as AvroSerdeConfig
    deps.forEach((schema, _name) => {
      avroOpts.typeHook = userHook
      avro.Type.forSchema(JSON.parse(schema), logicalTypes(avroOpts))
    })
    if (userHook) {
      return userHook(schema, opts)
    }
    return
  }

  const avroOpts = conf
  let type = avro.Type.forSchema(JSON.parse(info.schema), logicalTypes({
    ...avroOpts,
    typeHook: addReferencedSchemas(avroOpts?.typeHook),
  }))
  serde.schemaToTypeCache.set(cacheKey, [type, deps])
  return [type, deps]
}

async function transform(ctx: RuleContext, schema: Type, msg: any, fieldTransform: FieldTransform): Promise<any> {
  // Only a missing schema stops the walk. A `null` *value* is the null branch of a
  // `["null", T]` union and has to reach the rule: the reference binds it as CEL null so a rule
  // can guard with `value == null`, and returning early here skipped the rule entirely -
  // indistinguishable, to the caller, from a rule that ran and passed. The reference guards a
  // null only in the record case, where there are no fields to walk.
  if (schema == null) {
    return msg
  }
  const fieldCtx = ctx.currentField()
  if (fieldCtx != null) {
    fieldCtx.type = getType(schema)
  }
  switch (schema.typeName) {
    case 'union:unwrapped':
    case 'union:wrapped':
      let [subschema, submsg] = resolveUnion(schema, msg)
      if (subschema == null) {
        return msg
      }
      submsg = await transform(ctx, subschema, submsg, fieldTransform)
      if (schema.typeName === 'union:wrapped') {
        // The branch a transformed value belongs to follows from the value, not from the
        // branch it arrived on, which is how the reference resolves it. Re-wrapping a rule's
        // result under the old key gave avsc `{null: "x"}` or `{string: null}`, both rejected.
        if (submsg == null) {
          return null
        }
        if (!subschema.isValid(submsg)) {
          const branch = (schema as WrappedUnionType).types.find((t) => t.isValid(submsg))
          if (branch == null) {
            throw new Error(`no union branch accepts the value returned for ${ctx.currentField()?.fullName}`)
          }
          return {[branch.branchName!]: submsg}
        }
        return {[subschema.branchName!]: submsg}
      }
      return submsg
    case 'array':
      if (msg == null) {
        return msg
      }
      const arraySchema = schema as ArrayType
      const array = msg as any[]
      // Mapped into a *new* array rather than assigned in place. For a `CEL_FIELD` condition
      // the caller drops what comes back - a list of verdicts is never `false`, so a condition
      // does not apply to a container field - but assigning into the input had already
      // replaced the elements with booleans by then, and avsc rejected the record. The
      // reference builds a new list here for the same reason.
      const newArray: any[] = []
      for (let i = 0; i < array.length; i++) {
        newArray.push(await transform(ctx, arraySchema.itemsType, array[i], fieldTransform))
      }
      return newArray
    case 'map':
      if (msg == null) {
        return msg
      }
      const mapSchema = schema as MapType
      const map = msg as { [key: string]: any }
      // Null-prototype: an Avro map key is an arbitrary string, and assigning "__proto__" to a
      // normal object literal invokes the prototype setter instead of creating an own
      // property - so the entry was dropped (primitive value) or the object's prototype was
      // replaced (object value). The CEL conversion helpers already build maps this way; this
      // is the serde's own field-transform walk, which had the same hole. Java holds the map
      // in a HashMap, where the key is just a string.
      const newMap: { [key: string]: any } = Object.create(null)
      for (const key of Object.keys(map)) {
        newMap[key] = await transform(ctx, mapSchema.valuesType, map[key], fieldTransform)
      }
      return newMap
    case 'record':
      if (msg == null) {
        // A null record has no fields to walk - the one place the reference guards a null.
        return msg
      }
      const recordSchema = schema as RecordType
      const record = msg as Record<string, any>
      for (const field of recordSchema.fields) {
        if (!(field.name in record)) {
          continue
        }
        await transformField(ctx, recordSchema, field, record, fieldTransform)
      }
      return record
    case 'logical:variant':
      // A variant goes to a tag-matching rule whole, as a RECORD: a Variant on write, its raw
      // {metadata, value} record on read when field encryption applies (see toVariants).
      // CEL_FIELD skips it; encryption encrypts its metadata and value as bytes.
      if (fieldCtx != null) {
        const ruleTags = ctx.rule.tags ?? []
        if (ruleTags.length === 0 || !disjoint(new Set<string>(ruleTags), fieldCtx.tags)) {
          return await fieldTransform.transform(ctx, fieldCtx, msg)
        }
      }
      return msg
    default:
      if (fieldCtx != null) {
        const ruleTags = ctx.rule.tags ?? []
        if (ruleTags == null || ruleTags.length === 0 || !disjoint(new Set<string>(ruleTags), fieldCtx.tags)) {
          return await fieldTransform.transform(ctx, fieldCtx, msg)
        }
      }
      return msg
  }
}

/**
 * Whether the schema has domain rules.
 */
function hasDomainRules(info: SchemaInfo): boolean {
  return (info.ruleSet?.domainRules?.length ?? 0) > 0
}

const variantTypes = new WeakMap<Type, boolean>()

/**
 * Whether the type has a variant anywhere in it.
 */
function hasVariant(schema: Type): boolean {
  let result = variantTypes.get(schema)
  if (result == null) {
    result = containsVariant(schema, new Set<Type>())
    variantTypes.set(schema, result)
  }
  return result
}

function containsVariant(schema: Type, seen: Set<Type>): boolean {
  if (seen.has(schema)) {
    return false
  }
  seen.add(schema)
  switch (schema.typeName) {
    case 'logical:variant':
      return true
    case 'record':
    case 'error':
      return (schema as RecordType).fields.some(field => containsVariant(field.type, seen))
    case 'array':
      return containsVariant((schema as ArrayType).itemsType, seen)
    case 'map':
      return containsVariant((schema as MapType).valuesType, seen)
    case 'union:unwrapped':
    case 'union:wrapped':
      return (schema as UnwrappedUnionType).types.some(type => containsVariant(type, seen))
    default:
      return false
  }
}

/**
 * Turns each raw {metadata, value} record of a variant, decoded without the logical type, into
 * a Variant, which validates it as decoding does.
 */
function toVariants(schema: Type, msg: any): any {
  if (msg == null) {
    return msg
  }
  switch (schema.typeName) {
    case 'union:unwrapped':
    case 'union:wrapped': {
      const [subschema, submsg] = resolveUnion(schema, msg)
      if (subschema == null) {
        return msg
      }
      const converted = toVariants(subschema, submsg)
      return schema.typeName === 'union:wrapped' ? {[subschema.branchName!]: converted} : converted
    }
    case 'array': {
      const array = msg as any[]
      for (let i = 0; i < array.length; i++) {
        array[i] = toVariants((schema as ArrayType).itemsType, array[i])
      }
      return array
    }
    case 'map': {
      const map = msg as { [key: string]: any }
      for (const key of Object.keys(map)) {
        const value = toVariants((schema as MapType).valuesType, map[key])
        if (value !== map[key]) {
          Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true })
        }
      }
      return map
    }
    case 'record':
    case 'error': {
      const record = msg as Record<string, any>
      for (const field of (schema as RecordType).fields) {
        if (field.name in record) {
          record[field.name] = toVariants(field.type, record[field.name])
        }
      }
      return record
    }
    case 'logical:variant':
      return msg instanceof Variant ? msg : new Variant(msg.value, msg.metadata)
    default:
      return msg
  }
}

async function transformField(
  ctx: RuleContext,
  recordSchema: RecordType,
  field: Field,
  record: Record<string, any>,
  fieldTransform: FieldTransform,
): Promise<void> {
  const fullName = recordSchema.name + '.' + field.name
  try {
    ctx.enterField(
      record,
      fullName,
      field.name,
      getType(field.type),
      null
    )
    const newVal = await transform(ctx, field.type, record[field.name], fieldTransform)
    if (ctx.rule.kind === 'CONDITION') {
      // Only an explicit `false` is a failed condition. A falsy field value is not one: an
      // untagged field the rule never targets comes back unchanged, so `0`, `false` and `""`
      // all arrive here as themselves. json.ts and protobuf.ts already test for `false`; this
      // is Java's `Boolean.FALSE.equals(newVal)`.
      //
      // A null union branch arrives here too, but for the opposite reason to what this comment
      // used to say: the walk no longer returns early on a null, so a rule tagged on that field
      // *is* evaluated and what lands here is its boolean result - which is the point of being
      // able to write `value == null` (see cel-null-avro-field.spec.ts). An untagged null still
      // comes back as `null`, which is not `false` and so still passes.
      if (newVal === false) {
        throw new RuleConditionError(ctx.rule)
      }
    } else {
      record[field.name] = newVal
    }
  } finally {
    ctx.leaveField()
  }
}

/**
 * InlineValidationRules holds the inline validation rules declared in a schema, keyed by
 * the fully qualified record name for record-level rules and by `recordName.fieldName`
 * for field-level rules.
 */
export interface InlineValidationRules {
  recordRules: Map<string, ValidationRule[]>
  fieldRules: Map<string, ValidationRule[]>
  /**
   * The raw schema text, carried alongside the rules because the walk needs it to tell an
   * executor what a value *means*. avsc discards a decimal's scale and a timestamp's unit when
   * it builds a Type, so the parsed schema cannot describe them and only this can.
   */
  schemaJson: string
  /** The schemas the root's references resolve to, in the order they were collected. */
  depSchemas: string[]
}

/**
 * Reads the inline validation rules out of a schema and its dependencies.
 *
 * avsc drops unknown schema attributes when building a Type, so the rules are read from
 * the raw schema JSON and looked up by name during the walk — the same approach
 * getInlineTags takes for tags.
 * @param info - the schema
 * @param deps - the resolved schema dependencies
 */
export function getInlineValidationRules(info: SchemaInfo, deps: Map<string, string>): InlineValidationRules {
  const rules: InlineValidationRules = {
    recordRules: new Map(), fieldRules: new Map(), schemaJson: info.schema,
    depSchemas: [...deps.values()],
  }
  getInlineValidationRulesRecursively('', '', JSON.parse(info.schema), rules)
  for (const depSchema of deps.values()) {
    getInlineValidationRulesRecursively('', '', JSON.parse(depSchema), rules)
  }
  return rules
}

// iterate over the object and get all properties named 'confluent:rules'
function getInlineValidationRulesRecursively(
  ns: string, name: string, schema: any, rules: InlineValidationRules): void {
  if (schema == null || typeof schema === 'string') {
    return
  } else if (Array.isArray(schema)) {
    for (let i = 0; i < schema.length; i++) {
      getInlineValidationRulesRecursively(ns, name, schema[i], rules)
    }
  } else if (typeof schema === 'object') {
    const type = schema['type']
    switch (type) {
      case 'array':
        getInlineValidationRulesRecursively(ns, name, schema['items'], rules)
        break;
      case 'map':
        getInlineValidationRulesRecursively(ns, name, schema['values'], rules)
        break;
      case 'record': {
        const [recordNs, recordName] = resolveRecordFullname(schema, ns, name)
        const recordRules = parseValidationRules(schema['confluent:rules'])
        if (recordRules.length > 0) {
          rules.recordRules.set(recordName, recordRules)
        }
        const fields = schema['fields']
        for (const field of fields) {
          const fieldName = field['name']
          if (fieldName !== undefined) {
            const fieldRules = parseValidationRules(field['confluent:rules'])
            if (fieldRules.length > 0) {
              rules.fieldRules.set(recordName + '.' + fieldName, fieldRules)
            }
          }
          const fieldType = field['type']
          if (fieldType !== undefined) {
            getInlineValidationRulesRecursively(recordNs, recordName, fieldType, rules)
          }
        }
        break;
      }
    }
  }
}

/**
 * Walks msg against schema, evaluating every inline validation rule encountered and
 * collecting all failures. Read-only — the message is not modified.
 *
 * Two kinds of rules are evaluated:
 * - Record-level (`confluent:rules` on a record schema) — `this` is the record.
 * - Field-level (`confluent:rules` on a record's field) — `this` is the field value.
 *   Honors the skip-on-null contract: a field that is absent or null does not have its
 *   rules invoked.
 *
 * Failures are returned with their dotted-path location (e.g. `addr.zip`, `tags[3]`,
 * `scores["foo"]`). The walk continues after each failure so callers see the full set
 * rather than only the first, unless failFast is set.
 * @param executor - the validation rule executor
 * @param schema - the schema to walk
 * @param rules - the inline validation rules read from the raw schema
 * @param msg - the message to validate
 * @param failFast - whether to stop at the first violation
 */
export async function validateAvroMessage(
  executor: ValidationRuleExecutor,
  schema: Type,
  rules: InlineValidationRules,
  msg: any,
  failFast: boolean,
): Promise<ValidationRuleError[]> {
  const out: ValidationRuleError[] = []
  if (executor == null || schema == null || msg == null) {
    return out
  }
  await validate(executor, schema, rules, '', msg, failFast, out)
  return out
}

/**
 * A short, safe rendering of the value avsc rejected, for the error message.
 *
 * The rejected value is whatever reached the writer, which after a message-level transform can
 * be a protobuf-es message - and its descriptor graph is circular, so stringifying it threw
 * `Converting circular structure to JSON` *from inside the error hook*. The reported failure was
 * then the stringify rather than the schema mismatch that caused it, which is the part that
 * mattered. Naming the type instead is both safe and more useful: it says which
 * foreign object was left in the message.
 */
function describeInvalid(value: any): string {
  try {
    return stringify(value)
  } catch {
    const name = value?.$typeName ?? value?.constructor?.name
    return name != null ? `a ${name}` : String(value)
  }
}

/**
 * What an inline rule's executor is told about the value it is being handed.
 *
 * Every format passes its own kind of hint here - protobuf-es passes a `DescMessage` or
 * `DescField`, the JVM passes an Avro `Schema` - and the executor dispatches on the shape. Avro
 * cannot pass its parsed `Type`, because avsc drops a decimal's scale and a timestamp's unit
 * while building one; the raw schema text plus the field's full name is the smallest thing that
 * still says what the value means. `fullName` is absent for a record-level rule, where `this` is
 * the whole record.
 *
 * Without this, an inline rule saw the *raw* Avro value - a decimal as bare bytes, a timestamp as
 * a bare long - while a domain rule on the same field saw a proper Decimal/Timestamp. That was
 * the last capability gap against the JVM reference.
 */
export interface AvroValidationHint {
  avroSchema: string
  fullName?: string
  /**
   * The schemas the root's references resolve to. A rule declared in a referenced schema names
   * a record the root text does not define, so the name resolution needs these too.
   */
  depSchemas?: string[]
  /**
   * For a record-level rule, the record `this` actually is. The walk recurses into nested
   * records, and without it their logical types were converted against the *root* node, which
   * matched none of their fields. Absent for a field rule, whose `fullName` already names one.
   */
  recordName?: string
}

function avroHint(
  avroSchema: string, depSchemas: string[], fullName?: string, recordName?: string,
): AvroValidationHint {
  if (fullName != null) {
    return { avroSchema, fullName, depSchemas }
  }
  return recordName == null
    ? { avroSchema, depSchemas }
    : { avroSchema, depSchemas, recordName }
}

/**
 * Mirrors transform's switch-on-typeName dispatch shape.
 */
async function validate(
  executor: ValidationRuleExecutor,
  schema: Type,
  rules: InlineValidationRules,
  path: string,
  msg: any,
  failFast: boolean,
  out: ValidationRuleError[],
): Promise<void> {
  if (schema == null || msg == null) {
    return
  }
  switch (schema.typeName) {
    case 'union:unwrapped':
    case 'union:wrapped': {
      const [subschema, submsg] = resolveUnion(schema, msg)
      if (subschema == null) {
        return
      }
      await validate(executor, subschema, rules, path, submsg, failFast, out)
      return
    }
    case 'array': {
      const arraySchema = schema as ArrayType
      if (!Array.isArray(msg)) {
        return
      }
      for (let i = 0; i < msg.length; i++) {
        await validate(executor, arraySchema.itemsType, rules, `${path}[${i}]`, msg[i], failFast, out)
        if (failFast && out.length > 0) {
          return
        }
      }
      return
    }
    case 'map': {
      const mapSchema = schema as MapType
      // An array is an object in JS, so reject it explicitly: iterating it as a map would
      // walk numeric keys and report violations against a shape the schema never allowed.
      if (typeof msg !== 'object' || Array.isArray(msg)) {
        return
      }
      for (const key of Object.keys(msg)) {
        await validate(executor, mapSchema.valuesType, rules, `${path}["${key}"]`, msg[key], failFast, out)
        if (failFast && out.length > 0) {
          return
        }
      }
      return
    }
    case 'record': {
      const recordSchema = schema as RecordType
      if (typeof msg !== 'object' || Array.isArray(msg)) {
        return
      }
      const recordName = recordSchema.name ?? ''
      // Record-level rules: this = the record value.
      for (const rule of rules.recordRules.get(recordName) ?? []) {
        await evaluateValidationRule(
          executor, rule,
          avroHint(rules.schemaJson, rules.depSchemas, undefined, recordName), msg, path, out)
        if (failFast && out.length > 0) {
          return
        }
      }
      for (const field of recordSchema.fields) {
        const value = msg[field.name]
        const childPath = path ? `${path}.${field.name}` : field.name
        // Skip-on-null: an absent or null field value does not invoke the executor.
        // The recursion below still runs but no-ops for null.
        if (value != null) {
          for (const rule of rules.fieldRules.get(`${recordName}.${field.name}`) ?? []) {
            await evaluateValidationRule(
              executor, rule,
              avroHint(rules.schemaJson, rules.depSchemas, `${recordName}.${field.name}`),
              value, childPath, out)
            if (failFast && out.length > 0) {
              return
            }
          }
        }
        await validate(executor, field.type, rules, childPath, value, failFast, out)
        if (failFast && out.length > 0) {
          return
        }
      }
      return
    }
    default:
      // primitive leaf — field-level rules were evaluated by the parent record case
  }
}

function getType(schema: Type): FieldType {
  switch (schema.typeName) {
    case 'record':
    // A variant is a record; avsc's LogicalType wrapper renames it, it does not reclassify it.
    // Reported as RECORD so a field rule sees the same type Java reports for the same field.
    case 'logical:variant':
      return FieldType.RECORD
    case 'enum':
      return FieldType.ENUM
    case 'array':
      return FieldType.ARRAY
    case 'map':
      return FieldType.MAP
    case 'union:unwrapped':
    case 'union:wrapped':
      return FieldType.COMBINED
    case 'fixed':
      return FieldType.FIXED
    case 'string':
      return FieldType.STRING
    case 'bytes':
      return FieldType.BYTES
    case 'int':
      return FieldType.INT
    case 'abstract:long':
    case 'long':
      return FieldType.LONG
    case 'float':
      return FieldType.FLOAT
    case 'double':
      return FieldType.DOUBLE
    case 'boolean':
      return FieldType.BOOLEAN
    case 'null':
      return FieldType.NULL
    default:
      return FieldType.NULL
  }
}

function disjoint(slice1: Set<string>, map1: Set<string>): boolean {
  for (const v of slice1) {
    if (map1.has(v)) {
      return false
    }
  }
  return true
}

function resolveUnion(schema: Type, msg: any): [Type | null, any] {
  let unionTypes = null
  if (schema.typeName === 'union:unwrapped') {
    const union = schema as UnwrappedUnionType
    unionTypes = union.types.slice()
    if (unionTypes != null) {
      for (let i = 0; i < unionTypes.length; i++) {
        if (unionTypes[i].isValid(msg)) {
          return [unionTypes[i], msg]
        }
      }
    }
  } else if (schema.typeName === 'union:wrapped') {
    const union = schema as WrappedUnionType
    unionTypes = union.types.slice()
    if (msg == null) {
      // avsc writes the null branch as a bare null, never as {null: null}; Object.keys(null)
      // below would throw on it.
      return [unionTypes.find((t) => t.typeName === 'null') ?? null, msg]
    }
    if (typeof msg === 'object') {
      let keys = Object.keys(msg)
      if (keys.length === 1) {
        let name = keys[0]
        for (let i = 0; i < unionTypes.length; i++) {
          if (unionTypes[i].branchName === name) {
            return [unionTypes[i], msg[name]]
          }
        }
      } else {
        throw new Error('wrapped unions require a name/value pair with the name as the type name')
      }
    }
  }
  return [null, msg]
}

function getInlineTags(info: SchemaInfo, deps: Map<string, string>): Map<string, Set<string>> {
  const inlineTags = new Map<string, Set<string>>()
  getInlineTagsRecursively('', '', JSON.parse(info.schema), inlineTags)
  for (const depSchema of deps.values()) {
    getInlineTagsRecursively('', '', JSON.parse(depSchema), inlineTags)
  }
  return inlineTags
}

// iterate over the object and get all properties named 'confluent:tags'
function getInlineTagsRecursively(ns: string, name: string, schema: any, tags: Map<string, Set<string>>): void {
  if (schema == null || typeof schema === 'string') {
    return
  } else if (Array.isArray(schema)) {
    for (let i = 0; i < schema.length; i++) {
      getInlineTagsRecursively(ns, name, schema[i], tags)
    }
  } else if (typeof schema === 'object') {
    const type = schema['type']
    switch (type) {
      case 'array':
        getInlineTagsRecursively(ns, name, schema['items'], tags)
        break;
      case 'map':
        getInlineTagsRecursively(ns, name, schema['values'], tags)
        break;
      case 'record':
        const [recordNs, recordName] = resolveRecordFullname(schema, ns, name)
        const fields = schema['fields']
        for (const field of fields) {
          const fieldTags = field['confluent:tags']
          const fieldName = field['name']
          if (fieldTags !== undefined && fieldName !== undefined) {
            tags.set(recordName + '.' + fieldName, new Set(fieldTags))
          }
          const fieldType = field['type']
          if (fieldType !== undefined) {
            getInlineTagsRecursively(recordNs, recordName, fieldType, tags)
          }
        }
        break;
    }
  }
}

/**
 * Resolves a record's Avro fullname, and the namespace its nested definitions inherit.
 *
 * Per the Avro spec a `name` containing a dot is already a fullname, and any `namespace`
 * attribute is ignored for it. Otherwise the fullname is the namespace followed by the
 * name — which is not a prefix test: a record named `foobar` in namespace `foo` is
 * `foo.foobar`, not `foobar`.
 */
function resolveRecordFullname(schema: any, ns: string, name: string): [string, string] {
  const recordName: string = schema['name']
  if (recordName.includes('.')) {
    return [impliedNamespace(recordName) ?? '', recordName]
  }
  let recordNs = schema['namespace']
  if (recordNs === undefined) {
    recordNs = impliedNamespace(name)
  }
  if (recordNs == null) {
    recordNs = ns
  }
  return [recordNs, recordNs !== '' ? recordNs + '.' + recordName : recordName]
}

function impliedNamespace(name: string): string | null {
  const match = /^(.*)\.[^.]+$/.exec(name)
  return match ? match[1] : null
}


