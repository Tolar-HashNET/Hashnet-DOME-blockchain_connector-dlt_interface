import {converters, RpcPastEvent, StrHexAddress} from "@tolar/web3-plugin-tolar";
import {AbiParameter, HexString, Web3} from "web3";
import {toTimestampMilliseconds} from "./funcs";

export interface DomeEvent {
    id: number;
    publisherAddress: StrHexAddress;
    entityIDHash: HexString;
    previousEntityHash: HexString;
    eventType: string;
    timestamp: number;
    dataLocation: string;
    relevantMetadata: string[];
    ethereumAddress: HexString;
}

export interface SubscriberFilter {
    eventTypes: string[],
    metadata?: string[],
    ownIss: string
}

export function decodeDomeEvent(rpcPastEvent: RpcPastEvent, web3: Web3, eventDOMEv1AbiParams: readonly AbiParameter[]): Omit<DomeEvent, "ethereumAddress"> {
    const rawParams = web3.eth.abi.decodeLog(
        eventDOMEv1AbiParams,
        rpcPastEvent.data,
        [rpcPastEvent.topicArg0, rpcPastEvent.topicArg1, rpcPastEvent.topicArg2]);

    return {
        id: Number(rawParams.index as bigint),
        publisherAddress: (rawParams.publisherAddress ?? rawParams.origin) as HexString,
        entityIDHash: rawParams.entityIDHash as HexString,
        previousEntityHash: rawParams.previousEntityHash as HexString,
        eventType: rawParams.eventType as string,
        timestamp: toTimestampMilliseconds(Number(rawParams.timestamp as bigint)),
        dataLocation: rawParams.dataLocation as string,
        relevantMetadata: rawParams.metadata as string[]
    };
}

export function toDomeEvent(rpcPastEvent: RpcPastEvent, web3: Web3, eventDOMEv1AbiParams: readonly AbiParameter[], ethereumAddress: HexString): DomeEvent {
    return {...decodeDomeEvent(rpcPastEvent, web3, eventDOMEv1AbiParams), ethereumAddress};
}

export async function toDomeEvents(rpcEvents: RpcPastEvent[], web3: Web3, inputs: readonly AbiParameter[]): Promise<DomeEvent[]> {
    const senders = new Map<string, HexString>();
    const events: DomeEvent[] = [];
    for (const event of rpcEvents) {
        if (!/^0x[0-9a-f]{64}$/i.test(event.transactionHash) || !/^0x[0-9a-f]{64}$/i.test(event.blockHash)) {
            throw new Error("Event transaction identity is invalid");
        }
        const key = `${event.transactionHash}:${event.blockHash}`.toLowerCase();
        let ethereumAddress = senders.get(key);
        if (ethereumAddress === undefined) {
            // The native lookup covers both migrated V1 and V2 transactions.
            // Event arguments and the local publishing key are not proof of a historical sender.
            const transaction = await web3.tolar.getTransaction(event.transactionHash);
            if (transaction.transactionHash.toLowerCase() !== event.transactionHash.toLowerCase() ||
                transaction.blockHash.toLowerCase() !== event.blockHash.toLowerCase() ||
                transaction.excepted !== false || !/^0x54[0-9a-f]{48}$/i.test(transaction.senderAddress)) {
                throw new Error("Event transaction sender is unavailable or inconsistent");
            }
            ethereumAddress = converters.toEthAddress(transaction.senderAddress).toLowerCase() as HexString;
            if (converters.toTolHexAddress(ethereumAddress) !== transaction.senderAddress.toLowerCase()) {
                throw new Error("Event transaction sender checksum is invalid");
            }
            senders.set(key, ethereumAddress);
        }
        events.push(toDomeEvent(event, web3, inputs, ethereumAddress));
    }
    return events;
}
