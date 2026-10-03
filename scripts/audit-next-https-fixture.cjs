const { createServer } = require("node:https");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { resolve, join } = require("node:path");
const root = resolve(__dirname, "..");
const requireWeb = createRequire(join(root, "apps/web/package.json"));
const next = requireWeb("next");
const port = Number(process.argv[2]);
const app = next({ dev: false, dir: join(root, "apps/web"), hostname: "app.audit.test", port });
app
  .prepare()
  .then(() => {
    const handle = app.getRequestHandler();
    createServer(
      { key: readFileSync(process.argv[3]), cert: readFileSync(process.argv[4]) },
      (req, res) => {
        if (req.url === "/__fixture") {
          res.setHeader("Content-Type", "text/html");
          res.end("<!doctype html><title>Isolated browser fixture</title>");
          return;
        }
        req.headers["x-forwarded-proto"] = "https";
        if (req.url.includes("/assets/upload"))
          res.on("finish", () =>
            console.log(
              JSON.stringify({
                method: req.method,
                origin: req.headers.origin,
                site: req.headers["sec-fetch-site"],
                cookie: !!req.headers.cookie?.includes("mal_uid="),
                status: res.statusCode,
              }),
            ),
          );
        handle(req, res);
      },
    ).listen(port, "127.0.0.1", () => console.log("ISOLATED_NEXT_HTTPS_READY"));
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
