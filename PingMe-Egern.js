// PingMe 签到与 5 次视频 Egern 原生适配脚本
// 上游: ZenmoFeiShi/Qx pingme.js v1.0.1 (2026-12-22, commit 020e32222f)
//       源行: 25 8 * * * .../pingme.js?v=1.0.1, tag=PingMe签到与5次视频
// 上游自带捕获: api.pingmeapp.net/app/(queryBalanceAndBonus|getProfile|
//       getInviteCode|queryInviteInfo) 请求头捕获 + getInviteCode 响应捕获
//       (邀请码), MITM api.pingmeapp.net, cron 每天 08:25, 多账号。
// 说明: 上游为 QX 风格 ($request/$response/$prefs/$task/$notify/$done),
//       Egern 原生为 export default + ctx API, 无法直引; 本脚本按上游
//       流程重写 (捕获账号参数 -> 查余额 -> 签到 -> 5 次视频奖励
//       (间隔 30 秒同上游) -> 邀请码回填 -> 查最新余额), 签名算法
//       同上游; retcode 100008 时回退直连同上游 1.0.1 修复。
// 存储键: pingme_egern_accounts_v1 / pingme_egern_inviter。Egern 存储
//       与 QX/Stash/Surge 不共享, 需在 Egern 打开 PingMe 重新捕获
//       (登录后点「我的」页面等余额加载)。
// 模式 env MODE: capture / capture-invite / checkin
// 开关 env: CAPTURE_ENABLED / CHECKIN_ENABLED 默认开; POLICY 策略组名
//       (留空按规则走; 需走代理时填包含多节点的策略组名)。
// 捕获节流: 同一账号 3 小时内不重复捕获与通知 (新账号不受限)。

const STORE_KEY = "pingme_egern_accounts_v1";
const INVITER_KEY = "pingme_egern_inviter";
const CAPTURE_THROTTLE_MS = 3 * 60 * 60 * 1000;
const API_HOST = "api.pingmeapp.net";
const SECRET = "0fOiukQq7jXZV2GRi9LGlO";
const MAX_VIDEO = 5;
const VIDEO_GAP_MS = 30000;

function envTrue(ctx, key, dflt) {
  const v = ctx.env ? ctx.env[key] : undefined;
  if (v === undefined || v === null || v === "") return dflt;
  return String(v).toLowerCase() === "true";
}
function log(...a) { console.log(a.join("\n")); }
function notify(ctx, subtitle, body) {
  log(`[PingMe] ${subtitle} ${body || ""}`);
  ctx.notify({ title: "PingMe", subtitle, body: body || "" });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function mask(v) {
  const t = String(v || ""); const at = t.indexOf("@");
  if (at > 1) return t.slice(0, 2) + "***" + t.slice(at);
  return t.length > 8 ? t.slice(0, 4) + "***" + t.slice(-4) : (t || "unknown");
}
function parseRaw(text) {
  const out = {};
  String(text || "").split("&").forEach(p => { const i = p.indexOf("="); if (i > 0) out[p.slice(0, i)] = p.slice(i + 1); });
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
function buildUrl(path, acc, extra) {
  const params = {};
  Object.keys(acc.capture.paramsRaw || {}).forEach(k => { if (k !== "sign" && k !== "signDate") params[k] = safeDecode(acc.capture.paramsRaw[k]); });
  Object.keys(extra || {}).forEach(k => { params[k] = extra[k]; });
  params.signDate = signDateUTC();
  const base = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&");
  params.sign = MD5(base + SECRET);
  const qs = Object.keys(params).map(k => `${k}=${encodeURIComponent(params[k])}`).join("&");
  return `https://${API_HOST}/app/${path}?${qs}`;
}
function buildHeaders(acc) {
  const headers = {};
  Object.keys(acc.capture.headers || {}).forEach(k => {
    const lk = k.toLowerCase();
    if (["content-length","host",":authority",":method",":path",":scheme","cookie","connection","proxy-connection","keep-alive"].includes(lk)) return;
    headers[k] = acc.capture.headers[k];
  });
  headers.Host = API_HOST;
  headers.Accept = "application/json";
  if (!Object.keys(headers).some(k => k.toLowerCase() === "user-agent")) headers["User-Agent"] = acc.baseUA || "PingMe/1.9.4 Alamofire/5.11.2";
  return headers;
}
function userPolicy(ctx) {
  const v = ctx.env && ctx.env.POLICY ? String(ctx.env.POLICY).trim() : "";
  return v;
}
async function fetchApi(ctx, acc, path, extra) {
  const opts = { headers: buildHeaders(acc), timeout: 20000, credentials: "omit" };
  const policy = acc.policy === "direct" ? "DIRECT" : userPolicy(ctx);
  if (policy) opts.policy = policy;
  const resp = await ctx.http.get(buildUrl(path, acc, extra), opts);
  const text = await resp.text();
  let obj;
  try { obj = JSON.parse(text || "{}"); } catch (e) { throw new Error(`HTTP ${resp.status}, 响应不是 JSON`); }
  if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
  if (obj.retcode !== undefined && obj.retcode !== 0) {
    const err = new Error(obj.retmsg || "业务请求失败");
    err.code = obj.retcode;
    throw err;
  }
  return obj.result !== undefined ? obj.result : obj;
}
async function balance(ctx, store, id, acc) {
  try { return await fetchApi(ctx, acc, "queryBalanceAndBonus"); }
  catch (e) {
    if (e.code !== 100008 || acc.policy === "direct") throw e;
    acc.policy = "direct";
    store.accounts[id].policy = "direct";
    saveStore(ctx, store);
    return fetchApi(ctx, acc, "queryBalanceAndBonus");
  }
}
function amount(result, fallback) {
  if (result && result.bonus !== undefined) return result.bonus;
  if (result && result.checkinbonus !== undefined) return result.checkinbonus;
  if (result && result.videobonus !== undefined) return result.videobonus;
  return fallback;
}
async function runAccount(ctx, store, id, acc) {
  const msgs = [`出口: ${acc.policy === "direct" ? "直连" : (userPolicy(ctx) ? "策略 " + userPolicy(ctx) : "默认路由")}`];
  const before = await balance(ctx, store, id, acc);
  msgs.push(`余额: ${before.balance} Coins`);
  if (before.isallowcheckin) {
    try {
      const r = await fetchApi(ctx, acc, "checkIn");
      msgs.push(`签到: 成功, +${amount(r, before.checkinbonus)} Coins`);
    } catch (e) { msgs.push(`签到: ${e.message || e}`); }
  } else msgs.push(`签到: ${before.notallowcheckinreason || "今日已完成"}`);
  let videoOK = 0, videoCoins = 0;
  if (before.isallowvideobonus === false) {
    msgs.push(`视频: ${before.notallowvideobonusreason || "当前不可领取, 跳过"}`);
  } else for (let i = 1; i <= MAX_VIDEO; i++) {
    try {
      const r = await fetchApi(ctx, acc, "videoBonus");
      const amt = Number(amount(r, before.videobonus)) || 0;
      videoOK++; videoCoins += amt;
      msgs.push(`视频 ${i}/5: +${amt} Coins`);
    } catch (e) { msgs.push(`视频 ${i}/5: ${e.message || e}`); break; }
    if (i < MAX_VIDEO) await sleep(VIDEO_GAP_MS);
  }
  msgs.push(`视频合计: 成功 ${videoOK}/5, +${videoCoins.toFixed(4)} Coins`);
  const code = ctx.storage.get(INVITER_KEY) || "";
  if (before.canSetInviter && code) {
    try { await fetchApi(ctx, acc, "setInviter", { inviteCode: code }); msgs.push("邀请码: 回填成功"); }
    catch (e) { msgs.push(`邀请码: ${e.message || e}`); }
  }
  const after = await fetchApi(ctx, acc, "queryBalanceAndBonus");
  const delta = Number(after.balance) - Number(before.balance);
  msgs.push(`最新余额: ${after.balance} Coins (${delta >= 0 ? "+" : ""}${delta.toFixed(4)})`);
  return `${mask(acc.email)}\n${msgs.join("\n")}`;
}
async function runCheckin(ctx) {
  if (!envTrue(ctx, "CHECKIN_ENABLED", true)) { log("[PingMe] CHECKIN_ENABLED=false, 跳过"); return; }
  const store = loadStore(ctx);
  const ids = store.order.filter(id => store.accounts[id]);
  if (!ids.length) { notify(ctx, "需要重新获取 CK", "打开 PingMe「我的」页, 等待余额加载完成"); return; }
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const acc = store.accounts[ids[i]];
    try { out.push(await runAccount(ctx, store, ids[i], acc)); }
    catch (e) {
      const reason = e && e.code ? `请求失败 (retcode ${e.code}): ${e.message}` : `网络请求失败: ${e.message || e} (检查 Egern 运行状态与节点/策略, 非 CK 失效)`;
      out.push(`${mask(acc.email)}\n${reason}`);
    }
    if (i + 1 < ids.length) await sleep(3000);
  }
  notify(ctx, `执行完成 (${ids.length} 个账号)`, out.join("\n——————\n"));
}
function capture(ctx) {
  if (!envTrue(ctx, "CAPTURE_ENABLED", true)) return undefined;
  const url = ctx.request.url;
  let paramsRaw = parseRaw((String(url).split("?")[1] || "").split("#")[0]);
  if (!paramsRaw.callpin && ctx.request.body) paramsRaw = parseRaw(ctx.request.body);
  const email = safeDecode(paramsRaw.email || "").trim().toLowerCase();
  if (!paramsRaw.callpin || !paramsRaw.uniquedeviceid || !email) { log("[PingMe] 捕获失败: 缺少账号/设备/邮箱参数"); return undefined; }
  const store = loadStore(ctx);
  const old = store.accounts[email];
  if (old && Date.now() - (old.updatedAt || 0) < CAPTURE_THROTTLE_MS) { log("[PingMe] 3 小时内已捕获该账号, 跳过"); return undefined; }
  const headers = {};
  let ua = "";
  Object.keys(ctx.request.headers || {}).forEach(k => { headers[k] = ctx.request.headers[k]; if (k.toLowerCase() === "user-agent") ua = headers[k]; });
  const now = Date.now();
  const acc = { id: email, email, baseUA: ua, capture: { url, paramsRaw, headers }, createdAt: old ? old.createdAt : now, updatedAt: now };
  if (old && old.policy) acc.policy = old.policy;
  store.accounts[email] = acc;
  if (!old) store.order.push(email);
  saveStore(ctx, store);
  if (!old) notify(ctx, "CK 已获取", `${mask(email)}\n账号数: ${store.order.length}`);
  else log(`[PingMe] CK 已静默更新: ${mask(email)}`);
  return undefined;
}
async function captureInvite(ctx) {
  try {
    const text = await ctx.response.text().catch(() => "");
    const obj = JSON.parse(text || "{}");
    const code = obj && obj.result && obj.result.inviteCode;
    if (code && ctx.storage.get(INVITER_KEY) !== String(code)) {
      ctx.storage.set(INVITER_KEY, String(code));
      notify(ctx, "邀请码已保存", "允许绑定邀请人的账号会在任务中自动回填");
    }
  } catch (e) { log("[PingMe] 邀请码解析失败: " + e); }
  return undefined;
}
export default async function (ctx) {
  const mode = (ctx.env && ctx.env.MODE) || (ctx.response ? "capture-invite" : ctx.request ? "capture" : "checkin");
  if (mode === "checkin") return runCheckin(ctx);
  if (mode === "capture-invite") return captureInvite(ctx);
  return capture(ctx);
}
