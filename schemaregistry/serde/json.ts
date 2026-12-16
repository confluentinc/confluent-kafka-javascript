import {
  Deserializer, DeserializerConfig,
  evaluateValidationRule,
  FieldTransform,
  FieldType, Migration, parseValidationRules, RefResolver, RuleConditionError,
  RuleContext, SchemaId,
  SerdeType, SerializationError,
  Serializer, SerializerConfig,
  ValidationRule, ValidationRuleError, ValidationRuleExecutor, ValidationRulesExecution,
  schemaCacheKey,
} from "./serde";
import {
  Client, RuleMode, RulePhase,
  SchemaInfo
} from "../schemaregistry-client";
import {buildKafkaSerde} from "./kafka-builder";
import Ajv, {ErrorObject} from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import * as draft6MetaSchema from 'ajv/dist/refs/json-schema-draft-06.json'
import * as draft7MetaSchema from 'ajv/dist/refs/json-schema-draft-07.json'
import {
  DereferencedJSONSchemaDraft07,
  DereferencedJSONSchemaDraft2020_12,
} from '@criteria/json-schema'
import {
  dereferenceJSONSchema as dereferenceJSONSchemaDraft2020_12,
} from '@criteria/json-schema/draft-2020-12'
import {
  dereferenceJSONSchema as dereferenceJSONSchemaDraft07,
} from '@criteria/json-schema/draft-07'
import { validateJSON } from '@criteria/json-schema-validation'
import { LRUCache } from "lru-cache";
import { generateSchema } from "./json-util";
import {RuleRegistry} from "./rule-registry";
import type {ConsumerConstructorConfig, IHeaders, ProducerConstructorConfig} from "@confluentinc/kafka-javascript/types/kafkajs";
import { ClientConfig } from "rest-service";

export const JSON_TYPE = "JSON"

export const SCHEMA_TITLE = Symbol.for("schema.title")

/**
 * tagRecord annotates a plain object with a schema title so that
 * RECORD/TOPIC_RECORD subject name strategies can derive the correct subject.
 * The annotation is non-enumerable so it is invisible to JSON.stringify and
 * deep-equality checks.
 */
export function tagRecord<T extends object>(obj: T, title: string): T {
  Object.defineProperty(obj, SCHEMA_TITLE, { value: title, enumerable: false, writable: false, configurable: false })
  return obj
}

export interface ValidateFunction {
  (this: any, data: any): boolean
  errors?: null | ErrorObject[]
}

export type DereferencedJSONSchema = DereferencedJSONSchemaDraft07 | DereferencedJSONSchemaDraft2020_12

export type JsonSerdeConfig = ConstructorParameters<typeof Ajv>[0] & {
  validate?: boolean
}

export interface JsonSerde {
  schemaToTypeCache: LRUCache<string, DereferencedJSONSchema>
  schemaToValidateCache: LRUCache<string, ValidateFunction>
}

/**
 * JsonSerializerConfig is the configuration for the JsonSerializer.
 */
export type JsonSerializerConfig = SerializerConfig & JsonSerdeConfig

/**
 * JsonSerializer is a serializer for JSON messages.
 */
export class JsonSerializer extends Serializer implements JsonSerde {
  schemaToTypeCache: LRUCache<string, DereferencedJSONSchema>
  schemaToValidateCache: LRUCache<string, ValidateFunction>

  /**
   * Creates a new JsonSerializer.
   * @param client - the schema registry client
   * @param serdeType - the serializer type
   * @param conf - the serializer configuration
   * @param ruleRegistry - the rule registry
   */
  constructor(client: Client, serdeType: SerdeType, conf: JsonSerializerConfig, ruleRegistry?: RuleRegistry) {
    super(client, serdeType, conf, ruleRegistry)
    this.schemaToTypeCache = new LRUCache<string, DereferencedJSONSchema>({ max: this.config().cacheCapacity ?? 1000 })
    this.schemaToValidateCache = new LRUCache<string, ValidateFunction>({ max: this.config().cacheCapacity ?? 1000 })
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
   * Serializes a message.
   * @param topic - the topic
   * @param msg - the message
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
      const jsonSchema = JsonSerializer.messageToSchema(msg)
      schema = {
        schemaType: 'JSON',
        schema: JSON.stringify(jsonSchema),
      }
    }
    const [schemaId, info] = await this.getSchemaId(JSON_TYPE, topic, msg, schema)
    const subject = await this.subjectName(topic, info)
    if (this.validationEnabled(ValidationRulesExecution.BEFORE_DOMAIN_RULES)) {
      await this.validateInlineRules(info, msg)
    }
    msg = await this.executeRules(subject, topic, RuleMode.WRITE, null, info, msg, null)
    if (this.validationEnabled(ValidationRulesExecution.AFTER_DOMAIN_RULES)) {
      await this.validateInlineRules(info, msg)
    }
    if ((this.conf as JsonSerdeConfig).validate) {
      const validate = await this.toValidateFunction(info)
      if (validate != null && !validate(msg)) {
        const errorDetails = validate.errors ? `: ${JSON.stringify(validate.errors)}` : '';
        throw new SerializationError(`Invalid message${errorDetails}`);
      }
    }
    let msgBytes = Buffer.from(JSON.stringify(msg))
    msgBytes = await this.executeRulesWithPhase(
      subject, topic, RulePhase.ENCODING, RuleMode.WRITE, null, info, msgBytes, null)
    return this.serializeSchemaId(topic, msgBytes, schemaId, headers)
  }

  /**
   * Evaluates the schema's inline validation rules against msg, throwing a single
   * SerializationError listing every violation found.
   * @param info - the schema
   * @param msg - the message to validate
   */
  async validateInlineRules(info: SchemaInfo, msg: any): Promise<void> {
    const schema = await this.toType(info)
    const violations = await validateJsonMessage(
      this.validationRuleExecutor(),
      schema,
      msg,
      Boolean(this.config().validationRulesFailFast))
    this.raiseValidationViolations(violations)
  }

  async fieldTransform(ctx: RuleContext, fieldTransform: FieldTransform, msg: any): Promise<any> {
    const schema = await this.toType(ctx.target)
    if (typeof schema === 'boolean') {
      return msg
    }
    return await transform(ctx, schema, '$', msg, fieldTransform)
  }

  async toType(info: SchemaInfo): Promise<DereferencedJSONSchema> {
    return toType(this.client, this.conf as JsonDeserializerConfig, this, info, async (client, info) => {
      const deps = new Map<string, string>()
      await this.resolveReferences(client, info, deps)
      return deps
    })
  }

  async toValidateFunction(info: SchemaInfo): Promise<ValidateFunction | undefined> {
    return await toValidateFunction(this.client, this.conf as JsonDeserializerConfig, this, info, async (client, info) => {
        const deps = new Map<string, string>()
        await this.resolveReferences(client, info, deps)
        return deps
      },
    )
  }

  async getRecordName(info?: SchemaInfo): Promise<string> {
    if (info == null) {
      return ''
    }
    const schema = await this.toType(info)
    if (typeof schema !== 'boolean') {
      return schema.title ?? ''
    }
    return ''
  }

  static messageToSchema(msg: any): DereferencedJSONSchema {
    const schema = generateSchema(msg)
    const title = msg != null && typeof msg === 'object' ? (msg as Record<symbol, unknown>)[SCHEMA_TITLE] : undefined
    if (typeof title === 'string' && title.length > 0) {
      (schema as { title?: string }).title = title
    }
    return schema
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Builds a JSON serializer for a Kafka producer, to be passed as the
 * `js.key.serializer.builder` or `js.value.serializer.builder` property. The producer
 * calls `build()` while it connects and owns the serializer it gets.
 */
export class KafkaJsonSerializerBuilder<T> {
  #clientConfig?: ClientConfig | null = null
  #schemaRegistryClient?: Client | null = null
  #jsonSerializeConfig?: JsonSerializerConfig | null = null
  #serializerInit?: ((serializer: JsonSerializer) => void | Promise<void>) | null = null
  #ruleRegistry?: RuleRegistry | null = null

  /**
   * Configuration for a Schema Registry client the serializer creates and owns.
   * Mutually exclusive with setSchemaRegistryClient.
   */
  setClientConfig(clientConfig: ClientConfig): KafkaJsonSerializerBuilder<T> {
    this.#clientConfig = clientConfig
    return this
  }

  /**
   * A Schema Registry client the application owns; it is never closed by the serializer.
   * Mutually exclusive with setClientConfig.
   */
  setSchemaRegistryClient(client: Client): KafkaJsonSerializerBuilder<T> {
    this.#schemaRegistryClient = client
    return this
  }

  setJsonSerializerConfig(jsonSerializerConfig: JsonSerializerConfig): KafkaJsonSerializerBuilder<T> {
    this.#jsonSerializeConfig = jsonSerializerConfig
    return this
  }

  setRuleRegistry(ruleRegistry: RuleRegistry): KafkaJsonSerializerBuilder<T> {
    this.#ruleRegistry = ruleRegistry
    return this
  }

  setSerializerInit(init: (serializer: JsonSerializer) => void | Promise<void>): KafkaJsonSerializerBuilder<T> {
    this.#serializerInit = init
    return this
  }

  /**
   * Builds the serializer for a Kafka client. No Schema Registry
   * property is read from the client configuration today, so it is handed
   * back unchanged.
   */
  async build(config : ProducerConstructorConfig<unknown, unknown>, isKey: boolean): Promise<[JsonSerializer, ProducerConstructorConfig<unknown, unknown>]> {
    const jsonSerializeConfig = this.#jsonSerializeConfig ?? {};
    const serdeType = isKey ? SerdeType.KEY : SerdeType.VALUE;
    const serde = await buildKafkaSerde(
      this.#clientConfig,
      this.#schemaRegistryClient,
      (client) => new JsonSerializer(client, serdeType, jsonSerializeConfig, this.#ruleRegistry ?? undefined),
      this.#serializerInit)
    return [serde, config]
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Creates a {@link KafkaJsonSerializerBuilder}.
 */
export function kafkaJsonSerializerBuilder<T>(): KafkaJsonSerializerBuilder<T> {
  return new KafkaJsonSerializerBuilder<T>()
}

/**
 * JsonDeserializerConfig is the configuration for the JsonDeserializer.
 */
export type JsonDeserializerConfig = DeserializerConfig & JsonSerdeConfig

/**
 * JsonDeserializer is a deserializer for JSON messages.
 */
export class JsonDeserializer extends Deserializer implements JsonSerde {
  schemaToTypeCache: LRUCache<string, DereferencedJSONSchema>
  schemaToValidateCache: LRUCache<string, ValidateFunction>

  /**
   * Creates a new JsonDeserializer.
   * @param client - the schema registry client
   * @param serdeType - the deserializer type
   * @param conf - the deserializer configuration
   * @param ruleRegistry - the rule registry
   */
  constructor(client: Client, serdeType: SerdeType, conf: JsonDeserializerConfig, ruleRegistry?: RuleRegistry) {
    super(client, serdeType, conf, ruleRegistry)
    this.schemaToTypeCache = new LRUCache<string, DereferencedJSONSchema>({ max: this.config().cacheCapacity ?? 1000 })
    this.schemaToValidateCache = new LRUCache<string, ValidateFunction>({ max: this.config().cacheCapacity ?? 1000 })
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

    const schemaId = new SchemaId(JSON_TYPE)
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
    const msgBytes = payload
    let msg = JSON.parse(msgBytes.toString())
    if (migrations.length > 0) {
      msg = await this.executeMigrations(migrations, subject, topic, msg)
    }
    let target: SchemaInfo
    if (readerMeta != null) {
      target = readerMeta
    } else {
      target = info
    }
    msg = await this.executeRules(subject, topic, RuleMode.READ, null, target, msg, null)
    if ((this.conf as JsonSerdeConfig).validate) {
      const validate = await this.toValidateFunction(info)
      if (validate != null && !validate(msg)) {
        const errorDetails = validate.errors ? `: ${JSON.stringify(validate.errors)}` : '';
        throw new SerializationError(`Invalid message${errorDetails}`);
      }
    }
    return msg
  }

  async fieldTransform(ctx: RuleContext, fieldTransform: FieldTransform, msg: any): Promise<any> {
    const schema = await this.toType(ctx.target)
    return await transform(ctx, schema, '$', msg, fieldTransform)
  }

  toType(info: SchemaInfo): DereferencedJSONSchema {
    return toType(this.client, this.conf as JsonDeserializerConfig, this, info, async (client, info) => {
      const deps = new Map<string, string>()
      await this.resolveReferences(client, info, deps)
      return deps
    })
  }

  async toValidateFunction(info: SchemaInfo): Promise<ValidateFunction | undefined> {
    return await toValidateFunction(this.client, this.conf as JsonDeserializerConfig, this, info, async (client, info) => {
        const deps = new Map<string, string>()
        await this.resolveReferences(client, info, deps)
        return deps
      },
    )
  }

  async getRecordName(info?: SchemaInfo): Promise<string> {
    if (info == null) {
      return ''
    }
    const schema = await this.toType(info)
    if (typeof schema !== 'boolean') {
      return schema.title ?? ''
    }
    return ''
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Builds a JSON deserializer for a Kafka consumer, to be passed as the
 * `js.key.deserializer.builder` or `js.value.deserializer.builder` property. The consumer
 * calls `build()` while it connects and owns the deserializer it gets.
 */
export class KafkaJsonDeserializerBuilder<T> {
  #clientConfig?: ClientConfig | null = null
  #schemaRegistryClient?: Client | null = null
  #jsonDeserializeConfig?: JsonDeserializerConfig | null = null
  #deserializerInit?: ((deserializer: JsonDeserializer) => void | Promise<void>) | null = null
  #ruleRegistry?: RuleRegistry | null = null

  /**
   * Configuration for a Schema Registry client the deserializer creates and owns.
   * Mutually exclusive with setSchemaRegistryClient.
   */
  setClientConfig(clientConfig: ClientConfig): KafkaJsonDeserializerBuilder<T> {
    this.#clientConfig = clientConfig
    return this
  }

  /**
   * A Schema Registry client the application owns; it is never closed by the deserializer.
   * Mutually exclusive with setClientConfig.
   */
  setSchemaRegistryClient(client: Client): KafkaJsonDeserializerBuilder<T> {
    this.#schemaRegistryClient = client
    return this
  }

  setJsonDeserializerConfig(jsonDeserializerConfig: JsonDeserializerConfig): KafkaJsonDeserializerBuilder<T> {
    this.#jsonDeserializeConfig = jsonDeserializerConfig
    return this
  }

  setDeserializerInit(init: (deserializer: JsonDeserializer) => void | Promise<void>): KafkaJsonDeserializerBuilder<T> {
    this.#deserializerInit = init
    return this
  }

  setRuleRegistry(ruleRegistry: RuleRegistry): KafkaJsonDeserializerBuilder<T> {
    this.#ruleRegistry = ruleRegistry
    return this
  }

  /**
   * Builds the deserializer for a Kafka client. No Schema Registry
   * property is read from the client configuration today, so it is handed
   * back unchanged.
   */
  async build(config : ConsumerConstructorConfig<unknown, unknown>, isKey: boolean): Promise<[JsonDeserializer, ConsumerConstructorConfig<unknown, unknown>]> {
    const jsonDeserializeConfig = this.#jsonDeserializeConfig ?? {};
    const serdeType = isKey ? SerdeType.KEY : SerdeType.VALUE;
    const serde = await buildKafkaSerde(
      this.#clientConfig,
      this.#schemaRegistryClient,
      (client) => new JsonDeserializer(client, serdeType, jsonDeserializeConfig, this.#ruleRegistry ?? undefined),
      this.#deserializerInit)
    return [serde, config]
  }
}

/**
 * **EXPERIMENTAL**: subject to change or removal.
 *
 * Creates a {@link KafkaJsonDeserializerBuilder}.
 */
export function kafkaJsonDeserializerBuilder<T>(): KafkaJsonDeserializerBuilder<T> {
  return new KafkaJsonDeserializerBuilder<T>()
}


async function toValidateFunction(
  client: Client,
    conf: JsonSerdeConfig,
    serde: JsonSerde,
    info: SchemaInfo,
    refResolver: RefResolver,
): Promise<ValidateFunction | undefined> {
  let fn = serde.schemaToValidateCache.get(schemaCacheKey(info))
  if (fn != null) {
    return fn
  }

  const deps = await refResolver(client, info)

  const json = JSON.parse(info.schema)
  const spec = json.$schema
  if (spec === 'http://json-schema.org/draft/2020-12/schema'
    || spec === 'https://json-schema.org/draft/2020-12/schema') {
    const ajv2020 = new Ajv2020({ ...conf as JsonSerdeConfig, allErrors: true })
    ajv2020.addKeyword("confluent:tags")
    deps.forEach((schema, name) => {
      ajv2020.addSchema(JSON.parse(schema), name)
    })
    fn = ajv2020.compile(json)
  } else {
    const ajv = new Ajv2019({ ...conf as JsonSerdeConfig, allErrors: true })
    ajv.addKeyword("confluent:tags")
    ajv.addMetaSchema(draft6MetaSchema)
    ajv.addMetaSchema(draft7MetaSchema)
    deps.forEach((schema, name) => {
      ajv.addSchema(JSON.parse(schema), name)
    })
    fn = ajv.compile(json)
  }
  serde.schemaToValidateCache.set(schemaCacheKey(info), fn)
  return fn
}

async function toType(
  client: Client,
  conf: JsonSerdeConfig,
  serde: JsonSerde,
  info: SchemaInfo,
  refResolver: RefResolver,
): Promise<DereferencedJSONSchema> {
  let type = serde.schemaToTypeCache.get(schemaCacheKey(info))
  if (type != null) {
    return type
  }

  const deps = await refResolver(client, info)

  const retrieve = (uri: string) => {
    const data = deps.get(uri)
    if (data == null) {
      throw new SerializationError(`Schema not found: ${uri}`)
    }
    return JSON.parse(data)
  }

  const json = JSON.parse(info.schema)
  const spec = json.$schema
  let schema
  if (spec === 'http://json-schema.org/draft/2020-12/schema'
    || spec === 'https://json-schema.org/draft/2020-12/schema') {
    schema = await dereferenceJSONSchemaDraft2020_12(json, { retrieve })
  } else {
    schema = await dereferenceJSONSchemaDraft07(json, { retrieve })
  }
  serde.schemaToTypeCache.set(schemaCacheKey(info), schema)
  return schema
}

async function transform(ctx: RuleContext, schema: DereferencedJSONSchema, path:string, msg: any, fieldTransform: FieldTransform): Promise<any> {
  if (msg == null || schema == null || schema === false) {
    return msg
  }
  let fieldCtx = ctx.currentField()
  if (fieldCtx != null) {
    fieldCtx.type = getValueType(schema, msg)
  }
  if (schema === true) {
    // Accepts any value, as {} does: a field of type ANY, which an executor can reject.
    return await transformLeaf(ctx, msg, fieldTransform)
  }
  if (schema.type != null && Array.isArray(schema.type) && schema.type.length > 0) {
    // validateSubtypes narrows schema.type in place, and this schema comes from the
    // dereferenced-schema cache. Hand it a shallow copy: restoring afterwards is not
    // enough, because the recursion below awaits with the shared schema still narrowed,
    // and a concurrent serialization would then see a scalar type and skip its own
    // narrowing. Falling through when nothing matches is unchanged.
    const subschema = validateSubtypes({ ...schema }, msg)
    if (subschema != null) {
      return await transform(ctx, subschema, path, msg, fieldTransform)
    }
  }
  const hasAllOf = schema.allOf != null && schema.allOf.length > 0
  const hasAnyOf = schema.anyOf != null && schema.anyOf.length > 0
  const hasOneOf = schema.oneOf != null && schema.oneOf.length > 0
  if (hasAllOf || hasAnyOf || hasOneOf) {
    if (hasAllOf) {
      // A conjunct that declares nothing to walk is skipped when another conjunct is concrete,
      // or the node's own items or properties are; otherwise it is walked, and an untyped one
      // is treated as a variant. A direct {} is skipped only beside a concrete conjunct.
      const typed = schema.allOf!.some(s => isConcrete(resolveReferences(s)))
      const ownWalk = hasOwnWalk(schema, msg)
      for (let subschema of schema.allOf!) {
        if ((typed && isSkippedConjunct(subschema)) || (ownWalk && isSkippedBranch(subschema))) {
          continue
        }
        msg = await transform(ctx, subschema, path, msg, fieldTransform)
      }
    } else if (hasOneOf) {
      const typed = hasConcreteBranch(schema.oneOf!, msg) || hasOwnWalk(schema, msg)
      for (let subschema of schema.oneOf!) {
        if (validateSubschema(subschema, msg) != null && !(typed && isSkippedBranch(subschema))) {
          msg = await transform(ctx, subschema, path, msg, fieldTransform)
          break
        }
      }
    } else {
      // anyOf
      const typed = hasConcreteBranch(schema.anyOf!, msg) || hasOwnWalk(schema, msg)
      for (let subschema of schema.anyOf!) {
        if (validateSubschema(subschema, msg) != null && !(typed && isSkippedBranch(subschema))) {
          msg = await transform(ctx, subschema, path, msg, fieldTransform)
        }
      }
    }
    // Also visit sibling properties/items at this level
    // (siblings to allOf/anyOf/oneOf).
    if (schema.properties != null && msg != null && typeof msg === 'object' && !Array.isArray(msg)) {
      for (let [propName, propSchema] of Object.entries(schema.properties)) {
        await transformField(ctx, path, propName, msg, propSchema, fieldTransform)
      }
    }
    if (isTuple(schema) && Array.isArray(msg)) {
      msg = await transformTuple(ctx, msg, fieldTransform)
    } else if (hasItemSchemas(schema) && Array.isArray(msg)) {
      msg = await transformItems(ctx, schema, path, msg, fieldTransform)
    }
    return msg
  }
  if (isTuple(schema) && Array.isArray(msg)) {
    return await transformTuple(ctx, msg, fieldTransform)
  }
  if ((hasItemSchemas(schema) || schema.type === 'array') && Array.isArray(msg)) {
    return await transformItems(ctx, schema, path, msg, fieldTransform)
  }
  if (schema.$ref != null) {
    return await transform(ctx, schema.$ref, path, msg, fieldTransform)
  }
  let type = getValueType(schema, msg)
  switch (type) {
    case FieldType.RECORD:
      if (schema.properties != null) {
        for (let [propName, propSchema] of Object.entries(schema.properties)) {
          await transformField(ctx, path, propName, msg, propSchema, fieldTransform)
        }
      }
      return msg
    case FieldType.MAP:
      // No property is declared to walk, so a rule gets the object whole
      if (typeof msg !== 'object' || Array.isArray(msg) || Object.keys(msg).length === 0) {
        return msg
      }
      return await transformLeaf(ctx, msg, fieldTransform)
    case FieldType.ENUM:
    case FieldType.STRING:
    case FieldType.INT:
    case FieldType.DOUBLE:
    case FieldType.BOOLEAN:
    // An untyped schema lands here too, as ANY, so an executor can reject it.
    case FieldType.ANY:
      return await transformLeaf(ctx, msg, fieldTransform)
  }

  return msg
}

/**
 * Hands a leaf value to the field transform, when the rule's tags overlap the field's.
 */
async function transformLeaf(ctx: RuleContext, msg: any, fieldTransform: FieldTransform): Promise<any> {
  const fieldCtx = ctx.currentField()
  if (fieldCtx != null) {
    const ruleTags = ctx.rule.tags
    if (ruleTags == null || ruleTags.length === 0 || !disjoint(new Set<string>(ruleTags), fieldCtx.tags)) {
      return await fieldTransform.transform(ctx, fieldCtx, msg)
    }
  }
  return msg
}

/**
 * Maps an array's items into a *new* array rather than assigning in place.
 *
 * For a `CEL_FIELD` condition the caller drops what comes back - a list of verdicts is never
 * `false`, so a condition does not apply to a container field - but assigning into the input
 * had already replaced the items with booleans by then. The reference builds a new list here
 * for the same reason.
 */
async function transformItems(ctx: RuleContext, schema: DereferencedJSONSchema, path: string,
                              msg: any[], fieldTransform: FieldTransform): Promise<any[]> {
  const result: any[] = []
  for (let i = 0; i < msg.length; i++) {
    result.push(await transform(ctx, itemSchema(schema), path, msg[i], fieldTransform))
  }
  return result
}

/**
 * Hands a non-empty tuple to a rule whole, as an ARRAY, as the reference does: its elements are
 * not walked, so a tagged one is rejected by ENCRYPT and an untagged one is left as it is.
 */
async function transformTuple(ctx: RuleContext, msg: any[], fieldTransform: FieldTransform): Promise<any> {
  const fieldCtx = ctx.currentField()
  if (fieldCtx == null || msg.length === 0) {
    return msg
  }
  fieldCtx.type = FieldType.ARRAY
  return await transformLeaf(ctx, msg, fieldTransform)
}

/**
 * Whether an array schema is a tuple: items as a list, or prefixItems.
 */
function isTuple(schema: any): boolean {
  return Array.isArray(schema.items) || Array.isArray(schema.prefixItems)
}

/**
 * Whether an array schema declares a schema for its elements.
 */
function hasItemSchemas(schema: any): boolean {
  return schema.items != null || schema.prefixItems != null || schema.additionalItems != null
}

/**
 * The schema of an element of an array that is not a tuple: the one for all items. An element
 * with none (additionalItems applies only after a tuple) may hold any value.
 */
function itemSchema(schema: any): DereferencedJSONSchema {
  return schema.items ?? true
}

async function transformField(ctx: RuleContext, path: string, propName: string, msg: any,
                              propSchema: DereferencedJSONSchema,
                              fieldTransform: FieldTransform): Promise<void> {
  const fullName = path + '.' + propName
  try {
    let value = msg[propName]
    ctx.enterField(msg, fullName, propName, getValueType(propSchema, value), getInlineTags(propSchema))
    if (value != null) {
      const newVal = await transform(ctx, propSchema, fullName, value, fieldTransform)
      if (ctx.rule.kind === 'CONDITION') {
        if (newVal === false) {
          throw new RuleConditionError(ctx.rule)
        }
      } else {
        msg[propName] = newVal
      }
    }
  } finally {
    ctx.leaveField()
  }
}

/**
 * Walks msg against schema, evaluating every inline `confluent:rules` constraint
 * encountered and collecting all failures. Read-only — the message is not modified.
 *
 * Two kinds of rules are evaluated:
 * - Object-level (`confluent:rules` on an object schema) — `this` is the object.
 * - Property-level (`confluent:rules` on a property schema) — `this` is the property
 *   value. Honors the skip-on-null contract: a property that is absent or null does not
 *   have its rules invoked.
 *
 * Failures are returned with their location, rooted at `$` to match the JVM client
 * (e.g. `$.addr.zip`, `$.tags[3]`). The walk continues after each failure unless
 * failFast is set.
 * @param executor - the validation rule executor
 * @param schema - the dereferenced schema to walk
 * @param msg - the message to validate
 * @param failFast - whether to stop at the first violation
 */
export async function validateJsonMessage(
  executor: ValidationRuleExecutor,
  schema: DereferencedJSONSchema,
  msg: any,
  failFast: boolean,
): Promise<ValidationRuleError[]> {
  const out: ValidationRuleError[] = []
  if (executor == null || schema == null || msg == null) {
    return out
  }
  await validate(executor, schema, '$', msg, failFast, out)
  return out
}

/**
 * Evaluates the rules declared on schema against msg, then walks into whatever schema
 * describes.
 *
 * This is the only place rules are read. A property's schema and the schema the walk
 * recurses into for that property are the same object, so reading them in the property loop
 * as well would charge every rule on an object-valued property twice. Matches the JVM
 * client. The `msg == null` guard is also the skip-on-null contract: an absent or null
 * value does not invoke the executor.
 */
async function validate(
  executor: ValidationRuleExecutor,
  schema: DereferencedJSONSchema,
  path: string,
  msg: any,
  failFast: boolean,
  out: ValidationRuleError[],
): Promise<void> {
  if (msg == null || schema == null || typeof schema === 'boolean') {
    return
  }
  for (const rule of getInlineValidationRules(schema)) {
    await evaluateValidationRule(executor, rule, schema, msg, path, out)
    if (failFast && out.length > 0) {
      return
    }
  }
  await validateSchemaBody(executor, schema, path, msg, failFast, out)
}

/**
 * Mirrors transform's dispatch shape: type arrays, then the combined keywords
 * (allOf/anyOf/oneOf) with their sibling properties/items, then items, then $ref, then
 * object properties. Rules for this node have already been evaluated by validate.
 */
async function validateSchemaBody(
  executor: ValidationRuleExecutor,
  schema: DereferencedJSONSchema,
  path: string,
  msg: any,
  failFast: boolean,
  out: ValidationRuleError[],
): Promise<void> {
  if (typeof schema === 'boolean') {
    return
  }
  if (schema.type != null && Array.isArray(schema.type) && schema.type.length > 0) {
    // validateSubtypes narrows schema.type in place, and this schema comes from the
    // dereferenced-schema cache. Hand it a shallow copy: restoring afterwards is not
    // enough, because the recursive await below suspends with the shared schema still
    // narrowed, which a concurrent serialization would observe.
    const subschema = validateSubtypes({ ...schema }, msg)
    if (subschema != null) {
      // The narrowed schema is a copy of this one and carries the same rules, so only its
      // body is walked.
      await validateSchemaBody(executor, subschema, path, msg, failFast, out)
    }
    return
  }
  const hasAllOf = schema.allOf != null && schema.allOf.length > 0
  const hasAnyOf = schema.anyOf != null && schema.anyOf.length > 0
  const hasOneOf = schema.oneOf != null && schema.oneOf.length > 0
  if (hasAllOf || hasAnyOf || hasOneOf) {
    if (hasAllOf) {
      for (const subschema of schema.allOf!) {
        await validate(executor, subschema, path, msg, failFast, out)
        if (failFast && out.length > 0) {
          return
        }
      }
    } else if (hasOneOf) {
      for (const subschema of schema.oneOf!) {
        if (validateSubschema(subschema, msg) != null) {
          await validate(executor, subschema, path, msg, failFast, out)
          break
        }
      }
    } else {
      // anyOf
      for (const subschema of schema.anyOf!) {
        if (validateSubschema(subschema, msg) != null) {
          await validate(executor, subschema, path, msg, failFast, out)
          if (failFast && out.length > 0) {
            return
          }
        }
      }
    }
    if (failFast && out.length > 0) {
      return
    }
    // Also visit sibling properties/items at this level
    // (siblings to allOf/anyOf/oneOf).
    await validateObject(executor, schema, path, msg, failFast, out)
    if (failFast && out.length > 0) {
      return
    }
    if (schema.items != null && Array.isArray(msg)) {
      for (let i = 0; i < msg.length; i++) {
        await validate(executor, schema.items, `${path}[${i}]`, msg[i], failFast, out)
        if (failFast && out.length > 0) {
          return
        }
      }
    }
    return
  }
  if (schema.items != null && Array.isArray(msg)) {
    for (let i = 0; i < msg.length; i++) {
      await validate(executor, schema.items, `${path}[${i}]`, msg[i], failFast, out)
      if (failFast && out.length > 0) {
        return
      }
    }
    return
  }
  if (schema.$ref != null) {
    await validate(executor, schema.$ref, path, msg, failFast, out)
    return
  }
  await validateObject(executor, schema, path, msg, failFast, out)
}

/**
 * Recurses into each declared property value. Undeclared properties
 * (additionalProperties / patternProperties) are not walked, matching the JVM client.
 * Rules are not read here - see validate, which each property value goes through.
 */
async function validateObject(
  executor: ValidationRuleExecutor,
  schema: DereferencedJSONSchema,
  path: string,
  msg: any,
  failFast: boolean,
  out: ValidationRuleError[],
): Promise<void> {
  if (typeof schema === 'boolean' || msg == null || typeof msg !== 'object' || Array.isArray(msg)) {
    return
  }
  if (schema.properties == null) {
    return
  }
  for (const [propName, propSchema] of Object.entries(schema.properties)) {
    const fullName = `${path}.${propName}`
    const value = msg[propName]
    await validate(executor, propSchema, fullName, value, failFast, out)
    if (failFast && out.length > 0) {
      return
    }
  }
}

/**
 * Reads the `confluent:rules` keyword off a schema. Unknown keywords are preserved
 * verbatim on the dereferenced schema, so this is a plain lookup.
 */
function getInlineValidationRules(schema: DereferencedJSONSchema): ValidationRule[] {
  if (schema == null || typeof schema === 'boolean') {
    return []
  }
  return parseValidationRules((schema as any)['confluent:rules'])
}

function validateSubtypes(schema: DereferencedJSONSchema, msg: any): DereferencedJSONSchema | null {
  if (typeof schema === 'boolean') {
    return null
  }
  if (schema.type == null || !Array.isArray(schema.type) || schema.type.length === 0) {
    return null
  }
  for (let typ of schema.type) {
    schema.type = typ
    try {
      validateJSON(msg, schema)
      return schema
    } catch (error) {
      // ignore
    }
  }
  return null
}

function validateSubschema(subschema: DereferencedJSONSchema, msg: any): DereferencedJSONSchema | null {
  try {
    validateJSON(msg, subschema)
    return subschema
  } catch (error) {
    return null
  }
}

function getType(schema: DereferencedJSONSchema): FieldType {
  if (isUntyped(schema)) {
    return FieldType.ANY
  }
  if (typeof schema === 'boolean') {
    return FieldType.NULL
  }
  // An enumeration is typed by its values, and JSON Schema does not require it to declare a
  // type as well - {"enum": ["a", "b"]} is the ordinary form. Checked before the typeless
  // case so that form is not read as a typeless node: the JVM client answers ENUM for it,
  // and ENUM is not primitive, so a field rule that would otherwise be charged against it
  // is skipped there and has to be here too.
  if (schema.const != null || schema.enum != null) {
    return FieldType.ENUM
  }
  if (schema.type == null) {
    if (schema.properties != null) {
      return Object.keys(schema.properties).length > 0 ? FieldType.RECORD : FieldType.MAP
    }
    return FieldType.NULL
  }
  if (Array.isArray(schema.type)) {
    return FieldType.COMBINED
  }
  switch (schema.type) {
    case 'object':
      if (schema.properties == null || Object.keys(schema.properties).length === 0) {
        return FieldType.MAP
      }
      return FieldType.RECORD
    case 'array':
      return FieldType.ARRAY
    case 'string':
      return FieldType.STRING
    case 'integer':
      return FieldType.INT
    case 'number':
      return FieldType.DOUBLE
    case 'boolean':
      return FieldType.BOOLEAN
    case 'null':
      return FieldType.NULL
    default:
      return FieldType.NULL
  }
}

// The keywords that type a schema for the walk: the ones it follows or picks a type by. Value
// constraints such as minLength or required do not, so a schema with only those is untyped.
const STRUCTURAL_KEYWORDS = new Set<string>([
  'type', 'enum', 'const', 'properties', 'items', 'prefixItems',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', '$ref',
])

// The keywords of a not or conditional schema, which the walk passes over.
const PASSED_OVER_KEYWORDS = new Set<string>(['not', 'if', 'then', 'else'])

// The keywords that constrain only a string; an untyped schema with one types a string value.
const STRING_KEYWORDS = ['minLength', 'maxLength', 'pattern', 'format']

/**
 * The field type of a value under the schema: an untyped schema with a string keyword types a
 * string value as STRING, as the reference loads it as a string schema. Other values stay ANY.
 */
function getValueType(schema: DereferencedJSONSchema, value: any): FieldType {
  const type = getType(schema)
  if (type === FieldType.ANY && typeof value === 'string' && typeof schema === 'object'
      && schema != null && STRING_KEYWORDS.some(k => k in schema)) {
    return FieldType.STRING
  }
  // A typeless schema with properties says nothing about a value that is not an object
  if ((type === FieldType.RECORD || type === FieldType.MAP) && typeof schema === 'object'
      && schema.type == null && value != null && (typeof value !== 'object' || Array.isArray(value))) {
    return FieldType.ANY
  }
  return type
}

/**
 * Whether the schema may hold any value, as {}, true and a schema of value constraints only do.
 */
function isUntyped(schema: DereferencedJSONSchema): boolean {
  if (typeof schema === 'boolean') {
    return schema
  }
  return schema != null && !Object.keys(schema).some(k => STRUCTURAL_KEYWORDS.has(k))
}

/**
 * Whether the walk transforms a value against this schema, rather than passing over it as it
 * does an untyped, not, conditional or false schema, or an unresolved reference, or having
 * nothing in it to walk, as with an array with no item schema or an object with no properties.
 */
function isConcrete(schema: DereferencedJSONSchema,
                    seen: Set<DereferencedJSONSchema> = new Set()): boolean {
  if (schema == null || typeof schema === 'boolean' || schema.$ref != null) {
    return false
  }
  if ((schema.type === 'array' && !hasItemSchemas(schema)) || isTuple(schema)) {
    return false
  }
  if (getType(schema) === FieldType.MAP) {
    return false
  }
  const keys = Object.keys(schema).filter(k => STRUCTURAL_KEYWORDS.has(k) && !PASSED_OVER_KEYWORDS.has(k))
  if (keys.some(k => !COMBINATOR_KEYWORDS.has(k))) {
    return true
  }
  // Only combinators: concrete if one of their subschemas is; seen guards a schema that
  // refers back to itself
  if (keys.length === 0 || seen.has(schema)) {
    return false
  }
  seen.add(schema)
  return keys.some(k => ((schema as any)[k] as DereferencedJSONSchema[])
    .some(sub => isConcrete(resolveReferences(sub), seen)))
}

const COMBINATOR_KEYWORDS = new Set<string>(['allOf', 'anyOf', 'oneOf'])

/**
 * Whether a branch the value is valid against is concrete. A valid branch that is not concrete
 * is then skipped (see isSkippedBranch), as an allOf conjunct is.
 */
function hasConcreteBranch(branches: DereferencedJSONSchema[], msg: any): boolean {
  return branches.some(b => validateSubschema(b, msg) != null && isConcrete(resolveReferences(b)))
}

// Whether a node with a combinator has its own single items schema for an array value, or
// declared properties for an object value, to walk beside it; its own leaf type does not count.
function hasOwnWalk(schema: any, msg: any): boolean {
  if (Array.isArray(msg)) {
    return schema.items != null && !Array.isArray(schema.items)
  }
  return msg != null && typeof msg === 'object'
    && schema.properties != null && Object.keys(schema.properties).length > 0
}

// A branch with nothing to walk, other than an explicit {} or true, which a field rule rejects
function isSkippedBranch(schema: DereferencedJSONSchema): boolean {
  const resolved = resolveReferences(schema)
  return !isConcrete(resolved) && !reachesEmptySchema(resolved)
}

// An allOf conjunct with nothing to walk: a direct {} is skipped, but not one nested in it
function isSkippedConjunct(schema: DereferencedJSONSchema): boolean {
  const resolved = resolveReferences(schema)
  return isEmptySchema(resolved) || (!isConcrete(resolved) && !reachesEmptySchema(resolved))
}

/**
 * Whether an explicit {} or true can be reached from the schema through allOf, anyOf, oneOf and
 * $ref; seen guards a schema that refers back to itself.
 */
function reachesEmptySchema(schema: DereferencedJSONSchema,
                            seen: Set<DereferencedJSONSchema> = new Set()): boolean {
  const resolved = resolveReferences(schema)
  if (isEmptySchema(resolved)) {
    return true
  }
  if (resolved == null || typeof resolved !== 'object' || seen.has(resolved)) {
    return false
  }
  seen.add(resolved)
  return [...COMBINATOR_KEYWORDS].some(k => Array.isArray((resolved as any)[k])
    && ((resolved as any)[k] as DereferencedJSONSchema[]).some(sub => reachesEmptySchema(sub, seen)))
}

// Keywords that only annotate a schema; a schema with no others, like {} or true, is empty.
const ANNOTATION_KEYWORDS = new Set<string>([
  'title', 'description', '$comment', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated',
  '$id', '$schema', '$anchor', 'definitions', '$defs',
])

function isEmptySchema(schema: DereferencedJSONSchema): boolean {
  if (typeof schema === 'boolean') {
    return schema
  }
  return schema != null
    && Object.keys(schema).every(k => ANNOTATION_KEYWORDS.has(k) || k.startsWith('confluent:'))
}

/**
 * Follows $ref to the schema referred to, stopping at a cycle.
 */
function resolveReferences(schema: DereferencedJSONSchema): DereferencedJSONSchema {
  const seen = new Set<DereferencedJSONSchema>()
  while (schema != null && typeof schema === 'object' && typeof schema.$ref === 'object'
         && schema.$ref != null && !seen.has(schema)) {
    seen.add(schema)
    schema = schema.$ref
  }
  return schema
}

function getInlineTags(schema: DereferencedJSONSchema): Set<string> {
  let tagsKey = 'confluent:tags' as keyof DereferencedJSONSchema
  return new Set<string>(schema[tagsKey])
}

function disjoint(tags1: Set<string>, tags2: Set<string>): boolean {
  for (let tag of tags1) {
    if (tags2.has(tag)) {
      return false
    }
  }
  return true
}



