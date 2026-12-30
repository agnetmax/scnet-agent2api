// test-llmapi-preflight.mjs — 回归 SCNet 0.1.17：
// 1) LLMAPI 通用资源包不被当成模型名；模型专属零额度仍拦截且通用包不覆盖专属模型；
// 2) 无专属额度的模型可用通用包放行；上游 HTTP 434 归为 402 quota_exhausted；
// 3) 4.5.1 statistics 的 modelName 优先、有效零额度/通用包窗口保留；
// 4) 官方「仅使用免费额度」开关状态在拦截提示中展示（关闭仍由插件本地免费模式拦截）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const wasmPath = path.join('dist', 'scnet.wasm');
const wasmBytes = fs.readFileSync(wasmPath);
const now = 1_800_000_000_000;
const HOUR = 3600_000;
const isoBJ = (t) => new Date(t + 8 * HOUR).toISOString().slice(0, 19);
const VALID = isoBJ(now + 30 * 24 * HOUR);
const EXPIRED = isoBJ(now - 2 * HOUR);

let scenario = null;
let records = [];
let totalBalance = '0';
let policyByModel = new Map();
let upstreamReply = null;
let settingFreeQuotaOnly = true;
let batchFail = false;
let httpCalls = [];
let streamChunks = [];
let stateStore = new Map();
let streams = new Map();
let httpSeq = 0;

const account = {
  id: 'acc-llmapi', provider: 'scnet', identity: 'scnet-u-1', name: 'LLMAPI 测试',
  public: { name: 'LLMAPI 测试' },
  secret: {
    login_kind: 'password', access_token: 'token-fresh', api_key: 'sk-test',
    account_id: 'acct-1', group_id: 'grp-1', user_id: 'u-1', user_name: 'tester',
    cookies: { jsessionid: 'jsessionid=JS', Token: 'Token=cookie' },
    refreshedAt: now,
  },
};

const resp = (body, status = 200, headers = { 'content-type': 'application/json' }) => ({
  status, headers, rawHeaders: Object.entries(headers), body: Buffer.from(body, 'utf8'),
});
const jsonResp = (value, status = 200) => resp(JSON.stringify(value), status);
const okResp = (data) => jsonResp({ code: '0', msg: 'success', data });

function decodeBody(params) {
  return params.body ? Buffer.from(params.body, 'base64').toString('utf8') : '';
}

function handleHttp(params) {
  const url = String(params.url || '');
  const headers = params.headers || {};
  const bodyText = decodeBody(params);
  const record = { method: params.method || '', url, headers, body: bodyText };
  httpCalls.push(record);

  if (url.includes('/acx/charge/account/llmapi/resource/list/statistics')) {
    return okResp({ records, pages: 1, total: records.length, totalBalance, totalPurchaseCount: '0', totalUsed: '0' });
  }
  if (url.includes('/acx/llm/account/model/free-quota/query')) {
    let body = {};
    try { body = JSON.parse(bodyText); } catch {}
    record.bodyJson = body;
    const names = Array.isArray(body.modelNames) ? body.modelNames : [];
    const data = names.map((name) => {
      const p = policyByModel.get(name) || {};
      return {
        modelName: name,
        enabled: p.enabled ?? false,
        exhausted: p.exhausted ?? false,
      };
    });
    return okResp(data);
  }
  if (url.includes('/acx/llm/account/model/free-quota/batch')) {
    let body = {};
    try { body = JSON.parse(bodyText); } catch {}
    record.bodyJson = body;
    if (batchFail) return jsonResp({ code: '500', msg: '仅团队管理员可修改' });
    for (const name of body.modelNames || []) {
      const p = { ...(policyByModel.get(name) || {}), enabled: body.enabled === true };
      policyByModel.set(name, p);
    }
    return okResp(true);
  }
  if (url.includes('/api/llm/v1/chat/completions')) {
    record.bodyJson = JSON.parse(bodyText);
    if (upstreamReply) return upstreamReply;
    return resp('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', 200, { 'content-type': 'text/event-stream' });
  }
  return jsonResp({ code: '404', msg: 'unexpected url' }, 404);
}

function hostDispatch(method, params) {
  switch (method) {
    case 'clock.now': return now;
    case 'account.get': return account;
    case 'account.update': account.secret = JSON.parse(JSON.stringify(params.secret)); account.public = params.public; return { updated: true };
    case 'catalog.get': return {};
    case 'lock.acquire': return 'lock-1';
    case 'lock.release': return {};
    case 'random.bytes': return crypto.randomBytes(params.length).toString('base64');
    case 'state.get': {
      const e = stateStore.get(`${params.scope}:${params.key}`);
      return { revision: e?.revision || 0, schema: params.schema || 1, value: e?.value ?? null, compatible: true };
    }
    case 'state.compare_exchange': {
      const k = `${params.scope}:${params.key}`;
      const rev = stateStore.get(k)?.revision || 0;
      if (rev !== params.revision) return { updated: false };
      stateStore.set(k, { revision: rev + 1, value: params.value });
      return { updated: true };
    }
    case 'settings.get':
      return params.key === 'freeQuotaOnly' ? settingFreeQuotaOnly : null;
    case 'http.open': {
      const reply = handleHttp(params);
      const id = 'h' + (++httpSeq);
      streams.set(id, { body: reply.body, offset: 0 });
      return { status: reply.status, headers: reply.headers, headers_raw: reply.rawHeaders, id };
    }
    case 'http.read': {
      const s = streams.get(params.id);
      if (!s || s.offset >= s.body.length) return { done: true };
      const chunk = s.body.subarray(s.offset, s.offset + 65536);
      s.offset += chunk.length;
      return { done: false, data: chunk.toString('base64') };
    }
    case 'http.close': streams.delete(params.id); return {};
    case 'stream.head': return {};
    case 'stream.chunk': streamChunks.push(params.data); return {};
    default:
      console.log('[host] 未模拟:', method);
      return {};
  }
}

let instance, pending = null;
const imports = {
  agent2api: {
    call(ptr, len) {
      const req = JSON.parse(Buffer.from(instance.exports.memory.buffer, ptr, len).toString('utf8'));
      let reply;
      try { reply = { result: hostDispatch(req.method, req.params) }; }
      catch (e) { reply = { error: { message: String(e) } }; }
      pending = Buffer.from(JSON.stringify(reply));
      return pending.length;
    },
    read(ptr, cap) {
      new Uint8Array(instance.exports.memory.buffer, ptr, cap).set(pending.subarray(0, cap));
      return pending.length;
    },
  },
};
const mod = await WebAssembly.instantiate(wasmBytes, imports);
instance = mod.instance;

function callPlugin(method, params = {}) {
  const bytes = Buffer.from(JSON.stringify({ method, params }));
  const ptr = instance.exports.a2a_alloc(bytes.length);
  new Uint8Array(instance.exports.memory.buffer, ptr, bytes.length).set(bytes);
  const ret = instance.exports.a2a_call(ptr, bytes.length);
  const len = Number(ret >> 32n), outPtr = Number(ret & 0xffffffffn);
  return JSON.parse(Buffer.from(instance.exports.memory.buffer, outPtr, len).toString('utf8'));
}
function okCall(method, params = {}) {
  const r = callPlugin(method, params);
  if (r.error) throw new Error(`[${method}] ${r.error.message} (${r.error.code || '-'})`);
  return r.result;
}
function reset({ recs, total = '0', policies = {}, upstream = null, setting = true, failBatch = false }) {
  records = recs;
  totalBalance = total;
  policyByModel = new Map(Object.entries(policies).map(([k, v]) => [k, { ...v }]));
  upstreamReply = upstream;
  settingFreeQuotaOnly = setting;
  batchFail = failBatch;
  httpCalls = [];
  streamChunks = [];
  stateStore = new Map();
  streams = new Map();
  httpSeq = 0;
  account.secret.refreshedAt = now;
  account.secret.access_token = 'token-fresh';
}
const chatCalls = () => httpCalls.filter((c) => c.url.includes('/api/llm/v1/chat/completions'));
const statsCalls = () => httpCalls.filter((c) => c.url.includes('/resource/list/statistics'));
const policyCalls = () => httpCalls.filter((c) => c.url.includes('/free-quota/query'));
const ask = (model) => callPlugin('conversation', { body: { model, messages: [{ role: 'user', content: 'hi' }] } });

// 0) provider.info 暴露 settings_schema（插件设置页的「仅使用免费额度」开关）
const info = okCall('provider.info');
const schema = info.settings_schema;
if (!schema || schema.version !== 1) throw new Error('缺少 settings_schema: ' + JSON.stringify(info.settings_schema));
const autoField = (schema.fields || []).find((f) => f.key === 'freeQuotaOnly');
if (!autoField || autoField.type !== 'boolean' || autoField.default !== true) {
  throw new Error('freeQuotaOnly 设置字段不对: ' + JSON.stringify(autoField));
}
if (!String(autoField.description).includes('关闭') || !String(autoField.description).includes('按模型定价')) {
  throw new Error('freeQuotaOnly 说明应明确支持开启/关闭: ' + JSON.stringify(autoField.description));
}
console.log('[PASS] provider.info 暴露 freeQuotaOnly 双向布尔开关（默认开启，关闭允许按量计费）');

// 0b) 账号列表令牌有效期：账号视图必须带 longLived=true（前端按该公开字段显示“长期有效”）
if (info.account_features?.long_lived !== true) throw new Error('account_features.long_lived 应为 true');
const listView = okCall('account.view', { secret: account.secret });
if (listView.longLived !== true) throw new Error('account.view 缺 longLived=true: ' + JSON.stringify(listView));
const keyView = okCall('account.view', { secret: { login_kind: 'key', api_key: 'sk-key-only', user_name: 'key-user' } });
if (keyView.longLived !== true) throw new Error('KEY 账号 account.view 缺 longLived=true: ' + JSON.stringify(keyView));
console.log('[PASS] 账号列表令牌有效期：账号登录与 KEY 登录公开视图均声明 longLived=true');

// 1) 用量窗口：modelName 优先；有效零额度保留；通用包单列；过期/停用隐藏
reset({
  recs: [
    { resourceId: 'promo-raw-1', modelName: 'GLM-5.3-Flash', status: 'enable', balance: '0', purchaseCount: '10000000', expireTime: VALID },
    { resourceId: 'SCNet-Max', status: 'enable', balance: '0', purchaseCount: '90000000', expireTime: VALID },
    { resourceId: 'LLMAPI', resourceType: 'LLMAPI', customType: 'FREE-OTHERS', status: 'enable', balance: '9894002', purchaseCount: '10000000', expireTime: VALID },
    { resourceId: 'GLM-5.3-Flash', status: 'disable', balance: '5000000', purchaseCount: '10000000', expireTime: EXPIRED },
    { resourceId: 'LLMAPI', status: 'enable', balance: '999', purchaseCount: '999', expireTime: EXPIRED },
  ],
  total: '9894002',
});
const usage = okCall('usage.query');
const winByKey = Object.fromEntries((usage.windows || []).map((w) => [w.key, w]));
if (!winByKey['GLM-5.3-Flash'] || winByKey['GLM-5.3-Flash'].remaining !== 0) throw new Error('modelName 优先或有效零额度保留失败: ' + JSON.stringify(usage.windows));
if (winByKey['GLM-5.3-Flash'].limit !== 10000000) throw new Error('modelName 记录 limit 不对');
if (!winByKey['LLMAPI'] || winByKey['LLMAPI'].remaining !== 9894002) throw new Error('通用资源包窗口缺失/余额不对');
if (!winByKey['LLMAPI'].label.includes('通用资源包')) throw new Error('通用资源包窗口未标注: ' + winByKey['LLMAPI'].label);
if (Object.keys(winByKey).length !== 3) throw new Error('过期/停用套餐不应出现窗口: ' + Object.keys(winByKey));
if (usage.totalLeft !== 9894002) throw new Error('totalLeft 应采用官方 totalBalance');
console.log('[PASS] 4.5.1 用量窗口：modelName 优先、有效零额度保留、LLMAPI 通用包单列、过期隐藏');

// 2) 专属模型零额度：LLMAPI 有余额也不能绕过预检（不能被当成模型名/通用放行）
reset({
  recs: [
    { resourceId: 'SCNet-Max', status: 'enable', balance: '0', purchaseCount: '90000000', expireTime: VALID },
    { resourceId: 'LLMAPI', status: 'enable', balance: '9894002', purchaseCount: '10000000', expireTime: VALID },
  ],
  total: '9894002',
  policies: { 'SCNet-Max': { enabled: true, exhausted: true }, 'GLM-5.3-Flash': { enabled: false, exhausted: true } },
});
let r = ask('SCNet-Max');
if (!r.error || r.error.code !== 'quota_exhausted' || r.error.status !== 402) throw new Error('SCNet-Max 零额度应本地 402 quota_exhausted: ' + JSON.stringify(r.error));
if (chatCalls().length !== 0) throw new Error('SCNet-Max 零额度不应请求上游');
if (!r.error.message.includes('免费额度已用尽')) throw new Error('SCNet-Max 提示不对: ' + r.error.message);
if (!r.error.message.includes('仅使用免费额度') || !r.error.message.includes('已开启')) throw new Error('应带官方开关状态: ' + r.error.message);
console.log('[PASS] 专属模型零额度本地拦截，LLMAPI 有余额不放行，提示显示官方开关已开启');

// 3) 已过期/停用的专属模型 + 插件设置关闭：本地不再拦截，放行上游按官方策略/计费处理
reset({
  recs: [
    { resourceId: 'GLM-5.3-Flash', status: 'disable', balance: '0', purchaseCount: '100000000', expireTime: EXPIRED },
    { resourceId: 'LLMAPI', status: 'enable', balance: '9894002', purchaseCount: '10000000', expireTime: VALID },
  ],
  total: '9894002',
  policies: { 'GLM-5.3-Flash': { enabled: false, exhausted: true }, 'LLMAPI': { enabled: false, exhausted: false } },
  setting: false,
});
r = ask('GLM-5.3-Flash');
if (r.error) throw new Error('关闭「仅使用免费额度」后不应本地拦截: ' + JSON.stringify(r.error));
if (chatCalls().length !== 1) throw new Error('关闭「仅使用免费额度」后应放行上游一次，实际 ' + chatCalls().length);
if (httpCalls.some((c) => c.url.includes('/free-quota/batch'))) throw new Error('官方开关已是关闭状态时不应重复 PUT');
console.log('[PASS] 关闭「仅使用免费额度」后不再本地拦截，放行上游按模型定价/余额处理');

// 4) 无专属套餐的模型：通用包有余额放行；上游 HTTP 434 → 402 quota_exhausted（中文提示，不是 502）
reset({
  recs: [
    { resourceId: 'SCNet-Max', status: 'enable', balance: '0', purchaseCount: '90000000', expireTime: VALID },
    { resourceId: 'LLMAPI', status: 'enable', balance: '9894002', purchaseCount: '10000000', expireTime: VALID },
  ],
  total: '9894002',
  policies: { 'DeepSeek-V4.1-Flash-261214': { enabled: false, exhausted: false } },
  upstream: jsonResp({ error: { code: '434', message: 'The free quota for this model has been exhausted or expired, and calls have been stopped.' } }, 434),
});
r = ask('DeepSeek-V4.1-Flash-261214');
if (chatCalls().length !== 1) throw new Error('无专属额度的模型有通用包时应放行到上游一次，实际 ' + chatCalls().length);
if (!r.error || r.error.status !== 402 || r.error.code !== 'quota_exhausted') throw new Error('HTTP 434 应归为 402 quota_exhausted: ' + JSON.stringify(r.error));
if (r.error.status === 502 || /upstream_error/.test(r.error.code || '')) throw new Error('434 不应归为 502 upstream_error');
if (!r.error.message.includes('HTTP 434') || !r.error.message.includes('免费额度已用尽或过期')) throw new Error('434 中文提示不对: ' + r.error.message);
if (!r.error.message.includes('通用资源包 LLMAPI 仍有余额')) throw new Error('434 提示应说明通用包余额情况: ' + r.error.message);
const pq = policyCalls().find((c) => c.bodyJson?.modelNames?.includes('DeepSeek-V4.1-Flash-261214'));
if (!pq) throw new Error('拦截提示未查询官方开关状态');
console.log('[PASS] 无专属额度模型由通用包放行；上游 434 归类 402 quota_exhausted 且提示中文归因');

// 5) 通用资源包也耗尽：本地拦截；上游未调用
reset({
  recs: [
    { resourceId: 'LLMAPI', status: 'enable', balance: '0', purchaseCount: '10000000', expireTime: VALID },
  ],
  total: '0',
  policies: { 'DeepSeek-V4.1-Flash-261214': { enabled: false, exhausted: true } },
});
r = ask('DeepSeek-V4.1-Flash-261214');
if (!r.error || r.error.code !== 'quota_exhausted' || r.error.status !== 402) throw new Error('通用包为零应本地拦截: ' + JSON.stringify(r.error));
if (chatCalls().length !== 0) throw new Error('通用包为零不应请求上游');
if (!r.error.message.includes('通用资源包 LLMAPI 已用尽')) throw new Error('通用包耗尽提示不对: ' + r.error.message);
console.log('[PASS] 通用资源包耗尽本地拦截，提示明确');

// 6) classify 接口与客户端指纹 4.5.1
const cls = okCall('classify', { status: 434, body: { error: { code: '434', message: 'The free quota for this model has been exhausted or expired, and calls have been stopped.' } } });
if (cls.kind !== 'quota_limited' || cls.status !== 402) throw new Error('classify(434) 应归 quota_limited/402: ' + JSON.stringify(cls));
const acxCall = httpCalls.find((c) => c.url.includes('/acx/'));
if (!acxCall || String(acxCall.headers.version) !== '4.5.1') throw new Error('请求头 version 不是 4.5.1: ' + acxCall?.headers?.version);
console.log('[PASS] classify(434) → quota_limited/402；客户端指纹已切到 4.5.1');

// 7) 自动开启官方「仅使用免费额度」：跳过已开启模型，逐个 PUT 开启关闭的模型，并 1h 缓存
const autoRecs = [
  { resourceId: 'SCNet-Max', status: 'enable', balance: '0', purchaseCount: '90000000', expireTime: VALID },
  { resourceId: 'GLM-5.3-Flash', status: 'enable', balance: '0', purchaseCount: '10000000', expireTime: VALID },
  { resourceId: 'LLMAPI', status: 'enable', balance: '9894002', purchaseCount: '10000000', expireTime: VALID },
];
reset({
  recs: autoRecs,
  total: '9894002',
  policies: {
    'SCNet-Max': { enabled: true, exhausted: false },
    'GLM-5.3-Flash': { enabled: false, exhausted: true },
    'LLMAPI': { enabled: false, exhausted: false },
  },
});
okCall('usage.query');
const q1 = policyCalls();
if (q1.length !== 1) throw new Error('首次 usage.query 应查询一次官方开关，实际 ' + q1.length);
const qNames = q1[0].bodyJson?.modelNames || [];
if (qNames.length !== 3 || !qNames.includes('SCNet-Max') || !qNames.includes('GLM-5.3-Flash') || !qNames.includes('LLMAPI')) {
  throw new Error('策略查询模型名集合不对: ' + JSON.stringify(qNames));
}
const batches1 = httpCalls.filter((c) => c.url.includes('/free-quota/batch'));
if (batches1.length !== 2) throw new Error('应只对关闭的 2 个模型发 PUT，实际 ' + batches1.length);
if (batches1.some((b) => b.method !== 'PUT' || b.bodyJson?.enabled !== true)) throw new Error('批量开启请求方法/参数不对: ' + JSON.stringify(batches1.map((b) => [b.method, b.bodyJson])));
const batchNames = batches1.flatMap((b) => b.bodyJson.modelNames || []).sort();
if (JSON.stringify(batchNames) !== JSON.stringify(['GLM-5.3-Flash', 'LLMAPI'])) throw new Error('批量开启模型名单不对: ' + JSON.stringify(batchNames));
if (batches1.some((b) => b.bodyJson.accountId !== 'acct-1')) throw new Error('批量开启缺少 accountId');
if (policyByModel.get('GLM-5.3-Flash')?.enabled !== true || policyByModel.get('LLMAPI')?.enabled !== true) throw new Error('批量开启没有把关闭的模型切到 enabled=true');
if (policyByModel.get('SCNet-Max')?.enabled !== true) throw new Error('已开启的模型状态被破坏');
const beforeQ = policyCalls().length, beforeB = httpCalls.filter((c) => c.url.includes('/free-quota/batch')).length;
okCall('usage.query');
if (policyCalls().length !== beforeQ || httpCalls.filter((c) => c.url.includes('/free-quota/batch')).length !== beforeB) {
  throw new Error('1h 缓存内不应重复查询/写入官方开关');
}
console.log('[PASS] 自动开启官方「仅使用免费额度」：跳过已开启、逐个 PUT 关闭项、1h 内不重复写入');

// 8) 插件设置关闭：双向关闭官方开关（逐个 PUT enabled=false），跳过已关闭模型，1h 缓存；本地不再拦截
reset({
  recs: autoRecs,
  total: '9894002',
  policies: {
    'SCNet-Max': { enabled: true, exhausted: false },
    'GLM-5.3-Flash': { enabled: false, exhausted: true },
    'LLMAPI': { enabled: true, exhausted: false },
  },
  setting: false,
});
const uOff = okCall('usage.query');
const qOff = policyCalls();
if (qOff.length !== 1) throw new Error('关闭设置后 usage.query 应查询一次官方开关，实际 ' + qOff.length);
const batchesOff = httpCalls.filter((c) => c.url.includes('/free-quota/batch'));
if (batchesOff.length !== 2) throw new Error('关闭设置应只对开启的 2 个模型发 PUT，实际 ' + batchesOff.length);
if (batchesOff.some((b) => b.method !== 'PUT' || b.bodyJson?.enabled !== false)) {
  throw new Error('批量关闭请求方法/参数不对: ' + JSON.stringify(batchesOff.map((b) => [b.method, b.bodyJson])));
}
const offNames = batchesOff.flatMap((b) => b.bodyJson.modelNames || []).sort();
if (JSON.stringify(offNames) !== JSON.stringify(['LLMAPI', 'SCNet-Max'])) throw new Error('批量关闭模型名单不对: ' + JSON.stringify(offNames));
if (policyByModel.get('SCNet-Max')?.enabled !== false || policyByModel.get('LLMAPI')?.enabled !== false) throw new Error('批量关闭没有把开启的模型切到 enabled=false');
if (policyByModel.get('GLM-5.3-Flash')?.enabled !== false) throw new Error('原本已关闭的模型不应被破坏');
if (uOff.note) throw new Error('关闭成功时不应有失败提示: ' + uOff.note);
const offBeforeQ = policyCalls().length, offBeforeB = httpCalls.filter((c) => c.url.includes('/free-quota/batch')).length;
okCall('usage.query');
if (policyCalls().length !== offBeforeQ || httpCalls.filter((c) => c.url.includes('/free-quota/batch')).length !== offBeforeB) {
  throw new Error('关闭设置的 1h 缓存内不应重复查询/写入官方开关');
}
console.log('[PASS] 插件设置关闭：自动逐模型 PUT enabled=false，已关闭项跳过，1h 内不重复写入');

// 9) 非团队 Leader / 批量开启失败：不阻断额度查询，note 明确提示，本地免费拦截仍保留
reset({
  recs: autoRecs,
  total: '9894002',
  policies: { 'GLM-5.3-Flash': { enabled: false, exhausted: true } },
  failBatch: true,
});
const uFail = okCall('usage.query');
if (!uFail.note || !uFail.note.includes('开启「仅使用免费额度」失败') || !uFail.note.includes('避免产生扣费')) {
  throw new Error('批量开启失败时 usage.note 提示不对: ' + JSON.stringify(uFail.note));
}
if (uFail.totalLeft !== 9894002 || (uFail.windows || []).length !== 3) throw new Error('自动开启失败不应影响额度查询结果');
if (httpCalls.filter((c) => c.url.includes('/free-quota/batch')).length !== 1) throw new Error('首个模型写失败后应停止后续写请求');
console.log('[PASS] 开启失败不阻断额度查询，note 提示失败并说明本地仍免费拦截');

// 10) 关闭设置时非 Leader 写失败：note 提示「关闭失败」且说明官方仍按原策略，不误报已关闭
reset({
  recs: autoRecs,
  total: '9894002',
  policies: { 'GLM-5.3-Flash': { enabled: true, exhausted: true } },
  setting: false,
  failBatch: true,
});
const uOffFail = okCall('usage.query');
if (!uOffFail.note || !uOffFail.note.includes('关闭「仅使用免费额度」失败') || !uOffFail.note.includes('官方将按当前策略处理')) {
  throw new Error('批量关闭失败时 usage.note 提示不对: ' + JSON.stringify(uOffFail.note));
}
if (httpCalls.filter((c) => c.url.includes('/free-quota/batch')).length !== 1) throw new Error('关闭失败也应首错即停');
console.log('[PASS] 关闭失败不阻断额度查询，note 明确官方开关未修改');

console.log('\nALL PASS');
