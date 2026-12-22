jest.setTimeout(30000);

const {
    secureRandom,
    createTopic,
    createProducer,
    createConsumer,
    waitForMessages,
} = require('../testhelpers');

describe('Consumer fetch sizes', () => {
    let producer, consumer;

    afterEach(async () => {
        consumer && (await consumer.disconnect());
        producer && (await producer.disconnect());
        consumer = producer = null;
    });

    it.each([
        ['maxBytes lower than message.max.bytes', { maxBytes: 65536 }, {}],
        ['message.max.bytes higher than the default maxBytes', {}, { 'message.max.bytes': 20971520 }],
        ['receive.message.max.bytes set close to the librdkafka default fetch.max.bytes', {}, { 'receive.message.max.bytes': 53000000 }],
    ])('connects with %s', async (_, kafkaJS, common) => {
        consumer = createConsumer({ groupId: `group-${secureRandom()}`, ...kafkaJS }, common);
        await expect(consumer.connect()).resolves.toBeUndefined();
    });

    it('consumes messages larger than maxBytesPerPartition', async () => {
        const topic = `test-topic-${secureRandom()}`;
        await createTopic({ topic });
        producer = createProducer({});
        consumer = createConsumer({
            groupId: `group-${secureRandom()}`,
            fromBeginning: true,
            maxBytesPerPartition: 1024,
        });

        const values = ['a', 'b', 'c'].map(letter => letter.repeat(500000));
        await producer.connect();
        for (const value of values)
            await producer.send({ topic, messages: [{ value }] });

        const messages = [];
        await consumer.connect();
        await consumer.subscribe({ topic });
        consumer.run({ eachMessage: async ({ message }) => messages.push(message.value.toString()) });
        await waitForMessages(messages, { number: values.length });

        expect(messages).toEqual(values);
    });
});
