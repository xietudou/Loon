// Surge 适配脚本：实现 Loon 条件重写 `request if ... then reject_dict(200)`。
// 模块参数以 argument="enable=true/false" 传入（Surge 的 $argument 是字符串）；
// enable 为 true 时本地回 200 {}，否则放行原请求。
// 来源：devchristian1337/loon-plugins Spotify.lpx 的 3 个开关项（隐藏发现信息流/会员信息/AI DJ）。

(function () {
  var enable = false;
  if (typeof $argument === "string") {
    var m = /(?:^|&)enable=(true|false)/.exec($argument);
    if (m) enable = m[1] === "true";
  } else if (typeof $argument === "object" && $argument) {
    enable = $argument.enable === true || $argument.enable === "true";
  }

  if (!enable) {
    $done({});
    return;
  }

  $done({
    response: {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  });
})();
