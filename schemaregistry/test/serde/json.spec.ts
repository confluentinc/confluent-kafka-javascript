import {afterEach, describe, expect, it, jest} from '@jest/globals';
import {ClientConfig} from "../../rest-service";
import {
  FALLBACK_TYPE,
  FieldContext,
  FieldRuleExecutor,
  FieldTransform,
  FieldType,
  HeaderSchemaIdSerializer,
  KAFKA_CLUSTER_ID,
  RuleContext,
  SerdeType,
  SerializationError,
  Serializer,
  SubjectNameStrategyType
} from "../../serde/serde";
import {
  AssociationCreateOrUpdateRequest,
  Client,
  Rule,
  RuleMode,
  RuleSet,
  SchemaInfo,
  LifecyclePolicy,
  SchemaRegistryClient
} from "../../schemaregistry-client";
import {LocalKmsDriver} from "../../rules/encryption/localkms/local-driver";
import {Cryptor, DekFormat, EncryptionExecutor, FieldEncryptionExecutor} from "../../rules/encryption/encrypt-executor";
import {
  JsonDeserializer, JsonDeserializerConfig,
  JsonSerializer,
  JsonSerializerConfig,
  tagRecord
} from "../../serde/json";
import {RuleRegistry} from "@confluentinc/schemaregistry/serde/rule-registry";
import stringify from "json-stringify-deterministic";
import {JsonataExecutor} from "@confluentinc/schemaregistry/rules/jsonata/jsonata-executor";
import {clearKmsClients} from "@confluentinc/schemaregistry/rules/encryption/kms-registry";
import {CelExecutor} from "../../rules/cel/cel-executor";
import {CelFieldExecutor} from "../../rules/cel/cel-field-executor";

const encryptionExecutor = EncryptionExecutor.register()
const fieldEncryptionExecutor = FieldEncryptionExecutor.register()
CelExecutor.register()
CelFieldExecutor.register()
JsonataExecutor.register()
LocalKmsDriver.register()

// Records the field type the walk reports for each field it reaches, so a test can assert
// on what a field rule would be handed - and on whether it is reached at all.
const recordedTypes = new Map<string, FieldType>()

class RecordingFieldExecutor extends FieldRuleExecutor {
  configure(_clientConfig: ClientConfig, config: Map<string, string>) {
    this.config = config
  }

  type(): string {
    return 'RECORDING_FIELD'
  }

  override newTransform(_ctx: RuleContext): FieldTransform {
    return {
      async transform(_ctx: RuleContext, fieldCtx: FieldContext, fieldValue: any): Promise<any> {
        recordedTypes.set(fieldCtx.name, fieldCtx.type)
        return fieldValue
      }
    }
  }

  async close(): Promise<void> {
  }
}

//const baseURL = 'http://localhost:8081'
const baseURL = 'mock://'

const topic = 'topic1'
const subject = topic + '-value'

const rootSchema = `
{
  "type": "object",
  "properties": {
    "otherField": { "$ref": "DemoSchema" }
  }
}
`
const rootSchema2020_12 = `
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "otherField": { "$ref": "DemoSchema" }
  }
}
`
const demoSchema = `
{
  "type": "object",
  "properties": {
    "intField": { "type": "integer" },
    "doubleField": { "type": "number" },
    "stringField": {
       "type": "string",
       "confluent:tags": [ "PII" ]
    },
    "boolField": { "type": "boolean" },
    "bytesField": {
       "type": "string",
       "contentEncoding": "base64",
       "confluent:tags": [ "PII" ]
    }
  }
}
`
const demoSchemaWithNullable = `
{
  "type": "object",
  "properties": {
    "intField": { "type": "integer" },
    "doubleField": { "type": "number" },
    "stringField": {
       "type": ["string", "null"],
       "confluent:tags": [ "PII" ]
    },
    "boolField": { "type": "boolean" },
    "bytesField": {
       "type": "string",
       "contentEncoding": "base64",
       "confluent:tags": [ "PII" ]
    }
  }
}
`
const demoSchemaWithUnion = `
{
  "type": "object",
  "properties": {
    "intField": { "type": "integer" },
    "doubleField": { "type": "number" },
    "stringField": {
      "oneOf": [
        {
          "type": "null"
        },
        {
          "type": "string"
        }
      ],
      "confluent:tags": [ "PII" ]
    },
    "boolField": { "type": "boolean" },
    "bytesField": {
       "type": "string",
       "contentEncoding": "base64",
       "confluent:tags": [ "PII" ]
    }
  }
}
`
const demoSchema2020_12 = `
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "intField": { "type": "integer" },
    "doubleField": { "type": "number" },
    "stringField": {
       "type": "string",
       "confluent:tags": [ "PII" ]
    },
    "boolField": { "type": "boolean" },
    "bytesField": {
       "type": "string",
       "contentEncoding": "base64",
       "confluent:tags": [ "PII" ]
    }
  }
}
`
const complexSchema = `
{
  "type": "object",
  "properties": {
    "arrayField": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "confluent:tags": [ "PII" ]
    },
    "objectField": {
      "type": "object",
      "properties": {
        "stringField": { "type": "string" }
      },
      "confluent:tags": [ "PII" ]
    },
    "unionField": {
      "oneOf": [
        {
          "type": "null"
        },
        {
          "type": "string"
        }
      ],
      "confluent:tags": [ "PII" ]
    }
  }
}
`
const defSchema = `
{
	"$schema" : "http://json-schema.org/draft-07/schema#",
	"additionalProperties" : false,
	"definitions" : {
		"Address" : {
			"additionalProperties" : false,
			"properties" : {
				"doornumber" : {
					"type" : "integer"
				},
				"doorpin" : {
					"confluent:tags" : [ "PII" ],
					"type" : "string"
				}
			},
			"type" : "object"
		}
	},
	"properties" : {
		"address" : {
			"$ref" : "#/definitions/Address"
		},
		"name" : {
			"confluent:tags" : [ "PII" ],
			"type" : "string"
		}
	},
	"title" : "Sample Event",
	"type" : "object"
}
`
const messageSchema = `
	  {

        "type": "object",
        "properties": {
            "messageType": {
                "type": "string"
            },
            "version": {
                "type": "string"
            },
            "payload": {
                "type": "object",
                "oneOf": [
                    {
                        "$ref": "#/$defs/authentication_request"
                    },
                    {
                        "$ref": "#/$defs/authentication_status"
                    }
                ]
            }
        },
        "required": [
            "payload",
            "messageType",
            "version"
        ],
        "$defs": {
            "authentication_request": {
                "properties": {
                    "messageId": {
                        "type": "string",
                        "confluent:tags": ["PII"]
                    },
                    "timestamp": {
                        "type": "integer",
                        "minimum": 0
                    },
                    "requestId": {
                        "type": "string"
                    }
                },
                "required": [
                    "messageId",
                    "timestamp"
                ]
            },
            "authentication_status": {
                "properties": {
                    "messageId": {
                        "type": "string",
                        "confluent:tags": ["PII"]
                    },
                    "authType": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                },
                "required": [
                    "messageId",
                    "authType"
                ]
            }
        }
    }
`

describe('JsonSerializer', () => {
  afterEach(async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    await client.deleteSubject(subject, false)
    await client.deleteSubject(subject, true)
  })
  it('basic serialization', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      autoRegisterSchemas: true,
      validate: true
    })
    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('basic serialization 2020-12', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      useLatestVersion: true,
      validate: true
    })

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema2020_12
    }

    await client.register(subject, info, false)

    let bytes = await ser.serialize(topic, obj)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('guid in header', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      autoRegisterSchemas: true,
      validate: true,
      schemaIdSerializer: HeaderSchemaIdSerializer
    })
    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let headers = {}
    let bytes = await ser.serialize(topic, obj, headers)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes, headers)
    expect(obj2).toEqual(obj)
  })
  it('serialize nested', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      autoRegisterSchemas: true,
      validate: true
    })

    let nested = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let obj = {
      otherField: nested
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('serialize reference', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      useLatestVersion: true,
      validate: true
    })

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema
    }
    await client.register('demo-value', info, false)

    info = {
      schemaType: 'JSON',
      schema: rootSchema,
      references: [{
        name: 'DemoSchema',
        subject: 'demo-value',
        version: 1
      }]
    }
    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('serialize reference 2020_12', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      useLatestVersion: true,
      validate: true
    })

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema2020_12
    }
    await client.register('demo-value', info, false)

    info = {
      schemaType: 'JSON',
      schema: rootSchema2020_12,
      references: [{
        name: 'DemoSchema',
        subject: 'demo-value',
        version: 1
      }]
    }
    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('basic failing validation', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new JsonSerializer(client, SerdeType.VALUE, {
      useLatestVersion: true,
      validate: true
    })

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let jsonSchema = JsonSerializer.messageToSchema(obj)
    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: JSON.stringify(jsonSchema)
    }

    await client.register(subject, info, false)

    let bytes = await ser.serialize(topic, obj)

    let deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    let diffObj = {
      intField: '123',
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }

    await expect(() => ser.serialize(topic, diffObj)).rejects.toThrow(SerializationError)
  })
  it('cel field transform', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "name == 'stringField' ; value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {}
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual('hi-suffix');
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel field transform with nullable', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "name == 'stringField' ; value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchemaWithNullable,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {}
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual('hi-suffix');
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel field transform with union of refs', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "name == 'messageId' ; value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: messageSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      messageType: 'authentication_request',
      version: '1.0',
      payload: {
        messageId: '12345',
        timestamp: 123456789
      }
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {}
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.messageType).toEqual(obj.messageType);
    expect(obj2.version).toEqual(obj.version);
    expect(obj2.payload.messageId).toEqual('12345-suffix');
    expect(obj2.payload.timestamp).toEqual(obj.payload.timestamp);
  })
  it('cel field transform allOf', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      tags: ['PII'],
      expr: "value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let schema = JSON.stringify({
      type: 'object',
      properties: {
        pins: {
          type: 'object',
          allOf: [
            { properties: { pin: { 'confluent:tags': ['PII'], type: ['string', 'null'] } } },
            { properties: { npin: { 'confluent:tags': ['PII'], type: ['string', 'null'] } } }
          ]
        }
      }
    })

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = { pins: { pin: 'P123456789', npin: 'NP00012345678' } }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {}
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.pins.pin).toEqual('P123456789-suffix');
    expect(obj2.pins.npin).toEqual('NP00012345678-suffix');
  })
  it('cel field transform nested anyOf', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      tags: ['PII'],
      expr: "value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let schema = JSON.stringify({
      type: 'object',
      properties: {
        pins: {
          type: 'object',
          anyOf: [
            { properties: { pin: { 'confluent:tags': ['PII'], type: ['string', 'null'] } } },
            { properties: { npin: { 'confluent:tags': ['PII'], type: ['string', 'null'] } } }
          ]
        }
      }
    })

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = { pins: { pin: 'P123456789', npin: 'NP00012345678' } }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {}
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.pins.pin).toEqual('P123456789-suffix');
    expect(obj2.pins.npin).toEqual('NP00012345678-suffix');
  })
  it('cel field transform sibling anyOf', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      tags: ['PII'],
      expr: "value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let schema = JSON.stringify({
      type: 'object',
      properties: {
        pins: {
          type: 'object',
          anyOf: [
            { required: ['pin'] },
            { required: ['npin'] }
          ],
          properties: {
            pin: { 'confluent:tags': ['PII'], type: ['string', 'null'] },
            npin: { 'confluent:tags': ['PII'], type: ['string', 'null'] }
          }
        }
      }
    })

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = { pins: { pin: 'P123456789', npin: 'NP00012345678' } }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {}
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.pins.pin).toEqual('P123456789-suffix');
    expect(obj2.pins.npin).toEqual('NP00012345678-suffix');
  })
  it('basic encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([0, 0, 0, 1]).toString('base64')

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    clearKmsClients()
    let registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    deser = new JsonDeserializer(client, SerdeType.VALUE, {}, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).not.toEqual(obj);
  })
  it('payload encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = encryptionExecutor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT_PAYLOAD',
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      encodingRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('basic encryption 2020-12', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema2020_12,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([0, 0, 0, 1]).toString('base64')

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    clearKmsClients()
    let registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    deser = new JsonDeserializer(client, SerdeType.VALUE, {}, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).not.toEqual(obj);
  })
  it('encryption with def', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: defSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let addr = {
      doornumber: 123,
      doorpin: 'hi'
    }
    let obj = {
      address: addr,
      name: 'bob'
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.name = 'bob'
    obj.address.doorpin = 'hi'

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    clearKmsClients()
    let registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    deser = new JsonDeserializer(client, SerdeType.VALUE, {}, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).not.toEqual(obj);
  })
  it('encryption with union', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,ERROR'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchemaWithUnion,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([0, 0, 0, 1]).toString('base64')

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('encryption with reference', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: demoSchema,
    }
    await client.register('demo-value', info, false)

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,ERROR'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    info = {
      schemaType: 'JSON',
      schema: rootSchema,
      references: [{
        name: 'DemoSchema',
        subject: 'demo-value',
        version: 1
      }],
      ruleSet
    }
    await client.register(subject, info, false)

    let nested = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    let obj = {
      otherField: nested
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    nested.stringField = 'hi'
    nested.bytesField = Buffer.from([0, 0, 0, 1]).toString('base64')

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('complex encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: complexSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      arrayField: [ 'hello' ],
      objectField: { 'stringField': 'world' },
      unionField: 'bye',
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.arrayField).toEqual([ 'hello' ]);
    expect(obj2.objectField.stringField).toEqual('world');
    expect(obj2.unionField).toEqual('bye');
  })
  it('complex encryption with null', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: ['PII'],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: complexSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      arrayField: [ 'hello' ],
      objectField: { 'stringField': 'world' },
      unionField: null,
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.arrayField).toEqual([ 'hello' ]);
    expect(obj2.objectField.stringField).toEqual('world');
    expect(obj2.unionField).toEqual(null);
  })
  it('jsonata fully compatible', async () => {
    let rule1To2 = "$merge([$sift($, function($v, $k) {$k != 'size'}), {'height': $.'size'}])"
    let rule2To1 = "$merge([$sift($, function($v, $k) {$k != 'height'}), {'size': $.'height'}])"
    let rule2To3 = "$merge([$sift($, function($v, $k) {$k != 'height'}), {'length': $.'height'}])"
    let rule3To2 = "$merge([$sift($, function($v, $k) {$k != 'length'}), {'height': $.'length'}])"

    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)

    client.updateConfig(subject, {
      compatibilityGroup: 'application.version'
    })

    let widget = {
      name: 'alice',
      size: 123,
      version: 1,
    }
    let jsonSchema = JsonSerializer.messageToSchema(widget)
    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: JSON.stringify(jsonSchema),
      metadata: {
        properties: {
          "application.version": "v1"
        }
      }
    }

    await client.register(subject, info, false)

    let newWidget = {
      name: 'alice',
      height: 123,
      version: 1,
    }
    jsonSchema = JsonSerializer.messageToSchema(newWidget)
    info = {
      schemaType: 'JSON',
      schema: JSON.stringify(jsonSchema),
      metadata: {
        properties: {
          "application.version": "v2"
        }
      },
      ruleSet: {
        migrationRules: [
          {
            name: 'myRule1',
            kind: 'TRANSFORM',
            mode: RuleMode.UPGRADE,
            type: 'JSONATA',
            expr: rule1To2,
          },
          {
            name: 'myRule2',
            kind: 'TRANSFORM',
            mode: RuleMode.DOWNGRADE,
            type: 'JSONATA',
            expr: rule2To1,
          },
        ]
      }
    }

    await client.register(subject, info, false)

    let newerWidget = {
      name: 'alice',
      length: 123,
      version: 1,
    }
    jsonSchema = JsonSerializer.messageToSchema(newerWidget)
    info = {
      schemaType: 'JSON',
      schema: JSON.stringify(jsonSchema),
      metadata: {
        properties: {
          "application.version": "v3"
        }
      },
      ruleSet: {
        migrationRules: [
          {
            name: 'myRule1',
            kind: 'TRANSFORM',
            mode: RuleMode.UPGRADE,
            type: 'JSONATA',
            expr: rule2To3,
          },
          {
            name: 'myRule2',
            kind: 'TRANSFORM',
            mode: RuleMode.DOWNGRADE,
            type: 'JSONATA',
            expr: rule3To2,
          },
        ]
      }
    }

    await client.register(subject, info, false)

    let serConfig1 = {
      useLatestWithMetadata: {
        "application.version": "v1"
      }
    }
    let ser1 = new JsonSerializer(client, SerdeType.VALUE, serConfig1)
    let bytes = await ser1.serialize(topic, widget)

    await deserializeWithAllVersions(client, ser1, bytes, widget, newWidget, newerWidget)

    let serConfig2 = {
      useLatestWithMetadata: {
        "application.version": "v2"
      }
    }
    let ser2 = new JsonSerializer(client, SerdeType.VALUE, serConfig2)
    bytes = await ser2.serialize(topic, newWidget)

    await deserializeWithAllVersions(client, ser2, bytes, widget, newWidget, newerWidget)

    let serConfig3 = {
      useLatestWithMetadata: {
        "application.version": "v3"
      }
    }
    let ser3 = new JsonSerializer(client, SerdeType.VALUE, serConfig3)
    bytes = await ser3.serialize(topic, newerWidget)

    await deserializeWithAllVersions(client, ser3, bytes, widget, newWidget, newerWidget)
  })

  async function deserializeWithAllVersions(client: Client, ser: Serializer, bytes: Buffer,
                                            widget: any, newWidget: any, newerWidget: any) {
    let deserConfig1: JsonDeserializerConfig = {
      useLatestWithMetadata: {
        "application.version": "v1"
      }
    }
    let deser1 = new JsonDeserializer(client, SerdeType.VALUE, deserConfig1)
    deser1.client = ser.client

    let newobj = await deser1.deserialize(topic, bytes)
    expect(stringify(newobj)).toEqual(stringify(widget));

    let deserConfig2 = {
      useLatestWithMetadata: {
        "application.version": "v2"
      }
    }
    let deser2 = new JsonDeserializer(client, SerdeType.VALUE, deserConfig2)
    newobj = await deser2.deserialize(topic, bytes)
    expect(stringify(newobj)).toEqual(stringify(newWidget));

    let deserConfig3 = {
      useLatestWithMetadata: {
        "application.version": "v3"
      }
    }
    let deser3 = new JsonDeserializer(client, SerdeType.VALUE, deserConfig3)
    newobj = await deser3.deserialize(topic, bytes)
    expect(stringify(newobj)).toEqual(stringify(newerWidget));
  }
})

// An empty schema ({}) accepts any value, so a tagged one cannot be encrypted and is rejected.
describe('JsonSerializer variant encryption', () => {
  afterEach(async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    await client.deleteSubject(subject, false)
    await client.deleteSubject(subject, true)
  })

  function variantSchema(profileSchema: string): string {
    return `{"type": "object", "properties": {"id": {"type": "string"}, "profile": ${profileSchema}}}`
  }

  async function newSerializer(schema: string, tag: string | null,
                               rule?: Rule): Promise<JsonSerializer> {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: JsonSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let encRule: Rule = {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags: tag == null ? [] : [tag],
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,ERROR'
    }
    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema,
      ruleSet: {
        domainRules: [rule ?? encRule]
      }
    }
    await client.register(subject, info, false)
    return new JsonSerializer(client, SerdeType.VALUE, serConfig)
  }

  async function expectRejected(profileSchema: string, ...profiles: string[]) {
    await expectRejectedAs('ANY', profileSchema, ...profiles)
  }

  async function expectRejectedAs(type: string, profileSchema: string, ...profiles: string[]) {
    let ser = await newSerializer(variantSchema(profileSchema), 'PII')
    for (const profile of profiles) {
      await expect(ser.serialize(topic, JSON.parse(`{"id": "1", "profile": ${profile}}`)))
        .rejects.toThrow(`type ${type} not supported for encryption`)
    }
  }

  // Serializes message, checks the number of encryptions, and checks it reads back unchanged.
  async function expectRoundTrips(schema: string, tag: string | null, message: string,
                                  encryptions: number) {
    let ser = await newSerializer(schema, tag)
    let dekClient = fieldEncryptionExecutor.executor.client!
    const encrypt = jest.spyOn(Cryptor.prototype, 'encrypt')
    let bytes: Buffer
    try {
      bytes = await ser.serialize(topic, JSON.parse(message))
      // The local KMS also calls Cryptor.encrypt, with AES128_GCM, to wrap a new DEK.
      expect(encrypt.mock.contexts
        .filter(c => (c as Cryptor).dekFormat === DekFormat.AES256_GCM).length).toEqual(encryptions)
    } finally {
      encrypt.mockRestore()
    }
    let deserConfig: JsonDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new JsonDeserializer(ser.client!, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(JSON.parse(message))
  }

  it('rejects a tagged variant', async () => {
    await expectRejected('{"confluent:tags": ["PII"]}', '{"name": "alice"}')
  })
  it('rejects a nullable variant', async () => {
    // The nullable shape Flink emits for VARIANT
    await expectRejected('{"anyOf": [{"type": "null"}, {}], "confluent:tags": ["PII"]}',
      '{"ssn": "123-45-6789"}', '"123-45-6789"', '42', '[1]')
  })
  it('rejects a variant in a tagged object', async () => {
    await expectRejected(
      '{"type": "object", "confluent:tags": ["PII"], "properties": {"name": {"type": "string"}, "extra": {}}}',
      '{"name": "bob", "extra": {"ssn": "123-45-6789"}}')
  })
  it('rejects a variant in a tagged array', async () => {
    await expectRejected('{"type": "array", "confluent:tags": ["PII"], "items": {}}',
      '[{"ssn": "123-45-6789"}]')
  })
  it('rejects a variant in a combined schema', async () => {
    await expectRejected('{"anyOf": [{}, {"type": "string"}], "confluent:tags": ["PII"]}',
      '{"ssn": "123-45-6789"}')
  })
  it('rejects a variant with a not conjunct', async () => {
    // Neither conjunct gives a type, so the field is still a variant
    await expectRejected('{"allOf": [{}, {"not": {"type": "null"}}], "confluent:tags": ["PII"]}',
      '{"ssn": "123-45-6789"}')
  })
  it('passes a null variant', async () => {
    await expectRoundTrips(variantSchema('{"confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": null}', 0)
  })
  it('passes a variant with another tag', async () => {
    await expectRoundTrips(variantSchema('{"confluent:tags": ["PII"]}'), 'PII2',
      '{"id": "1", "profile": {"ssn": "123-45-6789"}}', 0)
  })
  it('encrypts an empty conjunct with a typed one', async () => {
    await expectRoundTrips(
      variantSchema('{"allOf": [{}, {"type": "string"}], "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts an empty conjunct by reference with a typed one', async () => {
    await expectRoundTrips(
      `{"type": "object", "definitions": {"Any": {}}, "properties": {"id": {"type": "string"},
        "profile": {"allOf": [{"$ref": "#/definitions/Any"}, {"type": "string"}],
        "confluent:tags": ["PII"]}}}`, 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('rejects a variant under an untagged rule', async () => {
    let ser = await newSerializer(variantSchema('{}'), null)
    await expect(ser.serialize(topic, {id: '1', profile: {ssn: '123-45-6789'}}))
      .rejects.toThrow('type ANY not supported for encryption')
  })
  it('untagged cel field transform skips a variant', async () => {
    let ser = await newSerializer(variantSchema('{}'), null, {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: 'typeName == "STRING" ? value + "-x" : value',
    })
    let bytes = await ser.serialize(topic, {id: '1', profile: {ssn: '123-45-6789'}})
    let deser = new JsonDeserializer(ser.client!, SerdeType.VALUE, {})
    expect(await deser.deserialize(topic, bytes))
      .toEqual({id: '1-x', profile: {ssn: '123-45-6789'}})
  })
  it('encrypts a string under a typeless string constraint', async () => {
    // A string keyword types a string value; any other value is rejected, unlike the reference
    const schema = '{"minLength": 3, "confluent:tags": ["PII"]}'
    await expectRoundTrips(variantSchema(schema), 'PII', '{"id": "1", "profile": "secret"}', 1)
    await expectRejected(schema, '{"ssn": "secret"}', '42', '["secret"]')
  })
  it('encrypts a string under a typeless format', async () => {
    const schema = '{"format": "email", "confluent:tags": ["PII"]}'
    await expectRoundTrips(variantSchema(schema), 'PII', '{"id": "1", "profile": "secret@x.io"}', 1)
    await expectRejected(schema, '42')
  })
  it('encrypts a string under a typeless pattern', async () => {
    await expectRoundTrips(variantSchema('{"pattern": "^s", "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string under a typeless maxLength', async () => {
    await expectRoundTrips(variantSchema('{"maxLength": 10, "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string under mixed typeless constraints', async () => {
    const schema = '{"minLength": 3, "minimum": 1, "confluent:tags": ["PII"]}'
    await expectRoundTrips(variantSchema(schema), 'PII', '{"id": "1", "profile": "secret"}', 1)
    await expectRejected(schema, '42')
  })
  it('rejects a string under a typeless array constraint', async () => {
    await expectRejected('{"minItems": 1, "confluent:tags": ["PII"]}', '"secret"')
  })
  it('rejects a non-object under typeless properties', async () => {
    await expectRejected(
      '{"properties": {"name": {"type": "string"}}, "confluent:tags": ["PII"]}', '"secret"')
  })
  it('encrypts a string with a not beside its type', async () => {
    await expectRoundTrips(variantSchema(
      '{"type": "string", "not": {"const": "x"}, "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string with an if beside its type', async () => {
    await expectRoundTrips(variantSchema('{"type": "string", "if": {"minLength": 1}, '
      + '"then": {"maxLength": 100}, "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string with a not conjunct', async () => {
    await expectRoundTrips(variantSchema(
      '{"allOf": [{"type": "string"}, {"not": {"const": "x"}}], "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string with an invalid not branch', async () => {
    await expectRoundTrips(variantSchema(
      '{"anyOf": [{"type": "string"}, {"not": {"type": "string"}}], "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string with a valid not branch', async () => {
    // A valid branch untyped for the value is skipped when another valid branch is concrete
    await expectRoundTrips(variantSchema(
      '{"anyOf": [{"type": "string"}, {"not": {"const": "x"}}], "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts an array with an itemless array branch', async () => {
    // A valid branch with nothing to walk is skipped when another valid branch is concrete
    await expectRoundTrips(variantSchema('{"anyOf": [{"type": "array", "items": {"type": "string"}}, '
      + '{"type": "array"}], "confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": ["secret"]}', 1)
  })
  it('encrypts an array with a constraint-only branch', async () => {
    await expectRoundTrips(variantSchema('{"anyOf": [{"type": "array", "items": {"type": "string"}}, '
      + '{"minItems": 1}], "confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": ["secret"]}', 1)
  })
  it('encrypts a string with an invalid object branch', async () => {
    await expectRoundTrips(variantSchema('{"anyOf": [{"type": "string"}, {"type": "object"}], '
      + '"confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": "secret"}', 1)
  })
  it('rejects a string with an empty branch', async () => {
    // An explicit {} branch is not skipped, as in the reference
    await expectRejected('{"anyOf": [{"type": "string"}, {}], "confluent:tags": ["PII"]}', '"secret"')
  })
  it('encrypts a string with a nested conjunct with nothing to walk', async () => {
    // A combined schema is concrete only if one of its subschemas is
    await expectRoundTrips(variantSchema('{"allOf": [{"type": "string"}, {"allOf": [{"not": '
      + '{"const": "x"}}, {"minItems": 1}]}], "confluent:tags": ["PII"]}'), 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string with a self-referencing conjunct', async () => {
    await expectRoundTrips(`{"type": "object", "definitions": {"r": {"allOf": [{"$ref": "#/definitions/r"}]}},
      "properties": {"id": {"type": "string"}, "profile": {"allOf": [{"type": "string"},
      {"$ref": "#/definitions/r"}], "confluent:tags": ["PII"]}}}`, 'PII',
      '{"id": "1", "profile": "secret"}', 1)
  })
  it('rejects an object with a nested empty branch', async () => {
    // An empty schema nested in a branch is still reached
    await expectRejected('{"anyOf": [{"type": "object", "properties": {"label": {"type": "string"}}}, '
      + '{"anyOf": [{}, {"not": {"type": "null"}}]}], "confluent:tags": ["PII"]}',
      '{"label": "public", "ssn": "123-45-6789"}')
  })
  it('rejects a string with a nested empty conjunct', async () => {
    await expectRejected('{"allOf": [{"type": "string"}, {"allOf": [{}]}], "confluent:tags": ["PII"]}',
      '"secret"')
  })
  it('rejects an object with an empty branch', async () => {
    await expectRejected('{"anyOf": [{"type": "object", "properties": {"label": {"type": "string"}}}, {}], '
      + '"confluent:tags": ["PII"]}', '{"label": "public", "ssn": "123-45-6789"}')
  })
  it('encrypts own items beside a constraint-only conjunct', async () => {
    // The node's own items count as concrete, so the constraint is skipped and the items walked
    await expectRoundTrips(variantSchema('{"type": "array", "items": {"type": "string"}, '
      + '"allOf": [{"minItems": 1}], "confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": ["secret"]}', 1)
  })
  it('encrypts own items beside a constraint-only branch', async () => {
    await expectRoundTrips(variantSchema('{"type": "array", "items": {"type": "string"}, '
      + '"anyOf": [{"minItems": 1}], "confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": ["secret"]}', 1)
  })
  it('encrypts own properties beside a constraint-only branch under an untagged rule', async () => {
    await expectRoundTrips(variantSchema('{"type": "object", "anyOf": [{"required": ["pin"]}], '
      + '"properties": {"pin": {"type": "string"}}}'), null, '{"id": "1", "profile": {"pin": "secret"}}', 2)
  })
  it('rejects own items beside an empty conjunct', async () => {
    await expectRejected('{"type": "array", "items": {"type": "string"}, "allOf": [{}], '
      + '"confluent:tags": ["PII"]}', '["secret"]')
  })
  it('encrypts a string beside own properties it does not fit', async () => {
    // Own properties count only for an object value, so the minLength conjunct types the string
    await expectRoundTrips(variantSchema('{"allOf": [{"minLength": 1}], "properties": {"x": '
      + '{"type": "string"}}, "confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": "secret"}', 1)
  })
  it('encrypts a string beside own items it does not fit', async () => {
    await expectRoundTrips(variantSchema('{"anyOf": [{"minLength": 1}], "items": {"type": "string"}, '
      + '"confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": "secret"}', 1)
  })
  it('cel field transform sees a string under a typeless string constraint', async () => {
    let ser = await newSerializer(variantSchema('{"minLength": 3, "confluent:tags": ["PII"]}'), null, {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      tags: ['PII'],
      expr: 'value + "-x"',
    })
    let deser = new JsonDeserializer(ser.client!, SerdeType.VALUE, {})
    let bytes = await ser.serialize(topic, {id: '1', profile: 'secret'})
    expect(await deser.deserialize(topic, bytes)).toEqual({id: '1', profile: 'secret-x'})
    bytes = await ser.serialize(topic, {id: '1', profile: {ssn: 'secret'}})
    expect(await deser.deserialize(topic, bytes)).toEqual({id: '1', profile: {ssn: 'secret'}})
  })
  it('rejects a typeless array constraint', async () => {
    await expectRejected('{"minItems": 1, "confluent:tags": ["PII"]}', '["secret"]')
  })
  it('encrypts a tagged property of a typeless container', async () => {
    await expectRoundTrips(variantSchema(
      '{"properties": {"name": {"type": "string", "confluent:tags": ["PII"]}}}'), 'PII',
      '{"id": "1", "profile": {"name": "secret"}}', 1)
  })
  it('encrypts a typeless constraint conjunct with a typed one', async () => {
    await expectRoundTrips(
      variantSchema('{"allOf": [{"minLength": 3}, {"type": "string"}], "confluent:tags": ["PII"]}'),
      'PII', '{"id": "1", "profile": "secret"}', 1)
  })
  it('rejects an array without items', async () => {
    // No items schema is the same as items: {}
    const schema = '{"type": "array", "confluent:tags": ["PII"]}'
    await expectRejected(schema, '["secret"]')
    await expectRoundTrips(variantSchema(schema), 'PII', '{"id": "1", "profile": []}', 0)
  })
  it('rejects a tagged tuple', async () => {
    // A tuple is not walked: a tagged one is handed to the rule whole, as the reference does
    await expectRejectedAs('ARRAY',
      '{"type": "array", "items": [{"type": "string"}, {"type": "string"}], "confluent:tags": ["PII"]}',
      '["Ada", "Lovelace"]')
  })
  it('rejects a tagged prefixItems tuple', async () => {
    let ser = await newSerializer(`{"$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object", "properties": {"id": {"type": "string"}, "profile": {"type": "array",
      "prefixItems": [{"type": "string"}], "confluent:tags": ["PII"]}}}`, 'PII')
    await expect(ser.serialize(topic, {id: '1', profile: ['secret']}))
      .rejects.toThrow('type ARRAY not supported for encryption')
  })
  it('passes an empty tagged tuple', async () => {
    await expectRoundTrips(variantSchema('{"type": "array", "items": [{"type": "string"}], '
      + '"confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": []}', 0)
  })
  it('leaves an untagged tuple unchanged', async () => {
    await expectRoundTrips(variantSchema('{"type": "array", "items": [{"type": "array", '
      + '"items": {"type": "string"}}, {}, {"type": "object"}]}'), 'PII',
      '{"id": "1", "profile": [["a", "b"], null, {"k": 1}]}', 0)
  })
  it('rejects an object without properties', async () => {
    // No property is declared to walk, so the object is rejected whole
    const schema = '{"type": "object", "confluent:tags": ["PII"]}'
    await expectRejectedAs('MAP', schema, '{"ssn": "secret"}')
    await expectRoundTrips(variantSchema(schema), 'PII', '{"id": "1", "profile": {}}', 0)
  })
  it('rejects a map of strings', async () => {
    await expectRejectedAs('MAP',
      '{"type": "object", "additionalProperties": {"type": "string"}, "confluent:tags": ["PII"]}',
      '{"k": "secret"}')
  })
  it('encrypts an array with a constraint-only conjunct', async () => {
    // A conjunct with only a constraint is skipped when another declares the items
    await expectRoundTrips(variantSchema('{"allOf": [{"type": "array", "items": {"type": "string"}}, '
      + '{"minItems": 1}], "confluent:tags": ["PII"]}'), 'PII', '{"id": "1", "profile": ["secret"]}', 1)
  })
  it('encrypts an object with a constraint-only conjunct', async () => {
    // A conjunct with only a constraint is skipped when another declares the properties. The
    // tag is on street too: a tag on an object does not reach its string properties here.
    await expectRoundTrips(`{"type": "object", "definitions": {"Address": {"type": "object",
        "properties": {"street": {"type": "string", "confluent:tags": ["PII"]}}}},
        "properties": {"id": {"type": "string"},
        "profile": {"allOf": [{"$ref": "#/definitions/Address"}, {"required": ["street"]}],
        "confluent:tags": ["PII"]}}}`, 'PII', '{"id": "1", "profile": {"street": "secret"}}', 1)
  })
  it('untagged cel field transform skips a free-form object', async () => {
    let ser = await newSerializer(variantSchema('{"type": "object"}'), null, {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: 'typeName == "STRING" ? value + "-x" : value',
    })
    let bytes = await ser.serialize(topic, {id: '1', profile: {ssn: 'secret'}})
    let deser = new JsonDeserializer(ser.client!, SerdeType.VALUE, {})
    expect(await deser.deserialize(topic, bytes)).toEqual({id: '1-x', profile: {ssn: 'secret'}})
  })
})

describe('RecordNameStrategy', () => {
  it('serialization with RecordNameStrategy', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.RECORD,
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = tagRecord({
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }, 'my-custom-subject')
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: JsonDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.RECORD
    }
    const deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
})

describe('JsonSerdeWithAssociatedNameStrategy', () => {
  it('serializes and deserializes with associated name strategy', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'JSON', schema: demoSchema }
    const id = await client.register('my-custom-subject', info, false)
    expect(id).toBeGreaterThan(0)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: '-',
      resourceId: 'lkc-123:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-custom-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: JsonDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    await client.deleteAssociations('lkc-123:topic1', 'topic', ['value'], true)
  })

  it('falls back to topic name strategy when no association found', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'JSON', schema: demoSchema }
    const id = await client.register('topic1-value', info, false)
    expect(id).toBeGreaterThan(0)

    // No association created - should fall back to TopicNameStrategy
    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    const bytes = await ser.serialize(topic, obj)

    const deser = new JsonDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('throws error when no association found and fallback is NONE', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'JSON', schema: demoSchema }
    const id = await client.register('topic1-value', info, false)
    expect(id).toBeGreaterThan(0)

    // No association created, and fallback is NONE - should error
    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [FALLBACK_TYPE]: 'NONE' }
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    await expect(ser.serialize(topic, obj)).rejects.toThrow()
  })

  it('uses kafka cluster id as namespace when configured', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'JSON', schema: demoSchema }
    const id = await client.register('my-custom-subject', info, false)
    expect(id).toBeGreaterThan(0)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: 'lkc-my-cluster',
      resourceId: 'lkc-my-cluster:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-custom-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [KAFKA_CLUSTER_ID]: 'lkc-my-cluster' }
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: JsonDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [KAFKA_CLUSTER_ID]: 'lkc-my-cluster' }
    }
    const deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    await client.deleteAssociations('lkc-my-cluster:topic1', 'topic', ['value'], true)
  })

  it('serializes and deserializes correctly across multiple calls with caching', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'JSON', schema: demoSchema }
    const id = await client.register('my-cached-subject', info, false)
    expect(id).toBeGreaterThan(0)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: '-',
      resourceId: 'lkc-123:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-cached-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }

    const deserConfig: JsonDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)

    // Serialize multiple times - should use cache after first call
    for (let i = 0; i < 5; i++) {
      const bytes = await ser.serialize(topic, obj)
      const obj2 = await deser.deserialize(topic, bytes)
      expect(obj2).toEqual(obj)
    }

    await client.deleteAssociations('lkc-123:topic1', 'topic', ['value'], true)
  })
})

describe('JsonSerdeWithCustomSubjectNameStrategy', () => {
  it('invokes a user-supplied subjectNameStrategy function', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const customSubject = 'my-custom-subject'
    const info: SchemaInfo = { schemaType: 'JSON', schema: demoSchema }
    const id = await client.register(customSubject, info, false)
    expect(id).toBeGreaterThan(0)

    let invocations = 0
    const serConfig: JsonSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategy: (_topic, _serdeType) => {
        invocations++
        return customSubject
      }
    }
    const ser = new JsonSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([0, 0, 0, 1]).toString('base64')
    }
    const bytes = await ser.serialize(topic, obj)
    expect(invocations).toBeGreaterThan(0)

    const deserConfig: JsonDeserializerConfig = {
      subjectNameStrategy: (_topic, _serdeType) => customSubject
    }
    const deser = new JsonDeserializer(client, SerdeType.VALUE, deserConfig)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    await client.deleteSubject(customSubject, false)
    await client.deleteSubject(customSubject, true)
  })

  // An enumeration is typed by its values, and JSON Schema does not require it to declare a
  // type as well - {"enum": ["a", "b"]} is the ordinary form. Read as a typeless node it came
  // out FieldType.NULL, which the transform walk has no case for, so a field rule was never
  // charged against such a field at all. The JVM client answers ENUM and does walk it.
  it('types an enum without a declared type as ENUM', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let registry = new RuleRegistry()
    registry.registerExecutor(new RecordingFieldExecutor())
    let ser = new JsonSerializer(client, SerdeType.VALUE, {useLatestVersion: true}, registry)

    let rule: Rule = {
      name: 'test-recording',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'RECORDING_FIELD',
      expr: ''
    }
    let info: SchemaInfo = {
      schemaType: 'JSON',
      schema: JSON.stringify({
        type: 'object',
        properties: {
          code: {enum: ['a', 'b']},
          label: {type: 'string'},
          size: {const: 3}
        }
      }),
      ruleSet: {domainRules: [rule]}
    }
    await client.register(subject, info, false)

    recordedTypes.clear()
    await ser.serialize(topic, {code: 'a', label: 'hi', size: 3})

    expect(recordedTypes.get('code')).toEqual(FieldType.ENUM)
    expect(recordedTypes.get('size')).toEqual(FieldType.ENUM)
    expect(recordedTypes.get('label')).toEqual(FieldType.STRING)
  })
})
