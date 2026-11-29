import axios from 'axios';
import { computeEventKey, evidenceOf } from './event-key';
import {
  decodeSubgraphId,
  normalizeRpcLog,
  normalizeSubgraphEntity,
  parseQuantity,
  RpcLog,
  SubgraphProposalAdded,
} from './normalize';
import { JsonRpcHttpClient } from './rpc.client';

/**
 * LIVE check, skipped unless both DORI_LIVE_RPC_URL (Ethereum Sepolia
 * JSON-RPC over HTTP) and DORI_LIVE_SUBGRAPH_URL are set, so a plain
 * `npx jest` stays offline.
 *
 * It proves that the subgraph entity id (txHash || uint32 LE logIndex) carries
 * the BLOCK-WIDE log index, i.e. the one eth_getTransactionReceipt reports,
 * and not a transaction-local index. It also proves that the RPC log and the
 * subgraph entity of the same event normalise to the same EventKey AND the
 * same digest (the log carries `bytes data` ABI-encoded, the subgraph the
 * decoded value). Neither URL is ever printed or included
 * in an assertion message: both may carry an API key.
 */

const RPC_URL = process.env.DORI_LIVE_RPC_URL?.trim();
const SUBGRAPH_URL = process.env.DORI_LIVE_SUBGRAPH_URL?.trim();
const LIVE = Boolean(RPC_URL && SUBGRAPH_URL);

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TOPIC0 =
  '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e';
const SAMPLE_SIZE = 10;

interface ReceiptLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: string;
  blockNumber?: string;
  transactionHash: string;
}
interface Receipt {
  transactionHash: string;
  blockNumber: string;
  logs: ReceiptLog[];
}
type GraphEntity = SubgraphProposalAdded;
interface Row {
  txHash: string;
  blockNumber: string;
  decodedLogIndex: number;
  receiptLogIndex: number;
  receiptLogs: number;
  eventKey: string;
}

async function querySubgraph(url: string): Promise<GraphEntity[]> {
  const query = `{ proposalAddeds(first: ${SAMPLE_SIZE}, orderBy: blockNumber, orderDirection: asc) { id transactionHash blockNumber proposalId proposalType data } }`;
  let status: number;
  let body: any;
  try {
    const res = await axios.post(
      url,
      { query },
      {
        timeout: 20000,
        headers: { 'Content-Type': 'application/json' },
        validateStatus: () => true,
      },
    );
    status = res.status;
    body = res.data;
  } catch (err: any) {
    // axios errors carry the request config (and URL): keep only the code.
    throw new Error(`subgraph request failed: ${err?.code ?? 'request error'}`);
  }
  if (status < 200 || status >= 300) {
    throw new Error(`subgraph request failed: HTTP ${status}`);
  }
  if (body?.errors) {
    throw new Error(
      `subgraph query failed: ${String(body.errors?.[0]?.message ?? 'error').slice(0, 200)}`,
    );
  }
  const list = body?.data?.proposalAddeds;
  if (!Array.isArray(list))
    throw new Error('subgraph returned no proposalAddeds');
  return list as GraphEntity[];
}

const liveDescribe = LIVE ? describe : describe.skip;

liveDescribe(
  'LIVE: subgraph id logIndex is block-wide (matches the receipt)',
  () => {
    const rows: Row[] = [];

    afterAll(() => {
      if (rows.length === 0) return;
      // eslint-disable-next-line no-console
      console.log(
        'DORI live logIndex check (chainId 11155111)\n' +
          rows
            .map((r) =>
              [
                r.txHash,
                `block=${r.blockNumber}`,
                `decoded=${r.decodedLogIndex}`,
                `receipt=${r.receiptLogIndex}`,
                `logs=${r.receiptLogs}`,
                `key=${r.eventKey}`,
              ].join('  '),
            )
            .join('\n'),
      );
    });

    it('decoded logIndex equals the receipt logIndex, and is block-wide', async () => {
      const entities = await querySubgraph(SUBGRAPH_URL as string);
      expect(entities.length).toBeGreaterThan(0);

      const rpc = new JsonRpcHttpClient(RPC_URL as string, 20000);
      let blockWideSeen = false;

      for (const entity of entities) {
        const { txHash, logIndex } = decodeSubgraphId(entity.id);
        expect(txHash).toBe(entity.transactionHash.toLowerCase());

        const receipt = await rpc.call<Receipt | null>(
          'eth_getTransactionReceipt',
          [txHash],
        );
        expect(receipt).not.toBeNull();
        const r = receipt as Receipt;
        expect(r.transactionHash.toLowerCase()).toBe(txHash);

        const log = r.logs.find(
          (l) =>
            l.address.toLowerCase() === CONTRACT &&
            l.topics[0]?.toLowerCase() === TOPIC0 &&
            parseQuantity(l.logIndex) === logIndex,
        );
        // The decoded index must address a ProposalAdded log of the contract.
        expect(log).toBeDefined();
        const receiptLogIndex = parseQuantity((log as ReceiptLog).logIndex);
        expect((log as ReceiptLog).transactionHash.toLowerCase()).toBe(txHash);
        expect(logIndex).toBe(receiptLogIndex);

        // Same event, two encodings: the evidence must still be identical.
        const fromRpc = normalizeRpcLog(
          'getlogs',
          {
            ...(log as ReceiptLog),
            blockNumber: (log as ReceiptLog).blockNumber ?? r.blockNumber,
          } as RpcLog,
          { chainId: CHAIN_ID },
        );
        const fromGraph = normalizeSubgraphEntity(entity, {
          chainId: CHAIN_ID,
          contract: CONTRACT,
        });
        expect(fromRpc.data).toBe(fromGraph.data);
        expect(evidenceOf(fromRpc)).toEqual(evidenceOf(fromGraph));

        if (logIndex >= r.logs.length) blockWideSeen = true;

        rows.push({
          txHash,
          blockNumber: entity.blockNumber,
          decodedLogIndex: logIndex,
          receiptLogIndex,
          receiptLogs: r.logs.length,
          eventKey: computeEventKey({
            chainId: CHAIN_ID,
            contract: CONTRACT,
            txHash,
            logIndex,
          }),
        });
      }

      // A tx-local index could never be >= the number of logs of its own tx.
      expect(blockWideSeen).toBe(true);
    }, 120000);
  },
);
