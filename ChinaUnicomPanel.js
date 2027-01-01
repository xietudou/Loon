/*
 * 中国联通面板（Reka 版）· 由 Egern 小组件模块转换
 * 来源：Aswoth/Egern--Widget ChinaLT（中国联通·移动透明版，数据 moyuzaime + 布局 Hark）
 *   https://egern.pages.dev/modules/Aswoth/Egern--Widget/yaml/ChinaLT.yaml
 * 转换：数据层（App/小程序抓取 + 小程序请求原样重放）原样保留，经 reka/1 适配层运行；
 *       Egern 液态玻璃 Widget DSL 改为 Reka 原生面板 view + cards（frost 半透明近似），
 *       原 dash/ios 版式与 glass/classic 样式开关不再提供；
 *       上游无远程诊断上报，脚本只与 10010 域名通信（permissions.fetch 已限定）。
 * 模式（同一脚本，靠触发类型区分）：
 *   panel/manual → 面板：话费 / 通用流量 / 定向流量 / 语音 / 今日已用 / 日均可用与预测
 *   http-request → 凭据捕获：联通 App 请求（m.client.10010.com）存 Cookie/手机号；
 *                  微信小程序请求（mina/mxx）存可原样重放的请求凭据
 *   http-response → 小程序响应解析：首页大球/余量明细/账户余额
 * 参数在模块 arguments 里设置（抓取开关/通知/流量口径/标题/调试）。
 * 与联通签到相互独立：本模块用自己的 unicom_* 存储键抓取凭据，不读签到模块的 Cookie。
 */

'use strict';

// ============ 联通数据层（moyuzaime，ChinaUnicom_Widget.js） ============
const API_HOST = 'm.client.10010.com';
const MINI_PROGRAM_HOST = 'mxx.client.10010.com';
const KEY = 'unicom';
// 每 25 分钟最多一个采样点，96 个点约覆盖 24 小时，"今日流量使用"才有完整曲线（原来只留 24 个点，不足 10 小时）。
const HISTORY_LIMIT = 96;

const API_URL =
  'https://m.client.10010.com/mobileserviceimportant/home/queryUserInfoSeven';

// 微信小程序「中国联通」首页大球接口。返回结构与 App 的 queryUserInfoSeven 同构，
// 因此响应体可以直接复用 parseUnicomData 解析（协议来源见 README）。
// 流量明细接口（通用/定向分项）。参考 IBL3ND/module 的做法：App 侧 POST + Cookie 即可，不依赖小程序。
const FLOW_DETAIL_URL =
  'https://m.client.10010.com/servicequerybusiness/operationservice/queryOcsPackageFlowLeftContentRevisedInJune';

// 明细里按这些容器取子项（容器名参与「免流流量」判定）
const FLOW_CONTAINERS = {
  resources: '通用流量',
  RzbResources: '日租宝',
  MlResources: '免流流量',
  XsbResources: '限时流量',
};

// 本地定制（2027-01-01）：占比字段归一化为剩余占比（0-1）。
// 量程两种都认：0-1 直接用，1-100 除以 100；>100 不是占比（如 voicePersent
// 实际是剩余分钟数）一律忽略。剩余占比字段优先，已用占比取反。
function normalizeRemainPercent(remainPct, usedPct) {
  const norm = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 100) return null;
    return n > 1 ? n / 100 : n;
  };
  const rp = norm(remainPct);
  if (rp != null) return rp;
  const up = norm(usedPct);
  if (up != null) return Math.max(0, Math.min(1, 1 - up));
  return null;
}

// 定向（免流）判定：命中任一即为定向，其余计入通用
function isDirectionalFlowItem(item, containerName) {
  const code = String((item && item.addupItemCode) || '');
  const name = String((item && item.addUpItemName) || '');
  const fee = String((item && item.feePolicyName) || '');
  return code === '40008' ||
    name === '套餐内专享免费流量' ||
    containerName === '免流流量' ||
    /（免流）|畅视/.test(fee);
}

// 把明细响应整理成组件用的结构（单位 MB）
function parseDetailFlow(body) {
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  let gR = 0, gT = 0, gU = 0, dR = 0, dT = 0, dU = 0;
  let percent = null;
  let voiceRemain = null;
  let voiceTotal = null;
  let voiceUsed = null;
  let voicePercentHint = null;
  let smsRemain = null;

  for (const key of Object.keys(FLOW_CONTAINERS)) {
    const list = body[key];
    if (!Array.isArray(list)) continue;
    for (const res of list) {
      const details = res && res.details;
      if (!Array.isArray(details)) continue;
      for (const item of details) {
        const remain = Math.max(0, num(item && item.remain));
        const total = Math.max(0, num(item && item.total));
        const used = Math.max(0, num(item && item.use));
        if (isDirectionalFlowItem(item, FLOW_CONTAINERS[key])) {
          dR += remain; dT += total; dU += used;
        } else {
          gR += remain; gT += total; gU += used;
        }
        if (percent == null && item && item.usedPercent != null) {
          const p = num(item.usedPercent);
          if (p) percent = Math.min(1, Math.max(0, p / 100));
        }
      }
    }
  }

  for (const res of Array.isArray(body.resources) ? body.resources : []) {
    const type = String((res && res.type) || '').toLowerCase();
    if (type === 'voice' && voiceRemain == null) {
      voiceRemain = num(res.remainResource);
      // 本地定制（2027-01-01）：明细若带语音总量/已用一并抓下，字段名容错
      const pick = (keys) => {
        for (const k of keys) {
          if (res[k] !== undefined && res[k] !== null && res[k] !== '') return num(res[k]);
        }
        return null;
      };
      voiceTotal = pick(['totalResource', 'resourceTotal', 'total', 'sumResource', 'voiceTotal']);
      voiceUsed = pick(['usedResource', 'useResource', 'used', 'consumeResource', 'voiceUsed']);
      // 本地定制（2027-01-01）：明细若带语音占比一并抓下（剩余占比优先，已用占比取反）
      voicePercentHint = normalizeRemainPercent(
        pick(['remainPercent', 'voiceRemainPercent', 'remainPersent']),
        pick(['usedPercent', 'voiceUsedPercent', 'usedPersent']));
    }
    if (type === 'smslist' && smsRemain == null) smsRemain = num(res.remainResource);
  }

  let otherUsedMB = 0;
  for (const row of body.flowSumList || []) {
    if (String(row && row.flowtype) === '3') otherUsedMB += num(row.xusedvalue);
  }

  const directional = (dR + dT + dU) > 0 ? { usedMB: dU, remainMB: dR, totalMB: dT } : null;
  const percentFromTotals = (gU + dU) > 0 ? Math.min(1, (gU + dU) / Math.max(1, gU + dU + gR + dR)) : null;

  return {
    ts: Date.now(),
    packageName: body.packageName ? String(body.packageName) : '',
    time: body.time ? String(body.time) : '',
    remainMB: gR,
    usedMB: gU,
    totalMB: gT || null,
    percent: percent != null ? percent : percentFromTotals,
    otherUsedMB,
    general: { usedMB: gU, remainMB: gR, totalMB: gT },
    directional,
    voiceRemain,
    voiceTotal,
    voiceUsed,
    voicePercentHint,
    smsRemain,
  };
}

// 主动拉一次明细：App 侧 POST，带 Cookie 即可
async function fetchFlowDetail(ctx, cookie) {
  const resp = await ctx.http.post(FLOW_DETAIL_URL, {
    timeout: 5000,
    headers: {
      Cookie: cookie,
      'User-Agent': 'ChinaUnicom.x CFNetwork iOS/16.3',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: '',
    credentials: 'omit',
  });
  if (!resp || resp.status !== 200) throw new Error('HTTP ' + (resp ? resp.status : 'no-response'));
  const body = await resp.json();
  if (!body || String(body.code) !== '0000') throw new Error('code ' + String(body && body.code));
  return parseDetailFlow(body);
}

const MINI_API_PATH = '/wxapplet/weixinNew/';
const MINI_API_BASE = 'https://mina.10010.com' + MINI_API_PATH;
const MINI_SSP_BIGBALL = MINI_API_BASE + 'sspbigball';

// 小程序会话属于 mina / mxx 自己的域，按域隔离无法用于 App 的 m.client.10010.com，
// 因此单独保存一份「可原样重放」的请求凭据（完整 URL + 关键请求头 + 原始请求体）。
const MINI_HOSTS = ['mina.10010.com', MINI_PROGRAM_HOST];
const MINI_REQ_KEY = 'unicom_mini_req_';
// 超过这个时间认为小程序会话已失效：不再重放，改为纯缓存展示。
const MINI_REPLAY_TTL = 12 * 60 * 60 * 1000;
// 可重放的接口：bigball 产出组件数据，detail 产出通用 / 定向明细。
const MINI_REPLAY_KINDS = [
  { kind: 'bigball', re: /mina\.10010\.com\/wxapplet\/weixinNew\/sspbigball/ },
  { kind: 'detail', re: /mxx\.client\.10010\.com\/(?:servicequerybusiness|servicebusiness)\// },
];
// 重放时必须原样带回的请求头（值不落日志）。
const MINI_REPLAY_HEADERS = ['cookie', 'user-agent', 'content-type', 'referer', 'origin'];

function getRequestHeader(headers, name) {
  if (!headers) return '';

  try {
    if (typeof headers.get === 'function') {
      return headers.get(name) || '';
    }
  } catch (e) {}

  try {
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === name.toLowerCase()) {
        return headers[key] || '';
      }
    }
  } catch (e) {}

  return '';
}


// App 不同接口用的手机号参数名不一样，这里都试一遍，最后统一按 11 位号码校验，
// 避免把 pageNum / userNum 这类参数误当成手机号。
const PHONE_PARAM_NAMES = ['desmobiel', 'desmobile', 'usermobile', 'mobile', 'phone', 'mobileno', 'userNumber'];

function normalizePhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  // 允许 86 前缀、空格和短横线
  const digits = raw.replace(/[\s-]/g, '').replace(/^\+?86/, '');
  return /^1\d{10}$/.test(digits) ? digits : '';
}

function extractPhone(url) {
  if (!url) return '';

  try {
    const query = String(url).split('#')[0].split('?')[1] || '';
    if (!query) return '';
    for (const pair of query.split('&')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const key = pair.slice(0, idx).toLowerCase();
      if (!PHONE_PARAM_NAMES.some(name => name.toLowerCase() === key)) continue;
      let value = pair.slice(idx + 1);
      try {
        value = decodeURIComponent(value);
      } catch (e) {}
      const phone = normalizePhone(value);
      if (phone) return phone;
    }
  } catch (e) {}

  return '';
}


async function fetchUnicomData(
  ctx,
  cookie,
  phone
) {

  const url =
    `${API_URL}?version=iphone_c@10.0100` +
    `&desmobiel=${encodeURIComponent(phone)}` +
    `&showType=0`;

  const resp = await ctx.http.get(
    url,
    {
      timeout: 10000,

      headers: {
        Host: API_HOST,

        'User-Agent':
          'ChinaUnicom.x CFNetwork iOS/16.3',

        Cookie: cookie,
      },

      credentials: 'omit',
    }
  );


  if (!resp || resp.status !== 200) {
    const status = resp ? resp.status : 0;
    const err = new Error(
      `HTTP ${resp ? resp.status : 'no-response'}`
    );
    // 401/403/302 基本意味着登录态失效，需要用户重新抓一次凭据。
    err.kind = status === 401 || status === 403 || status === 302 ? 'auth' : 'http';
    throw err;
  }


  return await resp.json();
}

function parseUnicomData(res) {

  if (
    !res ||
    res.code !== 'Y' ||
    !res.feeResource ||
    !res.voiceResource ||
    !res.flowResource
  ) {
    const err = new Error(
      `API 返回异常：${res?.code || 'unknown'}`
    );
    err.kind = 'auth';
    throw err;
  }


  const feeResource =
    res.feeResource;

  const voiceResource =
    res.voiceResource;

  const flowResource =
    res.flowResource;


  return {
    fee: {
      title:
        feeResource.dynamicFeeTitle ||
        '剩余话费',

      value:
        feeResource.feePersent ??
        0,

      unit:
        feeResource.newUnit ||
        '元',
    },

    voice: {
      title:
        voiceResource.dynamicVoiceTitle ||
        '剩余语音',

      value:
        voiceResource.voicePersent ??
        0,

      unit:
        voiceResource.newUnit ||
        '分钟',
    },

    flow: {
      title:
        flowResource.dynamicFlowTitle ||
        '剩余流量',

      value:
        flowResource.flowPersent ??
        0,

      unit:
        flowResource.newUnit ||
        'MB',
    },

    updateTime:
      new Date().toLocaleTimeString(
        'zh-CN',
        {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Asia/Shanghai',
        }
      ),

    timestamp: Date.now(),
  };
}

function captureDebug(message) {
  try {
    if (typeof console !== 'undefined' && typeof console.log === 'function') {
      console.log('[ChinaUnicom Capture] ' + message);
    }
  } catch (e) {}
}


/* =========================================================
 * 小程序凭据与重放
 *
 * 微信小程序的会话（Cookie / openid / 密文 body）只属于 mina、mxx 两个域，
 * 无法用于 App 的 m.client.10010.com。所以这里单独保存一份请求凭据：
 * 完整 URL + 关键请求头 + 原始请求体；组件没有 App 凭据时按原样重放，
 * 等价于用户又打开了一次小程序，也不需要自己实现 openid / RSA 签名。
 * ========================================================= */

function isMiniUrl(url) {
  const s = String(url || '');
  return MINI_HOSTS.some(host => s.indexOf(host) >= 0);
}

// 原始请求体：Egern 可能给字符串，也可能只给 Request-like 对象。
async function readRawBody(req) {
  const body = req && req.body;
  if (typeof body === 'string') return body;
  if (body && typeof body === 'object') {
    try { return JSON.stringify(body); } catch (e) { return ''; }
  }
  try {
    if (req && typeof req.text === 'function') {
      const text = await req.text();
      if (typeof text === 'string') return text;
    }
  } catch (e) {}
  try {
    if (req && typeof req.json === 'function') {
      const json = await req.json();
      if (json != null) return JSON.stringify(json);
    }
  } catch (e) {}
  return '';
}

async function saveMiniRequests(ctx, req, safePath) {
  const url = String(req.url || '');
  const matched = MINI_REPLAY_KINDS.filter(entry => entry.re.test(url));
  if (!matched.length) {
    captureDebug('mini skip(not-replayable): path=' + safePath);
    return;
  }

  const headers = {};
  for (const name of MINI_REPLAY_HEADERS) {
    const value = getRequestHeader(req.headers, name);
    if (value) headers[name] = String(value);
  }
  const body = await readRawBody(req);
  const method = String(req.method || 'GET').toUpperCase();

  for (const entry of matched) {
    ctx.storage.setJSON(MINI_REQ_KEY + entry.kind, {
      ts: Date.now(),
      method,
      url,
      headers,
      body,
    });
  }
  ctx.storage.set('unicom_miniTime', String(Date.now()));
  // 只记录元数据：路径、方法、头名、体长度；绝不输出 Cookie 与密文内容。
  captureDebug('mini saved: path=' + safePath +
    '; kinds=' + matched.map(entry => entry.kind).join(',') +
    '; method=' + method +
    '; headerNames=' + Object.keys(headers).join(',') +
    '; bodyLength=' + body.length);
}

function miniReplayReady(ctx) {
  return MINI_REPLAY_KINDS.some(entry => {
    const saved = ctx.storage.getJSON(MINI_REQ_KEY + entry.kind);
    if (!saved || !saved.url) return false;
    const age = Date.now() - Number(saved.ts || 0);
    return Number.isFinite(age) && age >= 0 && age <= MINI_REPLAY_TTL;
  });
}

// 重放一个已保存的小程序请求；解析成功返回 true。
async function replayMiniRequest(ctx, kind) {
  const saved = ctx.storage.getJSON(MINI_REQ_KEY + kind);
  if (!saved || !saved.url) return false;
  const age = Date.now() - Number(saved.ts || 0);
  if (!Number.isFinite(age) || age < 0 || age > MINI_REPLAY_TTL) return false;

  const options = {
    timeout: 8000,
    headers: Object.assign({}, saved.headers || {}),
    credentials: 'omit',
  };
  const resp = saved.method === 'GET'
    ? await ctx.http.get(saved.url, options)
    : await ctx.http.post(saved.url, Object.assign({ body: saved.body || '' }, options));

  if (!resp || resp.status !== 200) {
    throw new Error('HTTP ' + (resp ? resp.status : 'no-response'));
  }
  const body = await resp.json();
  return Boolean(applyMiniBody(ctx, saved.url, body));
}

// 依次重放：先取首页大球（产出 datasource），再补余量明细（字段最全）。
async function replayMini(ctx) {
  let parsedAny = false;
  for (const entry of MINI_REPLAY_KINDS) {
    try {
      if (await replayMiniRequest(ctx, entry.kind)) parsedAny = true;
    } catch (e) {
      captureDebug('mini replay failed(' + entry.kind + '): ' + String((e && e.message) || e));
    }
  }
  if (!parsedAny) return null;
  const ds = ctx.storage.getJSON('unicom_datasource');
  if (!ds) return null;
  ds.stale = false;
  return ds;
}

async function handleCapture(ctx) {
  const req = ctx.request || {};
  const url = String(req.url || '');
  // 日志只记录路径和布尔状态，绝不输出查询参数、手机号、Cookie 或 Token。
  const safePath = url.split('?')[0].split('#')[0];

  // 小程序请求：只保存可原样重放的请求凭据，不参与 App 取数（Cookie 按域隔离）。
  if (isMiniUrl(url)) {
    if (ctx.env && String(ctx.env.cuMiniCapture).toLowerCase() === 'false') {
      captureDebug('skip(disabled): cuMiniCapture=false; path=' + safePath);
      return;
    }
    await saveMiniRequests(ctx, req, safePath);
    return;
  }

  if (ctx.env && String(ctx.env.cuCapture).toLowerCase() === 'false') {
    captureDebug('skip(disabled): cuCapture=false; path=' + safePath);
    return;
  }
  if (!url.includes(API_HOST)) {
    captureDebug('skip(host): host mismatch; path=' + safePath);
    return;
  }

  const cookie = String(getRequestHeader(req.headers, 'cookie') || '').trim();
  const phone = extractPhone(url);

  // App 里大量接口（如 servicequerybusiness/yidingyewu）本来就不带 Cookie 和 desmobiel。
  // 这类请求只留一行日志就退出：既不误弹通知，也不会让日志看起来像报错。
  if (!cookie && !phone) {
    captureDebug('skip(no-creds): path=' + safePath);
    return;
  }

  // 只有套餐查询 / 登录类请求才值得提示「凭据不完整」。
  const planLike = Boolean(phone) ||
    /queryUserInfo|desmobiel|userinfo|login|home\/query/i.test(url);

  captureDebug('triggered: path=' + safePath +
    '; cookiePresent=' + Boolean(cookie) +
    '; phoneParamPresent=' + Boolean(phone) +
    '; planLike=' + planLike);

  let cookieChanged = false;
  let phoneChanged = false;
  if (cookie) {
    const previousCookie = ctx.storage.get('unicom_cookie') || '';
    if (cookie !== previousCookie) {
      ctx.storage.set('unicom_cookie', cookie);
      cookieChanged = true;
    }
  }
  if (phone) {
    const previousPhone = ctx.storage.get('unicom_phone') || '';
    if (phone !== previousPhone) {
      ctx.storage.set('unicom_phone', phone);
      phoneChanged = true;
    }
  }

  if (cookie && phone && (cookieChanged || phoneChanged)) {
    ctx.storage.set('unicom_captureTime', String(Date.now()));
    captureDebug('success: credentials updated; cookieChanged=' + cookieChanged + '; phoneChanged=' + phoneChanged);
    if ((!ctx.env || String(ctx.env.cuCaptureNotice).toLowerCase() !== 'false') && typeof ctx.notify === 'function') {
      const maskedPhone = phone ? '（尾号 ' + phone.slice(-4) + '）' : '';
      ctx.notify({
        title: '中国联通数据捕获成功',
        body: '已捕获登录信息' + maskedPhone + '，正在更新套餐数据',
        sound: false,
      });
    }
    return;
  }

  const captureNoticeEnabled = !ctx.env || String(ctx.env.cuCaptureNotice).toLowerCase() !== 'false';
  const notifyDiagnostic = (status) => {
    if (!captureNoticeEnabled || typeof ctx.notify !== 'function') return;
    // 限频，避免 App 连续请求时反复弹通知；通知内容只包含状态，不包含任何凭据。
    const now = Date.now();
    const last = Number(ctx.storage.get('unicom_captureDiagNotifyAt') || 0);
    if (now - last < 60000) return;
    ctx.storage.set('unicom_captureDiagNotifyAt', String(now));
    ctx.notify({
      title: '中国联通捕获诊断',
      body: '请求脚本已触发；Cookie：' + (cookie ? '已获取' : '缺失') +
        '；手机号参数：' + (phone ? '已获取' : '缺失') +
        '；状态：' + status,
      sound: false,
    });
  };

  if (!cookie || !phone) {
    captureDebug('incomplete: cookiePresent=' + Boolean(cookie) + '; phoneParamPresent=' + Boolean(phone));
    if (planLike) notifyDiagnostic('凭据不完整');
  } else {
    captureDebug('unchanged: credentials already match stored values');
    if (planLike) notifyDiagnostic('凭据未变化');
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '刚刚';
  const totalMin = Math.floor(ms / 60000);
  if (totalMin < 1) return '刚刚';
  if (totalMin < 60) return totalMin + '分';
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (hours < 24) return hours + '小时' + (remMin > 0 ? remMin + '分' : '');
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return days + '天' + (remHours > 0 ? remHours + '小时' : '');
}

// 数据新旧的自然描述（用于「缓存 X 前」），与凭据保持的紧凑格式分开
function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '刚刚';
  const min = Math.floor(ms / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + '分钟';
  const hours = Math.floor(min / 60);
  const restMin = min % 60;
  if (hours < 24) return hours + '小时' + (restMin > 0 ? restMin + '分' : '');
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return days + '天' + (restHours > 0 ? restHours + '小时' : '');
}

// 凭据保持时间：App 抓取的 captureTime 优先，只抓过小程序时用 miniTime 兜底
function captureTsOf(ctx) {
  return Number(ctx.storage.get('unicom_captureTime') || ctx.storage.get('unicom_miniTime') || 0);
}

function saveHistory(ctx, flow, fallback) {
  try {
    const stored = ctx.storage.getJSON(KEY + '.history');
    const old = Array.isArray(stored) && stored.length ? stored : (Array.isArray(fallback) ? fallback : []);
    if (flow == null || flow === '') return old;
    const n = Number(flow);
    if (!Number.isFinite(n)) return old;

    const now = Date.now();
    const next = old.filter(x => now - Number(x.ts) < 7 * 86400000);
    const last = next[next.length - 1];
    if (!last || now - Number(last.ts) >= 25 * 60 * 1000 || Number(last.flowKB) !== n) {
      next.push({ ts: now, flowKB: n });
    }
    const trimmed = next.slice(-HISTORY_LIMIT);
    if (JSON.stringify(trimmed) !== JSON.stringify(old)) {
      ctx.storage.setJSON(KEY + '.history', trimmed);
    }
    return trimmed;
  } catch (e) {
    return [];
  }
}


function calcPlanPercent(total, used, remain) {
  const t = Number(total), u = Number(used), r = Number(remain);
  if (Number.isFinite(t) && t > 0 && Number.isFinite(u) && u >= 0) return Math.max(0, Math.min(1, u / t));
  if (Number.isFinite(t) && t > 0 && Number.isFinite(r) && r >= 0) return Math.max(0, Math.min(1, 1 - r / t));
  return null;
}
function formatFlow(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return { number: '--', unit: 'GB' };
  if (n >= 1024 * 1024) return { number: (n / (1024 * 1024)).toFixed(2), unit: 'GB' };
  if (n >= 1024) return { number: (n / 1024).toFixed(2), unit: 'MB' };
  if (n >= 1) return { number: n.toFixed(2), unit: 'KB' };
  return { number: (n * 1024).toFixed(2), unit: 'B' };
}
function formatVoice(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(0) : '--';
}

/* 联通数据加载：保留联通 API，并增加历史趋势与广电组件同款数据结构 */
function numericResourceValue(resource, keys) {
  if (!resource || typeof resource !== 'object') return null;
  for (const key of keys) {
    const v = resource[key];
    if (v !== undefined && v !== null && v !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}
// App 接口与小程序接口返回同样的 feeResource/flowResource/voiceResource，
// 这里统一换算成小组件使用的数据结构。
function buildDataSource(ctx, parsed, raw, captureDuration) {
  const flowResource = raw.flowResource || {};
  const voiceResource = raw.voiceResource || {};
  const flowTotalRaw = numericResourceValue(flowResource, ['flowTotal', 'flowAll', 'totalFlow', 'total', 'totalValue', 'resourceTotal', 'sumValue']);
  const flowUsedRaw = numericResourceValue(flowResource, ['flowUsed', 'flowUserd', 'usedFlow', 'used', 'usedValue', 'consumeValue', 'usedResource']);
  const voiceTotal = numericResourceValue(voiceResource, ['voiceTotal', 'voiceAll', 'totalVoice', 'total', 'totalValue', 'resourceTotal', 'sumValue']);
  const voiceUsed = numericResourceValue(voiceResource, ['voiceUsed', 'usedVoice', 'voiceUserd', 'used', 'usedValue', 'consumeValue', 'usedResource']);
  // 本地定制（2027-01-01）：明确的剩余字段优先于 voicePersent（大球口径的剩余值）
  const voiceRemainField = numericResourceValue(voiceResource, ['voiceRemain', 'remainVoice', 'remain', 'remainValue', 'remainResource']);
  const voiceRemain = voiceRemainField != null ? voiceRemainField : Number(parsed.voice.value);
  // 本地定制（2027-01-01）：大球 voicePersent 是剩余分钟数、不是占比；
  // 只认明确的占比字段名（剩余优先，已用取反），没有就留 null 走满格回落。
  const voicePercentHint = normalizeRemainPercent(
    numericResourceValue(voiceResource, ['voiceRemainPercent', 'remainPercent', 'remainPersent']),
    numericResourceValue(voiceResource, ['voiceUsedPercent', 'usedPercent', 'usedPersent']));

  const unit = String(parsed.flow.unit || 'MB').toUpperCase();
  const flowToKB = n => {
    const v = Number(n);
    if (!Number.isFinite(v)) return null;
    if (unit === 'GB') return v * 1024 * 1024;
    if (unit === 'KB') return v;
    if (unit === 'B') return v / 1024;
    return v * 1024;
  };
  const remainKB = flowToKB(parsed.flow.value);
  const totalKB = flowTotalRaw == null ? null : flowToKB(flowTotalRaw);
  const usedKB = flowUsedRaw == null ? null : flowToKB(flowUsedRaw);
  const history = saveHistory(ctx, remainKB);
  const flowDisplay = formatFlow(remainKB);
  const ds = {
    stale: false,
    fee: { title: '剩余话费', number: Number(parsed.fee.value).toFixed(2), unit: '元' },
    flow: { title: '剩余流量', number: flowDisplay.number, unit: flowDisplay.unit },
    voice: { title: '剩余语音', number: String(voiceRemain), unit: parsed.voice.unit || '分钟' },
    updatedAt: Date.now(),
    captureDuration: captureDuration || '',
    history,
    plan: {
      total: totalKB, used: usedKB, remain: remainKB,
      percent: calcPlanPercent(totalKB, usedKB, remainKB),
      totalPath: flowTotalRaw == null ? null : 'flowResource',
      usedPath: flowUsedRaw == null ? null : 'flowResource',
      voiceTotal, voiceUsed, voiceRemain, voicePercentHint,
      voicePercent: calcPlanPercent(voiceTotal, voiceUsed, voiceRemain),
    },
  };
  return { ds, flowDisplay };
}

async function loadUnicomData(ctx) {
  const captureDisabled = !!(ctx.env && String(ctx.env.cuCapture).toLowerCase() === 'false');
  // 诊断日志：模块参数 cuDebug=true 时输出接口结构与关键字段，方便排查字段变化
  const debug = String((ctx.env && ctx.env.cuDebug) || '').toLowerCase() === 'true';
  const debugLog = (...args) => { if (debug) console.log(...args); };
  const readCache = () => {
    const cached = ctx.storage.getJSON('unicom_datasource') || null;
    if (!cached) return null;
    cached.stale = true;
    // 连续两次鉴权失败才提示，避免接口偶发异常时误报。
    cached.authFailed = Number(ctx.storage.get('unicom_authFail') || 0) >= 2;
    const ts = captureTsOf(ctx);
    // 冻结在数据生成时刻：数据过期后「凭据保持」不再随时间增长
    cached.captureDuration = ts > 0 ? formatDuration(Math.max(0, Number(cached.updatedAt || Date.now()) - ts)) : '';
    return cached;
  };

  if (captureDisabled) {
    const cached = readCache();
    return { data: cached, configured: !!cached, error: null, fromCache: true };
  }

  // 手动刷新识别：60 秒内再次渲染（下拉/点按刷新）且上一次渲染没有真正请求时，绕过缓存查询一次
  const lastRenderAt = Number(ctx.storage.get('unicom_lastRenderAt') || 0);
  const lastFetchAt = Number(ctx.storage.get('unicom_lastFetchAt') || 0);
  const lastRenderFetched = ctx.storage.get('unicom_lastRenderFetched') === '1';
  const manualRefresh = lastRenderAt > 0 && Date.now() - lastRenderAt < 60000
    && !lastRenderFetched && Date.now() - lastFetchAt > 5000;
  ctx.storage.set('unicom_lastRenderAt', String(Date.now()));
  ctx.storage.set('unicom_lastRenderFetched', '0');

  // 主屏 / 锁屏 / 画廊可能在同一轮里各自渲染一次，45 秒内复用同一份数据，避免重复打接口被风控。
  const fresh = ctx.storage.getJSON('unicom_datasource') || null;
  if (!manualRefresh && fresh && Number(fresh.updatedAt || 0) > 0 && Date.now() - Number(fresh.updatedAt) < 45000) {
    const ts = captureTsOf(ctx);
    fresh.captureDuration = ts > 0 ? formatDuration(Math.max(0, Number(fresh.updatedAt || Date.now()) - ts)) : '';
    return { data: fresh, configured: true, error: null, fromCache: false };
  }

  const captureTs = captureTsOf(ctx);
  const captureDuration = captureTs > 0 ? formatDuration(Date.now() - captureTs) : '';
  const cookie = ctx.storage.get('unicom_cookie') || '';
  const phone = ctx.storage.get('unicom_phone') || '';
  if (!cookie || !phone) {
    // 只有小程序凭据时：原样重放小程序请求取数（15 分钟一次），失败回落到缓存。
    // 小程序会话与 App 会话互不通用，所以这条路径只在没有 App 凭据时启用。
    const miniEnabled = !(ctx.env && String(ctx.env.cuMiniCapture).toLowerCase() === 'false');
    if (miniEnabled && miniReplayReady(ctx) && Date.now() - lastFetchAt > 15 * 60 * 1000) {
      ctx.storage.set('unicom_lastFetchAt', String(Date.now()));
      ctx.storage.set('unicom_lastRenderFetched', '1');
      const replayed = await replayMini(ctx);
      if (replayed) {
        const ts = captureTsOf(ctx);
        replayed.captureDuration = ts > 0
          ? formatDuration(Math.max(0, Number(replayed.updatedAt || Date.now()) - ts))
          : '';
        return { data: replayed, configured: true, error: null, fromCache: false };
      }
    }
    // 只做过微信小程序抓取（没有 App 凭据）时，直接用已缓存的小程序数据。
    const cached = readCache();
    if (cached) return { data: cached, configured: true, error: null, fromCache: true };
    return { data: null, configured: false, error: null, fromCache: false };
  }

  try {
    ctx.storage.set('unicom_lastFetchAt', String(Date.now()));
    ctx.storage.set('unicom_lastRenderFetched', '1');
    const raw = await fetchUnicomData(ctx, cookie, phone);
    const keysOf = (o) => (o && typeof o === 'object' ? Object.keys(o).slice(0, 20).join(',') : String(o));
    debugLog(
      '[ChinaUnicom] API响应诊断: code=' + String(raw && raw.code) +
      ' | topKeys=' + keysOf(raw) +
      ' | feeKeys=' + keysOf(raw && raw.feeResource) +
      ' | flowKeys=' + keysOf(raw && raw.flowResource) +
      ' | voiceKeys=' + keysOf(raw && raw.voiceResource)
    );
    const parsed = parseUnicomData(raw);
    debugLog(
      '[ChinaUnicom] 套餐字段探测: fee=' + (parsed.fee && parsed.fee.number) + (parsed.fee && parsed.fee.unit) +
      ' | flow=' + (parsed.flow && parsed.flow.number) + (parsed.flow && parsed.flow.unit) +
      ' | voice=' + (parsed.voice && parsed.voice.number) + (parsed.voice && parsed.voice.unit) +
      ' | plan=' + JSON.stringify(parsed.plan || null)
    );
    const { ds, flowDisplay } = buildDataSource(ctx, parsed, raw, captureDuration);
    ctx.storage.setJSON('unicom_datasource', ds);
    ctx.storage.delete('unicom_authFail');
    // 流量明细（通用/定向分项）：15 分钟内不重复拉，失败静默降级
    try {
      const prevDetail = ctx.storage.getJSON('unicom_flowdetail');
      if (!prevDetail || !prevDetail.ts || Date.now() - Number(prevDetail.ts) > 15 * 60 * 1000) {
        ctx.storage.setJSON('unicom_flowdetail', await fetchFlowDetail(ctx, cookie));
      }
    } catch (e) {
      console.log('[ChinaUnicom] 流量明细获取失败: ' + String((e && e.message) || e));
    }
    const captureTime = String(ctx.storage.get('unicom_captureTime') || '');
    const notifiedCaptureTime = String(ctx.storage.get('unicom_notifiedCaptureTime') || '');
    if (captureTime && captureTime !== notifiedCaptureTime) {
      if ((!ctx.env || String(ctx.env.cuPlanNotice).toLowerCase() !== 'false') && typeof ctx.notify === 'function') {
        ctx.notify({
          title: '中国联通套餐查询成功',
          body: [
            '剩余话费：¥' + ds.fee.number,
            '剩余流量：' + flowDisplay.number + ' ' + flowDisplay.unit,
            '剩余语音：' + ds.voice.number + ' 分钟',
          ].join('\n'),
          sound: false,
        });
      }
      ctx.storage.set('unicom_notifiedCaptureTime', captureTime);
    }
    return { data: ds, configured: true, error: null, fromCache: false };
  } catch (e) {
    if (e && e.kind === 'auth') {
      ctx.storage.set('unicom_authFail', String(Number(ctx.storage.get('unicom_authFail') || 0) + 1));
    }
    return { data: readCache(), configured: true, error: e, fromCache: true };
  }
}

function applyMiniBody(ctx, reqUrl, body) {
  if (!body || String(body.code) !== '0000') return '';

  // 小程序有些接口把字段放在响应根层（没有 data 包装），两种都要兼容。
  const data = body.data && typeof body.data === 'object' ? body.data : body;

  // ① 账户余额接口：curntbalancecust / canusefeecust
  if (body.curntbalancecust != null || body.canusefeecust != null) {
    try {
      const num = (v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      ctx.storage.setJSON('unicom_account', {
        ts: Date.now(),
        balance: num(body.curntbalancecust),
        available: num(body.canusefeecust ?? body.canuseprecust),
        monthCost: num(body.realfeecust ?? body.totalrealfee ?? body.allbillfee),
        carryOver: num(body.carryForwardFromLastMonth ?? body.newCarryForwardFromLastMonth ?? body.carryOverArrears),
        owed: num(body.allbowefeecust),
        queryTime: body.queryTime ? String(body.queryTime) : '',
        path: reqUrl.split('?')[0],
      });
      captureDebug('account captured: balance=' + body.curntbalancecust);
    } catch (e) {
      captureDebug('account parse failed: ' + e);
    }
    return 'account';
  }

  // ② 余量查询接口：packageName + resources（flow/voice/sms）+ flowSumList
  if (body.packageName && Array.isArray(body.resources)) {
    try {
      const num = (v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const parsed = parseDetailFlow(body);

      ctx.storage.setJSON('unicom_flowdetail', Object.assign(parsed, { path: reqUrl.split('?')[0] }));
      captureDebug('flow detail captured: pkg=' + body.packageName + '; remainMB=' + parsed.remainMB);
    } catch (e) {
      captureDebug('flow detail parse failed: ' + e);
    }
    return 'detail';
  }

  if (!data || typeof data !== 'object') return '';

  if (reqUrl.indexOf(MINI_SSP_BIGBALL) === 0 && data.feeResource && data.flowResource && data.voiceResource) {
    try {
      const parsed = parseUnicomData({
        code: 'Y',
        feeResource: data.feeResource,
        voiceResource: data.voiceResource,
        flowResource: data.flowResource,
      });
      // buildDataSource 用的是原始资源对象里的 total/used 字段，小程序同样有。
      if (String((ctx.env && ctx.env.cuDebug) || '').toLowerCase() === 'true') {
        console.log(
          '[ChinaUnicom] 小程序响应诊断: keys=' + Object.keys(data).slice(0, 20).join(',') +
          ' | fee=' + JSON.stringify(data.feeResource || null) +
          ' | flow=' + JSON.stringify(data.flowResource || null) +
          ' | voice=' + JSON.stringify(data.voiceResource || null)
        );
      }
      const { ds, flowDisplay } = buildDataSource(ctx, parsed, data, '');
      ds.source = 'mini';
      ctx.storage.setJSON('unicom_datasource', ds);
      ctx.storage.set('unicom_miniTime', String(Date.now()));
      ctx.storage.delete('unicom_authFail');
      if ((!ctx.env || String(ctx.env.cuCaptureNotice).toLowerCase() !== 'false') &&
          typeof ctx.notify === 'function') {
        ctx.notify({
          title: '中国联通小程序数据已捕获',
          body: [
            '剩余话费：¥' + ds.fee.number,
            '剩余流量：' + flowDisplay.number + ' ' + flowDisplay.unit,
            '剩余语音：' + ds.voice.number + ' 分钟',
          ].join('\n'),
          sound: false,
        });
      }
    } catch (e) {
      captureDebug('mini parse failed: ' + e);
    }
    return 'bigball';
  }

  // 顺手保存手机号，方便诊断时区分账号（不参与取数）
  if (reqUrl.includes('queryGoodsList')) {
    try {
      const rows = data.res || [];
      const main = rows[0] && rows[0].mainNumber;
      if (main) ctx.storage.set('unicom_phone', String(main));
    } catch (e) {}
    return 'phone';
  }

  // 账户总览：可用话费 / 本月消费 / 欠费 / 结转（暂只存档，供后续展示）
  if (reqUrl.includes('sspbalcbroadcast')) {
    try {
      const rows = data.res || data || [];
      const first = Array.isArray(rows) ? rows[0] : rows;
      if (first && typeof first === 'object') {
        ctx.storage.setJSON('unicom_account', {
          ts: Date.now(),
          available: Number(first.CANUSE_FEE_CUST),
          monthCost: Number(first.REAL_FEE_CUST),
          owed: Number(first.ALLBOWE_FEE),
          carryOver: Number(first.CARRY_INFO_ALL_FEE),
        });
      }
    } catch (e) {}
    return 'overview';
  }
  return '';
}

// 小程序响应钩子：只负责取响应体，解析交给 applyMiniBody（与重放共用）。
async function handleMiniResponse(ctx) {
  if (ctx.env && String(ctx.env.cuMiniCapture).toLowerCase() === 'false') return;

  const reqUrl = String((ctx.request && ctx.request.url) || '');
  if (!isMiniUrl(reqUrl)) return;

  const res = ctx.response || {};
  if (Number(res.status) !== 200) return;

  let body = null;
  try {
    body = await res.json();
  } catch (e) {
    return;
  }
  applyMiniBody(ctx, reqUrl, body);
}

async function handleManualRefresh(ctx) {
  try {
    // 把缓存标记为过期，loadData 才会真正发起请求
    const cached = ctx.storage.getJSON('unicom_datasource');
    if (cached && typeof cached === 'object') {
      cached.updatedAt = 0;
      ctx.storage.setJSON('unicom_datasource', cached);
    }
    ctx.storage.set('unicom_lastRenderFetched', '1');
    const res = await loadUnicomData(ctx);
    const data = res && res.data;
    if (typeof ctx.notify === 'function') {
      if (data && data.flow && data.fee) {
        ctx.notify({
          title: '中国联通数据已刷新',
          body: '流量 ' + data.flow.number + ' ' + data.flow.unit + ' · 话费 ¥' + data.fee.number,
          sound: false,
        });
      } else {
        ctx.notify({
          title: '中国联通刷新失败',
          body: '请打开中国联通 App 或小程序查询一次后再试',
          sound: false,
        });
      }
    }
  } catch (e) {
    console.log('[ChinaUnicom] 手动刷新失败: ' + String((e && e.message) || e));
  }
}


function pad2(n) { return n < 10 ? `0${n}` : `${n}`; }

function fmtTime(ts) {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function getPhone(ctx) {
  const fromEnv = (ctx.env.CM_PHONENUMBER || '').trim();
  if (/^\d{11}$/.test(fromEnv)) {
    try { ctx.storage.set('cu_phone_backup', fromEnv); } catch (e) {}
    return fromEnv;
  }
  try {
    const bak = (ctx.storage.get('cu_phone_backup') || '').trim();
    if (/^\d{11}$/.test(bak)) return bak;
  } catch (e) {}
  return '';
}

function _safeN(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function _safeNOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// 本地定制（2027-01-01）：联通通话余量修复。
// 大球接口通常只给剩余语音（voicePersent 是剩余分钟数），已用/总量字段常缺失；
// 旧逻辑把缺失填 0，显示已用时变成「已用语音 0 分钟」、剩余占比恒 0（条灰）。
// 这里三值互相推导（总量=已用+剩余等），取不到已用时回落显示剩余。
// 占比（绿条）推导：有总量按剩余/总量；无总量用接口明确占比字段
// （percentHint，已归一化为剩余占比 0-1）；两者都没有但有剩余值时按满格绿
// 显示（剩余充足语义），剩余为 0 才灰；都缺失显示 -- 且条灰。
// percentKnown 标记占比是真算出来的（总量/占比字段），满格回落不冒充百分比。
function deriveVoice(total, used, remain, showUsedVoice, percentHint) {
  let t = _safeNOrNull(total), u = _safeNOrNull(used), r = _safeNOrNull(remain);
  if (t == null && u != null && r != null) t = u + r;
  if (u == null && t != null && r != null) u = Math.max(0, t - r);
  if (r == null && t != null && u != null) r = Math.max(0, t - u);
  const hint = normalizeRemainPercent(percentHint, null);
  let percent = 0, percentKnown = false;
  if (t != null && t > 0 && r != null) {
    percent = Math.max(0, Math.min(1, r / t)); percentKnown = true;
  } else if (hint != null) {
    percent = hint; percentKnown = true;
  } else if (r != null && r > 0) {
    percent = 1;
  }
  const showUsed = Boolean(showUsedVoice) && u != null;
  return {
    title: showUsed ? '已用语音' : '剩余语音',
    number: showUsed ? String(Math.round(u)) : (r != null ? String(Math.round(r)) : '--'),
    unit: '分钟',
    percent,
    percentKnown,
    color: '#30D158',
    total: (t != null && t > 0) ? { number: String(Math.round(t)), unit: '分钟' } : null,
    raw: { total: t, used: u, remain: r, percentHint: hint },
  };
}

function buildUnicomCMDataSource(ctx, uDs, fromCache, authFailed) {
  const showGeneral = ctx.env.CU_SHOW_GENERAL_FLOW !== 'false';
  const showDirectional = ctx.env.CU_SHOW_DIRECTIONAL_FLOW !== 'false';
  const showUsedFlow = ctx.env.CU_SHOW_USED_FLOW === 'true';
  const showUsedVoice = ctx.env.CU_SHOW_USED_VOICE === 'true';

  const plan = (uDs && uDs.plan) || {};
  const tTotal = _safeN(plan.total), tUsed = _safeN(plan.used), tRemain = _safeN(plan.remain);

  // 余量明细（通用/定向分项）：6 小时内有效，过期回落到大球总口径。
  let fd = null;
  try { fd = ctx.storage.getJSON('unicom_flowdetail') || null; } catch (_) {}
  const fdFresh = Boolean(fd) && Boolean(fd.ts) && Date.now() - Number(fd.ts) < 6 * 60 * 60 * 1000;
  const toKB = (mb) => (mb == null ? null : Math.round(Number(mb) * 1024));
  let gTotal = 0, gUsed = 0, gRemain = 0, dTotal = 0, dUsed = 0, dRemain = 0;
  let hasGeneral = false, hasDirectional = false;
  if (fdFresh && fd.general) {
    const g = fd.general;
    gTotal = _safeN(toKB(g.totalMB)); gUsed = _safeN(toKB(g.usedMB)); gRemain = _safeN(toKB(g.remainMB));
    hasGeneral = gTotal > 0 || gRemain > 0 || gUsed > 0;
  }
  if (fdFresh && fd.directional) {
    const d = fd.directional;
    dTotal = _safeN(toKB(d.totalMB)); dUsed = _safeN(toKB(d.usedMB)); dRemain = _safeN(toKB(d.remainMB));
    hasDirectional = dTotal > 0 || dRemain > 0 || dUsed > 0;
  }
  // 有通用明细但无独立定向明细时，定向 = 总口径 − 通用。
  if (hasGeneral && !hasDirectional) {
    dTotal = Math.max(0, tTotal - gTotal);
    dUsed = Math.max(0, tUsed - gUsed);
    dRemain = Math.max(0, tRemain - gRemain);
    hasDirectional = dTotal > 0 || dRemain > 0 || dUsed > 0;
  }

  const frac = (remain, total) => (total > 0 ? Math.max(0, Math.min(1, remain / total)) : 0);

  // 主卡口径（数字 + 总量 + 剩余占比），分支与电信版完全一致。
  let main;
  if (!showGeneral && showDirectional) {
    main = hasDirectional ? { remain: dRemain, used: dUsed, total: dTotal } : { remain: tRemain, used: tUsed, total: tTotal };
  } else if (showGeneral || !showDirectional) {
    main = hasGeneral ? { remain: gRemain, used: gUsed, total: gTotal } : { remain: tRemain, used: tUsed, total: tTotal };
  } else {
    main = { remain: tRemain, used: tUsed, total: tTotal };
  }
  const mainShown = showUsedFlow ? main.used : main.remain;
  const mainFmt = formatFlow(mainShown);
  const flow = {
    title: showUsedFlow ? '已用流量' : '剩余流量',
    number: mainFmt.number,
    unit: mainFmt.unit,
    percent: frac(main.remain, main.total),
    color: '#0A84FF',
    total: main.total > 0 ? formatFlow(main.total) : null,
  };

  // 其他卡：定向（仅当通用与定向同时显示、且有独立定向值时才有）
  let otherFlow = { title: '其他流量', number: '--', unit: '', percent: 0, color: '#5AC8FA' };
  if (showGeneral && showDirectional && hasDirectional && dTotal > 0) {
    const oShown = showUsedFlow ? dUsed : dRemain;
    const oFmt = formatFlow(oShown);
    otherFlow = { title: '其他流量', number: oFmt.number, unit: oFmt.unit, percent: frac(dRemain, dTotal), color: '#5AC8FA' };
  }

  // 语音（分钟；明细里的 voiceRemain 更准时优先用，总量/已用同理）
  let vTotal = _safeNOrNull(plan.voiceTotal);
  let vUsed = _safeNOrNull(plan.voiceUsed);
  let vRemain = _safeNOrNull(plan.voiceRemain);
  if (fdFresh && fd.voiceRemain != null) vRemain = _safeNOrNull(fd.voiceRemain);
  if (fdFresh && fd.voiceTotal != null) vTotal = _safeNOrNull(fd.voiceTotal);
  if (fdFresh && fd.voiceUsed != null) vUsed = _safeNOrNull(fd.voiceUsed);
  const vHint = (fdFresh && fd.voicePercentHint != null)
    ? fd.voicePercentHint : _safeNOrNull(plan.voicePercentHint);
  const voice = deriveVoice(vTotal, vUsed, vRemain, showUsedVoice, vHint);

  // 话费：账户余额（unicom_account）比大球口径更准，有就用它（联通原版同款）。
  let fee = { title: '剩余话费', number: ((uDs && uDs.fee && uDs.fee.number) || '0.00'), unit: '元' };
  try {
    const acct = ctx.storage.getJSON('unicom_account') || null;
    if (acct && acct.balance != null) {
      fee = { title: '账户余额', number: Number(acct.balance).toFixed(2), unit: '元' };
    }
  } catch (_) {}

  const ds = {
    fee, flow, otherFlow, voice,
    updatedAt: (uDs && uDs.updatedAt) || Date.now(),
  };
  if (fromCache) ds.stale = authFailed ? '登录过期' : '缓存';
  return ds;
}

// 联通缓存重建：loadUnicomData 无新数据时，用上次存下的 CM 版 ds 兜底。
function buildFromCuCache(ctx, authFailed) {
  try {
    const cmCached = ctx.storage.getJSON('cu_cm_datasource');
    if (cmCached && cmCached.flow && cmCached.flow.number !== '--') {
      cmCached.stale = authFailed ? '登录过期' : '缓存';
      // 本地定制：缓存里的语音按当前开关重算（旧缓存可能存的是已用 0）
      if (cmCached.voice && cmCached.voice.raw) {
        const raw = cmCached.voice.raw;
        cmCached.voice = deriveVoice(raw.total, raw.used, raw.remain,
          ctx.env.CU_SHOW_USED_VOICE === 'true', raw.percentHint);
      }
      return cmCached;
    }
  } catch (_) {}
  return null;
}

async function loadData(ctx) {
  const r = await loadUnicomData(ctx);
  if (!r.configured) {
    return { configured: false, reason: 'capture', debug: false };
  }
  if (r.data) {
    // 把抓取到的手机号桥接到 CM 的 getPhone 回退键（cu_phone_backup），
    // 大号布局才能显示掩码号码；env 里没有手机号变量，联通手机号只来自抓取。
    try {
      const ph = String(ctx.storage.get('unicom_phone') || '').trim();
      if (/^1\d{10}$/.test(ph)) ctx.storage.set('cu_phone_backup', ph);
    } catch (_) {}
    const authFailed = !!(r.error && r.error.kind === 'auth');
    const ds = buildUnicomCMDataSource(ctx, r.data, r.fromCache, authFailed);
    if (!r.fromCache) {
      try { ctx.storage.setJSON('cu_cm_datasource', ds); } catch (_) {}
    }
    return { configured: true, ds, fromCache: r.fromCache, debug: false };
  }
  const authFailed = !!(r.error && r.error.kind === 'auth');
  const rebuilt = buildFromCuCache(ctx, authFailed);
  if (rebuilt) {
    return { configured: true, ds: rebuilt, fromCache: true, debug: false,
             error: r.error ? String(r.error.message || r.error) : '', stage: authFailed ? 'session' : '', authFailed };
  }
  return { configured: true, ds: null, fromCache: false, debug: false,
           error: r.error ? String(r.error.message || r.error) : '查询失败',
           stage: authFailed ? 'session' : '', authFailed };
}


/* ==================== Reka 面板渲染（原生 view + cards） ==================== */
// Egern 的液态玻璃 Widget DSL 在 Reka 无等价物：改用原生 view 节点
// （gauge/progress/bars + frost 半透明底）近似，桌面小组件走 cards。

const C_FEE = '#FF9F0A';
const C_FLOW = '#0A84FF';
const C_OTHER = '#64D2FF';
const C_VOICE = '#30D158';
const WARN = '#FF453A';
const SUB = { light: '#3C3C4399', dark: '#EBEBF599' };

function toMB(d) {
  const n = parseFloat(d && d.number);
  if (!Number.isFinite(n)) return null;
  return d.unit === 'GB' ? n * 1024 : n;
}

function fmtMB(mb) {
  if (mb == null || !Number.isFinite(mb)) return '--';
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(0)} MB`;
}

function insights(ctx, ds) {
  const now = new Date();
  const dayKey = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = dim - now.getDate() + 1;
  const _g = toMB(ds.flow), _o = toMB(ds.otherFlow);
  const flowMB = ctx.env.CU_SHOW_USED_FLOW === 'true' ? null
    : (_g == null && _o == null ? null : (_g || 0) + (_o || 0));
  let todayMB = null;
  if (flowMB != null) {
    let snap = null;
    try { snap = ctx.storage.getJSON('cu_day_snap'); } catch (e) {}
    if (!snap || snap.date !== dayKey || flowMB > snap.start + 1) {
      snap = { date: dayKey, start: flowMB };
      try { ctx.storage.setJSON('cu_day_snap', snap); } catch (e) {}
    }
    todayMB = Math.max(0, snap.start - flowMB);
  }
  const hist = [];
  if (todayMB != null) {
    let h = {};
    try { h = ctx.storage.getJSON('cu_hist') || {}; } catch (e) {}
    h[dayKey] = todayMB;
    const keep = {};
    for (let i = 7; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000);
      const k = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      if (h[k] != null) keep[k] = h[k];
      if (i <= 6) hist.push(h[k] == null ? null : h[k]);
    }
    try { ctx.storage.setJSON('cu_hist', keep); } catch (e) {}
  }
  let forecast = { text: '用量统计中…', color: SUB };
  if (flowMB != null) {
    const past = hist.slice(0, 6).filter(v => v != null && v > 0);
    const vals = past.length ? past : (todayMB > 0 ? [todayMB] : []);
    if (vals.length) {
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      const days = Math.floor(flowMB / avg);
      forecast = days >= daysLeft
        ? { text: days > 999 ? '按近期速度 充足' : `预计够用 ${days} 天 ✓`, color: C_VOICE }
        : { text: `约 ${days} 天用完 · 早于月底`, color: C_FEE };
    }
  }
  return {
    hist, forecast, daysLeft, todayMB,
    dailyMB: flowMB != null ? flowMB / daysLeft : null,
    lowFee: (() => { const n = parseFloat(ds.fee.number); return Number.isFinite(n) && n < 10; })(),
  };
}

function pctText(p) { return `${Math.round(Math.max(0, Math.min(1, p || 0)) * 100)}%`; }

function meterRow(icon, color, d) {
  return {
    type: 'vstack', spacing: 3,
    children: [
      { type: 'hstack', spacing: 6, children: [
        { type: 'icon', symbol: icon, size: 13, color },
        { type: 'text', style: 'caption', text: d.title },
        { type: 'spacer' },
        { type: 'text', style: 'caption', weight: 'semibold', monospacedDigits: true,
          text: `${d.number} ${d.unit}${d.total ? ` / ${d.total.number} ${d.total.unit}` : ''}` },
      ] },
      { type: 'progress', value: Math.max(0, Math.min(1, d.percent || 0)), height: 6, color },
    ],
  };
}

function buildPanel(title, ds, fromCache, ctx) {
  // 本地定制（2027-01-01）：其他流量默认不显示，模块参数 show-other-traffic 打开才显示；
  // gauge 不显示流量标签、面板不显示用量预测行（用量统计中…/预计够用等）
  const showOther = ctx.env.CU_SHOW_OTHER_TRAFFIC === 'true';
  const ins = insights(ctx, ds);
  const phone = getPhone(ctx);
  const masked = /^\d{11}$/.test(phone) ? `${phone.slice(0, 3)}****${phone.slice(-4)}` : '';
  const updated = ds.updatedAt ? fmtTime(ds.updatedAt) : '';
  const stale = ds.stale ? ` · ${ds.stale}` : (fromCache ? ' · 缓存' : '');
  const feeText = `¥${ds.fee.number}`;
  const content = [
    `${title} ${masked}`,
    `${ds.fee.title} ${feeText}${ins.lowFee ? '（话费不足）' : ''}`,
    `${ds.flow.title} ${ds.flow.number} ${ds.flow.unit}（${pctText(ds.flow.percent)}）`,
    ...(showOther ? [`${ds.otherFlow.title} ${ds.otherFlow.number} ${ds.otherFlow.unit}（${pctText(ds.otherFlow.percent)}）`] : []),
    `${ds.voice.title} ${ds.voice.number} 分钟${ds.voice.percentKnown ? `（剩余 ${pctText(ds.voice.percent)}）` : ''}`,
    `今日已用 ${ins.todayMB != null ? fmtMB(ins.todayMB) : '--'} · 本月还剩 ${ins.daysLeft} 天${ins.dailyMB != null ? ` · 日均可用 ${fmtMB(ins.dailyMB)}` : ''}`,
    `更新 ${updated}${stale}`,
  ].join('\n');

  const histVals = ins.hist.map((v) => (v == null ? 0 : v));
  const view = {
    type: 'vstack', spacing: 10, padding: 14, background: 'frost', cornerRadius: 20,
    children: [
      { type: 'hstack', spacing: 12, children: [
        { type: 'gauge', style: 'arc', size: 72, value: Math.max(0, Math.min(1, ds.flow.percent || 0)),
          label: pctText(ds.flow.percent), color: C_FLOW },
        { type: 'vstack', spacing: 3, children: [
          { type: 'text', style: 'caption', text: `${ds.fee.title}${masked ? ` · ${masked}` : ''}` },
          { type: 'text', style: 'hero', weight: 'bold', monospacedDigits: true,
            color: ins.lowFee ? WARN : undefined, text: feeText },
          { type: 'text', style: 'caption', color: C_FLOW,
            text: `本月还剩 ${ins.daysLeft} 天${ins.dailyMB != null ? ` · 日均可用 ${fmtMB(ins.dailyMB)}` : ''}` },
        ], frame: { maxWidth: 'infinity' } },
      ] },
      meterRow('wifi', C_FLOW, ds.flow),
      ...(showOther ? [meterRow('globe.asia.australia.fill', C_OTHER, ds.otherFlow)] : []),
      meterRow('phone.fill', C_VOICE, ds.voice),
      ...(histVals.some((v) => v > 0) ? [
        { type: 'hstack', spacing: 8, children: [
          { type: 'bars', values: histVals, height: 28, color: C_FLOW, frame: { maxWidth: 'infinity' } },
          { type: 'vstack', spacing: 2, children: [
            { type: 'text', style: 'caption', weight: 'bold', monospacedDigits: true,
              text: `今日 ${ins.todayMB != null ? fmtMB(ins.todayMB) : '--'}` },
          ] },
        ] },
      ] : []),
      { type: 'text', style: 'micro', text: `更新 ${updated}${stale}` },
    ],
  };

  return {
    title, content, chrome: 'minimal',
    tone: ins.lowFee ? 'warn' : 'neutral',
    layout: 'hero-grid',
    cards: [
      { id: 'fee', label: ds.fee.title, value: feeText, subtitle: masked || undefined,
        tone: ins.lowFee ? 'warn' : 'neutral' },
      { id: 'flow', label: ds.flow.title, value: `${ds.flow.number} ${ds.flow.unit}`,
        subtitle: `剩余 ${pctText(ds.flow.percent)}` },
      ...(showOther ? [{ id: 'other', label: ds.otherFlow.title, value: `${ds.otherFlow.number} ${ds.otherFlow.unit}`,
        subtitle: `剩余 ${pctText(ds.otherFlow.percent)}` }] : []),
      { id: 'voice', label: ds.voice.title, value: `${ds.voice.number} 分钟`,
        subtitle: ds.voice.percentKnown ? `剩余 ${pctText(ds.voice.percent)}` : undefined },
      { id: 'today', label: '今日已用', value: ins.todayMB != null ? fmtMB(ins.todayMB) : '--' },
      { id: 'daily', label: '日均可用', value: ins.dailyMB != null ? fmtMB(ins.dailyMB) : '--',
        subtitle: `本月还剩 ${ins.daysLeft} 天` },
    ],
    view,
  };
}

function buildPanelError(title, message) {
  return {
    title, content: message, chrome: 'minimal', tone: 'warn', layout: 'list',
    cards: [{ id: 'status', label: '状态', value: '未就绪', subtitle: message, tone: 'warn' }],
    view: {
      type: 'vstack', spacing: 8, padding: 14, background: 'frost', cornerRadius: 20,
      children: [
        { type: 'hstack', spacing: 8, children: [
          { type: 'icon', symbol: 'exclamationmark.triangle.fill', size: 16, color: WARN },
          { type: 'text', style: 'headline', text: title },
        ] },
        { type: 'text', style: 'body', lines: 4, text: message },
      ],
    },
  };
}

async function handlePanel(ctx) {
  const title = (ctx.env.CU_TITLE || '中国联通').trim() || '中国联通';
  const r = await loadData(ctx);
  if (!r.configured) {
    return buildPanelError(title, '请打开中国联通 App 余量页或微信「中国联通」小程序查询一次，让组件抓取凭据');
  }
  if (!r.ds) {
    const hint = r.authFailed
      ? '登录状态已失效，请重新打开中国联通 App 或微信小程序查询一次，让组件重新抓取凭据'
      : '数据获取失败，请刷新微信联通小程序流量查询或打开联通 App 重试';
    return buildPanelError(title, hint + (r.error ? `\n错误: ${r.error}` : ''));
  }
  return buildPanel(title, r.ds, r.fromCache, ctx);
}

/* ==================== Reka 入口（reka/1 适配层） ==================== */
// 把 reka/1 的 ctx/reka.* 适配成上游脚本用的 ctx.env/storage/http/notify 形状，
// 数据层与捕获逻辑原样保留；参数来自模块 arguments（强类型）。

function adaptCtx(ctx) {
  const a = ctx.args || {};
  const bool = (v, dflt) => (v === undefined ? dflt : v === true) ? 'true' : 'false';
  const env = {
    cuCapture: bool(a.capture, true),
    cuMiniCapture: bool(a['mini-capture'], true),
    cuCaptureNotice: bool(a['capture-notice'], true),
    cuPlanNotice: bool(a['plan-notice'], true),
    cuDebug: bool(a.debug, false),
    CU_SHOW_GENERAL_FLOW: bool(a['show-general-flow'], true),
    CU_SHOW_DIRECTIONAL_FLOW: bool(a['show-directional-flow'], true),
    CU_SHOW_USED_FLOW: bool(a['show-used-flow'], false),
    CU_SHOW_USED_VOICE: bool(a['show-used-voice'], false),
    CU_SHOW_OTHER_TRAFFIC: bool(a['show-other-traffic'], false),
    CM_SHOW_USED_FLOW: bool(a['show-used-flow'], false),
    CU_TITLE: String(a.title || '中国联通'),
    CM_PHONENUMBER: '',
  };
  const wrapResp = async (r) => {
    let textCache = null;
    const getText = async () => {
      if (textCache != null) return textCache;
      textCache = r && typeof r.text === 'function' ? await r.text() : String((r && r.body) || '');
      return textCache;
    };
    return {
      status: r ? r.status : 0,
      headers: (r && r.headers) || {},
      text: getText,
      json: async () => JSON.parse(await getText()),
    };
  };
  const doFetch = (method) => async (url, opts) => wrapResp(await reka.fetch(url, {
    method,
    headers: (opts && opts.headers) || {},
    body: (opts && opts.body) || '',
    timeout: 15,
  }));
  const resp = ctx.response || null;
  return {
    request: ctx.request,
    response: resp ? {
      status: resp.status,
      headers: resp.headers || {},
      text: async () => (typeof resp.text === 'function' ? await resp.text() : String(resp.body || '')),
      json: async () => (typeof resp.json === 'function' ? resp.json()
        : JSON.parse(typeof resp.text === 'function' ? await resp.text() : String(resp.body || ''))),
    } : null,
    env,
    storage: {
      get: (k) => reka.store.get(k),
      set: (k, v) => reka.store.set(k, v),
      getJSON: (k) => reka.store.getJSON(k),
      setJSON: (k, v) => reka.store.setJSON(k, v),
      delete: (k) => { try { if (typeof reka.store.delete === 'function') return reka.store.delete(k); } catch (e) {} return reka.store.set(k, ''); },
    },
    http: { get: doFetch('GET'), post: doFetch('POST') },
    notify: (n) => reka.notify({ title: n.title || '中国联通', body: n.body || '' }),
  };
}

export default async function (ctx) {
  const c = adaptCtx(ctx);
  const on = (ctx.script && ctx.script.on) || '';
  if (on === 'http-request') { await handleCapture(c); return null; }
  if (on === 'http-response') { await handleMiniResponse(c); return null; }
  if (on === 'manual') { await handleManualRefresh(c); return null; }
  // panel
  return handlePanel(c);
}
