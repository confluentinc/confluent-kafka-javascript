jest.setTimeout(60000);

const {
    secureRandom,
    createTopic,
    waitFor,
    createProducer,
    createConsumer,
} = require('../testhelpers');

/* With partitionsConsumedConcurrently > 1, a worker that finds no partition to process in an
 * empty message cache must fetch, even while another worker holds a partition: else the
 * messages of the other partitions wait in librdkafka's queue until that worker is done. */
describe('Consumer with concurrent partitions', () => {
    let topicName, groupId, producer, consumer;

    beforeEach(async () => {
        topicName = `test-topic-${secureRandom()}`;
        groupId = `consumer-group-id-${secureRandom()}`;
        await createTopic({ topic: topicName, partitions: 3 });
        producer = createProducer({});
        consumer = createConsumer({
            groupId,
            maxWaitTimeInMs: 100,
            fromBeginning: true,
        });
    });

    afterEach(async () => {
        consumer && (await consumer.disconnect());
        producer && (await producer.disconnect());
    });

    it('processes other partitions while a worker processes a slow message', async () => {
        const slowMs = 8000, others = 10;
        await producer.connect();
        await producer.send({ topic: topicName, messages: [{ value: 'slow', partition: 0 }] });
        await producer.flush();

        let slowStarted = null, slowDone = false;
        const othersDoneAt = [];
        await consumer.connect();
        await consumer.subscribe({ topic: topicName });
        consumer.run({
            partitionsConsumedConcurrently: 3,
            eachMessage: async ({ partition }) => {
                if (partition === 0) {
                    slowStarted = Date.now();
                    await new Promise(r => setTimeout(r, slowMs));
                    slowDone = true;
                } else {
                    othersDoneAt.push(Date.now());
                }
            },
        });

        await waitFor(() => slowStarted !== null, () => null, { delay: 50 });
        await producer.send({
            topic: topicName,
            messages: Array(2 * others).fill().map((_, i) => ({ value: `${i}`, partition: 1 + (i % 2) })),
        });
        await producer.flush();

        await waitFor(() => othersDoneAt.length === 2 * others, () => null, { delay: 50 });
        /* All processed while the slow message was still in progress. */
        expect(slowDone).toBe(false);
        expect(Math.max(...othersDoneAt) - slowStarted).toBeLessThan(slowMs);
    });
});
