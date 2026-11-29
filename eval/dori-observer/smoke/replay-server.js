#!/usr/bin/env node
/*
 * Minimal replay server for the DORI observer SMOKE run. It is not the
 * experiment replay server (that lives in performance-testing): it only
 * speaks the three things the observer needs, for a short window of the real
 * dataset, so that `npm run dori:observer:smoke` has something to observe.
 *
 *   HTTP  eth_blockNumber   the simulated head
 *         eth_getLogs       ProposalAdded logs up to the head
 *   WS    eth_subscribe("logs") then eth_subscription notifications as the head passes each event
 *
 * Events come from the local subgraph (the dataset is already there), turned
 * back into what a node would report: log.data is the ABI-encoded `bytes data`
 * parameter, the subgraph stores the decoded value.
 *
 * The simulated head starts at FROM-1 and moves REPLAY_BLOCKS_PER_SEC blocks
 * per second once the first client talks to it.
 *
 * Environment (all optional):
 *   REPLAY_PORT             18545
 *   REPLAY_SUBGRAPH_URL     http://localhost:18000/subgraphs/name/fincube-dori-sepolia
 *   REPLAY_FROM_BLOCK       8982308
 *   REPLAY_WINDOW           1200   blocks replayed
 *   REPLAY_BLOCKS_PER_SEC   60
 *   REPLAY_DROP_WS_EVERY    0      drop every n-th WebSocket notification (missed notifications)
 *
 * Output: JSON lines on stdout. On SIGTERM it prints a `summary` line.
 */
'use strict';

const http = require('http');
const path = require('path');
const { createRequire } = require('module');

// Reuse the audit-trail service's dependencies; nothing is installed here.
const service = path.join(__dirname, '../../../backend/audit-trail-service');
const requireService = createRequire(path.join(service, 'package.json'));
const { WebSocketServer } = requireService('ws');
const { defaultAbiCoder } = requireService('@ethersproject/abi');
const axios = requireService('axios');

const PORT = Number(process.env.REPLAY_PORT || 18545);
const SUBGRAPH =
  process.env.REPLAY_SUBGRAPH_URL ||
  'http://localhost:18000/subgraphs/name/fincube-dori-sepolia';
const FROM = Number(process.env.REPLAY_FROM_BLOCK || 8982308);
const WINDOW = Number(process.env.REPLAY_WINDOW || 1200);
const BPS = Number(process.env.REPLAY_BLOCKS_PER_SEC || 60);
const DROP_EVERY = Number(process.env.REPLAY_DROP_WS_EVERY || 0);

const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TOPIC0 =
  '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e';
const LAST = FROM + WINDOW;

const say = (event, fields = {}) =>
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n',
  );

const hex = (n) => '0x' + BigInt(n).toString(16);
const pad32 = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');

async function loadLogs() {
  const query =
    'query ($from: BigInt!, $to: BigInt!) { proposalAddeds(first: 1000, ' +
    'where: {blockNumber_gte: $from, blockNumber_lte: $to}, orderBy: blockNumber) ' +
    '{ id transactionHash proposalId proposalType data blockNumber } }';
  const res = await axios.post(
    SUBGRAPH,
    { query, variables: { from: String(FROM), to: String(LAST) } },
    { timeout: 20000 },
  );
  const list = res.data?.data?.proposalAddeds;
  if (!Array.isArray(list)) throw new Error('subgraph returned no events');
  return list
    .map((e) => ({
      address: CONTRACT,
      topics: [TOPIC0, pad32(e.proposalType), pad32(e.proposalId)],
      // what a node reports: the bytes parameter ABI-encoded
      data: defaultAbiCoder.encode(['bytes'], [e.data]),
      blockNumber: hex(e.blockNumber),
      blockHash: pad32(BigInt(e.blockNumber)), // placeholder, the observer never reads it
      transactionHash: e.transactionHash.toLowerCase(),
      transactionIndex: '0x0',
      // entity id = txHash (32 bytes) || logIndex (uint32, little-endian)
      logIndex: hex(Buffer.from(e.id.slice(66), 'hex').readUInt32LE(0)),
      removed: false,
      _block: Number(e.blockNumber),
    }))
    .sort((a, b) => a._block - b._block || Number(a.logIndex) - Number(b.logIndex));
}

let clockStart = null;
const startClock = () => {
  if (clockStart === null) {
    clockStart = Date.now();
    say('clock_started', { head: head() });
  }
};
const head = () =>
  clockStart === null
    ? FROM - 1
    : Math.min(LAST, FROM - 1 + Math.floor(((Date.now() - clockStart) / 1000) * BPS));

const stats = { getLogsCalls: 0, getLogsServed: 0, wsSent: 0, wsDropped: 0 };

function outOfLog(l) {
  const { _block, ...log } = l;
  void _block;
  return log;
}

function rpc(logs, req) {
  const id = req.id ?? null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (req.method) {
    case 'eth_blockNumber':
      startClock();
      return ok(hex(head()));
    case 'eth_chainId':
      return ok('0xaa36a7');
    case 'eth_getLogs': {
      startClock();
      stats.getLogsCalls++;
      const f = (req.params && req.params[0]) || {};
      const from = Number(BigInt(f.fromBlock));
      const to = Math.min(Number(BigInt(f.toBlock)), head());
      const topics = f.topics || [];
      const out = logs.filter(
        (l) =>
          l._block >= from &&
          l._block <= to &&
          (!f.address || String(f.address).toLowerCase() === l.address) &&
          topics.every((t, i) => t == null || String(t).toLowerCase() === l.topics[i]),
      );
      stats.getLogsServed += out.length;
      return ok(out.map(outOfLog));
    }
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${req.method}` },
      };
  }
}

async function main() {
  const logs = await loadLogs();
  say('loaded', { events: logs.length, from: FROM, to: LAST, blocksPerSec: BPS });

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const reply = Array.isArray(msg) ? msg.map((m) => rpc(logs, m)) : rpc(logs, msg);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });

  const wss = new WebSocketServer({ server });
  const subs = new Map(); // socket -> { id, cursor, filter }
  let seq = 0;
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.method === 'eth_subscribe' && msg.params?.[0] === 'logs') {
        startClock();
        const id = '0x' + (++seq).toString(16).padStart(4, '0');
        // history is not replayed to a new subscriber, like a real node
        subs.set(socket, { id, cursor: head(), count: 0 });
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: id }));
        say('ws_subscribed', { head: head() });
      } else if (msg.method === 'eth_unsubscribe') {
        subs.delete(socket);
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: true }));
      } else {
        socket.send(JSON.stringify(rpc(logs, msg)));
      }
    });
    socket.on('close', () => subs.delete(socket));
    socket.on('error', () => subs.delete(socket));
  });

  const pump = setInterval(() => {
    const h = head();
    for (const [socket, sub] of subs) {
      if (socket.readyState !== 1) continue;
      const due = logs.filter((l) => l._block > sub.cursor && l._block <= h);
      sub.cursor = h;
      for (const l of due) {
        sub.count++;
        if (DROP_EVERY > 0 && sub.count % DROP_EVERY === 0) {
          stats.wsDropped++;
          continue;
        }
        stats.wsSent++;
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'eth_subscription',
            params: { subscription: sub.id, result: outOfLog(l) },
          }),
        );
      }
    }
  }, 50);

  server.listen(PORT, '0.0.0.0', () => say('listening', { port: PORT }));

  const stop = () => {
    clearInterval(pump);
    say('summary', { head: head(), events: logs.length, ...stats });
    server.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  say('fatal', { message: String(err?.message || err).slice(0, 300) });
  process.exit(1);
});
