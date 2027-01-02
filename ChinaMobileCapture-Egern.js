// 中国移动抓 Cookie 独立小脚本 v1.0.4 (2027-01-02 捕获改三小时一次)
// v1.0.4: 同一抓取入口 (autoLogin/getScoreQuery/doPrize 分开计) 捕获后
//   3 小时内不再重复捕获与通知 (cmcc_egern_last_capture_at 时间戳判断);
//   process 回放失败时大脚本会清掉该入口时间戳, 可立即重抓。
// 背景: 上游 cmcc.js 混淆后约 593KB, 在 Egern 里同步解析/初始化阻塞,
//   抓 Cookie 的 http_request 脚本真机反复超时 (v1.0.1 看门狗修复无效,
//   定时器没机会触发)。本脚本只做一件事: 把原始请求信封 (url/method/
//   headers/body) 存入 cmcc_egern_pending_capture 队列后立即返回放行,
//   不解析、不解密、不发网络请求。大脚本 ChinaMobileCheckin-Egern.js
//   在每 5 分钟 process 定时 / cron / 手动触发时回放信封, 走上游
//   抓取逻辑解密落盘 (存储键与上游一致), 结果以通知告知。
// 勿把抓取入口改回大脚本; 上游重转保留此拆分。

const PENDING_CAPTURE_KEY = "cmcc_egern_pending_capture";
const LAST_RESULT_KEY = "cmcc_egern_last_result";
const LAST_CAPTURE_KEY = "cmcc_egern_last_capture_at";
const CAPTURE_THROTTLE_MS = 3 * 60 * 60 * 1000;
const PROBE_HEADERS = [
  "cookie", "set-cookie", "user-agent", "content-type", "content-length",
  "authorization", "referer", "origin", "location", "x-requested-with",
  "accept", "accept-language", "host",
];

function headerGet(headers, name) {
  try {
    if (!headers) return undefined;
    if (typeof headers.get === "function") {
      const v = headers.get(name);
      return v === null ? undefined : v;
    }
    if (headers[name] !== undefined) return headers[name];
    const lower = name.toLowerCase();
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === lower) return headers[k];
    }
  } catch (e) { /* ignore */ }
  return undefined;
}

function collectHeaders(headers) {
  const out = {};
  if (!headers) return out;
  try {
    if (typeof headers.entries === "function") {
      for (const pair of headers.entries()) out[String(pair[0]).toLowerCase()] = pair[1];
    }
  } catch (e) { /* ignore */ }
  try {
    if (!Object.keys(out).length && typeof headers.forEach === "function") {
      headers.forEach((value, key) => { out[String(key).toLowerCase()] = value; });
    }
  } catch (e) { /* ignore */ }
  try {
    if (!Object.keys(out).length) {
      for (const k of Object.keys(headers)) out[k.toLowerCase()] = headers[k];
    }
  } catch (e) { /* ignore */ }
  for (const name of PROBE_HEADERS) {
    if (out[name] === undefined) {
      const v = headerGet(headers, name);
      if (v !== undefined) out[name] = v;
    }
  }
  return out;
}

function captureCategory(url) {
  if (/getScoreQuery/i.test(url)) return "score";
  if (/doPrize/i.test(url)) return "prize";
  return "login";
}

export default async function (ctx) {
  const req = ctx.request;
  if (!req) return undefined;
  const category = captureCategory(String(req.url || ""));
  let lastCapture = {};
  try { lastCapture = JSON.parse(ctx.storage.get(LAST_CAPTURE_KEY) || "{}") || {}; } catch (e) { lastCapture = {}; }
  if (Date.now() - (Number(lastCapture[category]) || 0) < CAPTURE_THROTTLE_MS) {
    return undefined; // 3 小时内已捕获过该入口, 不重复捕获/通知, 原请求放行
  }
  let body;
  try {
    body = await Promise.race([
      req.text(),
      new Promise((resolve) => setTimeout(() => resolve(undefined), 3000)),
    ]);
  } catch (e) { body = undefined; }

  const envelope = {
    url: String(req.url || ""),
    method: String(req.method || "POST"),
    headers: collectHeaders(req.headers),
    body: body === undefined ? undefined : String(body),
    time: new Date().toISOString(),
  };

  let queue = [];
  try {
    const raw = ctx.storage.get(PENDING_CAPTURE_KEY);
    if (raw) queue = JSON.parse(raw) || [];
  } catch (e) { queue = []; }
  if (!Array.isArray(queue)) queue = [];
  const dup = queue.some((e) => e && e.url === envelope.url && e.body === envelope.body);
  if (!dup) {
    queue.push(envelope);
    if (queue.length > 6) queue = queue.slice(queue.length - 6);
    try { ctx.storage.set(PENDING_CAPTURE_KEY, JSON.stringify(queue)); } catch (e) { /* ignore */ }
    lastCapture[category] = Date.now();
    try { ctx.storage.set(LAST_CAPTURE_KEY, JSON.stringify(lastCapture)); } catch (e) { /* ignore */ }
  }

  const msg = "已捕获登录请求, 正在后台处理, 稍后通知结果 (最长约 5 分钟; 想立刻处理可浏览器打开 http://1.1.1.1/checkin/cmcc)";
  try { ctx.notify({ title: "中国移动签到", body: msg }); } catch (e) { /* ignore */ }
  try {
    ctx.storage.set(LAST_RESULT_KEY, JSON.stringify({
      title: "中国移动签到", body: msg, mode: "capture",
      time: new Date().toISOString(),
    }));
  } catch (e) { /* ignore */ }

  // 已消费请求体时显式回填, 保证原请求完整转发
  if (body) return { body: String(body) };
  return undefined;
}
