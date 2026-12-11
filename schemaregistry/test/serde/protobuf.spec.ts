import {afterEach, describe, expect, it, jest} from '@jest/globals';
import {ClientConfig} from "../../rest-service";
import {
  newFileRegistry,
  ProtobufDeserializer, ProtobufDeserializerConfig,
  ProtobufSerializer, ProtobufSerializerConfig,
} from "../../serde/protobuf";
import {
  FALLBACK_TYPE,
  HeaderSchemaIdSerializer,
  KAFKA_CLUSTER_ID,
  SchemaId,
  SerdeType,
  SubjectNameStrategyType
} from "../../serde/serde";
import {
  AssociationCreateOrUpdateRequest,
  Rule,
  RuleMode,
  RuleSet,
  SchemaInfo,
  LifecyclePolicy,
  SchemaRegistryClient
} from "../../schemaregistry-client";
import {LocalKmsDriver} from "../../rules/encryption/localkms/local-driver";
import {Cryptor, DekFormat, EncryptionExecutor, FieldEncryptionExecutor} from "../../rules/encryption/encrypt-executor";
import {AuthorSchema, file_test_schemaregistry_serde_example, PizzaSchema} from "./test/example_pb";
import {DecimalSchema, file_confluent_type_decimal} from "../../confluent/type/decimal_pb";
import {VariantSchema} from "../../confluent/type/variant_pb";
import {field_meta, MetaSchema} from "../../confluent/meta_pb";
import {create, setExtension, toBinary} from "@bufbuild/protobuf";
import {
  FieldDescriptorProto_Label,
  FieldDescriptorProto_Type,
  FieldOptionsSchema,
  FileDescriptorProtoSchema
} from "@bufbuild/protobuf/wkt";
import {
  file_test_schemaregistry_serde_nested,
  NestedMessage_InnerMessageSchema,
  NestedMessageSchema,
} from "./test/nested_pb";
import {SerializationError} from "../../serde/serde";
import {TestMessageSchema} from "./test/test_pb";
import {DependencyMessageSchema} from "./test/dep_pb";
import {RuleRegistry} from "@confluentinc/schemaregistry/serde/rule-registry";
import {LinkedListSchema} from "./test/cycle_pb";
import {clearKmsClients} from "@confluentinc/schemaregistry/rules/encryption/kms-registry";
import {CelExecutor} from "../../rules/cel/cel-executor";
import {CelFieldExecutor} from "../../rules/cel/cel-field-executor";

const encryptionExecutor = EncryptionExecutor.register()
const fieldEncryptionExecutor = FieldEncryptionExecutor.register()
CelExecutor.register()
LocalKmsDriver.register()

//const baseURL = 'http://localhost:8081'
const baseURL = 'mock://'

const topic = 'topic1'
const subject = topic + '-value'

describe('ProtobufSerializer', () => {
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
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})
    ser.registry.add(AuthorSchema)
    let obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    let bytes = await ser.serialize(topic, obj)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('guid in header', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new ProtobufSerializer(client, SerdeType.VALUE,
      {autoRegisterSchemas: true, schemaIdSerializer: HeaderSchemaIdSerializer})
    ser.registry.add(AuthorSchema)
    let obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    let headers = {}
    let bytes = await ser.serialize(topic, obj, headers)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes, headers)
    expect(obj2).toEqual(obj)
  })
  it('serialize second messsage', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})
    ser.registry.add(PizzaSchema)
    let obj = create(PizzaSchema, {
      size: 'Extra extra large',
      toppings: ['anchovies', 'mushrooms']
    })
    let bytes = await ser.serialize(topic, obj)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('deserialize with relative type names in FileDescriptorProto', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    // Build a FileDescriptorProto with various relative type name forms,
    // simulating what the schema registry returns for format=serialized
    const fileDescProto = create(FileDescriptorProtoSchema, {
      name: 'top.proto',
      package: 'test',
      syntax: 'proto3',
      dependency: ['google/protobuf/timestamp.proto'],
      messageType: [{
        name: 'MyMessage',
        field: [{
          name: 'my_field',
          number: 1,
          type: FieldDescriptorProto_Type.ENUM,
          label: FieldDescriptorProto_Label.OPTIONAL,
          typeName: 'MyEnum',  // case 1: unqualified relative name
          proto3Optional: true,
        }, {
          name: 'my_field2',
          number: 2,
          type: FieldDescriptorProto_Type.ENUM,
          label: FieldDescriptorProto_Label.OPTIONAL,
          typeName: 'test.MyEnum',  // case 2: package-qualified, missing leading dot
          proto3Optional: true,
        }, {
          name: 'my_nested',
          number: 3,
          type: FieldDescriptorProto_Type.MESSAGE,
          label: FieldDescriptorProto_Label.OPTIONAL,
          typeName: 'Outer.Inner',  // case 3: nested type reference
          proto3Optional: true,
        }, {
          name: 'my_ts',
          number: 4,
          type: FieldDescriptorProto_Type.MESSAGE,
          label: FieldDescriptorProto_Label.OPTIONAL,
          typeName: 'google.protobuf.Timestamp',  // case 4: cross-file, missing leading dot
          proto3Optional: true,
        }],
        oneofDecl: [
          { name: '_my_field' },
          { name: '_my_field2' },
          { name: '_my_nested' },
          { name: '_my_ts' },
        ],
      }, {
        name: 'Outer',
        nestedType: [{
          name: 'Inner',
          field: [{
            name: 'value',
            number: 1,
            type: FieldDescriptorProto_Type.INT32,
            label: FieldDescriptorProto_Label.OPTIONAL,
            proto3Optional: true,
          }],
          oneofDecl: [{ name: '_value' }],
        }],
      }],
      enumType: [{
        name: 'MyEnum',
        value: [
          { name: 'MY_ENUM_UNSPECIFIED', number: 0 },
          { name: 'MY_ENUM_FOO', number: 1 },
        ]
      }]
    })

    const schema = Buffer.from(toBinary(FileDescriptorProtoSchema, fileDescProto)).toString('base64')
    const info: SchemaInfo = { schemaType: 'PROTOBUF', schema }
    const schemaId = await client.register(subject, info, false)

    // MyMessage { my_field = 1, my_field2 = 1, my_nested = { value = 42 }, my_ts = { seconds = 1000 } }
    // field 1 varint 1:     0x08, 0x01
    // field 2 varint 1:     0x10, 0x01
    // field 3 LEN {08 2A}:  0x1a, 0x02, 0x08, 0x2a  (Inner { value = 42 })
    // field 4 LEN {08 e807}: 0x22, 0x03, 0x08, 0xe8, 0x07  (Timestamp { seconds = 1000 })
    const msgBytes = Buffer.from([
      0x08, 0x01,
      0x10, 0x01,
      0x1a, 0x02, 0x08, 0x2a,
      0x22, 0x03, 0x08, 0xe8, 0x07,
    ])
    const sid = new SchemaId('PROTOBUF', schemaId, undefined, [0])
    const buf = Buffer.concat([sid.idToBytes(), msgBytes])

    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const result = await deser.deserialize(topic, buf)
    expect(result.myField).toEqual(1)   // MY_ENUM_FOO = 1
    expect(result.myField2).toEqual(1)  // MY_ENUM_FOO = 1 (package-qualified)
    expect(result.myNested.value).toEqual(42)  // nested type
    expect(result.myTs.seconds).toEqual(BigInt(1000))  // cross-file Timestamp
  })
  it('serialize nested messsage', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})
    ser.registry.add(NestedMessage_InnerMessageSchema)
    let obj = create(NestedMessage_InnerMessageSchema, {
      id: "inner"
    })
    let bytes = await ser.serialize(topic, obj)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('cel field transform on a nested message type', async () => {
    // A nested type is not top-level in the file descriptor, so resolving the descriptor
    // for the domain-rule path has to search nested messages too.
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    CelFieldExecutor.register()
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(NestedMessage_InnerMessageSchema)

    let celRule: Rule = {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: "name == 'id' ; value + '-suffix'"
    }
    let ruleSet: RuleSet = {
      domainRules: [celRule]
    }
    let info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_nested.proto)).toString('base64'),
      ruleSet
    }
    await client.register(subject, info, false)

    let obj = create(NestedMessage_InnerMessageSchema, { id: 'inner' })
    let bytes = await ser.serialize(topic, obj)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.id).toEqual('inner-suffix')
  })
  it('serialize reference', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})
    ser.registry.add(TestMessageSchema)
    ser.registry.add(DependencyMessageSchema)
    let msg = create(TestMessageSchema, {
      testString: "hi",
      testBool: true,
      testBytes: Buffer.from([1, 2]),
      testDouble: 1.23,
      testFloat: 3.45,
      testFixed32: 67,
      testFixed64: 89n,
      testInt32: 100,
      testInt64: 200n,
      testSfixed32: 300,
      testSfixed64: 400n,
      testSint32: 500,
      testSint64: 600n,
      testUint32: 700,
      testUint64: 800n,
    })
    let obj = create(DependencyMessageSchema, {
      isActive: true,
      testMesssage: msg
    })
    let bytes = await ser.serialize(topic, obj)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2.testMesssage.testString).toEqual(msg.testString);
    expect(obj2.testMesssage.testBool).toEqual(msg.testBool);
    expect(obj2.testMesssage.testBytes).toEqual(msg.testBytes);
    expect(obj2.testMesssage.testDouble).toBeCloseTo(msg.testDouble, 0.001);
    expect(obj2.testMesssage.testFloat).toBeCloseTo(msg.testFloat, 0.001);
    expect(obj2.testMesssage.testFixed32).toEqual(msg.testFixed32);
    expect(obj2.testMesssage.testFixed64).toEqual(msg.testFixed64);
  })
  it('serialize cycle', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, {autoRegisterSchemas: true})
    ser.registry.add(LinkedListSchema)
    let inner = create(LinkedListSchema, {
      value: 100,
    })
    let obj = create(LinkedListSchema, {
      value: 1,
      next: inner
    })
    let bytes = await ser.serialize(topic, obj)

    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  it('basic encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: ProtobufSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)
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
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial'],
      piiOneof: {
        case: 'oneofString',
        value: 'oneof'
      }
    })
    let bytes = await ser.serialize(topic, obj)

    // reset encrypted field
    obj.name = 'Kafka'
    obj.picture = Buffer.from([1, 2])
    obj.piiOneof = { case: 'oneofString', value: 'oneof' }

    let deserConfig: ProtobufDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    clearKmsClients()
    let registry = new RuleRegistry()
    registry.registerExecutor(new FieldEncryptionExecutor())
    deser = new ProtobufDeserializer(client, SerdeType.VALUE, {}, registry)
    obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).not.toEqual(obj);
  })
  it('payload encryption', async () => {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: ProtobufSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)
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
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet
    }

    await client.register(subject, info, false)

    let obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial'],
      piiOneof: {
        case: 'oneofString',
        value: 'oneof'
      }
    })
    let bytes = await ser.serialize(topic, obj)

    let deserConfig: ProtobufDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })
  const singularVariant = {
    label: FieldDescriptorProto_Label.OPTIONAL,
    typeName: '.confluent.type.Variant',
  }
  const repeatedVariant = {
    label: FieldDescriptorProto_Label.REPEATED,
    typeName: '.confluent.type.Variant',
  }
  const mapVariant = {
    label: FieldDescriptorProto_Label.REPEATED,
    typeName: '.test.Doc.PayloadEntry',
  }
  const mapEntry = [{
    name: 'PayloadEntry',
    field: [
      { name: 'key', number: 1, type: FieldDescriptorProto_Type.STRING,
        label: FieldDescriptorProto_Label.OPTIONAL },
      { name: 'value', number: 2, type: FieldDescriptorProto_Type.MESSAGE,
        label: FieldDescriptorProto_Label.OPTIONAL, typeName: '.confluent.type.Variant' },
    ],
    options: { mapEntry: true },
  }]

  for (const [desc, tags] of [['', ['PII']], ['untagged ', []]] as [string, string[]][]) {
    it(`${desc}variant encryption`, async () => {
      const payload = await roundTripVariantPayload(singularVariant, [],
        newVariant => newVariant(), 2, encryptRule(tags))
      expectVariant(payload)
    })
    it(`repeated ${desc}variant encryption`, async () => {
      const payload = await roundTripVariantPayload(repeatedVariant, [],
        newVariant => [newVariant(), newVariant()], 4, encryptRule(tags))
      expect(payload.length).toEqual(2)
      payload.forEach(expectVariant)
    })
    it(`map ${desc}variant encryption`, async () => {
      const payload = await roundTripVariantPayload(mapVariant, mapEntry,
        newVariant => ({ a: newVariant(), b: newVariant() }), 4, encryptRule(tags))
      expect(Object.keys(payload).sort()).toEqual(['a', 'b'])
      Object.values(payload).forEach(expectVariant)
    })
  }
  it('variant untagged cel field transform reaches the bytes', async () => {
    // An untagged rule walks into the variant, so it sees value as BYTES (int8 5 here)
    CelFieldExecutor.register()
    const payload = await roundTripVariantPayload(singularVariant, [], newVariant => newVariant(), 0, {
      name: 'test-cel',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITE,
      type: 'CEL_FIELD',
      expr: 'typeName == "BYTES" && name == "value" ? b"\\x0c\\x05" : value',
    })
    expect(Buffer.from(payload.metadata)).toEqual(Buffer.from([1, 0, 0]))
    expect(Buffer.from(payload.value)).toEqual(Buffer.from([0x0c, 0x05]))
  })

  function encryptRule(tags: string[]): Rule {
    return {
      name: 'test-encrypt',
      kind: 'TRANSFORM',
      mode: RuleMode.WRITEREAD,
      type: 'ENCRYPT',
      tags,
      params: {
        'encrypt.kek.name': 'kek1',
        'encrypt.kms.type': 'local-kms',
        'encrypt.kms.key.id': 'mykey',
      },
      onFailure: 'ERROR,ERROR'
    }
  }

  function expectVariant(variant: any) {
    expect(Buffer.from(variant.metadata)).toEqual(Buffer.from([1, 0, 0]))
    expect(Buffer.from(variant.value)).toEqual(Buffer.from([0]))
  }

  // Writes message Doc { <payload> payload = 1 [(confluent.field_meta) = { tags: ["PII"] }]; }
  // under rule, checks the number of encryptions, and returns the payload read back.
  async function roundTripVariantPayload(payloadField: object, nestedType: object[],
                                         payload: (newVariant: () => any) => any,
                                         encryptions: number, rule: Rule): Promise<any> {
    let conf: ClientConfig = {
      baseURLs: [baseURL],
      cacheCapacity: 1000
    }
    let client = SchemaRegistryClient.newClient(conf)
    let serConfig: ProtobufSerializerConfig = {
      useLatestVersion: true,
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    let dekClient = fieldEncryptionExecutor.executor.client!

    let ruleSet: RuleSet = {
      domainRules: [rule]
    }

    const fieldOptions = create(FieldOptionsSchema)
    setExtension(fieldOptions, field_meta, create(MetaSchema, { tags: ['PII'] }))
    const fileDescProto = create(FileDescriptorProtoSchema, {
      name: 'doc.proto',
      package: 'test',
      syntax: 'proto3',
      dependency: ['confluent/meta.proto', 'confluent/type/variant.proto'],
      messageType: [{
        name: 'Doc',
        field: [{
          name: 'payload',
          number: 1,
          type: FieldDescriptorProto_Type.MESSAGE,
          options: fieldOptions,
          ...payloadField,
        }],
        nestedType,
      }],
    })
    let info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, fileDescProto)).toString('base64'),
      ruleSet
    }
    await client.register(subject, info, false)

    const docDesc = newFileRegistry(fileDescProto, new Map()).getMessage('test.Doc')!
    ser.registry.add(docDesc)
    const newVariant = () => create(VariantSchema, {
      metadata: new Uint8Array([1, 0, 0]),
      value: new Uint8Array([0]),
    })
    let obj: any = create(docDesc, {
      payload: payload(newVariant)
    })
    const encrypt = jest.spyOn(Cryptor.prototype, 'encrypt')
    let bytes: Buffer
    try {
      bytes = await ser.serialize(topic, obj)
      // The local KMS also calls Cryptor.encrypt, with AES128_GCM, to wrap a new DEK.
      expect(encrypt.mock.contexts
        .filter(c => (c as Cryptor).dekFormat === DekFormat.AES256_GCM).length).toEqual(encryptions)
    } finally {
      encrypt.mockRestore()
    }

    let deserConfig: ProtobufDeserializerConfig = {
      ruleConfig: {
        secret: 'mysecret'
      }
    }
    let deser = new ProtobufDeserializer(client, SerdeType.VALUE, deserConfig)
    fieldEncryptionExecutor.executor.client = dekClient
    let obj2 = await deser.deserialize(topic, bytes)
    return obj2.payload
  }

  it('cel decimal passes', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.gt(decimal("12.34"), decimal("10.00"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel proto decimal message passes', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(DecimalSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.gt(decimal(message), decimal("10.00"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_confluent_type_decimal.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    // 12.34 = unscaled 1234 (0x04D2) at scale 2.
    const obj = create(DecimalSchema, { value: Buffer.from([0x04, 0xd2]), scale: 2 })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel decimal fails', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.lt(decimal("12.34"), decimal("10.00"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    await expect(ser.serialize(topic, obj)).rejects.toBeInstanceOf(SerializationError)
  })

  it('cel decimal arithmetic', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.eq(decimals.add(decimal("12.34"), decimal("1.66")), decimal("14.00"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel decimal greatest least', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.eq(decimals.greatest(decimal("2.5"), decimal("9.99")), decimal("9.99")) && decimals.eq(decimals.least(decimal("2.5"), decimal("9.99")), decimal("2.5"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel decimal sqrt', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.eq(decimals.sqrt(decimal("144")), decimal("12"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel decimal mod', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'decimals.eq(decimals.mod(decimal("10"), decimal("3")), decimal("1"))'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel decimal to double', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'double(decimal("100.50")) == 100.5'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(AuthorSchema, { name: 'Kafka', id: 123, picture: Buffer.from([1, 2]) })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel timestamp passes', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(NestedMessageSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'timestamp(message.updated_at) < now'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_nested.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(NestedMessageSchema, {
      userId: { userId: { case: 'kafkaUserId', value: 'u1' } },
      updatedAt: { seconds: 1577836800n, nanos: 0 }, // 2020-01-01 UTC
    })
    const bytes = await ser.serialize(topic, obj)
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('cel timestamp fails', async () => {
    const client = SchemaRegistryClient.newClient({ baseURLs: [baseURL], cacheCapacity: 1000 })
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(NestedMessageSchema)
    const encRule: Rule = {
      name: 'test-cel', kind: 'CONDITION', mode: RuleMode.WRITE, type: 'CEL',
      expr: 'timestamp(message.updated_at) > now'
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema, file_test_schemaregistry_serde_nested.proto)).toString('base64'),
      ruleSet: { domainRules: [encRule] },
    }
    await client.register(subject, info, false)
    const obj = create(NestedMessageSchema, {
      userId: { userId: { case: 'kafkaUserId', value: 'u1' } },
      updatedAt: { seconds: 1577836800n, nanos: 0 }, // 2020-01-01 UTC, in the past
    })
    await expect(ser.serialize(topic, obj)).rejects.toBeInstanceOf(SerializationError)
  })
})

describe('ProtobufSerdeWithAssociatedNameStrategy', () => {
  it('serializes and deserializes with associated name strategy', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: '-',
      resourceId: 'lkc-123:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-custom-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    const serConfig: ProtobufSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)

    const obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: ProtobufDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, deserConfig)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    await client.deleteAssociations('lkc-123:topic1', 'topic', ['value'], true)
  })

  it('falls back to topic name strategy when no association found', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    // No association created - should fall back to TopicNameStrategy
    const serConfig: ProtobufSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)

    const obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    const bytes = await ser.serialize(topic, obj)

    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)
  })

  it('throws error when no association found and fallback is NONE', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    // No association created, and fallback is NONE - should error
    const serConfig: ProtobufSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [FALLBACK_TYPE]: 'NONE' }
    }
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)

    const obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    await expect(ser.serialize(topic, obj)).rejects.toThrow()
  })

  it('uses kafka cluster id as namespace when configured', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: 'lkc-my-cluster',
      resourceId: 'lkc-my-cluster:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-custom-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    const serConfig: ProtobufSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [KAFKA_CLUSTER_ID]: 'lkc-my-cluster' }
    }
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)

    const obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    const bytes = await ser.serialize(topic, obj)

    const deserConfig: ProtobufDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED,
      subjectNameStrategyConfig: { [KAFKA_CLUSTER_ID]: 'lkc-my-cluster' }
    }
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, deserConfig)
    const obj2 = await deser.deserialize(topic, bytes)
    expect(obj2).toEqual(obj)

    await client.deleteAssociations('lkc-my-cluster:topic1', 'topic', ['value'], true)
  })

  it('serializes and deserializes correctly across multiple calls with caching', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    const request: AssociationCreateOrUpdateRequest = {
      resourceName: 'topic1',
      resourceNamespace: '-',
      resourceId: 'lkc-123:topic1',
      resourceType: 'topic',
      associations: [{ subject: 'my-cached-subject', associationType: 'value', lifecycle: LifecyclePolicy.STRONG }]
    }
    await client.createAssociation(request)

    const serConfig: ProtobufSerializerConfig = {
      autoRegisterSchemas: true,
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, serConfig)
    ser.registry.add(AuthorSchema)

    const obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })

    const deserConfig: ProtobufDeserializerConfig = {
      subjectNameStrategyType: SubjectNameStrategyType.ASSOCIATED
    }
    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, deserConfig)

    // Serialize multiple times - should use cache after first call
    for (let i = 0; i < 5; i++) {
      const bytes = await ser.serialize(topic, obj)
      const obj2 = await deser.deserialize(topic, bytes)
      expect(obj2).toEqual(obj)
    }

    await client.deleteAssociations('lkc-123:topic1', 'topic', ['value'], true)
  })
})

describe('ProtobufDeserializerMissingIndexes', () => {
  afterEach(async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)
    await client.deleteSubject(subject, false)
    await client.deleteSubject(subject, true)
  })

  it('throws a descriptive error when producer omits message index bytes', async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)

    // Serialize normally so the schema is registered and we get valid protobuf bytes.
    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { autoRegisterSchemas: true })
    ser.registry.add(AuthorSchema)
    const obj = create(AuthorSchema, {
      name: 'Kafka',
      id: 123,
      picture: Buffer.from([1, 2]),
      works: ['The Castle', 'The Trial']
    })
    const fullBytes = await ser.serialize(topic, obj)

    // cflt wire format is: magic(1) + schemaId(4) + msgIndexCount(1+) + protobuf
    // non-compliant producers that omit the message-index byte produce:
    //   magic(1) + schemaId(4) + protobuf
    // we can sim that by dropping byte 5 (the 0x00 shorthand count byte).
    const bytesWithoutIndexes = Buffer.concat([fullBytes.slice(0, 5), fullBytes.slice(6)])

    const deser = new ProtobufDeserializer(client, SerdeType.VALUE, {})
    // Clients must throw a descriptive error rather than silently falling back.
    await expect(deser.deserialize(topic, bytesWithoutIndexes)).rejects.toThrow('message indexes are absent or malformed')
  })
})

describe('ProtobufSerializer CEL domain rules', () => {
  afterEach(async () => {
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)
    await client.deleteSubject(subject, false)
    await client.deleteSubject(subject, true)
  })

  // A CEL rule reading a field off a protobuf message needs an env whose registry knows
  // the message type; without one, evaluation fails with "not found in registry".
  it('evaluates a CEL condition that reads a message field', async () => {
    CelExecutor.register()
    const conf: ClientConfig = { baseURLs: [baseURL], cacheCapacity: 1000 }
    const client = SchemaRegistryClient.newClient(conf)
    const rule: Rule = {
      name: 'test-cel',
      kind: 'CONDITION',
      mode: RuleMode.WRITE,
      type: 'CEL',
      expr: "message.name == 'Kafka'",
    }
    const info: SchemaInfo = {
      schemaType: 'PROTOBUF',
      schema: Buffer.from(toBinary(FileDescriptorProtoSchema,
        file_test_schemaregistry_serde_example.proto)).toString('base64'),
      ruleSet: { domainRules: [rule] },
    }
    await client.register(subject, info, false)

    const ser = new ProtobufSerializer(client, SerdeType.VALUE, { useLatestVersion: true })
    ser.registry.add(AuthorSchema)

    const passing = create(AuthorSchema, { name: 'Kafka', id: 123 })
    expect((await ser.serialize(topic, passing)).length).toBeGreaterThan(0)

    const failing = create(AuthorSchema, { name: 'Java', id: 123 })
    await expect(ser.serialize(topic, failing)).rejects.toThrow()
  })
})
