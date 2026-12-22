jest.mock('../../../lib/rdkafka', () => {
    const { EventEmitter } = require('events');
    const actual = jest.requireActual('../../../lib/rdkafka');
    const configs = [];

    class FakeKafkaConsumer extends EventEmitter {
        constructor(config) {
            super();
            configs.push(config);
        }
        setPollInBackground() { }
        setDefaultIsTimeoutOnlyForFirstMessage() { }
        setDefaultConsumeTimeout() { }
        connect(_, cb) { cb(new Error('not connecting in unit tests')); }
        disconnect(cb) { cb && cb(); }
    }

    return { ...actual, KafkaConsumer: FakeKafkaConsumer, configs };
});

const { Kafka, logLevel } = require('../../../lib').KafkaJS;
const { configs } = require('../../../lib/rdkafka');

const PER_PARTITION_ALIASES = ['max.partition.fetch.bytes', 'fetch.message.max.bytes'];

const fetchSizes = async (kafkaJS = {}, common = {}) => {
    configs.length = 0;
    const kafka = new Kafka({ kafkaJS: { brokers: ['localhost:9092'], logLevel: logLevel.NOTHING } });
    const consumer = kafka.consumer({
        ...common,
        kafkaJS: { groupId: 'group', retry: { retries: 0 }, ...kafkaJS },
    });
    await consumer.connect().catch(() => { });

    const [config] = configs;
    const lastAlias = Object.keys(config).filter(key => PER_PARTITION_ALIASES.includes(key)).pop();
    return { perPartition: config[lastAlias], perResponse: config['fetch.max.bytes'] };
};

describe('Consumer fetch sizes', () => {
    it('uses the documented defaults', async () => {
        await expect(fetchSizes()).resolves.toEqual({ perPartition: 1048576, perResponse: 10485760 });
    });

    it('applies maxBytesPerPartition when maxBytes is not set', async () => {
        await expect(fetchSizes({ maxBytesPerPartition: 65536 }))
            .resolves.toEqual({ perPartition: 65536, perResponse: 10485760 });
    });

    it('applies maxBytes to the response and not to each partition', async () => {
        await expect(fetchSizes({ maxBytes: 20971520 }))
            .resolves.toEqual({ perPartition: 1048576, perResponse: 20971520 });
    });

    it('applies both options independently', async () => {
        await expect(fetchSizes({ maxBytesPerPartition: 65536, maxBytes: 5242880 }))
            .resolves.toEqual({ perPartition: 65536, perResponse: 5242880 });
    });

    it('raises maxBytes to message.max.bytes, below which librdkafka rejects it', async () => {
        await expect(fetchSizes({ maxBytes: 65536 }))
            .resolves.toEqual({ perPartition: 1048576, perResponse: 1000000 });
        await expect(fetchSizes({}, { 'message.max.bytes': 20971520 }))
            .resolves.toEqual({ perPartition: 1048576, perResponse: 20971520 });
    });

    it('does not fetch more than a smaller queued.max.messages.kbytes by default', async () => {
        await expect(fetchSizes({}, { 'queued.max.messages.kbytes': 2048 }))
            .resolves.toEqual({ perPartition: 1048576, perResponse: 2097152 });
    });

    it.each(PER_PARTITION_ALIASES)('lets %s and fetch.max.bytes in the main config take precedence', async (alias) => {
        await expect(fetchSizes(
            { maxBytesPerPartition: 65536, maxBytes: 5242880 },
            { [alias]: 131072, 'fetch.max.bytes': 3145728 },
        )).resolves.toEqual({ perPartition: 131072, perResponse: 3145728 });
    });
});
