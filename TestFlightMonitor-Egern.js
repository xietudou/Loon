// TestFlightMonitor Egern 原生适配脚本
// 上游: your98k/Rule-Hub Stash/TestFlightMonitor.stoverride
// 上游脚本: Script/AutoJoinTFKeys.js / AutoJoinTF.js / AutoMonitorTF.js (fmz200)
// 说明: 上游脚本为 Surge/Stash/QX/Loon 风格 ($request/$httpClient/$persistentStore/$notification/$done),
//       Egern 原生脚本为 export default + ctx API, 无法直引, 故按上游逻辑重写为 ctx 版。
//       存储键与上游一致: TestFlight_Header / TestFlight_APP_ID / fmz200_TF_notify
// 模式由 env MODE 区分: capture(抓令牌+抓APP_ID) / join(定时自动加入) / monitor(定时监控名额)
// 开关 env: CAPTURE_ENABLED / JOIN_ENABLED / MONITOR_ENABLED ("false" 关闭, 其余视为开)
// 可选 env: TF_APP_ID (手动填入的 APP_ID 列表, 逗号分隔, 与捕获的合并), POLICY (ctx.http 策略组名)

const UA_LIST = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 13_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
];

function enabled(ctx, key) {
  return String(ctx.env[key] ?? "true").toLowerCase() !== "false";
}

function notify(ctx, title, body, openUrl) {
  const opts = { title, body: body || "" };
  if (openUrl) opts.action = { type: "openUrl", url: openUrl };
  ctx.notify(opts);
}

function getAppIds(ctx) {
  const stored = ctx.storage.get("TestFlight_APP_ID") || "";
  let ids = [];
  try {
    const parsed = JSON.parse(stored);
    ids = String(Array.isArray(parsed) ? parsed.join(",") : parsed).split(/[\n,]/);
  } catch {
    ids = stored.split(/[\n,]/);
  }
  const manual = String(ctx.env.TF_APP_ID || "").split(/[\n,]/);
  return [...new Set([...ids, ...manual].map((s) => s.trim()).filter(Boolean))];
}

function saveAppIds(ctx, ids) {
  ctx.storage.set("TestFlight_APP_ID", ids.join(","));
}

function beijingTime() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

async function capture(ctx) {
  if (!enabled(ctx, "CAPTURE_ENABLED")) return;
  const url = ctx.request.url;
  const m1 = url.match(/^https:\/\/testflight\.apple\.com\/v3\/accounts\/(.*)\/apps$/);
  if (m1) {
    const h = ctx.request.headers;
    const header = {
      key: m1[1],
      session_id: h.get("X-Session-Id"),
      session_digest: h.get("X-Session-Digest"),
      request_id: h.get("X-Request-Id"),
      tf_ua: h.get("User-Agent"),
      update_time: beijingTime(),
    };
    ctx.storage.set("TestFlight_Header", JSON.stringify(header));
    if (ctx.storage.get("TestFlight_Header")) {
      if (ctx.storage.get("fmz200_TF_notify") === "true") {
        notify(ctx, "自动加入TF信息获取", "令牌获取成功，请关闭捕获开关！");
      }
    } else {
      notify(ctx, "自动加入TF信息获取", "令牌获取失败，请确认 MITM 已启用并重启 VPN 和 TestFlight App！");
    }
    return;
  }
  const m2 = url.match(/^https:\/\/testflight\.apple\.com\/join\/([^/?#]+)/);
  if (m2) {
    const id = m2[1];
    const ids = getAppIds(ctx);
    if (!ids.includes(id)) ids.push(id);
    saveAppIds(ctx, ids);
    notify(ctx, "自动加入TF信息获取", `已添加APP_ID: ${id}\n当前所有APPID: ${ids.join(",")}`);
  }
}

function httpOpts(ctx, headers) {
  const opts = { headers, timeout: 30000 };
  if (ctx.env.POLICY) opts.policy = ctx.env.POLICY;
  return opts;
}

async function join(ctx) {
  if (!enabled(ctx, "JOIN_ENABLED")) return;
  const ids = getAppIds(ctx);
  if (!ids.length) {
    notify(ctx, "自动加入TestFlight", "❌ 未添加TF_APP_ID，请手动添加或使用TestFlight链接自动获取");
    return;
  }
  const rawHeader = ctx.storage.get("TestFlight_Header");
  if (!rawHeader) {
    notify(ctx, "自动加入TestFlight", "❌ 令牌信息不存在，请重新获取");
    return;
  }
  const tf = JSON.parse(rawHeader);
  const headers = {
    "X-Session-Id": tf.session_id || "",
    "X-Session-Digest": tf.session_digest || "",
    "X-Request-Id": tf.request_id || "",
    "User-Agent": tf.tf_ua || "",
  };
  let remaining = [...ids];
  for (const appIdInfo of ids) {
    const appId = appIdInfo.split("#")[0].trim();
    const url = `https://testflight.apple.com/v3/accounts/${tf.key}/ru/${appId}`;
    try {
      const resp = await ctx.http.get(url, httpOpts(ctx, headers));
      if (resp.status === 404) {
        remaining = remaining.filter((x) => x.split("#")[0].trim() !== appId);
        notify(ctx, "自动加入TestFlight", `[${appIdInfo}]不存在该TestFlight，已自动删除该APP_ID`);
        continue;
      }
      if (resp.status === 401) {
        console.log(`[${appIdInfo}]请求异常，可能是令牌过期或者定时任务间隔太短[建议3分钟以上]`);
        continue;
      }
      const data = await resp.json().catch(() => null);
      if (!data || data.data == null) {
        console.log(`[${appIdInfo}]返回：${data?.messages?.[0]?.message || resp.status}`);
        continue;
      }
      if (data.data.status === "FULL") {
        console.log(`${data.data.app?.name || ""} ${appIdInfo} ${data.data.message || "已满"}`);
        continue;
      }
      const accept = await ctx.http.post(url + "/accept", httpOpts(ctx, headers));
      const body = await accept.json().catch(() => null);
      const name = body?.data?.name || data.data.app?.name || appId;
      notify(ctx, "自动加入TestFlight", `[${appId}:${name}]加入成功，已自动删除该APP_ID`);
      remaining = remaining.filter((x) => x.split("#")[0].trim() !== appId);
    } catch (e) {
      notify(ctx, "自动加入TestFlight", `自动加入TF[${appIdInfo}]异常: ${e.message || e}`);
    }
  }
  saveAppIds(ctx, remaining);
}

async function monitor(ctx) {
  if (!enabled(ctx, "MONITOR_ENABLED")) return;
  const ids = getAppIds(ctx);
  if (!ids.length) {
    notify(ctx, "监控TestFlight是否可加入", "❌ 未添加TF_APP_ID，请手动添加");
    return;
  }
  for (const appIdInfo of ids) {
    const appId = appIdInfo.split("#")[0].trim();
    const appName = appIdInfo.includes("#") ? appIdInfo.split("#")[1].trim() : null;
    const url = `https://testflight.apple.com/join/${appId}`;
    try {
      const resp = await ctx.http.get(url, httpOpts(ctx, {
        "User-Agent": UA_LIST[Math.floor(Math.random() * UA_LIST.length)],
      }));
      if (resp.status !== 200) {
        console.log(`[?] ${appIdInfo} → 返回状态码: ${resp.status}`);
        continue;
      }
      const text = await resp.text();
      if (/版本的测试员已满|This beta is full/.test(text)) {
        console.log(`[F] ${appIdInfo} → 已满`);
      } else if (/版本目前不接受任何新测试员|This beta isn't accepting any new testers/.test(text)) {
        console.log(`[N] ${appIdInfo} → 暂不接受新成员`);
      } else if (/要加入 Beta 版|To join the/.test(text)) {
        notify(ctx, "监控TestFlight是否可加入", `[${appName || appId}]可加入,点击此通知可直接跳转加入`, url);
      } else {
        console.log(`[?] ${appIdInfo} → 未识别页面状态`);
      }
    } catch (e) {
      console.log(`[!] ${appIdInfo} → 请求异常: ${e.message || e}`);
    }
  }
}

export default async function (ctx) {
  const mode = ctx.env.MODE || (ctx.request ? "capture" : "monitor");
  if (mode === "capture") return capture(ctx);
  if (mode === "join") return join(ctx);
  return monitor(ctx);
}
