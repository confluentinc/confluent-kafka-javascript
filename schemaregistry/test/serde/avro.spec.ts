import {afterEach, describe, expect, it, jest} from '@jest/globals';
import {ClientConfig} from "../../rest-service";
import {
  AvroDeserializer,
  AvroDeserializerConfig,
  AvroSerializer,
  AvroSerializerConfig
} from "../../serde/avro";
import {
  FALLBACK_TYPE,
  HeaderSchemaIdSerializer,
  KAFKA_CLUSTER_ID,
  SerdeType,
  SerializationError,
  Serializer,
  SubjectNameStrategyType
} from "../../serde/serde";
import {
  AssociationCreateOrUpdateRequest,
  Client,
  LifecyclePolicy,
  Rule,
  RuleMode,
  RuleSet,
  SchemaInfo,
  SchemaRegistryClient
} from "../../schemaregistry-client";
import {LocalKmsDriver} from "../../rules/encryption/localkms/local-driver";
import {
  Clock,
  Cryptor,
  DekFormat,
  EncryptionExecutor,
  FieldEncryptionExecutor
} from "../../rules/encryption/encrypt-executor";
import {Variant, VariantType, parseJson} from "../../confluent/type/variant-utils";
import {GcpKmsDriver} from "../../rules/encryption/gcpkms/gcp-driver";
import {AwsKmsDriver} from "../../rules/encryption/awskms/aws-driver";
import {AzureKmsDriver} from "../../rules/encryption/azurekms/azure-driver";
import {HcVaultDriver} from "../../rules/encryption/hcvault/hcvault-driver";
import {JsonataExecutor} from "@confluentinc/schemaregistry/rules/jsonata/jsonata-executor";
import stringify from "json-stringify-deterministic";
import {RuleRegistry} from "@confluentinc/schemaregistry/serde/rule-registry";
import {clearKmsClients} from "@confluentinc/schemaregistry/rules/encryption/kms-registry";
import {CelExecutor} from "../../rules/cel/cel-executor";
import {CelFieldExecutor} from "../../rules/cel/cel-field-executor";

const rootSchema = `
{
  "name": "NestedTestRecord",
  "type": "record",
  "fields": [
    {
      "name": "otherField",
      "type": "DemoSchema"
    }
  ]
}
`
const demoSchema = `
{
  "name": "DemoSchema",
  "type": "record",
  "fields": [
    {
      "name": "intField",
      "type": "int"
    },
    {
      "name": "doubleField",
      "type": "double"
    },
    {
      "name": "stringField",
      "type": "string",
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "boolField",
      "type": "boolean"
    },
    {
      "name": "bytesField",
      "type": "bytes",
      "confluent:tags": [ "PII" ]
    }
  ]
}
`
const demoSchemaWithMissing = `
{
  "name": "DemoSchema",
  "type": "record",
  "fields": [
    {
      "name": "intField",
      "type": "int"
    },
    {
      "name": "doubleField",
      "type": "double"
    },
    {
      "name": "stringField",
      "type": "string",
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "boolField",
      "type": "boolean"
    },
    {
      "name": "bytesField",
      "type": "bytes",
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "missing",
      "type": ["null", "string"],
      "default": null
    }
  ]
}
`
const nameSchema = `
{
  "type": "record",
  "namespace": "examples",
  "name": "NameSchema",
  "fields": [
    { "name": "fullName", "type": "string" },
    { "name": "lastName", "type": "string" }
  ],
  "version": "1"
}
`
const demoSchemaSingleTag = `
{
  "name": "DemoSchema",
  "type": "record",
  "fields": [
    {
      "name": "intField",
      "type": "int"
    },
    {
      "name": "doubleField",
      "type": "double"
    },
    {
      "name": "stringField",
      "type": "string",
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "boolField",
      "type": "boolean"
    },
    {
      "name": "bytesField",
      "type": "bytes"
    }
  ]
}
`
const demoSchemaWithLogicalType = `
{
  "name": "DemoSchema",
  "type": "record",
  "fields": [
    {
      "name": "intField",
      "type": "int"
    },
    {
      "name": "doubleField",
      "type": "double"
    },
    {
      "name": "stringField",
      "type": {
        "type": "string",
        "logicalType": "uuid"
      },
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "boolField",
      "type": "boolean"
    },
    {
      "name": "bytesField",
      "type": "bytes",
      "confluent:tags": [ "PII" ]
    }
  ]
}
`
const rootPointerSchema = `
{
  "name": "NestedTestPointerRecord",
  "type": "record",
  "fields": [
  {
    "name": "otherField",
    "type": ["null", "DemoSchema"]
  }
]
}
`
const f1Schema = `
{
  "name": "F1Schema",
  "type": "record",
  "fields": [
    {
      "name": "f1",
      "type": "string",
      "confluent:tags": [ "PII" ]
    }
  ]
}
`
const demoSchemaWithUnion = `
{
  "name": "DemoSchemaWithUnion",
  "type": "record",
  "fields": [
    {
      "name": "intField",
      "type": "int"
    },
    {
      "name": "doubleField",
      "type": "double"
    },
    {
      "name": "stringField",
      "type": ["null", "string"],
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "boolField",
      "type": "boolean"
    },
    {
      "name": "bytesField",
      "type": ["null", "bytes"],
      "confluent:tags": [ "PII" ]
    }
  ]
}
`
const schemaEvolution1 = `
{
  "name": "SchemaEvolution",
  "type": "record",
  "fields": [
    {
      "name": "fieldToDelete",
      "type": "string"
    }
  ]
}
`
const schemaEvolution2 = `
{
  "name": "SchemaEvolution",
  "type": "record",
  "fields": [
    {
      "name": "newOptionalField",
      "type": ["string", "null"],
      "default": "optional"
    }
  ]
}
`
const complexSchema = `
{
  "name": "ComplexSchema",
  "type": "record",
  "fields": [
    {
      "name": "arrayField",
      "type": {
        "type": "array",
        "items": "string"
       },
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "mapField",
      "type": {
        "type": "map",
        "values": "string"
       },
      "confluent:tags": [ "PII" ]
    },
    {
      "name": "unionField",
      "type": ["null", "string"],
      "confluent:tags": [ "PII" ]
    }
  ]
}
`
const unionFieldSchema = `
{
  "type": "record",
    "name": "UnionTest",
    "namespace": "test",
    "fields": [
    {
      "name": "color",
      "type": [
        "string",
        {
          "type": "enum",
          "name": "Color",
          "symbols": [
            "RED",
            "BLUE"
          ]
        }
      ],
      "default": "BLUE"

    }
  ],
  "version": "1"
}`;

const complexNestedSchema = `
{
  "type": "record",
    "name": "UnionTest",
    "namespace": "test",
    "fields": [
    {
      "name": "emails",
      "type": [
        "null",
        {
          "type": "array",
          "items": {
            "type": "record",
            "name": "Email",
            "fields": [
              {
                "name": "email",
                "type": [
                  "null",
                  "string"
                ],
                "doc": "Email address",
                "default": null,
                "confluent:tags": [
                  "PII"
                ]
              }
            ]
          }
        }
      ],
      "doc": "Communication Email",
      "default": null
    }
  ]
}`;

const wrappedUnionSchema = `{
  "fields": [
    {
      "name": "id",
      "type": "int"
    },
    {
      "name": "result",
      "type": [
        "null",
        {
          "fields": [
            {
              "name": "code",
              "type": "int"
            },
            {
              "confluent:tags": [
                "PII"
              ],
              "name": "secret",
              "type": [
                "null",
                "string"
              ]
            }
          ],
          "name": "Data",
          "type": "record"
        },
        {
          "fields": [
            {
              "name": "code",
              "type": "int"
            },
            {
              "name": "reason",
              "type": [
                "null",
                "string"
              ]
            }
          ],
          "name": "Error",
          "type": "record"
        }
      ]
    }
  ],
  "name": "Result",
  "namespace": "com.acme",
  "type": "record"
}`;

class FakeClock extends Clock {
  fixedNow: number = 0

  override now() {
    return this.fixedNow
  }
}

const encryptionExecutor = EncryptionExecutor.registerWithClock(new FakeClock())
const fieldEncryptionExecutor = FieldEncryptionExecutor.registerWithClock(new FakeClock())
CelExecutor.register()
CelFieldExecutor.register()
JsonataExecutor.register()
AwsKmsDriver.register()
AzureKmsDriver.register()
GcpKmsDriver.register()
HcVaultDriver.register()
LocalKmsDriver.register()

//const baseURL = 'http://localhost:8081'
const baseURL = 'mock://'

const topic = 'topic1'
const subject = topic + '-value'

describe('AvroSerializer', () => {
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
    let ser = new AvroSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})
    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('bad serialization', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {useLatestVersion: true})
    let info = {
      schemaType: 'AVRO',
      schema: nameSchema
    }
    await client.register(subject, info, false)
    try {
      await ser.serialize(topic, { lastName: "lastName" })
    } catch (err) {
      expect(err).toBeInstanceOf(SerializationError)
    }
  })
  it('guid in header', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE,
      {autoRegisterSchemas: true, schemaIdSerializer: HeaderSchemaIdSerializer})
    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let headers = {}
    let bytes = await ser.serialize(topic, obj, headers)

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes, headers)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('serialize bytes', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})

    let obj = Buffer.from([0x02, 0x03, 0x04])
    let bytes = await ser.serialize(topic, obj)
    expect(bytes).toEqual(Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04]));

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj);
  })
  it('serialize nested', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})

    let nested = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let obj = {
      otherField: nested
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.otherField.intField).toEqual(nested.intField);
    expect(obj2.otherField.doubleField).toBeCloseTo(nested.doubleField, 0.001);
    expect(obj2.otherField.stringField).toEqual(nested.stringField);
    expect(obj2.otherField.boolField).toEqual(nested.boolField);
    expect(obj2.otherField.bytesField).toEqual(nested.bytesField);
  })
  it('serialize reference', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {useLatestVersion: true})

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
    }
    await client.register('demo-value', info, false)

    info = {
      schemaType: 'AVRO',
      schema: rootPointerSchema,
      references: [{
        name: 'DemoSchema',
        subject: 'demo-value',
        version: 1
      }]
    }
    await client.register(subject, info, false)

    let nested = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let obj = {
      otherField: nested
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.otherField.intField).toEqual(nested.intField);
    expect(obj2.otherField.doubleField).toBeCloseTo(nested.doubleField, 0.001);
    expect(obj2.otherField.stringField).toEqual(nested.stringField);
    expect(obj2.otherField.boolField).toEqual(nested.boolField);
    expect(obj2.otherField.bytesField).toEqual(nested.bytesField);
  })
  it('field with union with non-applicable rule', async () => {
    const conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    };
    const client = SchemaRegistryClient.newClient(conf)
    const serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    };
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig);
    const dekClient = fieldEncryptionExecutor.executor.client!;

    const encRule: Rule = {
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
    };
    const ruleSet: RuleSet = {
      domainRules: [encRule]
    };

    const info = {
      schemaType: 'AVRO',
      schema: unionFieldSchema,
      ruleSet
    };

    await client.register(subject, info, false);

    const obj = {
      color: {"test.Color": "BLUE"}
    };
    const bytes = await ser.serialize(topic, obj);

    const deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    };
    const deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig);
    fieldEncryptionExecutor.executor.client = dekClient;
    const obj2 = await deser.deserialize(topic, bytes);
    expect(obj2.color).toEqual(obj.color);
  })
  it('serialize reference', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {useLatestVersion: true})

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
    }
    await client.register('demo-value', info, false)

    info = {
      schemaType: 'AVRO',
      schema: rootPointerSchema,
      references: [{
        name: 'DemoSchema',
        subject: 'demo-value',
        version: 1
      }]
    }
    await client.register(subject, info, false)

    let nested = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let obj = {
      otherField: nested
    }
    let bytes = await ser.serialize(topic, obj)

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.otherField.intField).toEqual(nested.intField);
    expect(obj2.otherField.doubleField).toBeCloseTo(nested.doubleField, 0.001);
    expect(obj2.otherField.stringField).toEqual(nested.stringField);
    expect(obj2.otherField.boolField).toEqual(nested.boolField);
    expect(obj2.otherField.bytesField).toEqual(nested.bytesField);
  })
  it('serialize union with references', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {useLatestVersion: true})

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
    }
    await client.register('demo-value', info, false)

    info = {
      schemaType: 'AVRO',
      schema: complexSchema,
    }
    await client.register('complex-value', info, false)

    info = {
      schemaType: 'AVRO',
      schema: '[ "DemoSchema", "ComplexSchema" ]',
      references: [
        {
          name: 'DemoSchema',
          subject: 'demo-value',
          version: 1
        },
        {
          name: 'ComplexSchema',
          subject: 'complex-value',
          version: 1
        }]
    }
    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    // need to wrap union
    let union = { DemoSchema: obj }
    let bytes = await ser.serialize(topic, union)

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let union2 = await deser.deserialize(topic, bytes)

    // need to unwrap union
    let obj2 = union2.DemoSchema

    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('schema evolution', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new AvroSerializer(client, SerdeType.VALUE, {useLatestVersion: true})

    let obj = {
      fieldToDelete: "bye",
    }
    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: schemaEvolution1,
    }

    await client.register(subject, info, false)

    let bytes = await ser.serialize(topic, obj)

    info = {
      schemaType: 'AVRO',
      schema: schemaEvolution2,
    }

    await client.register(subject, info, false)

    client.clearLatestCaches()
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {useLatestVersion: true})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.fieldToDelete).toEqual(undefined);
    expect(obj2.newOptionalField).toEqual("optional");
  })
  it('cel condition', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.WRITE,
      type: 'CEL',
      expr: "message.stringField == 'hi'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel condition fail', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.WRITE,
      type: 'CEL',
      expr: "message.stringField != 'hi'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    try {
      await ser.serialize(topic, obj)
      expect(true).toBe(false)
    } catch (err) {
      expect(err).toBeInstanceOf(SerializationError)
    }
  })
  it('cel condition ignore fail', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.WRITE,
      type: 'CEL',
      expr: "message.stringField != 'hi'",
      onFailure: 'NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel field transform', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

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
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual('hi-suffix');
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel field transform missing prop', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'CEL_FIELD',
      expr: "name == 'stringField' ; value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchemaWithMissing,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual('hi-suffix-suffix');
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel field complex transform', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "typeName == 'STRING' ; value + '-suffix'",
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: complexSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      arrayField: [ 'hello' ],
      mapField: { 'key': 'world' },
      unionField: 'bye',
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.arrayField).toEqual([ 'hello-suffix' ]);
    expect(obj2.mapField).toEqual({ 'key': 'world-suffix' });
    expect(obj2.unionField).toEqual('bye-suffix');
  })
  it('cel field complex transform with null', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "typeName == 'STRING' ; value + '-suffix'",
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: complexSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      arrayField: [ 'hello' ],
      mapField: { 'key': 'world' },
      unionField: null,
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.arrayField).toEqual([ 'hello-suffix' ]);
    expect(obj2.mapField).toEqual({ 'key': 'world-suffix' });
    expect(obj2.unionField).toEqual(null);
  })
  it('cel field condition', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "name == 'stringField' ; value == 'hi'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('cel field condition fail', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    let encRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "name == 'stringField' ; value != 'hi'"
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    try {
      await ser.serialize(topic, obj)
      expect(true).toBe(false)
    } catch (err) {
      expect(err).toBeInstanceOf(SerializationError)
    }
  })

  const decimalSchema = `
{
  "name": "DecSchema",
  "type": "record",
  "fields": [
    {
      "name": "decField",
      "type": { "type": "bytes", "logicalType": "decimal", "precision": 10, "scale": 2 }
    }
  ]
}
`
  const tsSchema = `
{
  "name": "TsSchema",
  "type": "record",
  "fields": [
    {
      "name": "tsField",
      "type": { "type": "long", "logicalType": "timestamp-millis" }
    }
  ]
}
`

  it('cel decimal passes', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.gt(decimal(message.decField), decimal("10.00"))'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    // 12.34 = unscaled 1234 = 0x04D2
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.decField).toEqual(obj.decField)
  })

  it('cel decimal fails', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.lt(decimal(message.decField), decimal("10.00"))'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    try {
      await ser.serialize(topic, obj)
      expect(true).toBe(false)
    } catch (err) {
      expect(err).toBeInstanceOf(SerializationError)
    }
  })

  it('cel decimal needs no constructor', async () => {
    // Cross-client parity: an Avro `decimal` logical type is usable as a Decimal with no
    // decimal(...) call, and the wrapped form keeps working alongside it. wrapAvroForCel applies
    // the schema's scale and produces a confluent.type.Decimal, which is this client's in-CEL
    // decimal representation, so decimals.* accept it directly.
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    // 12.34 = unscaled 1234 = 0x04D2 at the schema's scale of 2.
    const obj = { decField: Buffer.from([0x04, 0xD2]) }
    const check = async (expr: string) => {
      let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
      let encRule: Rule = {
        name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL', expr
      }
      let info: SchemaInfo = {
        schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] }
      }
      await client.register(subject, info, false)
      let bytes = await ser.serialize(topic, obj)
      expect((await deser.deserialize(topic, bytes)).decField).toEqual(obj.decField)
    }

    // Bare: no constructor call on the field.
    await check('decimals.eq(message.decField, decimal("12.34"))')
    await check('decimals.gt(message.decField, decimal("10.00"))')
    // The wrapped form must keep working (decimal(...) re-entry).
    await check('decimals.eq(decimal(message.decField), decimal("12.34"))')
    // `==` is numeric on it: 12.34 equals 12.340 despite the differing scale.
    await check('message.decField == decimal("12.340")')
    // The schema's scale is applied, not guessed: as scale 0 this would be 1234.
    await check('decimals.lt(message.decField, decimal("100"))')
    // Negative control: a false comparison must fail.
    await expect(check('decimals.gt(message.decField, decimal("100"))'))
      .rejects.toThrow(SerializationError)
  })

  it('cel condition that errors fails closed', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // CEL hands evaluation errors back as values rather than throwing them. An error is not
    // `false`, so an unwrapped one would sail past the CONDITION check and the rule would
    // pass vacuously - a rule that cannot be evaluated must fail, as it does on the JVM.
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'message.noSuchField == "x"'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    await expect(ser.serialize(topic, obj)).rejects.toThrow(SerializationError)
  })

  it('cel condition that divides by zero fails closed', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // A function that raises, rather than a missing binding: same fail-closed requirement.
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.eq(decimals.div(decimal(message.decField), decimal("0")), decimal("1"))'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    await expect(ser.serialize(topic, obj)).rejects.toThrow(SerializationError)
  })

  it('cel transform that errors fails closed', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // An unwrapped error would be assigned as the message itself.
    let encRule: Rule = {
      name: 'test-cel', kind: 'TRANSFORM', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'message.noSuchField'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    await expect(ser.serialize(topic, obj)).rejects.toThrow(SerializationError)
  })

  it('cel guard that errors skips the body', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // The guard decides applicability, so an erroring one means "not applicable" and the
    // body - which would fail - is never evaluated. Matches the JVM client.
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'message.noSuchField == "x" ; false'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.decField).toEqual(obj.decField)
  })

  it('cel decimal arithmetic', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.eq(decimals.add(decimal(message.decField), decimal("1.66")), decimal("14.00"))'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.decField).toEqual(obj.decField)
  })

  it('cel decimal string', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'string(decimal(message.decField)) == "12.34"'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.decField).toEqual(obj.decField)
  })

  it('cel field decimal value is scaled', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // The field rule's `value` binding must be the scaled decimal (12.34), not the unscaled
    // integer (1234); string(decimal(value)) distinguishes them.
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL_FIELD',
      expr: 'name == "decField" ; string(decimal(value)) == "12.34"'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.decField).toEqual(obj.decField)
  })

  it('cel field decimal transform requantizes', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // 12.34 * 2.0 = 24.680 (scale 3); the schema is scale 2, so the returned decimal must be
    // re-quantized and written back as 24.68 (unscaled 2468 = 0x09A4), not 246.80.
    let encRule: Rule = {
      name: 'test-cel', kind: 'TRANSFORM', mode: RuleMode.WRITE, type: 'CEL_FIELD',
      expr: 'name == "decField" ; decimals.mul(decimal(value), decimal("2.0"))'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: decimalSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { decField: Buffer.from([0x04, 0xD2]) }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.decField).toEqual(Buffer.from([0x09, 0xA4]))
  })

  it('cel timestamp millis passes', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'timestamp(message.tsField) < now'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: tsSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { tsField: 1577836800000 } // 2020-01-01 UTC
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.tsField).toEqual(obj.tsField)
  })

  it('cel timestamp millis needs no constructor', async () => {
    // Cross-client parity: an Avro timestamp logical type is usable as a timestamp with no
    // constructor call at all. wrapAvroForCel converts it to a google.protobuf.Timestamp, which
    // is this client's in-CEL timestamp representation, so it is comparable against `now` and
    // carries the timestamp accessors. Every one of the seven clients has this test; the
    // constructor is only needed for a plain numeric field whose unit the schema can't supply.
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    const check = async (expr: string, tsField: number) => {
      let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
      let encRule: Rule = {
        name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL', expr
      }
      let info: SchemaInfo = { schemaType: 'AVRO', schema: tsSchema, ruleSet: { domainRules: [encRule] } }
      await client.register(subject, info, false)
      let bytes = await ser.serialize(topic, { tsField })
      let obj2 = await deser.deserialize(topic, bytes)
      expect(obj2.tsField).toEqual(tsField)
    }

    // Bare comparison against `now`.
    await check('message.tsField < now', 1577836800000) // 2020-01-01 UTC
    // The schema's millis unit is applied, not guessed, and the accessors work directly.
    await check('message.tsField == timestamp("2023-11-14T22:13:20.123Z")', 1700000000123)
    await check('message.tsField.getFullYear() == 2023', 1700000000123)
    // Negative control: a future value must fail, so the comparison really happens.
    await expect(check('message.tsField < now', 4102444800000)) // 2100-01-01 UTC
      .rejects.toThrow(SerializationError)
  })

  it('cel timestamp millis fails', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'timestamp(message.tsField) > now'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: tsSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { tsField: 1577836800000 } // 2020-01-01 UTC
    try {
      await ser.serialize(topic, obj)
      expect(true).toBe(false)
    } catch (err) {
      expect(err).toBeInstanceOf(SerializationError)
    }
  })

  it('cel field timestamp value is a timestamp', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // The field rule's `value` binding must be a self-describing timestamp, so the 1-arg
    // timestamp(value) works (no unit literal).
    let encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL_FIELD',
      expr: 'name == "tsField" ; timestamp(value) < now'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: tsSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { tsField: 1577836800000 }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.tsField).toEqual(obj.tsField)
  })

  it('cel field timestamp transform', async () => {
    let client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    let ser = new AvroSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    // A field rule returning a Timestamp must re-encode to the field's epoch unit (millis).
    let encRule: Rule = {
      name: 'test-cel', kind: 'TRANSFORM', mode: RuleMode.WRITE, type: 'CEL_FIELD',
      expr: 'name == "tsField" ; timestamp(value)'
    }
    let info: SchemaInfo = { schemaType: 'AVRO', schema: tsSchema, ruleSet: { domainRules: [encRule] } }
    await client.register(subject, info, false)
    let obj = { tsField: 1577836800000 }
    let bytes = await ser.serialize(topic, obj)
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.tsField).toEqual(1577836800000)
  })

  it('basic encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([1, 2])

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);

    let registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    registry.registerOverride({type: 'ENCRYPT', disabled: true})
    deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.stringField).not.toEqual("hi");
    expect(obj2.bytesField).not.toEqual(Buffer.from([1, 2]));

    clearKmsClients()
    registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    deser = new AvroDeserializer(client, SerdeType.VALUE, {}, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.stringField).not.toEqual("hi");
    expect(obj2.bytesField).not.toEqual(Buffer.from([1, 2]));
  })
  it('payload encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    encryptionExecutor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('encryption with alternate keks', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret',
        'encrypt.alternate.kms.key.ids': 'mykey2,mykey3'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    encryptionExecutor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('deterministic encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
        'encrypt.dek.algorithm': 'AES256_SIV',
      },
      onFailure: 'ERROR,NONE'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([1, 2])

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);

    let registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    registry.registerOverride({type: 'ENCRYPT', disabled: true})
    deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.stringField).not.toEqual("hi");
    expect(obj2.bytesField).not.toEqual(Buffer.from([1, 2]));

    clearKmsClients()
    registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    deser = new AvroDeserializer(client, SerdeType.VALUE, {}, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.stringField).not.toEqual("hi");
    expect(obj2.bytesField).not.toEqual(Buffer.from([1, 2]));
  })
  it('basic encryption with wrapped union', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: wrappedUnionSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      id: 123,
      result: {
        'com.acme.Data': {
          code: 456,
          secret: 'mypii'
        }
      }
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.result["com.acme.Data"].secret = 'mypii'

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.result["com.acme.Data"].code).toEqual(obj.result["com.acme.Data"].code);
    expect(obj2.result["com.acme.Data"].secret).toEqual(obj.result["com.acme.Data"].secret);
  })
  it('basic encryption with logical type', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: demoSchemaWithLogicalType,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([1, 2])

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('basic encryption with dek rotation', async () => {
    const fieldEncryptionExecutor = FieldEncryptionExecutor.registerWithClock(new FakeClock());
    (fieldEncryptionExecutor.executor.clock as FakeClock).fixedNow = Date.now()
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
        'encrypt.dek.expiry.days': '1',
      },
      onFailure: 'ERROR,ERROR'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: demoSchemaSingleTag,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);

    let dek = await dekClient.getDek("kek1", subject, 'AES256_GCM', -1, false)
    expect(1).toEqual(dek.version);

    // advance time by 2 days
    (fieldEncryptionExecutor.executor.clock as FakeClock).fixedNow += 2 * 24 * 60 * 60 * 1000

    bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'

    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);

    dek = await dekClient.getDek("kek1", subject, 'AES256_GCM', -1, false)
    expect(2).toEqual(dek.version);

    // advance time by 2 days
    (fieldEncryptionExecutor.executor.clock as FakeClock).fixedNow += 2 * 24 * 60 * 60 * 1000

    bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'

    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);

    dek = await dekClient.getDek("kek1", subject, 'AES256_GCM', -1, false)
    expect(3).toEqual(dek.version);
  })
  it('basic encryption with preserialized data', async () => {
    const fieldEncryptionExecutor = FieldEncryptionExecutor.registerWithClock(new FakeClock());
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)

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
      schemaType: 'AVRO',
      schema: f1Schema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      f1: 'hello world'
    }

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    await dekClient.registerKek("kek1", "local-kms", "mykey", false)
    const encryptedDek = "07V2ndh02DA73p+dTybwZFm7DKQSZN1tEwQh+FoX1DZLk4Yj2LLu4omYjp/84tAg3BYlkfGSz+zZacJHIE4="
    await dekClient.registerDek("kek1", subject, "AES256_GCM", 1, encryptedDek)

    const bytes = Buffer.from([0, 0, 0, 0, 1, 104, 122, 103, 121, 47, 106, 70, 78, 77, 86, 47, 101, 70, 105, 108, 97, 72, 114, 77, 121, 101, 66, 103, 100, 97, 86, 122, 114, 82, 48, 117, 100, 71, 101, 111, 116, 87, 56, 99, 65, 47, 74, 97, 108, 55, 117, 107, 114, 43, 77, 47, 121, 122])
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.f1).toEqual(obj.f1);
  })
  it('deterministic encryption with preserialized data', async () => {
    const fieldEncryptionExecutor = FieldEncryptionExecutor.registerWithClock(new FakeClock());
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)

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
        'encrypt.dek.algorithm': 'AES256_SIV',
      },
      onFailure: 'ERROR,ERROR'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: f1Schema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      f1: 'hello world'
    }

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    await dekClient.registerKek("kek1", "local-kms", "mykey", false)
    const encryptedDek = "YSx3DTlAHrmpoDChquJMifmPntBzxgRVdMzgYL82rgWBKn7aUSnG+WIu9ozBNS3y2vXd++mBtK07w4/W/G6w0da39X9hfOVZsGnkSvry/QRht84V8yz3dqKxGMOK5A=="
    await dekClient.registerDek("kek1", subject, "AES256_SIV", 1, encryptedDek)

    const bytes = Buffer.from([0, 0, 0, 0, 1, 72, 68, 54, 89, 116, 120, 114, 108, 66, 110, 107, 84, 87, 87, 57, 78, 54, 86, 98, 107, 51, 73, 73, 110, 106, 87, 72, 56, 49, 120, 109, 89, 104, 51, 107, 52, 100])
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.f1).toEqual(obj.f1);
  })
  it('dek rotation encryption with preserialized data', async () => {
    const fieldEncryptionExecutor = FieldEncryptionExecutor.registerWithClock(new FakeClock());
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)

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
        'encrypt.dek.expiry.days': '1',
      },
      onFailure: 'ERROR,ERROR'
    }
    let ruleSet: RuleSet = {
      domainRules: [encRule]
    }

    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: f1Schema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      f1: 'hello world'
    }

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    await dekClient.registerKek("kek1", "local-kms", "mykey", false)
    const encryptedDek = "W/v6hOQYq1idVAcs1pPWz9UUONMVZW4IrglTnG88TsWjeCjxmtRQ4VaNe/I5dCfm2zyY9Cu0nqdvqImtUk4="
    await dekClient.registerDek("kek1", subject, "AES256_GCM", 1, encryptedDek)

    const bytes = Buffer.from([0, 0, 0, 0, 1, 120, 65, 65, 65, 65, 65, 65, 71, 52, 72, 73, 54, 98, 49, 110, 88, 80, 88, 113, 76, 121, 71, 56, 99, 73, 73, 51, 53, 78, 72, 81, 115, 101, 113, 113, 85, 67, 100, 43, 73, 101, 76, 101, 70, 86, 65, 101, 78, 112, 83, 83, 51, 102, 120, 80, 110, 74, 51, 50, 65, 61])
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.f1).toEqual(obj.f1);
  })
  it('encryption with references', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let info: SchemaInfo = {
      schemaType: 'AVRO',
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
      schemaType: 'AVRO',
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
      bytesField: Buffer.from([1, 2]),
    }
    let obj = {
      otherField: nested
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    nested.stringField = 'hi'
    nested.bytesField = Buffer.from([1, 2])

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.otherField.intField).toEqual(nested.intField);
    expect(obj2.otherField.doubleField).toBeCloseTo(nested.doubleField, 0.001);
    expect(obj2.otherField.stringField).toEqual(nested.stringField);
    expect(obj2.otherField.boolField).toEqual(nested.boolField);
    expect(obj2.otherField.bytesField).toEqual(nested.bytesField);
  })
  it('encryption with union', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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

    let info = {
      schemaType: 'AVRO',
      schema: demoSchemaWithUnion,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.stringField = 'hi'
    obj.bytesField = Buffer.from([1, 2])

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField);
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001);
    expect(obj2.stringField).toEqual(obj.stringField);
    expect(obj2.boolField).toEqual(obj.boolField);
    expect(obj2.bytesField).toEqual(obj.bytesField);
  })
  it('complex encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: complexSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      arrayField: [ 'hello' ],
      mapField: { 'key': 'world' },
      unionField: 'bye',
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.arrayField).toEqual([ 'hello' ]);
    expect(obj2.mapField).toEqual({ 'key': 'world' });
    expect(obj2.unionField).toEqual('bye');
  })
  it('complex encryption with null', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: complexSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      arrayField: [ 'hello' ],
      mapField: { 'key': 'world' },
      unionField: null
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.arrayField).toEqual([ 'hello' ]);
    expect(obj2.mapField).toEqual({ 'key': 'world' });
    expect(obj2.unionField).toEqual(null);
  })
  it('complex nested encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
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
      schemaType: 'AVRO',
      schema: complexNestedSchema,
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = {
      emails: [ {
        email: "john@acme.com",
      } ],
    }
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.emails[0].email).toEqual('john@acme.com');
  })
  it('variant encryption', async () => {
    expectVariant(await roundTripVariantPayload(variantType, 'PII', newVariant(), 2))
  })
  it('variant encryption in union', async () => {
    expectVariant(await roundTripVariantPayload(
      `["null", "string", ${variantType}]`, 'PII', newVariant(), 2))
  })
  it('variant encryption in array', async () => {
    const payload = await roundTripVariantPayload(
      `{"type": "array", "items": ${variantType}}`, 'PII', [newVariant(), newVariant()], 4)
    expect(payload.length).toEqual(2)
    payload.forEach(expectVariant)
  })
  it('variant encryption in map', async () => {
    const payload = await roundTripVariantPayload(
      `{"type": "map", "values": ${variantType}}`, 'PII', {a: newVariant(), b: newVariant()}, 4)
    expect(Object.keys(payload).sort()).toEqual(['a', 'b'])
    Object.values(payload).forEach(expectVariant)
  })
  it('variant with another tag round-trips', async () => {
    expectVariant(await roundTripVariantPayload(variantType, 'PII2', newVariant(), 0))
  })
  it('variant with invalid metadata fails after decryption', async () => {
    const [deser, bytes] = await writeVariantPayload(variantType, 'PII',
      {metadata: Buffer.from([2, 0, 0]), value: Buffer.from([0])}, 2)
    await expect(deser.deserialize(topic, bytes))
      .rejects.toThrow('unsupported variant metadata version')
  })

  it('variant cel condition after decryption', async () => {
    // Run in reverse on read, so the condition sees the decrypted raw {metadata, value} record.
    const celRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.READ,
      type: 'CEL',
      expr: 'variants.type(message.payload) == "object"'
        + ' && variants.as(variants.field(message.payload, "a"), "int") == 1',
    }
    const payload = await roundTripVariantPayload(variantType, 'PII', parseJson('{"a": 1}'), 2, [celRule])
    expect(payload).toBeInstanceOf(Variant)
    expect(payload.getType()).toEqual(VariantType.OBJECT)
  })
  it('variant cel condition after decryption fails', async () => {
    const celRule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.READ,
      type: 'CEL',
      expr: 'variants.type(message.payload) == "array"',
    }
    const [deser, bytes] = await writeVariantPayload(variantType, 'PII', parseJson('{"a": 1}'), 2,
      [celRule])
    await expect(deser.deserialize(topic, bytes)).rejects.toThrow('test-cel')
  })

  it('variant untagged encryption', async () => {
    expectVariant(await roundTripVariantPayload(variantType, null, newVariant(), 2))
  })
  it('variant untagged encryption in union', async () => {
    expectVariant(await roundTripVariantPayload(
      `["null", "string", ${variantType}]`, null, newVariant(), 2))
  })
  it('variant untagged encryption in array', async () => {
    const payload = await roundTripVariantPayload(
      `{"type": "array", "items": ${variantType}}`, null, [newVariant(), newVariant()], 4)
    expect(payload.length).toEqual(2)
    payload.forEach(expectVariant)
  })
  it('variant untagged encryption in map', async () => {
    const payload = await roundTripVariantPayload(
      `{"type": "map", "values": ${variantType}}`, null, {a: newVariant(), b: newVariant()}, 4)
    expect(Object.keys(payload).sort()).toEqual(['a', 'b'])
    Object.values(payload).forEach(expectVariant)
  })
  it('variant encryption read without the variant', async () => {
    // A newer reader drops the encrypted variant field and its rule; the writer's ciphertext
    // must still decode. Several messages, as the old failure depended on the ciphertext.
    let client = SchemaRegistryClient.newClient({baseURLs: [baseURL], cacheCapacity: 1000})
    await client.updateConfig(subject, {compatibilityGroup: 'application.version'})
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
    await client.register(subject, {
      schemaType: 'AVRO',
      schema: `{"type": "record", "name": "User", "namespace": "example.avro", "fields": [
        {"name": "payload", "confluent:tags": ["PII"], "type": ${variantType}},
        {"name": "size", "type": "int"}]}`,
      metadata: {properties: {'application.version': 'v1'}},
      ruleSet: {domainRules: [encRule]},
    }, false)
    await client.register(subject, {
      schemaType: 'AVRO',
      schema: `{"type": "record", "name": "User", "namespace": "example.avro", "fields": [
        {"name": "height", "type": "int"}]}`,
      metadata: {properties: {'application.version': 'v2'}},
      ruleSet: {
        migrationRules: [{
          name: 'up',
          kind: 'TRANSFORM',
          mode: RuleMode.UPGRADE,
          type: 'JSONATA',
          expr: "{'height': $.size}",
        }],
      },
    }, false)

    let ser = new AvroSerializer(client, SerdeType.VALUE, {
      useLatestWithMetadata: {'application.version': 'v1'},
      ruleConfig: {secret: 'mysecret'},
    })
    let dekClient = fieldEncryptionExecutor.executor.client!
    let deser = new AvroDeserializer(client, SerdeType.VALUE, {
      useLatestWithMetadata: {'application.version': 'v2'},
      ruleConfig: {secret: 'mysecret'},
    })
    fieldEncryptionExecutor.executor.client = dekClient
    for (let i = 0; i < 10; i++) {
      let bytes = await ser.serialize(topic, {payload: newVariant(), size: 123})
      let obj2 = await deser.deserialize(topic, bytes)
      expect(obj2).toEqual(expect.objectContaining({height: 123}))
      expect(obj2.payload).toBeUndefined()
    }
  })
  it('variant encryption with migration', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    await client.updateConfig(subject, {
      compatibilityGroup: 'application.version'
    })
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
    const userSchema = (sizeField: string) => `{"type": "record", "name": "User",
      "namespace": "example.avro", "fields": [
      {"name": "payload", "confluent:tags": ["PII"], "type": ${variantType}},
      {"name": "${sizeField}", "type": "int"}]}`
    await client.register(subject, {
      schemaType: 'AVRO',
      schema: userSchema('size'),
      metadata: {properties: {'application.version': 'v1'}},
      ruleSet: {domainRules: [encRule]},
    }, false)
    await client.register(subject, {
      schemaType: 'AVRO',
      schema: userSchema('height'),
      metadata: {properties: {'application.version': 'v2'}},
      ruleSet: {
        domainRules: [encRule],
        migrationRules: [{
          name: 'up',
          kind: 'TRANSFORM',
          mode: RuleMode.UPGRADE,
          type: 'JSONATA',
          expr: "$merge([$sift($, function($v, $k) {$k != 'size'}), {'height': $.'size'}])",
        }, {
          name: 'down',
          kind: 'TRANSFORM',
          mode: RuleMode.DOWNGRADE,
          type: 'JSONATA',
          expr: "$merge([$sift($, function($v, $k) {$k != 'height'}), {'size': $.'height'}])",
        }],
      },
    }, false)

    let ser = new AvroSerializer(client, SerdeType.VALUE, {
      useLatestWithMetadata: {'application.version': 'v1'},
      ruleConfig: {secret: 'mysecret'},
    })
    let dekClient = fieldEncryptionExecutor.executor.client!
    const encrypt = jest.spyOn(Cryptor.prototype, 'encrypt')
    let bytes: Buffer
    try {
      bytes = await ser.serialize(topic, {payload: newVariant(), size: 123})
      // The local KMS also calls Cryptor.encrypt, with AES128_GCM, to wrap a new DEK.
      expect(encrypt.mock.contexts
        .filter(c => (c as Cryptor).dekFormat === DekFormat.AES256_GCM).length).toEqual(2)
    } finally {
      encrypt.mockRestore()
    }

    let deser = new AvroDeserializer(client, SerdeType.VALUE, {
      useLatestWithMetadata: {'application.version': 'v2'},
      ruleConfig: {secret: 'mysecret'},
    })
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.height).toEqual(123)
    expectVariant(obj2.payload)
  })

  const variantType = `{"type": "record", "name": "confluent.type.Variant", "logicalType": "variant",
    "fields": [{"name": "metadata", "type": "bytes"}, {"name": "value", "type": "bytes"}]}`

  function newVariant(): Variant {
    return new Variant(Buffer.from([0]), Buffer.from([1, 0, 0]))
  }

  function expectVariant(variant: any) {
    expect(variant).toBeInstanceOf(Variant)
    expect(Buffer.from(variant.metadata)).toEqual(Buffer.from([1, 0, 0]))
    expect(Buffer.from(variant.standaloneValueBytes())).toEqual(Buffer.from([0]))
  }

  async function roundTripVariantPayload(payloadType: string, tag: string | null, payload: any,
                                         encryptions: number, rules: Rule[] = []): Promise<any> {
    const [deser, bytes] = await writeVariantPayload(payloadType, tag, payload, encryptions, rules)
    return (await deser.deserialize(topic, bytes)).payload
  }

  // Writes {payload} under rules then an ENCRYPT rule for tag, where the payload field is tagged
  // PII, and checks the number of encryptions. Returns a deserializer to read it back with.
  async function writeVariantPayload(payloadType: string, tag: string | null, payload: any,
                                     encryptions: number,
                                     rules: Rule[] = []): Promise<[AvroDeserializer, Buffer]> {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: AvroSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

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
      schemaType: 'AVRO',
      schema: `{"type": "record", "name": "User", "namespace": "example.avro", "fields": [
        {"name": "payload", "confluent:tags": ["PII"], "type": ${payloadType}}]}`,
      ruleSet: {
        domainRules: [...rules, encRule]
      }
    }
    await client.register(subject, info, false)

    const encrypt = jest.spyOn(Cryptor.prototype, 'encrypt')
    let bytes: Buffer
    try {
      bytes = await ser.serialize(topic, {payload})
      // The local KMS also calls Cryptor.encrypt, with AES128_GCM, to wrap a new DEK.
      expect(encrypt.mock.contexts
        .filter(c => (c as Cryptor).dekFormat === DekFormat.AES256_GCM).length).toEqual(encryptions)
    } finally {
      encrypt.mockRestore()
    }

    let deserConfig: AvroDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    return [deser, bytes]
  }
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
    let avroSchema = AvroSerializer.messageToSchema(widget)
    let info: SchemaInfo = {
      schemaType: 'AVRO',
      schema: JSON.stringify(avroSchema),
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
    avroSchema = AvroSerializer.messageToSchema(newWidget)
    info = {
      schemaType: 'AVRO',
      schema: JSON.stringify(avroSchema),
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
    avroSchema = AvroSerializer.messageToSchema(newerWidget)
    info = {
      schemaType: 'AVRO',
      schema: JSON.stringify(avroSchema),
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
    let ser1 = new AvroSerializer(client, SerdeType.VALUE, serConfig1)
    let bytes = await ser1.serialize(topic, widget)

    await deserializeWithAllVersions(client, ser1, bytes, widget, newWidget, newerWidget)

    let serConfig2 = {
      useLatestWithMetadata: {
        "application.version": "v2"
      }
    }
    let ser2 = new AvroSerializer(client, SerdeType.VALUE, serConfig2)
    bytes = await ser2.serialize(topic, newWidget)

    await deserializeWithAllVersions(client, ser2, bytes, widget, newWidget, newerWidget)

    let serConfig3 = {
      useLatestWithMetadata: {
        "application.version": "v3"
      }
    }
    let ser3 = new AvroSerializer(client, SerdeType.VALUE, serConfig3)
    bytes = await ser3.serialize(topic, newerWidget)

    await deserializeWithAllVersions(client, ser3, bytes, widget, newWidget, newerWidget)
  })

  async function deserializeWithAllVersions(client: Client, ser: Serializer, bytes: Buffer,
                                            widget: any, newWidget: any, newerWidget: any) {
    let deserConfig1: AvroDeserializerConfig = {
      useLatestWithMetadata: {
        "application.version": "v1"
      }
    }
    let deser1 = new AvroDeserializer(client, SerdeType.VALUE, deserConfig1)
    deser1.client = ser.client

    let newobj = await deser1.deserialize(topic, bytes)
    expect(stringify(newobj)).toEqual(stringify(widget));

    let deserConfig2 = {
      useLatestWithMetadata: {
        "application.version": "v2"
      }
    }
    let deser2 = new AvroDeserializer(client, SerdeType.VALUE, deserConfig2)
    newobj = await deser2.deserialize(topic, bytes)
    expect(stringify(newobj)).toEqual(stringify(newWidget));

    let deserConfig3 = {
      useLatestWithMetadata: {
        "application.version": "v3"
      }
    }
    let deser3 = new AvroDeserializer(client, SerdeType.VALUE, deserConfig3)
    newobj = await deser3.deserialize(topic, bytes)
    expect(stringify(newobj)).toEqual(stringify(newerWidget));
  }
})

describe('RecordNameStrategy', () => {
  it('serialization with RecordNameStrategy', async () => {
    const conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    const client = SchemaRegistryClient.newClient(conf)

    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.RECORD
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: AvroDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.RECORD
    }
    const deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)

    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField)
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001)
    expect(obj2.stringField).toEqual(obj.stringField)
    expect(obj2.boolField).toEqual(obj.boolField)
    expect(obj2.bytesField).toEqual(obj.bytesField)
  })
})

describe('TopicRecordNameStrategy', () => {
  it('serialization with TopicRecordNameStrategy', async () => {
    const conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    const client = SchemaRegistryClient.newClient(conf)

    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.TOPIC_RECORD
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: AvroDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.TOPIC_RECORD
    }
    const deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)

    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField)
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001)
    expect(obj2.stringField).toEqual(obj.stringField)
    expect(obj2.boolField).toEqual(obj.boolField)
    expect(obj2.bytesField).toEqual(obj.bytesField)
  })
})

describe('AvroSerdeWithAssociatedNameStrategy', () => {
  it('serializes and deserializes with associated name strategy', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'AVRO', schema: demoSchema }
    const id = await client.register('my-custom-subject', info, false)
    expect(id).toBeGreaterThan(0)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: '-',
      resourceId: 'lkc-123:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-custom-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG}]
    }
    await client.createAssociation(request)

    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: AvroDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)

    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField)
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001)
    expect(obj2.stringField).toEqual(obj.stringField)
    expect(obj2.boolField).toEqual(obj.boolField)
    expect(obj2.bytesField).toEqual(obj.bytesField)

    await client.deleteAssociations('lkc-123:topic1', 'topic', ['value'], true)
  })

  /* The Kafka client hands the serde a resolver for the connected cluster's id
   * once connected; the strategy invokes it lazily and looks the association
   * up under that id, so no cluster id needs configuring. */
  it('resolves the cluster id lazily through the resolver handed over by the Kafka client', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'AVRO', schema: demoSchema }
    const id = await client.register('my-resolved-subject', info, false)
    expect(id).toBeGreaterThan(0)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: 'lkc-resolved',
      resourceId: 'lkc-resolved:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-resolved-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    let resolverCalls = 0
    const resolver = async () => { resolverCalls++; return 'lkc-resolved' }

    const ser = new AvroSerializer(client, SerdeType.VALUE, {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    })
    ser.setClusterIdResolver(resolver)
    expect(resolverCalls).toBe(0)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    const bytes = await ser.serialize(topic, obj)
    /* The first message needs the id (once per distinct subject lookup). */
    expect(resolverCalls).toBeGreaterThanOrEqual(1)
    const callsAfterFirstMessage = resolverCalls
    /* The lookups are cached: a second message does not resolve again. */
    await ser.serialize(topic, obj)
    expect(resolverCalls).toBe(callsAfterFirstMessage)

    /* The subject came from the association, not from the topic name. */
    const subjects = await client.getAllSubjects()
    expect(subjects).toContain('my-resolved-subject')
    expect(subjects).not.toContain(`${topic}-value`)

    const deser = new AvroDeserializer(client, SerdeType.VALUE, {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    })
    deser.setClusterIdResolver(resolver)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField)
    expect(obj2.stringField).toEqual(obj.stringField)

    await client.deleteAssociations('lkc-resolved:topic1', 'topic', ['value'], true)
  })

  it('falls back to topic name strategy when no association found', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'AVRO', schema: demoSchema }
    const id = await client.register('topic1-value', info, false)
    expect(id).toBeGreaterThan(0)

    // No association created - should fall back to TopicNameStrategy
    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    const bytes = await ser.serialize(topic, obj)

    const deser = new AvroDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField)
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001)
    expect(obj2.stringField).toEqual(obj.stringField)
    expect(obj2.boolField).toEqual(obj.boolField)
    expect(obj2.bytesField).toEqual(obj.bytesField)
  })

  it('throws error when no association found and fallback is NONE', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'AVRO', schema: demoSchema }
    const id = await client.register('topic1-value', info, false)
    expect(id).toBeGreaterThan(0)

    // No association created, and fallback is NONE - should error
    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [FALLBACK_TYPE]: 'NONE' }
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    await expect(ser.serialize(topic, obj)).rejects.toThrow()
  })

  it('uses kafka cluster id as namespace when configured', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'AVRO', schema: demoSchema }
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

    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [KAFKA_CLUSTER_ID]: 'lkc-my-cluster' }
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: AvroDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [KAFKA_CLUSTER_ID]: 'lkc-my-cluster' }
    }
    const deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)

    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.intField).toEqual(obj.intField)
    expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001)
    expect(obj2.stringField).toEqual(obj.stringField)
    expect(obj2.boolField).toEqual(obj.boolField)
    expect(obj2.bytesField).toEqual(obj.bytesField)

    await client.deleteAssociations('lkc-my-cluster:topic1', 'topic', ['value'], true)
  })

  it('serializes and deserializes correctly across multiple calls with caching', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const info: SchemaInfo = { schemaType: 'AVRO', schema: demoSchema }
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

    const serConfig: AvroSerializerConfig = {
      autoRegisterSchemas: false,
      useLatestVersion: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new AvroSerializer(client, SerdeType.VALUE, serConfig)

    const obj = {
      intField: 123,
      doubleField: 45.67,
      stringField: 'hi',
      boolField: true,
      bytesField: Buffer.from([1, 2]),
    }

    const deserConfig: AvroDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const deser = new AvroDeserializer(client, SerdeType.VALUE, deserConfig)

    // Serialize multiple times - should use cache after first call
    for (let i = 0; i < 5; i++) {
      const bytes = await ser.serialize(topic, obj)
      const obj2 = await deser.deserialize(topic, bytes)
      expect(obj2.intField).toEqual(obj.intField)
      expect(obj2.doubleField).toBeCloseTo(obj.doubleField, 0.001)
      expect(obj2.stringField).toEqual(obj.stringField)
      expect(obj2.boolField).toEqual(obj.boolField)
      expect(obj2.bytesField).toEqual(obj.bytesField)
    }

    await client.deleteAssociations('lkc-123:topic1', 'topic', ['value'], true)
  })
})
