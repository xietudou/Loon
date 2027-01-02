// WeTalk 签到与 5 次视频 Egern 原生适配脚本
// 上游: ZenmoFeiShi/Qx wetalk.js v1.0.1 (2026-12-22, commit 020e32222f)
//       源行: 55 8 * * * .../wetalk.js?v=1.0.1, tag=WeTalk签到与5次视频
// 上游自带捕获: api.wetalkapp.com/app/(queryBalanceAndBonus|getProfile|
//       getInviteCode|queryInviteInfo) 请求头捕获 + getInviteCode 响应捕获,
//       MITM api.wetalkapp.com, cron 每天 08:55。
// 说明: 上游为 QX 风格 ($request/$response/$prefs/$task/$notify/$done),
//       Egern 原生为 export default + ctx API, 无法直引; 本脚本按同一
//       接口流程重写 (捕获账号参数 -> 查余额 -> 签到 -> 5 次视频奖励 ->
//       查最新余额), 签名算法与既有 WeTalk 适配版一致。
// 存储键: wetalk_egern_accounts_v1 / wetalk_egern_inviter /
//       wetalk_egern_last_capture_at。Egern 存储与 QX/Stash/Surge 不共享,
//       需在 Egern 里打开 WeTalk 重新捕获 (登录后点「我的」页面)。
// 模式 env MODE: capture / capture-invite / checkin
// 开关 env: CAPTURE_ENABLED / CHECKIN_ENABLED 默认开; POLICY 策略组名
//       (留空按规则走; WeTalk 需走代理时填包含多节点的策略组)。
// 捕获节流: 成功后 3 小时内不重复捕获与通知 (同移动/联通 Egern 版口径)。

const STORE_KEY = "wetalk_egern_accounts_v1";
const INVITER_KEY = "wetalk_egern_inviter";
const LAST_CAPTURE_KEY = "wetalk_egern_last_capture_at";
const CAPTURE_THROTTLE_MS = 3 * 60 * 60 * 1000;
const API_HOST = "api.wetalkapp.com";
const SECRET = "0fOiukQq7jXZV2GRi9LGlO";
const MAX_VIDEO = 5;
const VIDEO_DELAY_MS = 8000;

function envTrue(ctx, key, dflt) {
  const v = ctx.env ? ctx.env[key] : undefined;
  if (v === undefined || v === null || v === "") return dflt;
  return String(v).toLowerCase() === "true";
}
function log(...a) { console.log(a.join("\n")); }
function notify(ctx, subtitle, body) {
  log(`[WeTalk] ${subtitle} ${body || ""}`);
  ctx.notify({ title: "WeTalk", subtitle, body: body || "" });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function mask(v) {
  const t = String(v || ""); const at = t.indexOf("@");
  if (at > 1) return t.slice(0, 2) + "***" + t.slice(at);
  return t.length > 8 ? t.slice(0, 4) + "***" + t.slice(-4) : (t || "unknown");
}
function parseRawQuery(url) {
  const q = (String(url).split("?")[1] || "").split("#")[0];
  const out = {};
  q.split("&").forEach(p => { const i = p.indexOf("="); if (i > 0) out[p.slice(0, i)] = p.slice(i + 1); });
  return out;
}
function safeDecode(v) { try { return decodeURIComponent(String(v || "")); } catch (e) { return String(v || ""); } }
function loadStore(ctx) {
  try { const o = JSON.parse(ctx.storage.get(STORE_KEY) || "{}"); if (!o.accounts) o.accounts = {}; if (!Array.isArray(o.order)) o.order = Object.keys(o.accounts); return o; }
  catch (e) { return { accounts: {}, order: [] }; }
}
function saveStore(ctx, s) { ctx.storage.set(STORE_KEY, JSON.stringify(s)); }

function MD5(string) {
  function rotateLeft(value, shiftBits) {
    return (value << shiftBits) | (value >>> (32 - shiftBits));
  }

  function addUnsigned(x, y) {
    const x4 = x & 0x40000000;
    const y4 = y & 0x40000000;
    const x8 = x & 0x80000000;
    const y8 = y & 0x80000000;
    const result = (x & 0x3FFFFFFF) + (y & 0x3FFFFFFF);

    if (x4 & y4) return result ^ 0x80000000 ^ x8 ^ y8;
    if (x4 | y4) {
      return (result & 0x40000000) ? (result ^ 0xC0000000 ^ x8 ^ y8) : (result ^ 0x40000000 ^ x8 ^ y8);
    }
    return result ^ x8 ^ y8;
  }

  function f(x, y, z) { return (x & y) | ((~x) & z); }
  function g(x, y, z) { return (x & z) | (y & (~z)); }
  function h(x, y, z) { return x ^ y ^ z; }
  function i(x, y, z) { return y ^ (x | (~z)); }
  function ff(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(f(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
  function gg(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(g(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
  function hh(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(h(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
  function ii(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(i(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }

  function convertToWordArray(str) {
    const messageLength = str.length;
    const wordsTemp1 = messageLength + 8;
    const wordsTemp2 = (wordsTemp1 - (wordsTemp1 % 64)) / 64;
    const numberOfWords = (wordsTemp2 + 1) * 16;
    const wordArray = [];
    let bytePosition = 0;
    let byteCount = 0;

    for (let x = 0; x < numberOfWords; x++) wordArray[x] = 0;
    while (byteCount < messageLength) {
      const wordCount = (byteCount - (byteCount % 4)) / 4;
      bytePosition = (byteCount % 4) * 8;
      wordArray[wordCount] |= str.charCodeAt(byteCount) << bytePosition;
      byteCount++;
    }

    const wordCount = (byteCount - (byteCount % 4)) / 4;
    bytePosition = (byteCount % 4) * 8;
    wordArray[wordCount] |= 0x80 << bytePosition;
    wordArray[numberOfWords - 2] = messageLength << 3;
    wordArray[numberOfWords - 1] = messageLength >>> 29;
    return wordArray;
  }

  function wordToHex(value) {
    let hexValue = '';
    for (let count = 0; count <= 3; count++) {
      const byte = (value >>> (count * 8)) & 255;
      const temp = '0' + byte.toString(16);
      hexValue += temp.substr(temp.length - 2, 2);
    }
    return hexValue;
  }

  const x = convertToWordArray(string);
  let a = 0x67452301;
  let b = 0xEFCDAB89;
  let c = 0x98BADCFE;
  let d = 0x10325476;
  const s11 = 7;
  const s12 = 12;
  const s13 = 17;
  const s14 = 22;
  const s21 = 5;
  const s22 = 9;
  const s23 = 14;
  const s24 = 20;
  const s31 = 4;
  const s32 = 11;
  const s33 = 16;
  const s34 = 23;
  const s41 = 6;
  const s42 = 10;
  const s43 = 15;
  const s44 = 21;

  for (let k = 0; k < x.length; k += 16) {
    const aa = a;
    const bb = b;
    const cc = c;
    const dd = d;

    a = ff(a, b, c, d, x[k + 0], s11, 0xD76AA478); d = ff(d, a, b, c, x[k + 1], s12, 0xE8C7B756);
    c = ff(c, d, a, b, x[k + 2], s13, 0x242070DB); b = ff(b, c, d, a, x[k + 3], s14, 0xC1BDCEEE);
    a = ff(a, b, c, d, x[k + 4], s11, 0xF57C0FAF); d = ff(d, a, b, c, x[k + 5], s12, 0x4787C62A);
    c = ff(c, d, a, b, x[k + 6], s13, 0xA8304613); b = ff(b, c, d, a, x[k + 7], s14, 0xFD469501);
    a = ff(a, b, c, d, x[k + 8], s11, 0x698098D8); d = ff(d, a, b, c, x[k + 9], s12, 0x8B44F7AF);
    c = ff(c, d, a, b, x[k + 10], s13, 0xFFFF5BB1); b = ff(b, c, d, a, x[k + 11], s14, 0x895CD7BE);
    a = ff(a, b, c, d, x[k + 12], s11, 0x6B901122); d = ff(d, a, b, c, x[k + 13], s12, 0xFD987193);
    c = ff(c, d, a, b, x[k + 14], s13, 0xA679438E); b = ff(b, c, d, a, x[k + 15], s14, 0x49B40821);

    a = gg(a, b, c, d, x[k + 1], s21, 0xF61E2562); d = gg(d, a, b, c, x[k + 6], s22, 0xC040B340);
    c = gg(c, d, a, b, x[k + 11], s23, 0x265E5A51); b = gg(b, c, d, a, x[k + 0], s24, 0xE9B6C7AA);
    a = gg(a, b, c, d, x[k + 5], s21, 0xD62F105D); d = gg(d, a, b, c, x[k + 10], s22, 0x02441453);
    c = gg(c, d, a, b, x[k + 15], s23, 0xD8A1E681); b = gg(b, c, d, a, x[k + 4], s24, 0xE7D3FBC8);
    a = gg(a, b, c, d, x[k + 9], s21, 0x21E1CDE6); d = gg(d, a, b, c, x[k + 14], s22, 0xC33707D6);
    c = gg(c, d, a, b, x[k + 3], s23, 0xF4D50D87); b = gg(b, c, d, a, x[k + 8], s24, 0x455A14ED);
    a = gg(a, b, c, d, x[k + 13], s21, 0xA9E3E905); d = gg(d, a, b, c, x[k + 2], s22, 0xFCEFA3F8);
    c = gg(c, d, a, b, x[k + 7], s23, 0x676F02D9); b = gg(b, c, d, a, x[k + 12], s24, 0x8D2A4C8A);

    a = hh(a, b, c, d, x[k + 5], s31, 0xFFFA3942); d = hh(d, a, b, c, x[k + 8], s32, 0x8771F681);
    c = hh(c, d, a, b, x[k + 11], s33, 0x6D9D6122); b = hh(b, c, d, a, x[k + 14], s34, 0xFDE5380C);
    a = hh(a, b, c, d, x[k + 1], s31, 0xA4BEEA44); d = hh(d, a, b, c, x[k + 4], s32, 0x4BDECFA9);
    c = hh(c, d, a, b, x[k + 7], s33, 0xF6BB4B60); b = hh(b, c, d, a, x[k + 10], s34, 0xBEBFBC70);
    a = hh(a, b, c, d, x[k + 13], s31, 0x289B7EC6); d = hh(d, a, b, c, x[k + 0], s32, 0xEAA127FA);
    c = hh(c, d, a, b, x[k + 3], s33, 0xD4EF3085); b = hh(b, c, d, a, x[k + 6], s34, 0x04881D05);
    a = hh(a, b, c, d, x[k + 9], s31, 0xD9D4D039); d = hh(d, a, b, c, x[k + 12], s32, 0xE6DB99E5);
    c = hh(c, d, a, b, x[k + 15], s33, 0x1FA27CF8); b = hh(b, c, d, a, x[k + 2], s34, 0xC4AC5665);

    a = ii(a, b, c, d, x[k + 0], s41, 0xF4292244); d = ii(d, a, b, c, x[k + 7], s42, 0x432AFF97);
    c = ii(c, d, a, b, x[k + 14], s43, 0xAB9423A7); b = ii(b, c, d, a, x[k + 5], s44, 0xFC93A039);
    a = ii(a, b, c, d, x[k + 12], s41, 0x655B59C3); d = ii(d, a, b, c, x[k + 3], s42, 0x8F0CCC92);
    c = ii(c, d, a, b, x[k + 10], s43, 0xFFEFF47D); b = ii(b, c, d, a, x[k + 1], s44, 0x85845DD1);
    a = ii(a, b, c, d, x[k + 8], s41, 0x6FA87E4F); d = ii(d, a, b, c, x[k + 15], s42, 0xFE2CE6E0);
    c = ii(c, d, a, b, x[k + 6], s43, 0xA3014314); b = ii(b, c, d, a, x[k + 13], s44, 0x4E0811A1);
    a = ii(a, b, c, d, x[k + 4], s41, 0xF7537E82); d = ii(d, a, b, c, x[k + 11], s42, 0xBD3AF235);
    c = ii(c, d, a, b, x[k + 2], s43, 0x2AD7D2BB); b = ii(b, c, d, a, x[k + 9], s44, 0xEB86D391);

    a = addUnsigned(a, aa);
    b = addUnsigned(b, bb);
    c = addUnsigned(c, cc);
    d = addUnsigned(d, dd);
  }

  return (wordToHex(a) + wordToHex(b) + wordToHex(c) + wordToHex(d)).toLowerCase();
}

function signDateUTC() {
  const n = new Date(); const p = x => String(x).padStart(2, "0");
  return `${n.getUTCFullYear()}-${p(n.getUTCMonth() + 1)}-${p(n.getUTCDate())} ${p(n.getUTCHours())}:${p(n.getUTCMinutes())}:${p(n.getUTCSeconds())}`;
}
function buildUrl(path, capture, overrideDeviceId) {
  const params = {};
  Object.keys(capture.paramsRaw || {}).forEach(k => { if (k !== "sign" && k !== "signDate") params[k] = capture.paramsRaw[k]; });
  if (overrideDeviceId && params.uniquedeviceid) params.uniquedeviceid = overrideDeviceId;
  params.signDate = signDateUTC();
  const base = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&");
  params.sign = MD5(base + SECRET);
  const qs = Object.keys(params).map(k => `${k}=${encodeURIComponent(params[k])}`).join("&");
  return `https://${API_HOST}/app/${path}?${qs}`;
}
function randHex(n) { let s = ""; for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16); return s.toUpperCase(); }
function fakeDeviceId() { return `${randHex(8)}-${randHex(4)}-${randHex(4)}-${randHex(4)}-${randHex(12)}WeTalkIOS`; }
function buildHeaders(capture) {
  const headers = {};
  Object.keys(capture.headers || {}).forEach(k => {
    const lk = k.toLowerCase();
    if (["content-length","host",":authority",":method",":path",":scheme","connection","proxy-connection","keep-alive"].includes(lk)) return;
    headers[k] = capture.headers[k];
  });
  headers.Host = API_HOST;
  if (!Object.keys(headers).some(k => k.toLowerCase() === "accept")) headers.Accept = "application/json";
  if (!Object.keys(headers).some(k => k.toLowerCase() === "user-agent")) headers["User-Agent"] = "WeTalk/1.9.4 Alamofire/5.11.2";
  return headers;
}
async function fetchApi(ctx, acc, path, useFakeId) {
  const opts = { headers: buildHeaders(acc.capture), timeout: 20000, credentials: "omit" };
  const policy = ctx.env && ctx.env.POLICY ? String(ctx.env.POLICY).trim() : "";
  if (policy) opts.policy = policy;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await ctx.http.get(buildUrl(path, acc.capture, useFakeId ? acc._fakeId : null), opts);
      const text = await resp.text();
      return JSON.parse(text);
    } catch (e) { lastErr = e; await sleep(1200); }
  }
  throw lastErr || new Error(path + " 请求失败");
}
async function runAccount(ctx, acc, idx, total) {
  const name = acc.alias || acc.email || acc.id;
  const msgs = [`👤 [账号${idx + 1}/${total} ${mask(name)}]`];
  acc._fakeId = fakeDeviceId();
  try {
    let d = await fetchApi(ctx, acc, "queryBalanceAndBonus", false);
    msgs.push(d.retcode === 0 ? `💰 余额: ${d.result.balance} Coins` : `🔎 查询: ${d.retmsg}`);
    d = await fetchApi(ctx, acc, "checkIn", false);
    msgs.push(d.retcode === 0 ? `✅ 签到: ${String((d.result && d.result.bonusHint) || d.retmsg || "").replace(/\n/g, " ")}` : `⚠️ 签到: ${d.retmsg}`);
    for (let i = 1; i <= MAX_VIDEO; i++) {
      await sleep(i === 1 ? 1500 : VIDEO_DELAY_MS);
      try {
        const v = await fetchApi(ctx, acc, "videoBonus", true);
        if (v.retcode === 0) msgs.push(`🎬 视频${i}: +${v.result && v.result.bonus ? v.result.bonus : "?"} Coins`);
        else { msgs.push(`⏸️ 视频${i}: ${v.retmsg}`); break; }
      } catch (e) { msgs.push(`⚠️ 视频${i}: ${e && e.message ? e.message : e}`); break; }
    }
    d = await fetchApi(ctx, acc, "queryBalanceAndBonus", false);
    if (d.retcode === 0) msgs.push(`💰 最新余额: ${d.result.balance} Coins`);
  } catch (e) {
    msgs.push(`⚠️ 异常: ${e && e.message ? e.message : e}`);
  }
  return msgs.join("\n");
}
async function runCheckin(ctx) {
  if (!envTrue(ctx, "CHECKIN_ENABLED", true)) { log("[WeTalk] CHECKIN_ENABLED=false, 跳过"); return; }
  const store = loadStore(ctx);
  const ids = store.order.filter(id => store.accounts[id]);
  if (!ids.length) { notify(ctx, "未抓到任何账号", "请先在 Egern 开 VPN 打开 WeTalk 登录后点「我的」捕获, 再等定时签到。"); return; }
  const results = [];
  for (let i = 0; i < ids.length; i++) {
    results.push(await runAccount(ctx, store.accounts[ids[i]], i, ids.length));
    if (i < ids.length - 1) await sleep(3500);
  }
  notify(ctx, `全部完成 (${ids.length}个账号)`, results.join("\n---\n"));
}
function capture(ctx) {
  if (!envTrue(ctx, "CAPTURE_ENABLED", true)) return undefined;
  if (Date.now() - (Number(ctx.storage.get(LAST_CAPTURE_KEY)) || 0) < CAPTURE_THROTTLE_MS) { log("[WeTalk] 3 小时内已捕获, 跳过"); return undefined; }
  const url = ctx.request.url;
  const paramsRaw = parseRawQuery(url);
  const email = safeDecode(paramsRaw.email || "").trim().toLowerCase();
  if (!email) { log("[WeTalk] 捕获失败: 无 email 参数"); return undefined; }
  const headers = {};
  let ua = "";
  Object.keys(ctx.request.headers || {}).forEach(k => { headers[k] = ctx.request.headers[k]; if (k.toLowerCase() === "user-agent") ua = headers[k]; });
  const store = loadStore(ctx);
  const existed = !!store.accounts[email];
  const now = Date.now();
  store.accounts[email] = { id: email, email, alias: existed ? (store.accounts[email].alias || email) : email, baseUA: ua, capture: { url, paramsRaw, headers }, createdAt: existed ? store.accounts[email].createdAt : now, updatedAt: now };
  if (!existed) store.order.push(email);
  saveStore(ctx, store);
  ctx.storage.set(LAST_CAPTURE_KEY, String(now));
  notify(ctx, existed ? "账号参数已更新" : "新账号已入库", `📮 ${mask(email)}\n📦 当前账号总数: ${store.order.length}`);
  return undefined;
}
async function captureInvite(ctx) {
  try {
    const text = await ctx.response.text().catch(() => "");
    const obj = JSON.parse(text || "{}");
    const code = obj && obj.result && (obj.result.inviteCode || obj.result.code);
    if (code && ctx.storage.get(INVITER_KEY) !== String(code)) ctx.storage.set(INVITER_KEY, String(code));
  } catch (e) { log("[WeTalk] 邀请码解析失败: " + e); }
  return undefined;
}
export default async function (ctx) {
  const mode = (ctx.env && ctx.env.MODE) || (ctx.response ? "capture-invite" : ctx.request ? "capture" : "checkin");
  if (mode === "checkin") return runCheckin(ctx);
  if (mode === "capture-invite") return captureInvite(ctx);
  return capture(ctx);
}
