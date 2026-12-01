import {createServer, IncomingMessage, Server, ServerResponse} from "http";
import {AddressInfo} from "net";
import {converters, RpcPastEvent} from "@tolar/web3-plugin-tolar";
import {AbiEventFragment, Web3} from "web3";
import {EventPuller} from "../src/subscriber/puller";
import {DomeEvent, toDomeEvent} from "../src/utils/types";
import notifier from "../src/subscriber/notifier";

// Event layout from the deployment values supplied with the mainnet QA report.
const EVENT_ABI: AbiEventFragment = {
    anonymous: false,
    type: "event",
    name: "EventDOMEv1",
    inputs: [
        {name: "index", type: "uint256", indexed: false},
        {name: "timestamp", type: "uint256", indexed: false},
        {name: "publisherAddress", type: "bytes32", indexed: true},
        {name: "authorAddress", type: "address", indexed: false},
        {name: "entityIDHash", type: "bytes32", indexed: true},
        {name: "previousEntityHash", type: "bytes32", indexed: true},
        {name: "eventType", type: "string", indexed: false},
        {name: "dataLocation", type: "string", indexed: false},
        {name: "metadata", type: "string[]", indexed: false}
    ]
};

const web3 = new Web3();
const publisher = "0x" + "ab".repeat(32);
const entity = "0x" + "12".repeat(32);
const previous = "0x" + "34".repeat(32);
const contract = "0x" + "56".repeat(25);
const topic = web3.eth.abi.encodeEventSignature(EVENT_ABI);
const encodedData = web3.eth.abi.encodeParameters(
    ["uint256", "uint256", "address", "string", "string", "string[]"],
    ["702", "1705401561000", "0x" + "78".repeat(20), "ProductOffering", "https://example.test/entity", ["region:EU"]]
);

const expectedEvent: DomeEvent = {
    id: 702,
    timestamp: 1705401561000,
    publisherAddress: publisher,
    entityIDHash: entity,
    previousEntityHash: previous,
    eventType: "ProductOffering",
    dataLocation: "https://example.test/entity",
    relevantMetadata: ["region:EU"],
    ethereumAddress: "0x3434343434343434343434343434343434343434"
};

function rpcEvent(blockIndex = 2001, data = encodedData): RpcPastEvent {
    return {
        address: contract,
        topic,
        topicArg0: publisher,
        topicArg1: entity,
        topicArg2: previous,
        data,
        transactionHash: "0x" + "9a".repeat(32),
        blockHash: "0x" + "bc".repeat(32),
        blockIndex
    };
}

// The Tolar RPC uses unprefixed hexadecimal fields; keep its converter real.
function rawRpcEvent(blockIndex = 2001, data = encodedData) {
    const event = rpcEvent(blockIndex, data);
    return {
        address: event.address.slice(2),
        topic: event.topic.slice(2),
        topic_arg_0: event.topicArg0.slice(2),
        topic_arg_1: event.topicArg1.slice(2),
        topic_arg_2: event.topicArg2.slice(2),
        data: event.data.slice(2),
        transaction_hash: event.transactionHash.slice(2),
        block_hash: event.blockHash.slice(2),
        block_index: blockIndex
    };
}

function rawRpcTransaction() {
    return {
        transaction_hash: "9a".repeat(32), block_hash: "bc".repeat(32), transaction_index: 0,
        sender_address: converters.toTolHexAddress("0x" + "34".repeat(20)).slice(2),
        receiver_address: contract.slice(2), value: "0", gas: "100000", gas_price: "1", data: "",
        nonce: "0", network_id: 1, confirmation_timestamp: 1705401561000,
        gas_used: "50000", gas_refunded: "0", new_address: "", output: "", excepted: false, exception: 0
    };
}

async function readJson(request: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString());
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
    const server = createServer((req, res) => {
        handler(req, res).catch(error => {
            res.statusCode = 500;
            res.end(String(error));
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    return {server, url: `http://127.0.0.1:${address.port}`};
}

async function close(server: Server) {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

describe("mainnet event decoding", () => {
    it("reads the deployed publisherAddress field instead of an absent origin field", () => {
        expect(toDomeEvent(rpcEvent(), web3, EVENT_ABI.inputs!, expectedEvent.ethereumAddress)).toEqual(expectedEvent);
    });

    it("continues decoding older ABI events whose publisher field was named origin", () => {
        const oldInputs = EVENT_ABI.inputs!.map(input => input.name === "publisherAddress" ? {...input, name: "origin"} : input);
        expect(toDomeEvent(rpcEvent(), web3, oldInputs, expectedEvent.ethereumAddress)).toEqual(expectedEvent);
    });

    it.each([
        [1_792_535_919, 1_792_535_919_000],
        [1_700_000_000_000, 1_700_000_000_000]
    ])("normalizes on-chain timestamp %i to API milliseconds %i", (timestamp, expectedTimestamp) => {
        const data = web3.eth.abi.encodeParameters(
            ["uint256", "uint256", "address", "string", "string", "string[]"],
            ["702", timestamp.toString(), "0x" + "78".repeat(20), "ProductOffering", "https://example.test/entity", ["region:EU"]]
        );
        expect(toDomeEvent(rpcEvent(2001, data), web3, EVENT_ABI.inputs!, expectedEvent.ethereumAddress)).toEqual({
            ...expectedEvent,
            timestamp: expectedTimestamp
        });
    });
});

describe("event pull cursor", () => {
    it.each(["transaction hash", "block hash", "sender checksum", "failed transaction", "missing transaction"])(
        "retries the same page rather than emitting an event with an invalid %s", async failure => {
        let invalid = true;
        const fixture = await serve(async (req, res) => {
            const call = await readJson(req);
            let result: any;
            if (call.method === "tol_getBlockCount") result = 2001;
            else if (call.method === "tol_getPastEventsFromBlocks") result = {past_events: [rawRpcEvent()]};
            else if (call.method === "tol_getTransaction") {
                result = rawRpcTransaction();
                if (invalid) {
                    if (failure === "transaction hash") result.transaction_hash = "dd".repeat(32);
                    if (failure === "block hash") result.block_hash = "dd".repeat(32);
                    if (failure === "sender checksum") result.sender_address = result.sender_address.slice(0, -8) + "00000000";
                    if (failure === "failed transaction") result.excepted = true;
                    if (failure === "missing transaction") result = {};
                }
            } else throw new Error("Unexpected RPC " + call.method);
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result}));
        });
        try {
            const puller = new EventPuller(fixture.url, contract, EVENT_ABI, 2001);
            await expect(puller.pull()).rejects.toThrow();
            expect(puller.fromBlockIdx).toBe(2001);
            invalid = false;
            expect(await puller.pull()).toEqual([expectedEvent]);
            expect(puller.fromBlockIdx).toBe(2002);
        } finally { await close(fixture.server); }
    });
    it("looks up a shared transaction only once for multiple logs in a page", async () => {
        let lookups = 0;
        const fixture = await serve(async (req, res) => {
            const call = await readJson(req);
            let result: any;
            if (call.method === "tol_getBlockCount") result = 2001;
            else if (call.method === "tol_getPastEventsFromBlocks") result = {past_events: [rawRpcEvent(), rawRpcEvent()]};
            else if (call.method === "tol_getTransaction") { lookups++; result = rawRpcTransaction(); }
            else throw new Error("Unexpected RPC " + call.method);
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result}));
        });
        try {
            const events = await new EventPuller(fixture.url, contract, EVENT_ABI, 2001).pull();
            expect(events).toEqual([expectedEvent, expectedEvent]);
            expect(lookups).toBe(1);
        } finally { await close(fixture.server); }
    });
    it("pulls pages of at most 1000 inclusive blocks through the latest visible index", async () => {
        const ranges: number[][] = [];
        const {server, url} = await serve(async (req, res) => {
            const call = await readJson(req);
            let result: any;
            if (call.method === "tol_getBlockCount") {
                // V2's legacy RPC returns the latest index despite its name.
                result = 2001;
            } else if (call.method === "tol_getPastEventsFromBlocks") {
                const [, , from, to] = call.params;
                ranges.push([from, to]);
                result = {past_events: from <= 2001 && to >= 2001 ? [rawRpcEvent()] : []};
            } else if (call.method === "tol_getTransaction") {
                result = rawRpcTransaction();
            } else {
                throw new Error(`Unexpected RPC method: ${call.method}`);
            }
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result}));
        });
        try {
            const puller = new EventPuller(url, contract, EVENT_ABI, 1);
            expect(await puller.pull()).toEqual([]);
            expect(await puller.pull()).toEqual([]);
            expect(await puller.pull()).toEqual([expectedEvent]);
            expect(await puller.pull()).toEqual([]);
            expect(ranges).toEqual([[1, 1000], [1001, 2000], [2001, 2001]]);
            expect(puller.fromBlockIdx).toBe(2002);
        } finally {
            await close(server);
        }
    });

    it("retries the same block after event decoding fails", async () => {
        const ranges: number[][] = [];
        let malformed = true;
        const {server, url} = await serve(async (req, res) => {
            const call = await readJson(req);
            let result: any = 17;
            if (call.method === "tol_getPastEventsFromBlocks") {
                ranges.push(call.params.slice(2));
                result = {past_events: [rawRpcEvent(17, malformed ? "0x01" : encodedData)]};
            } else if (call.method === "tol_getTransaction") {
                result = rawRpcTransaction();
            }
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result}));
        });
        try {
            const puller = new EventPuller(url, contract, EVENT_ABI, 17);
            await expect(puller.pull()).rejects.toThrow();
            expect(puller.fromBlockIdx).toBe(17);
            malformed = false;
            expect(await puller.pull()).toEqual([expectedEvent]);
            expect(ranges).toEqual([[17, 17], [17, 17]]);
            expect(puller.fromBlockIdx).toBe(18);
        } finally {
            await close(server);
        }
    });

    it("retries the same block after an RPC rejection", async () => {
        let fail = true;
        const ranges: number[][] = [];
        const {server, url} = await serve(async (req, res) => {
            const call = await readJson(req);
            res.setHeader("Content-Type", "application/json");
            if (call.method === "tol_getBlockCount") {
                res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result: 17}));
                return;
            }
            if (call.method === "tol_getTransaction") {
                res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result: rawRpcTransaction()}));
                return;
            }
            ranges.push(call.params.slice(2));
            res.end(JSON.stringify(fail ?
                {jsonrpc: "2.0", id: call.id, error: {code: -32000, message: "temporary read failure"}} :
                {jsonrpc: "2.0", id: call.id, result: {past_events: [rawRpcEvent(17)]}}));
        });
        try {
            const puller = new EventPuller(url, contract, EVENT_ABI, 17);
            await expect(puller.pull()).rejects.toThrow("temporary read failure");
            expect(puller.fromBlockIdx).toBe(17);
            fail = false;
            expect(await puller.pull()).toEqual([expectedEvent]);
            expect(ranges).toEqual([[17, 17], [17, 17]]);
        } finally {
            await close(server);
        }
    });
});

describe("event notifications", () => {
    it("subscription snapshots cannot mutate the stored callback filters", () => {
        let isolatedNotifier!: typeof notifier;
        jest.isolateModules(() => { isolatedNotifier = require("../src/subscriber/notifier"); });
        const filter = {eventTypes: ["ProductOffering"], metadata: ["prd"], ownIss: publisher};
        isolatedNotifier.add("http://desmos-copy.test/notifications", filter);
        filter.eventTypes.push("UnintendedEvent"); filter.metadata.push("sbx");
        const first = isolatedNotifier.subscriptions().find(subscription => subscription.notificationEndpoint === "http://desmos-copy.test/notifications")!;
        first.eventTypes.push("UnintendedEvent"); first.metadata.push("sbx");
        expect(isolatedNotifier.subscriptions().find(subscription => subscription.notificationEndpoint === "http://desmos-copy.test/notifications")).toEqual({
            eventTypes: ["ProductOffering"], metadata: ["prd"], notificationEndpoint: "http://desmos-copy.test/notifications"
        });
    });
    it("enriches callbacks from the confirmed transaction sender, not the event's author argument", async () => {
        let isolatedNotifier!: typeof notifier;
        jest.isolateModules(() => { isolatedNotifier = require("../src/subscriber/notifier"); });
        const received: any[] = [];
        const callback = await serve(async (req, res) => {
            received.push(await readJson(req)); res.statusCode = 204; res.end();
        });
        const source = await serve(async (req, res) => {
            const call = await readJson(req);
            const result = call.method === "tol_getBlockCount" ? 2001 :
                call.method === "tol_getPastEventsFromBlocks" ? {past_events: [rawRpcEvent()]} :
                call.method === "tol_getTransaction" ? {
                    transaction_hash: "9a".repeat(32), block_hash: "bc".repeat(32), transaction_index: 0,
                    sender_address: converters.toTolHexAddress("0x" + "34".repeat(20)).slice(2),
                    receiver_address: contract.slice(2), value: "0", gas: "100000", gas_price: "1", data: "",
                    nonce: "0", network_id: 1, confirmation_timestamp: 1705401561000,
                    gas_used: "50000", gas_refunded: "0", new_address: "", output: "", excepted: false, exception: 0
                } : null;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({jsonrpc: "2.0", id: call.id, result}));
        });
        try {
            isolatedNotifier.add(callback.url, {eventTypes: ["ProductOffering"], ownIss: publisher});
            await isolatedNotifier.notify(await new EventPuller(source.url, contract, EVENT_ABI, 2001).pull());
            expect(received[0].ethereumAddress).toBe("0x3434343434343434343434343434343434343434");
        } finally { await close(callback.server); await close(source.server); }
    });
    it("posts matching own-ISS events regardless of hexadecimal casing", async () => {
        const received: DomeEvent[] = [];
        const {server, url} = await serve(async (req, res) => {
            received.push(await readJson(req));
            res.statusCode = 204;
            res.end();
        });
        try {
            notifier.add(url, {eventTypes: ["ProductOffering"], ownIss: publisher.toUpperCase()});
            await notifier.notify([
                expectedEvent,
                {...expectedEvent, eventType: "UnsubscribedType"},
                {...expectedEvent, publisherAddress: "0x" + "cd".repeat(32)}
            ]);
            expect(received).toEqual([expectedEvent]);
        } finally {
            await close(server);
        }
    });
});
