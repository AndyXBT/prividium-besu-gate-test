import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import solc from 'solc';
import { defineChain, createPublicClient, http, encodeFunctionData, encodeDeployData,
  toFunctionSelector, toEventSelector, keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const [core, besuHome] = process.argv.slice(2);
const root = new URL('..', import.meta.url).pathname, W = root + 'work', R = root + 'results';
fs.mkdirSync(W, { recursive: true }); fs.rmSync(R, { recursive: true, force: true }); fs.mkdirSync(R);
const NODE = 'http://127.0.0.1:8545', API = 'http://127.0.0.1:8000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1e8, ...opts });

// ---- throwaway actors, new on every run
const names = ['admin', 'deployer', 'officer', 'auditor', 'custA', 'custB'];
const who = Object.fromEntries(names.map((n) => [n, privateKeyToAccount(generatePrivateKey())]));
fs.writeFileSync(W + '/accounts_allowlist.toml',
  `accounts-allowlist=[${names.map((n) => `"${who[n].address}"`).join(',')}]\n`);

// ---- output
const summary = [], rawLines = [];
let section = '';
const save = () => { fs.writeFileSync(R + '/rpc-raw.jsonl', rawLines.join('\n') + '\n'); fs.writeFileSync(R + '/summary.txt', summary.join('\n').trim() + '\n'); };
const head = (t) => { section = t; summary.push(`\n== ${t}`); console.log(`\n== ${t}`); };
const show = (k, v) => { const line = `${k.padEnd(68)} ${v}`; summary.push(line); console.log(line); save(); };

async function rpcRaw(url, method, params, token, label) {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) } });
  const body = await res.json();
  if (label) rawLines.push(JSON.stringify({ section, label, via: url.startsWith(API) ? 'proxy' : 'node', method, params, status: res.status, body }));
  return { status: res.status, ...body };
}
const short = (r) => r.error ? `REFUSED [HTTP ${r.status}, ${r.error.code}] ${r.error.message}`
  : r.result === null ? 'null' : typeof r.result === 'string' ? `OK ${r.result.replace(/^0x0{20,}/, '0x0..')}`
  : Array.isArray(r.result) ? `OK ${r.result.length} item(s)` : 'OK (object)';

async function api(method, path, body, token) {
  const res = await fetch(API + path, { method, body: body && JSON.stringify(body),
    headers: { origin: 'http://localhost:3000', ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: 'Bearer ' + token }) } });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 500)}`);
  return json;
}
async function login(a) {
  const m = await api('POST', '/api/siwe-messages', { address: a.address, domain: 'localhost:3000' });
  const message = m.msg ?? m.message;
  const r = await api('POST', '/api/auth/login/crypto-native', { message, nonceToken: m.nonceToken, signature: await a.signMessage({ message }) });
  if (!r.token) throw new Error('no token: ' + Object.keys(r));
  return r.token;
}
async function waitFor(url) {
  for (let i = 0; i < 120; i++) { try { await fetch(url); return; } catch { await sleep(1000); } }
  throw new Error('not up: ' + url);
}

// ---- start chain and Prividium
sh('bash', [root + 'scripts/start-besu.sh', besuHome, W]);
await waitFor(NODE);
for (let i = 0; i < 90; i++) { if (BigInt((await rpcRaw(NODE, 'eth_blockNumber', [])).result) > 2n) break; await sleep(1000); }
sh('su', ['postgres', '-c', "psql -q -c 'drop database if exists gate with (force)' -c 'create database gate'"]);
sh('bash', [root + 'scripts/env.sh', core, who.admin.address]);
const appDir = core + '/apps/permissions-api';
fs.writeFileSync(R + '/db-setup.log', sh('bash', ['-c', 'pnpm db:migrate 2>&1 && pnpm db:seed 2>&1'], { cwd: appDir }));
const apiLog = fs.openSync(W + '/prividium.log', 'w');
const server = spawn('node_modules/.bin/tsx', ['src/main.ts'], { cwd: appDir, stdio: ['ignore', apiLog, apiLog] });
process.on('exit', () => server.kill());
await waitFor(API + '/rpc');
const versions = { besu: (await rpcRaw(NODE, 'web3_clientVersion', [])).result, peers: (await rpcRaw(NODE, 'net_peerCount', [])).result,
  core: sh('git', ['-C', core, 'rev-parse', 'HEAD']).trim(), node: process.version,
  postgres: sh('su', ['postgres', '-c', 'psql -tAc "show server_version"']).trim() };
fs.writeFileSync(R + '/versions.json', JSON.stringify(versions, null, 2) + '\n');

const chain = defineChain({ id: 2718, name: 'qbft', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [NODE] } } });
const pub = createPublicClient({ chain, transport: http(NODE), pollingInterval: 500 });
const src = fs.readFileSync(root + 'contracts/LoanBook.sol', 'utf8');
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { L: { content: src } },
  settings: { evmVersion: 'shanghai', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } } }))).contracts.L.LoanBook;
const abi = out.abi, bytecode = '0x' + out.evm.bytecode.object;

async function signed(a, to, data) {
  const nonce = await pub.getTransactionCount({ address: a.address });
  return a.signTransaction({ chainId: 2718, type: 'eip1559', nonce, to, data, gas: 800000n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });
}
async function send(url, a, to, data, token, label) {
  const tx = await signed(a, to, data), hash = keccak256(tx);
  const r = await rpcRaw(url, 'eth_sendRawTransaction', [tx], token, label);
  let receipt;
  if (!r.error) receipt = await pub.waitForTransactionReceipt({ hash, timeout: 40000 });
  return { r, hash, receipt, text: r.error ? short(r) : `OK mined, status=${receipt.status}` };
}
const d = (fn, args) => encodeFunctionData({ abi, functionName: fn, args });
const call = (url, fromActor, fn, args, token, label) =>
  rpcRaw(url, 'eth_call', [{ from: who[fromActor].address, to: book, data: d(fn, args) }, 'latest'], token, label);

const { receipt: dep } = await send(NODE, who.deployer, undefined, encodeDeployData({ abi, bytecode }));
const book = dep.contractAddress;

// ---- policy
const at = await login(who.admin);
const mkRole = (roleName, systemPermissions = []) => api('POST', '/api/roles', { roleName, systemPermissions }, at);
const roles = { officer: await mkRole('loanOfficer'), auditor: await mkRole('auditor'), customer: await mkRole('customer') };
const users = {}, tok = {};
for (const [n, r] of [['officer', 'officer'], ['auditor', 'auditor'], ['custA', 'customer'], ['custB', 'customer'], ['deployer', null]]) {
  users[n] = await api('POST', '/api/users', { displayName: n, roles: r ? [roles[r].id] : [], wallets: [who[n].address] }, at);
  tok[n] = await login(who[n]);
}
await api('POST', '/api/contracts', { contractAddress: book, abi: JSON.stringify(abi), name: 'LoanBook', description: null, templateId: null, disclosureStartBlock: '0x0' }, at);
const fnPerm = (sig, ruleType, accessType, extra) => api('POST', '/api/contract-permissions',
  { contractAddress: book, methodSelector: toFunctionSelector(sig), functionSignature: sig, ruleType, accessType, ...extra }, at);
const recordPerm = () => fnPerm('record(address,uint256)', 'checkRole', 'write', { roles: [{ id: roles.officer.id }] });
let rp = await recordPerm();
await fnPerm('outstandingOf(address)', 'restrictArgument', 'read', { argumentRestrictions: [{ argumentIndex: 0 }] });
const topic0 = toEventSelector('LoanRecorded(address,uint256)');
const evPerm = (role, cond) => api('POST', '/api/event-permissions', { contractAddress: book, topic0Constant: topic0,
  topic1Constant: null, topic2Constant: null, topic3Constant: null, topic1ConditionType: cond, topic2ConditionType: null, topic3ConditionType: null, roles: [{ id: roles[role].id }] }, at);
await evPerm('auditor', null);
await evPerm('customer', 'userAddress');

// ---- 1. revocation with a live session
head('1. Revocation while the session stays open (same token throughout)');
const rec = (amount, label, borrower = 'custA') => send(API + '/rpc', who.officer, book, d('record', [who[borrower].address, amount]), tok.officer, label);
const first = await rec(100n, 'officer baseline'); show('officer records a loan', first.text);
show('officer records a loan for custB', (await rec(200n, 'officer records for custB', 'custB')).text);
const setRoles = (ids) => api('PUT', `/api/users/${users.officer.id}`, { displayName: 'officer', roles: ids, wallets: [who.officer.address] }, at);
await setRoles([]);
show('role removed -> officer records again, no delay', (await rec(1n, 'after role removal')).text);
await setRoles([roles.officer.id]);
show('role restored -> officer records', (await rec(2n, 'after role restore')).text);
await api('DELETE', `/api/contract-permissions/${rp.id}`, undefined, at);
show('function rule deleted -> officer records', (await rec(3n, 'after rule delete')).text);
await setRoles([]);
show('role and rule both gone -> officer sends straight to the node', (await send(NODE, who.officer, book, d('record', [who.custA.address, 7n]), undefined, 'revoked officer direct')).text);
await setRoles([roles.officer.id]); rp = await recordPerm();

// ---- 2. events
head('2. Event reads: eth_getLogs for LoanRecorded (contract address filter)');
const logsParams = [{ address: book, fromBlock: '0x0', toBlock: 'latest' }];
const borrowerOf = (l) => ['custA', 'custB'].find((c) => l.topics[1].endsWith(who[c].address.slice(2).toLowerCase()));
for (const n of ['auditor', 'custA', 'custB', 'officer', 'deployer']) {
  const r = await rpcRaw(API + '/rpc', 'eth_getLogs', logsParams, tok[n], n + ' getLogs');
  show(`proxy: ${n}`, r.error ? short(r) : `${r.result.length} log(s): ${r.result.map(borrowerOf).join(',')}`);
}
const anon = await rpcRaw(NODE, 'eth_getLogs', logsParams, undefined, 'anon getLogs');
show('node : no login', `${anon.result.length} log(s): ${anon.result.map(borrowerOf).join(',')}`);
for (const n of ['auditor', 'custA', 'custB']) {
  const r = await rpcRaw(API + '/rpc', 'eth_getTransactionReceipt', [first.hash], tok[n], n + ' receipt');
  show(`proxy: ${n} asks for receipt of the first loan tx (sent by officer)`, r.result ? `receipt with ${r.result.logs.length} log(s)` : short(r));
}
const nr = await rpcRaw(NODE, 'eth_getTransactionReceipt', [first.hash], undefined, 'anon receipt');
show('node : same receipt, no login', `receipt with ${nr.result.logs.length} log(s)`);

// ---- 3. deployment
head('3. Contract deployment');
const deployData = encodeDeployData({ abi, bytecode });
const dp = () => send(API + '/rpc', who.deployer, undefined, deployData, tok.deployer, 'deploy via proxy');
show('proxy: user without deploy permission', (await dp()).text);
show('node : same user', (await send(NODE, who.deployer, undefined, deployData, undefined, 'deploy direct')).text);
const depRole = await mkRole('releaseEngineer', ['contract_deployment']);
await api('PUT', `/api/users/${users.deployer.id}`, { displayName: 'deployer', roles: [depRole.id], wallets: [who.deployer.address] }, at);
show('proxy: same user after contract_deployment is granted', (await dp()).text);

// ---- 4. two permission layers
head('4. Besu account allowlist together with Prividium rules');
const perm = async (method, a) => { for (let i = 0; i < 4; i++) { const r = await rpcRaw(`http://127.0.0.1:${8545 + i}`, method, [[a.address]], undefined, `node${i} ${method}`); if (r.error) throw new Error(JSON.stringify(r.error)); } };
await perm('perm_removeAccountsFromAllowlist', who.officer);
show('Prividium allows, Besu allowlist does not: officer via proxy', (await rec(4n, 'besu-blocked via proxy')).text);
await perm('perm_addAccountsToAllowlist', who.officer);
show('both allow: officer via proxy', (await rec(5n, 'both allow')).text);
const custData = d('record', [who.custA.address, 9n]);
show('Besu allows, Prividium does not: custB via proxy', (await send(API + '/rpc', who.custB, book, custData, tok.custB, 'custB proxy')).text);
show('Besu allows, Prividium does not: custB direct to node', (await send(NODE, who.custB, book, custData, undefined, 'custB direct')).text);
show('proxy: custB reads custA balance', short(await call(API + '/rpc', 'custB', 'outstandingOf', [who.custA.address], tok.custB, 'custB reads custA proxy')));
show('node : custB (still allowlisted) reads custA balance', short(await call(NODE, 'custB', 'outstandingOf', [who.custA.address], undefined, 'custB reads custA direct')));
await perm('perm_removeAccountsFromAllowlist', who.custB);
show('node : custB removed from allowlist, sends a tx', (await send(NODE, who.custB, book, custData, undefined, 'removed custB send')).text);
show('node : custB removed from allowlist, reads custA balance', short(await call(NODE, 'custB', 'outstandingOf', [who.custA.address], undefined, 'removed custB read')));

// ---- 5. audit trail
head('5. What Prividium keeps a record of');
const directAgain = await send(NODE, who.officer, book, d('record', [who.custA.address, 11n]), undefined, 'direct marker tx');
const viaProxy = await rec(12n, 'proxy marker tx');
await sleep(3000);
const muts = await api('GET', '/api/audit-logs/db-mutations?limit=200', undefined, at);
fs.writeFileSync(R + '/audit-db-mutations.json', JSON.stringify(muts, null, 2));
const events = await api('GET', '/api/audit-logs?limit=200', undefined, at);
fs.writeFileSync(R + '/audit-events.json', JSON.stringify(events, null, 2));
const tally = (items, f) => JSON.stringify((items ?? []).reduce((m, e) => ({ ...m, [f(e)]: (m[f(e)] ?? 0) + 1 }), {}));
show('audit events by action type', tally(events.items, (e) => e.actionType));
show('audited database changes', tally(muts.items, (m) => `${m.tableName}:${m.operation}`));
const dump = sh('su', ['postgres', '-c', 'pg_dump --data-only --inserts gate']).toLowerCase();
const inDb = (h) => { const t = dump.split('\n').filter((l) => l.includes(h.slice(2).toLowerCase())).map((l) => l.match(/insert into (\S+)/)?.[1]); return t.length ? 'found in ' + [...new Set(t)].join(', ') : 'NOT found'; };
show('database dump: control search for the officer wallet address', inDb(who.officer.address));
show('database dump: hash of a tx sent through the proxy', inDb(viaProxy.hash));
show('database dump: hash of a tx sent straight to the node', inDb(directAgain.hash));
show('Prividium application log (info level): hash of the proxy tx', fs.readFileSync(W + '/prividium.log', 'utf8').toLowerCase().includes(viaProxy.hash.slice(2).toLowerCase()) ? 'found' : 'NOT found');

// ---- 6. network isolation
head('6. Mitigation: node RPC ports closed to the end-user OS account');
try { sh('id', ['bankuser'], { stdio: 'pipe' }); } catch { sh('useradd', ['-M', 'bankuser']); }
const probe = (port, path) => { try { const o = sh('su', ['bankuser', '-s', '/bin/sh', '-c',
  `curl -s -m 5 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' http://127.0.0.1:${port}${path}`], { stdio: 'pipe' }); return o.includes('"result"') ? 'reachable' : 'unexpected: ' + o; } catch (e) { return `blocked (curl exit ${e.status})`; } };
const rule = ['OUTPUT', '-p', 'tcp', '-m', 'multiport', '--dports', '8545:8548', '-m', 'owner', '--uid-owner', 'bankuser', '-j', 'REJECT'];
show('before rule: end user -> node 8545', probe(8545, ''));
try {
  sh('iptables', ['-A', ...rule]);
  fs.writeFileSync(R + '/iptables.txt', sh('iptables', ['-S', 'OUTPUT']));
  for (const p of [8545, 8546, 8547, 8548]) show(`after rule : end user -> node ${p}`, probe(p, ''));
  show('after rule : end user -> Prividium proxy', probe(8000, '/rpc'));
  show('after rule : Prividium -> node (officer records via proxy)', (await rec(13n, 'after firewall')).text);
  sh('iptables', ['-D', ...rule]);
} catch (e) { show('isolation step could not run', String(e.message).slice(0, 200)); }

save(); server.kill(); process.exit(0);
