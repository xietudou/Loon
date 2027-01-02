// 中国联通签到 Egern 原生适配脚本
// 上游: MaYIHEI/paperclip loon/unicom/unicom.lpx + app/unicom/unicom.js
//       (上游 commit 211f9e3, 2026-12-11; 脚本版本 2026-12-11.r7)
// 说明: 上游脚本为 Loon/Surge/QX/Stash 风格 ($request/$response/$httpClient/
//       $persistentStore/$notification/$done), Egern 原生脚本为 export default
//       + ctx API, 无法直引, 故按上游逻辑重写为 ctx 版, 业务流程不变:
//       抓 Cookie (登录 request/response + 首页 queryUserInfoSeven) →
//       每日签到 → 浏览任务 → 月签有礼 → 本月话费红包/积分; Cookie 失效时
//       用 token_online 续登一次并写回。
// 存储键与上游一致: unicom_login / unicom_login_req / unicom_login_notify /
//       unicom_clear / unicom_debug / unicom_status / unicom_detail /
//       unicom_ck / checkin_registry。注意 Egern 存储与 Loon/Stash/BoxJS
//       互不共享, 需在 Egern 里重新抓一次 Cookie。
// 模式由 env MODE 区分: capture-login-request / capture-login-response /
//       capture-home / checkin
// 开关 env (模块设置页, 未设置走默认): CAPTURE_ENABLED / CHECKIN_ENABLED
//       默认开; CLEAR_COOKIE / UNICOM_DEBUG / MERGE_NOTIFICATIONS 默认关。
// 降级: 上游 http://1.1.1.1/checkin/unicom 补签入口与签到合集「统一通知」
//       在 Loon 插件本身无对应条目, Egern 版不提供该入口 (状态仍写
//       unicom_status / checkin_registry); MERGE_NOTIFICATIONS=true 时
//       只记日志不弹通知, 等价上游 merge=true。

const SCRIPT_VERSION = "2026-12-11.r7-egern2"; // v1.0.1 捕获三小时节流
const KEY_LOGIN = "unicom_login";
const KEY_REQ = "unicom_login_req";
const KEY_NOTIFY = "unicom_login_notify";
const CLEAR_KEY = "unicom_clear";
const DEBUG_KEY = "unicom_debug";
const STATUS_KEY = "unicom_status";
const LAST_CAPTURE_KEY = "unicom_egern_last_capture_at";
const LAST_FAIL_NOTIFY_KEY = "unicom_egern_last_fail_notify_at";
const CAPTURE_THROTTLE_MS = 3 * 60 * 60 * 1000;
const RE_HOME = /\/mobileserviceimportant\/home\/queryUserInfoSeven/;
const ACT = "https://activity.10010.com/sixPalaceGridTurntableLottery";
const VERSION = "iphone_c@13.0200";
const APP_UA = `ChinaUnicom4.x/13.2 (com.chinaunicom.mobilebusiness; iOS 18.0) Alamofire/4.7.3 unicom{version:${VERSION}}`;
const WEB_UA = `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)  unicom{version:${VERSION}};ltst;OSVersion/27.0.1`;
const RECAPTURE = "ℹ️ 重新抓取:划掉中国联通 APP 再重新打开";
const NAME = "中国联通";

function envTrue(ctx, key, dflt) {
  const v = ctx.env ? ctx.env[key] : undefined;
  if (v === undefined || v === null || v === "") return dflt;
  return String(v).toLowerCase() === "true";
}

function log(...a) {
  console.log(a.join("\n"));
}

// 通知: 同上游 $.msg(title, subtitle, body); 非抓取运行时把原文存进
// unicom_detail (一次运行多条拼在一起), 上次明细留作 prev。
function makeMsg(ctx, capture) {
  const sent = [];
  const run = Date.now();
  return function msg(title = NAME, subtitle = "", body = "") {
    log(["", "====📣" + title + "====", subtitle, body].filter(Boolean).join("\n"));
    if (!capture) {
      sent.push([subtitle, body].filter(Boolean).join("\n"));
      const get = (k) => { try { return JSON.parse(ctx.storage.get(k) || "null"); } catch (e) { return null; } };
      const old = get("unicom_detail"), st = get(STATUS_KEY);
      const prev = old && old.r !== run ? (st && st.t >= (old.r || 0) ? { t: old.t, r: old.r, text: old.text } : old.prev) : old && old.prev;
      ctx.storage.set("unicom_detail", JSON.stringify({ t: Date.now(), r: run, text: sent.join("\n\n").slice(0, 4000), prev }));
    }
    if (envTrue(ctx, "MERGE_NOTIFICATIONS", false)) return;
    ctx.notify({ title, subtitle: subtitle || undefined, body: body || "" });
  };
}

function debug(ctx, content) {
  if (!envTrue(ctx, "UNICOM_DEBUG", false) && (ctx.storage.get(DEBUG_KEY) || "false") !== "true") return;
  log(`[DEBUG] ${content}`);
}

export default async function (ctx) {
  log(`[INFO] 脚本版本 ${SCRIPT_VERSION}`);
  const mode = (ctx.env && ctx.env.MODE) || (ctx.response ? "capture-login-response" : ctx.request ? (RE_HOME.test(ctx.request.url) ? "capture-home" : "capture-login-request") : "checkin");
  if (mode === "checkin") return runCheckin(ctx);
  if (!envTrue(ctx, "CAPTURE_ENABLED", true)) return undefined;
  // v1.0.1: 捕获成功后 3 小时内不再重复捕获与通知 (原请求/响应放行)
  if (Date.now() - (Number(ctx.storage.get(LAST_CAPTURE_KEY)) || 0) < CAPTURE_THROTTLE_MS) {
    log("[INFO] 3 小时内已捕获过, 跳过重复捕获");
    return undefined;
  }
  const msg = makeMsg(ctx, true);
  try {
    if (mode === "capture-login-response") return await onLogin(ctx, msg);
    if (mode === "capture-home") return onHome(ctx, msg);
    return await onLoginRequest(ctx);
  } catch (e) {
    log("[ERROR] 抓取失败: " + e);
    return undefined;
  }
}

// ─── 签到 ────────────────────────────────────────────────────────────────────

async function runCheckin(ctx) {
  if (!envTrue(ctx, "CHECKIN_ENABLED", true)) {
    log("[INFO] CHECKIN_ENABLED=false, 跳过签到");
    return;
  }
  const msg = makeMsg(ctx, false);
  let clear = envTrue(ctx, "CLEAR_COOKIE", false);
  try { clear = clear || JSON.parse(ctx.storage.get(CLEAR_KEY) || "false"); } catch (e) {}
  if (clear) {
    ctx.storage.set(KEY_LOGIN, "");
    ctx.storage.set(CLEAR_KEY, "false");
    msg(NAME, "", "✅ Cookie 已清除，请重新抓取（若在模块设置开了 CLEAR_COOKIE，记得关掉，否则每次定时都会清）");
    return;
  }
  try {
    await main(ctx, msg);
  } catch (e) {
    saveStatus(ctx, "fail", String(e).slice(0, 40));
    msg(NAME, "❌ 运行异常", `❌ ${String(e).slice(0, 200)}`);
  }
}

async function main(ctx, msg) {
  const list = loadList(ctx).filter((it) => it && it.cookie);
  if (!list.length) {
    saveStatus(ctx, "none", "未抓取 Cookie");
    msg(NAME, "🚫 缺少 Cookie", "ℹ️ 抓取:开启模块与 MITM,划掉中国联通 APP 再重新打开");
    return;
  }
  const results = [];
  for (const item of list) results.push(await signOne(ctx, item));
  if (results.some((r) => r.renewed)) ctx.storage.set(KEY_LOGIN, JSON.stringify(list));

  const multi = results.length > 1;
  const body = results.map((r) => (multi ? [`📱 ${r.phone}`, ...r.lines] : r.lines).join("\n")).join("\n\n");
  const bad = results.filter((r) => r.state !== "ok");
  const signedNow = results.some((r) => r.signedNow);
  const gain = results.map((r) => r.gain).filter(Boolean);
  const asset = results.filter((r) => r.asset).map((r) => (multi ? `${r.phone} ${r.asset}` : r.asset)).join(";");
  if (!bad.length) saveStatus(ctx, "ok", signedNow ? `今日 ${gain.join(" ") || "签到成功"}` : "今日已签到", asset);
  else if (bad.some((r) => r.state === "cookie")) saveStatus(ctx, "cookie", multi ? `${bad.map((r) => r.phone).join("、")} 登录已失效` : "登录已失效", asset);
  else saveStatus(ctx, "fail", bad[0].error, asset);

  const title = bad.length ? (bad.some((r) => r.state === "cookie") ? "🚫 Cookie 已失效" : "❌ 签到失败") : signedNow ? "✅ 签到成功" : "✨ 今日已签到";
  msg(NAME, title, body + (bad.some((r) => r.state === "cookie") ? `\n${RECAPTURE}` : ""));
}

// 单个号码:查签到状态(顺带验 Cookie,失效时用 token_online 续登一次)→ 签到 → 浏览任务 → 月签奖励 → 余额
async function signOne(ctx, item) {
  const phone = mask(cookieValue(item.cookie, "c_mobile") || "未知号码");
  const imei = cookieValue(item.cookie, "d_deviceCode");
  const out = { phone, lines: [], state: "ok" };
  const contPath = `/signin/getContinuous?taskId=&channel=shouye&imei=${encodeURIComponent(imei)}`;

  let cont = await act(ctx, item, "GET", contPath);
  if (!isOk(cont)) {
    log(`[WARN] ${phone} 查签到状态失败,尝试续登: ${JSON.stringify(cont).slice(0, 200)}`);
    if (!(await relogin(ctx, item))) {
      out.state = "cookie";
      out.lines.push("❌ 登录:已失效");
      return out;
    }
    out.renewed = true;
    cont = await act(ctx, item, "GET", contPath);
    if (!isOk(cont)) return fail(out, "查询签到状态失败", cont);
  }

  if (cont.data.todayIsSignIn === "y") {
    out.lines.push(`✅ 每日签到:今日已签(连签 ${cont.data.continueCount} 天)`);
  } else {
    const r = await act(ctx, item, "POST", "/signin/daySign", "shareCl=&shareCode=");
    const d = (r && r.data) || {};
    if (!isOk(r) || d.status !== "0000") return fail(out, `签到失败 ${d.statusDesc || (r && r.desc) || ""}`.trim(), r);
    out.signedNow = true;
    out.gain = d.redSignMessage || "";
    out.lines.push(`✅ 每日签到:${d.statusDesc || "签到成功"} ${out.gain}(连签 ${Number(cont.data.continueCount || 0) + 1} 天)`);
  }

  const list = await act(ctx, item, "GET", "/task/taskList?type=2");
  const tasks = isOk(list) ? collectTasks(list.data) : [];
  if (!isOk(list)) log(`[WARN] ${phone} 任务列表失败: ${JSON.stringify(list).slice(0, 200)}`);
  let done = 0, sum = 0;
  for (const t of tasks) {
    if (t.taskType !== "5" || (t.taskState !== "1" && t.taskState !== "0")) continue;
    if (t.taskState === "1") {
      const c = await act(ctx, item, "GET", `/task/completeTask?taskId=${t.id}&orderId=&systemCode=QDQD`);
      if (!isOk(c)) {
        log(`[WARN] ${t.taskName} 完成失败: ${JSON.stringify(c).slice(0, 200)}`);
        continue;
      }
      await wait(1000);
    }
    const g = await act(ctx, item, "GET", `/task/getTaskReward?taskId=${t.id}`);
    const gd = (g && g.data) || {};
    if (isOk(g) && gd.code === "0000") {
      done++;
      sum += Number(gd.prizeCount) || 0;
      log(`[INFO] ${t.taskName} ${gd.prizeNameRed || gd.prizeCount || ""}`);
    } else {
      log(`[WARN] ${t.taskName} 领奖失败: ${JSON.stringify(g).slice(0, 200)}`);
    }
    await wait(1000);
  }
  if (done) out.lines.push(`✅ 浏览任务:完成 ${done} 个 +${sum.toFixed(2)}元`);

  const month = await act(ctx, item, "GET", "/floor/getMonthSign");
  for (const t of (isOk(month) && month.data.taskList) || []) {
    if (t.taskStatus !== "1") continue;
    const g = await act(ctx, item, "GET", `/task/getTaskReward?taskId=${t.taskId}&taskType=30&id=${t.id}`);
    const gd = (g && g.data) || {};
    if (isOk(g) && gd.code === "0000") out.lines.push(`✅ 月签有礼:${t.taskName} ${gd.prizeNameRed || ""}`.trim());
    else log(`[WARN] 月签 ${t.taskName} 领取失败: ${JSON.stringify(g).slice(0, 200)}`);
  }

  const tel = await act(ctx, item, "POST", "https://act.10010.com/SigninApp/convert/getTelephone", "");
  const pts = await act(ctx, item, "GET", "/signin/getIntegral");
  const parts = [];
  if (tel && tel.status === "0000" && tel.data) parts.push(`本月话费红包 ${tel.data.telephone} 元`);
  if (isOk(pts)) parts.push(`积分 ${pts.data.integralTotal}`);
  if (parts.length) {
    out.asset = parts.join(" · ");
    out.lines.push(out.asset);
  }
  return out;
}

function fail(out, msg, r) {
  log(`[ERROR] ${out.phone} ${msg}: ${JSON.stringify(r).slice(0, 300)}`);
  out.state = "fail";
  out.error = msg.slice(0, 40);
  out.lines.push(`❌ ${msg}`);
  return out;
}

function collectTasks(data) {
  const seen = {}, out = [];
  const all = [].concat(...((data && data.tagList) || []).map((g) => g.taskDTOList || []), (data && data.taskList) || []);
  for (const t of all) {
    if (!t || !t.id || seen[t.id]) continue;
    seen[t.id] = true;
    out.push(t);
  }
  return out;
}

// Cookie 失效时用 token_online 换一套新 Cookie;新 token 和 Cookie 写回 item,由 main 统一存回
async function relogin(ctx, item) {
  if (!item.appId || !item.token) {
    log("[WARN] 没有续登凭证(只抓到了首页 Cookie),无法续登");
    return false;
  }
  const body = `appId=${encodeURIComponent(item.appId)}&token_online=${encodeURIComponent(item.token)}&version=${VERSION}`;
  const res = await request(ctx, "POST", { url: "https://m.client.10010.com/mobileService/onLine.htm", headers: { "User-Agent": APP_UA, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = res && parseJSON(res.data);
  if (!j || String(j.code) !== "0") {
    log(`[WARN] 续登失败: ${res ? String(res.data).slice(0, 200) : "无响应"}`);
    return false;
  }
  const cookie = mergeCookies(item.cookie, header(res.headers, "set-cookie"), true);
  if (!cookieValue(cookie, "ecs_token")) {
    log("[WARN] 续登响应里没有 ecs_token");
    return false;
  }
  item.cookie = cookie;
  item.token = str(j.token_online) || item.token;
  log("[INFO] 续登成功,已换新 Cookie");
  return true;
}

async function act(ctx, item, method, path, body) {
  const url = /^https?:/.test(path) ? path : ACT + path;
  const headers = { "User-Agent": WEB_UA, Accept: "application/json, text/plain, */*", Origin: "https://img.client.10010.com", Referer: "https://img.client.10010.com/SigininApp/index.html?channel=shouye", Cookie: item.cookie };
  if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
  const res = await request(ctx, method, method === "POST" ? { url, headers, body: body || "" } : { url, headers });
  if (!res) return null;
  const name = url.split("?")[0].split("/").pop();
  debug(ctx, `${name} → ${String(res.data).slice(0, 500)}`);
  const j = parseJSON(res.data);
  if (!j) log(`[WARN] ${name} 响应不是 JSON: HTTP ${res.status} ${String(res.data).slice(0, 100)}`);
  return j || { desc: `HTTP ${res.status} ${String(res.data).slice(0, 60)}` };
}

// ctx.http: timeout 单位毫秒; credentials omit 只发显式 Cookie 头,不混 Egern 自带 Cookie 罐
async function request(ctx, method, opts) {
  try {
    const fn = method === "POST" ? ctx.http.post : ctx.http.get;
    const resp = await fn.call(ctx.http, opts.url, { headers: opts.headers, body: opts.body, timeout: 30000, credentials: "omit" });
    const data = await resp.text();
    return { status: resp.status, headers: resp.headers, data };
  } catch (e) {
    log(`[ERROR] ${opts.url.split("?")[0]} ${e && e.message ? e.message : e}`);
    return null;
  }
}

function isOk(r) {
  return !!r && r.code === "0000" && !!r.data;
}

function loadList(ctx) {
  try {
    const list = JSON.parse(ctx.storage.get(KEY_LOGIN) || "[]");
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function wait(ms) {
  return new Promise((ok) => setTimeout(ok, ms));
}

function parseJSON(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

function saveStatus(ctx, s, msg, asset) {
  const rec = { s, msg: String(msg).slice(0, 100) };
  if (asset) rec.asset = asset;
  checkinReport(ctx, STATUS_KEY, rec, { name: "中国联通", author: "MaYIHEI", run: "http://1.1.1.1/checkin/unicom", open: "https://apps.apple.com/app/id416457422" });
}

// 签到状态协议 v1:写本次结果,并登记进公共索引 checkin_registry (键名同上游)
function checkinReport(ctx, key, rec, info) {
  const registry = () => { try { return JSON.parse(ctx.storage.get("checkin_registry") || "{}") || {}; } catch (e) { return {}; } };
  ctx.storage.set(key, JSON.stringify(Object.assign({ v: 1, t: Date.now(), name: info.name, author: info.author }, rec)));
  const reg = registry();
  if (JSON.stringify(reg[key]) === JSON.stringify(info)) return;
  reg[key] = info;
  ctx.storage.set("checkin_registry", JSON.stringify(reg));
}

// ─── 抓 Cookie ───────────────────────────────────────────────────────────────

// 登录请求:记下表单里的 appId / token_online(响应里不一定带 appId)。
// 读过 body 后原样返回,避免透传时 body 被消费。
async function onLoginRequest(ctx) {
  const body = await ctx.request.text().catch(() => "");
  const appId = field(body, "appId");
  const token = field(body, "token_online");
  if (appId || token) ctx.storage.set(KEY_REQ, JSON.stringify({ appId, token }));
  return body ? { body } : undefined;
}

// 登录响应:token_online 取响应体,appId 取同一次请求的;Cookie = 已存 + 请求带的 + 响应下发的
async function onLogin(ctx, msg) {
  const text = await ctx.response.text().catch(() => "");
  let body;
  try {
    body = JSON.parse(text || "");
  } catch (e) {
    skip(ctx, msg, "响应不是 JSON");
    return text ? { body: text } : undefined;
  }
  const data = body.data && typeof body.data === "object" ? body.data : {};
  const code = body.code === undefined ? "" : String(body.code);
  if (code && code !== "0" && code !== "0000") {
    skip(ctx, msg, `登录未成功 code=${code}`);
    return { body: text };
  }

  const setCookie = header(ctx.response.headers, "set-cookie");
  const reqCookie = requestCookie(ctx);
  let req = {};
  try {
    req = JSON.parse(ctx.storage.get(KEY_REQ) || "{}") || {};
  } catch (e) {}

  const phone = [body.desmobile, data.desmobile, cookieValue(setCookie, "c_mobile"), cookieValue(reqCookie, "c_mobile")].map(str).find(isPhone);
  const token = str(body.token_online) || str(data.token_online) || str(req.token);
  const appId = str(body.appId) || str(data.appId) || str(req.appId);
  if (!phone || !token || !appId) {
    skip(ctx, msg, `缺字段:${[!phone && "手机号", !token && "token", !appId && "appId"].filter(Boolean).join("、")}`);
    return { body: text };
  }

  const r = save(ctx, phone, [[reqCookie], [setCookie, true]], { appId, token });
  if (r.error) {
    skip(ctx, msg, r.error);
    return { body: text };
  }
  ctx.storage.set(KEY_REQ, "");
  notifySaved(ctx, msg, phone, r);
  return { body: text };
}

// 首页查询:只更新 Cookie,不动 token;该号还没有 token 时先存 Cookie,等登录抓取补上
function onHome(ctx, msg) {
  const reqCookie = requestCookie(ctx);
  const m = ctx.request.url.match(/[?&]desmobiel=(\d{11})(?:&|$)/);
  const phone = [m && m[1], cookieValue(reqCookie, "c_mobile")].map(str).find(isPhone);
  if (!phone) return log("[WARN] 首页请求里没有手机号,跳过"), undefined;

  const r = save(ctx, phone, [[reqCookie]], null);
  if (r.error) return log(`[WARN] ${r.error},跳过`), undefined;
  if (Date.now() - lastNotify(ctx, phone) < CAPTURE_THROTTLE_MS) return log(`[INFO] ${mask(phone)} 3 小时内已通知过`), undefined;
  if (!r.item.token) {
    msg("中国联通", "✅ 中国联通 Cookie 获取成功", `ℹ️ 号码:${mask(phone)}\n⚠️ 已取 Cookie,划掉 APP 重开以获取自动续期凭证`);
    lastNotify(ctx, phone, Date.now());
    ctx.storage.set(LAST_CAPTURE_KEY, String(Date.now()));
    return undefined;
  }
  if (r.changed) notifySaved(ctx, msg, phone, r);
  else ctx.storage.set(LAST_CAPTURE_KEY, String(Date.now())); // 已有有效凭证, 3 小时内不再重复捕获
  return undefined;
}

function save(ctx, phone, sources, cred) {
  let list = [];
  try {
    list = JSON.parse(ctx.storage.get(KEY_LOGIN) || "[]");
    if (!Array.isArray(list)) list = [];
  } catch (e) {}
  const idx = list.findIndex((it) => it && cookieValue(it.cookie, "c_mobile") === phone);
  const old = idx >= 0 ? list[idx] : { appId: "", token: "", cookie: "" };

  let cookie = old.cookie || "";
  for (const [src, isSet] of sources) {
    const mobile = cookieValue(src, "c_mobile");
    if (src && (!mobile || mobile === phone)) cookie = mergeCookies(cookie, src, isSet);
  }
  if (cookieValue(cookie, "c_mobile") !== phone) cookie = mergeCookies(cookie, `c_mobile=${phone}`);
  const lack = ["ecs_token", "ecs_acc"].filter((k) => !cookieValue(cookie, k));
  if (lack.length) return { error: `Cookie 里没有 ${lack.join("、")}` };

  const item = { appId: cred ? cred.appId : old.appId || "", token: cred ? cred.token : old.token || "", cookie };
  const changed = idx < 0 || item.cookie !== old.cookie || item.token !== old.token || item.appId !== old.appId;
  if (changed) {
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    ctx.storage.set(KEY_LOGIN, JSON.stringify(list));
  }
  if (cred && item.token && item.token !== old.token) ctx.storage.set("unicom_ck", String(Date.now()));
  log(`[INFO] ${mask(phone)} ${changed ? "已保存" : "未变"},共 ${list.length} 个号码`);
  return { item, changed, isNew: idx < 0, count: list.length };
}

function notifySaved(ctx, msg, phone, r) {
  msg("中国联通", "✅ 中国联通 Cookie 获取成功", `ℹ️ 号码:${mask(phone)}${r.isNew ? "(新增)" : "(已更新)"}\nℹ️ 已保存:${r.count} 个号码`);
  lastNotify(ctx, phone, Date.now());
  ctx.storage.set(LAST_CAPTURE_KEY, String(Date.now()));
}

function lastNotify(ctx, phone, t) {
  let map = {};
  try {
    map = JSON.parse(ctx.storage.get(KEY_NOTIFY) || "{}") || {};
  } catch (e) {}
  if (t === undefined) return Number(map[phone]) || 0;
  map[phone] = t;
  ctx.storage.set(KEY_NOTIFY, JSON.stringify(map));
}

function skip(ctx, msg, reason) {
  log(`[WARN] ${reason},跳过`);
  // 失败通知同样 3 小时节流; 捕获本身不节流, 仍可划掉 App 立即重试
  if (Date.now() - (Number(ctx.storage.get(LAST_FAIL_NOTIFY_KEY)) || 0) < CAPTURE_THROTTLE_MS) return;
  ctx.storage.set(LAST_FAIL_NOTIFY_KEY, String(Date.now()));
  msg("中国联通", "⚠️ 中国联通 Cookie 未保存", `❌ ${reason}\nℹ️ 划掉 APP 重开再试;仍不行把 Egern 日志发给作者`);
}

function requestCookie(ctx) {
  return header(ctx.request && ctx.request.headers, "cookie").replace(/^\s*cookie:\s*/gim, "").replace(/\n/g, "; ");
}

function isPhone(p) {
  return /^1\d{10}$/.test(p);
}

function str(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}

function mask(p) {
  return p.slice(0, 3) + "****" + p.slice(7);
}

function field(body, name) {
  try {
    const j = JSON.parse(body);
    if (j && typeof j === "object" && j[name] !== undefined) return str(j[name]);
  } catch (e) {}
  const m = String(body).match(new RegExp("(?:^|&)" + name + "=([^&]*)"));
  if (!m) return "";
  try {
    return decodeURIComponent(m[1].replace(/\+/g, " "));
  } catch (e) {
    return m[1];
  }
}

// Egern Headers 对象: getAll 取全部值 (Set-Cookie 多值); 兼容普通对象 (模拟测试)
function header(headers, name) {
  if (!headers) return "";
  if (typeof headers.getAll === "function") {
    const all = headers.getAll(name);
    if (all && all.length) return all.join(", ");
  }
  if (typeof headers.get === "function") return str(headers.get(name));
  for (const k in headers) {
    if (k.toLowerCase() === name) {
      const v = headers[k];
      return Array.isArray(v) ? v.join(", ") : str(v);
    }
  }
  return "";
}

function cookiePairs(s) {
  const out = [];
  for (const part of String(s || "").split(/[,;\n]\s*(?=[^;,=\s]+=)/)) {
    const pair = part.split(";")[0].trim();
    const i = pair.indexOf("=");
    if (i > 0) out.push([pair.slice(0, i).trim(), pair.slice(i + 1).trim()]);
  }
  return out;
}

function cookieValue(s, name) {
  const hit = cookiePairs(s).filter(([k]) => k === name).pop();
  return hit ? hit[1] : "";
}

function mergeCookies(old, add, isSet) {
  const jar = {};
  for (const [k, v] of cookiePairs(old)) jar[k] = v;
  const pairs = isSet
    ? String(add || "").split(/,\s*(?=[^;,=\s]+=)/).map((line) => cookiePairs(line.split(";")[0])[0]).filter(Boolean)
    : cookiePairs(add);
  for (const [k, v] of pairs) {
    if (v) jar[k] = v;
    else delete jar[k];
  }
  return Object.keys(jar).map((k) => `${k}=${jar[k]}`).join("; ");
}
