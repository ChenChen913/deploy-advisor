import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";

// 每个场景控制首页引用及本地文件，记录真实请求，避免把未执行当成通过。
export async function runEvidenceTests({ work, w, runVerify, assert }) {
  const hits = [];
  let scripts = [];
  const server = createServer((req, res) => {
    const url = req.url;
    hits.push(url);
    if (url === "/") {
      return res.writeHead(200, { "content-type": "text/html" })
        .end("<title>Review</title>" + scripts.map(name => '<script src="/' + name + '"></script>').join(""));
    }
    if (url.endsWith(".js")) {
      if (url === "/unavailable.js" && req.method === "GET") return res.writeHead(503).end();
      return res.writeHead(200, { "content-type": "text/javascript" }).end("ok()");
    }
    const bodies = { "/ok": '{"ok":true}', "/bad": '{"ok":', "/empty": "", "/null": "null", "/false": "false",
      "/zero": "0", "/array": "[]", "/suffix": "{}", "/wrong": "{}" };
    if (Object.hasOwn(bodies, url)) {
      const type = url === "/suffix" ? "application/problem+json; charset=utf-8"
        : url === "/wrong" ? "application/jsonp" : "application/json";
      return res.writeHead(200, { "content-type": type }).end(bodies[url]);
    }
    return res.writeHead(404).end();
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    async function verify(...args) {
      hits.length = 0;
      const r = await runVerify(["--url", "http://127.0.0.1:" + server.address().port, "--json", ...args]);
      const checks = r.out ? JSON.parse(r.out).checks : [];
      return { ...r, item: id => checks.find(c => c.id === id), api: checks.filter(c => c.id === "api") };
    }

    for (const name of ["ok.js", "unavailable.js", "wrong.js"]) {
      w("evidence/" + name, name === "wrong.js" ? "old()" : "ok()");
    }
    for (const [names, status, compared, missing, unfetched] of [
      [[], "warn", 0, 0, 0],
      [["ok.js", "missing.js"], "warn", 1, 1, 0],
      [["ok.js", "unavailable.js"], "warn", 1, 0, 1],
      [["wrong.js", "missing.js"], "fail", 1, 1, 0],
      [["ok.js", "ok.js"], "pass", 1, 0, 0],
    ]) {
      scripts = names;
      const r = await verify("--dist", path.join(work, "evidence"), "--assets-limit", "1");
      const a = r.item("artifact");
      assert("产物覆盖：" + (names.join(" + ") || "无引用"), a?.status === status
        && r.code === (status === "fail" ? 1 : 0) && a.total === new Set(names).size && a.compared === compared
        && a.missingLocal.length === missing && a.unfetched.length === unfetched
        && (status === "pass" || !a.detail.includes("同一性通过")), a?.detail, "boundary");
    }
    scripts = [];
    for (const endpoint of ["/ok", "/null", "/zero", "/false", "/array", "/suffix", "/bad", "/empty", "/wrong"]) {
      const valid = !["/bad", "/empty", "/wrong"].includes(endpoint);
      const r = await verify("--api", endpoint);
      assert("API 无预期：" + endpoint, r.code === (valid ? 0 : 1)
        && r.item("api")?.status === (valid ? "pass" : "fail"), r.item("api")?.detail);
    }
    const only = await verify("--mode", "api", "--api", "/ok");
    assert("API 模式不访问任何网页", only.code === 0 && only.api.length === 1 && hits.join() === "/ok" && !only.item("root"));
    const bad = await verify("--mode", "api", "--api", "/bad");
    assert("API 模式拒绝损坏 JSON", bad.code === 1 && bad.item("api")?.status === "fail" && hits.join() === "/bad");
    const cors = await verify("--mode", "api", "--api", "/ok", "--origin", "https://example.org");
    assert("纯 API 的 CORS 检查默认使用首个接口", cors.item("cors")?.url.endsWith("/ok")
      && hits.length > 1 && hits.every(url => url === "/ok"));
    for (const args of [[], ["--api", "/ok", "--dist", work], ["--api", "/ok", "--backup", "https://example.org"],
      ["--api", "/ok", "--expect-404", "/missing"]]) {
      const r = await verify("--mode", "api", ...args);
      assert("纯 API 拒绝缺少接口或混用网页参数：" + args.filter(a => a.startsWith("--")).join(" "),
        r.code === 2 && !hits.length, r.err.trim(), "boundary");
    }
    const mixed = await verify("--api", "/ok", "--api", "/bad");
    assert("API 逐一报告并汇总失败", mixed.code === 1 && mixed.api.map(c => c.status).join() === "pass,fail");
    for (const args of [["--api"], ["--api", " "], ["--api", "--json"], ["--api", "/ok", "--api"],
      ["--api", "/ok", "--expect-json"], ["--api", "/ok", "--expect-json", ""]]) {
      const r = await verify(...args);
      assert("API 缺值在请求前退出：" + JSON.stringify(args), r.code === 2 && !hits.length && !r.out, r.err.trim(), "boundary");
    }
  } finally {
    server.close();
  }
}
