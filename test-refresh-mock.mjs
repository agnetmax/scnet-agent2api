// test-refresh-mock.mjs — 离线回归 SCNet 会话续期：按官方 3h 周期、只把 401/1015 判过期、
// 正确同步 data.token/Cookie、tokenLogin 不带陈旧 Cookie、暂时性错误不误报 login_required。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const wasmPath = path.join('dist', 'scnet.wasm');
const wasmBytes = fs.readFileSync(wasmPath);

let now = 1_800_000_000_000;
let mode = 'rotate';
let httpCalls = [];
let tokenLoginCalls = 0;
let updateCalls = 0;
let rotated = false;

const beijingDay = () => String(Math.floor(((now / 1000) + 8 * 3600) / 86400));
const account = {
  id: 'acc-refresh', provider: 'scnet', identity: 'u-1', name: '测试账号',
  public: { name: '测试账号' },
  secret: {
    login_kind: 'password', access_token: 'token-old', api_key: 'sk-test',
    account_id: 'acct-1', group_id: 'grp-1', user_id: 'u-1', user_name: 'tester',
    cookies: { jsessionid: 'JS=old', Token: 'Token=cookie-old' },
    refreshedAt: 0, lastCheckinDay: beijingDay(), redeemed: {},
  },
};

const stateStore = new Map();
const streams = new Map();
let httpSeq = 0;

const json = (value, status = 200, headers = {}, rawHeaders = null) => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  rawHeaders: rawHeaders || Object.entries(headers),
  body: Buffer.from(JSON.stringify(value), 'utf8'),
});
const ok = (data, headers = {}, rawHeaders = null) => json({ msg: 'success', code: '0', data }, 200, headers, rawHeaders);

function header(headers, name) {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === target) return String(v);
  }
  return '';
}

function handleHttp(params) {
  const url = String(params.url || '');
  const headers = params.headers || {};
  const bodyText = params.body ? Buffer.from(params.body, 'base64').toString('utf8') : '';
  const record = { url, headers, body: bodyText };
  httpCalls.push(record);

  if (url.includes('/ac/api/auth/loginDesktopClientByToken.action')) {
    tokenLoginCalls++;
    record.cookie = header(headers, 'cookie');
    const form = new URLSearchParams(bodyText);
    record.desktopToken = form.get('desktopToken') || '';
    if (mode === 'expired-recover' && record.desktopToken === 'token-old') {
      return json({ msg: 'success', code: '0', data: { token: 'token-recovered' } }, 200, {
        'set-cookie': 'jsessionid=JS-recover; Path=/',
      }, [
        ['set-cookie', 'jsessionid=JS-recover; Path=/'],
        ['set-cookie', 'Token=cookie-recover; Path=/'],
      ]);
    }
    if (mode === 'usage-retry' && record.desktopToken === 'token-new') {
      return json({ msg: 'success', code: '0', data: { token: 'token-force' } }, 200, {
        'set-cookie': 'jsessionid=JS-force; Path=/',
      }, [
        ['set-cookie', 'jsessionid=JS-force; Path=/'],
        ['set-cookie', 'Token=cookie-force; Path=/'],
      ]);
    }
    return json({ msg: '登录失效', code: '1015' });
  }

  if (url.includes('/acx/user/users/current-user-info')) {
    const token = header(headers, 'token');
    record.token = token;
    record.cookie = header(headers, 'cookie');
    if (mode === 'transient') {
      return json({ msg: 'busy', code: '503' }, 503);
    }
    if (mode === 'usage-retry') {
      if (token === 'token-old') {
        return ok({ id: 'u-1', userName: 'tester', token: 'token-new' }, {
          'set-cookie': 'jsessionid=JS-new; Path=/',
        }, [
          ['set-cookie', 'jsessionid=JS-new; Path=/'],
          ['set-cookie', 'Token=cookie-new; Path=/'],
        ]);
      }
      if (token === 'token-force') return ok({ id: 'u-1', userName: 'tester' });
      return json({ msg: '用户未登录!', code: '401' }, 401);
    }
    if (mode === 'expired-recover' || mode === 'expired-dead') {
      if (token === 'token-old') {
        return json({ msg: '用户未登录!', code: '401' }, 401, {
          'set-cookie': 'Token=; Path=/; Max-Age=0',
        }, [
          ['set-cookie', 'Token=; Path=/; Max-Age=0'],
          ['set-cookie', 'jsessionid=; Path=/; Max-Age=0'],
        ]);
      }
    }
    if (token === 'token-old' && mode === 'rotate') {
      // 模拟服务端轮换：只回 data.token（没有 accessToken 字段）
      rotated = true;
      return ok({ id: 'u-1', userName: 'tester', token: 'token-new' }, {
        'set-cookie': 'jsessionid=JS-new; Path=/',
      }, [
        ['set-cookie', 'jsessionid=JS-new; Path=/'],
        ['set-cookie', 'Token=cookie-new; Path=/'],
      ]);
    }
    if (token === 'token-old' && rotated) {
      return json({ msg: '用户未登录!', code: '401' }, 401, {}, [
        ['set-cookie', 'Token=; Path=/; Max-Age=0'],
      ]);
    }
    if (token === 'token-new' || token === 'token-recovered' || token === 'token-force') {
      return ok({ id: 'u-1', userName: 'tester' });
    }
    return json({ msg: '用户未登录!', code: '401' }, 401);
  }

  if (url.includes('/acx/charge/account/llmapi/resource/list/statistics')) {
    const token = header(headers, 'token');
    record.token = token;
    if (mode === 'usage-retry' && token !== 'token-force') {
      return json({ msg: '用户未登录!', code: '401' }, 401);
    }
    return ok({ totalBalance: '100', records: [] });
  }
  return json({ msg: 'unexpected url', code: '404' }, 404);
}

function hostDispatch(method, params) {
  switch (method) {
    case 'clock.now': return now;
    case 'account.get': return account;
    case 'account.update':
      updateCalls++;
      account.secret = JSON.parse(JSON.stringify(params.secret));
      account.public = params.public;
      return { updated: true };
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
function reset(secretPatch = {}) {
  account.secret = {
    login_kind: 'password', access_token: 'token-old', api_key: 'sk-test',
    account_id: 'acct-1', group_id: 'grp-1', user_id: 'u-1', user_name: 'tester',
    cookies: { jsessionid: 'JS=old', Token: 'Token=cookie-old' },
    refreshedAt: 0, lastCheckinDay: beijingDay(), redeemed: {},
    ...secretPatch,
  };
  httpCalls = [];
  tokenLoginCalls = 0;
  updateCalls = 0;
  rotated = false;
  now = 1_800_000_000_000;
  stateStore.clear();
}

// 1) 3h 缓存：1h 内不再续期；满 3h 才刷新
reset({ refreshedAt: now - 3600_000 });
mode = 'rotate';
const cached = okCall('token.ensure');
if (cached !== 'sk-test') throw new Error('缓存命中应返回 api_key');
if (httpCalls.length !== 0) throw new Error('1h 内不应续期，实际 HTTP ' + httpCalls.length);
now += 2 * 3600_000;
const refreshed = okCall('token.ensure');
if (refreshed !== 'sk-test') throw new Error('3h 到期续期应返回 api_key');
if (httpCalls.length !== 1) throw new Error('满 3h 应调用一次 current-user-info，实际 ' + httpCalls.length);
console.log('[PASS] 续期周期：3h 内命中缓存，满 3h 才访问管理面');

// 2) 续期响应只有 data.token：必须保存新 token / 新 Cookie；下一次刷新要用新 token
reset();
mode = 'rotate';
okCall('token.refresh');
if (account.secret.access_token !== 'token-new') {
  throw new Error('续期响应 data.token 没写回，当前=' + account.secret.access_token);
}
if (account.secret.cookies.jsessionid !== 'jsessionid=JS-new') {
  throw new Error('续期 Set-Cookie jsessionid 没更新：' + account.secret.cookies.jsessionid);
}
if (account.secret.cookies.Token !== 'Token=cookie-new') {
  throw new Error('续期 Set-Cookie Token 没更新：' + account.secret.cookies.Token);
}
now += 3 * 3600_000;
okCall('token.refresh');
const lastInfo = httpCalls.filter((c) => c.url.includes('current-user-info')).at(-1);
if (lastInfo.token !== 'token-new') throw new Error('第二次续期仍用旧 token：' + lastInfo.token);
if (!lastInfo.cookie.includes('Token=cookie-new')) throw new Error('第二次续期没带新 Cookie：' + lastInfo.cookie);
console.log('[PASS] data.token 轮换写回与 Cookie 同步（不再只读 data.accessToken）');

// 3) 暂时性 503：不能误报 login_required，也不能走 tokenLogin / 改账号
reset();
mode = 'transient';
const failed = callPlugin('token.refresh');
if (!failed.error) throw new Error('503 场景应返回错误');
if (failed.error.code === 'login_required') throw new Error('暂时性 503 被误判成 login_required');
if (failed.error.status !== 502 && failed.error.status !== 503) throw new Error('503 错误状态不对：' + JSON.stringify(failed.error));
if (tokenLoginCalls !== 0) throw new Error('503 不应触发 tokenLogin，实际 ' + tokenLoginCalls);
if (updateCalls !== 0 || account.secret.access_token !== 'token-old') throw new Error('503 不应改写账号');
console.log('[PASS] 暂时性 5xx：原样报错，不触发重登');

// 4) 401 过期：tokenLogin 不带陈旧 Cookie，成功后用新 token / 新 Cookie 并清掉被服务端删除的旧 Cookie
reset();
mode = 'expired-recover';
okCall('token.refresh');
if (tokenLoginCalls !== 1) throw new Error('401 应触发一次 tokenLogin，实际 ' + tokenLoginCalls);
const login = httpCalls.find((c) => c.url.includes('loginDesktopClientByToken'));
if (login.cookie) throw new Error('tokenLogin 不应带陈旧 Cookie：' + login.cookie);
if (account.secret.access_token !== 'token-recovered') {
  throw new Error('tokenLogin 返回的新 token 没写回：' + account.secret.access_token);
}
if (account.secret.cookies.Token !== 'Token=cookie-recover') {
  throw new Error('tokenLogin 后 Cookie 没重建：' + account.secret.cookies.Token);
}
const afterLoginInfo = httpCalls.filter((c) => c.url.includes('current-user-info')).at(-1);
if (afterLoginInfo.token !== 'token-recovered') {
  throw new Error('恢复后重试 current-user-info 的 token 不对：' + afterLoginInfo.token);
}
const cookieParts = String(afterLoginInfo.cookie || '').split(';').map((s) => s.trim());
if (!cookieParts.includes('Token=cookie-recover')
    || !cookieParts.includes('jsessionid=JS-recover')
    || cookieParts.some((p) => p.includes('cookie-old') || p.includes('JS=old'))) {
  throw new Error('恢复后重试 current-user-info 的 Cookie 不对：' + afterLoginInfo.cookie);
}
console.log('[PASS] 401 过期恢复：空 Cookie 走 tokenLogin，重建后带新 token/Cookie 重试');

// 5) 1015 真失效：上报 login_required
reset();
mode = 'expired-dead';
const dead = callPlugin('token.refresh');
if (!dead.error || dead.error.code !== 'login_required' || dead.error.status !== 401) {
  throw new Error('1015 应映射 login_required/401：' + JSON.stringify(dead.error));
}
if (updateCalls !== 0) throw new Error('恢复失败不应改写账号');
console.log('[PASS] tokenLogin 1015：映射 login_required');

// 6) usage.query：查额度前先按需续期；管理面 401 强制刷新一次再重试
reset({ refreshedAt: now - 4 * 3600_000 });
account.secret.access_token = 'token-old';
mode = 'usage-retry';
const usage = okCall('usage.query');
if (usage.totalLeft !== 100) throw new Error('usage.query 重试后合计不对：' + usage.totalLeft);
const statCalls = httpCalls.filter((c) => c.url.includes('/resource/list/statistics'));
if (statCalls.length !== 2) throw new Error('usage.query 401 后应重试一次，实际 ' + statCalls.length);
if (statCalls[1].token !== 'token-force') throw new Error('usage.query 重试没用强制刷新后的 token：' + statCalls[1].token);
console.log('[PASS] usage.query：过期先续期，401 强制刷新后重试一次');

console.log('\nALL PASS');

