import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const output = resolve(".local/release/browser-client");
const bundle = resolve(output, "abridge-client-browser");
const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
rmSync(bundle, { recursive: true, force: true });
mkdirSync(bundle, { recursive: true });
for (const file of [
  "abridge-client-browser",
  "abridge_browser.py",
  "abridge_connect.py",
  "requirements.txt",
]) {
  cpSync(`apps/browser-client/${file}`, resolve(bundle, file));
}
writeFileSync(
  resolve(bundle, "SKILL.md"),
  readFileSync("apps/browser-client/SKILL.md", "utf8").replaceAll("@VERSION@", version),
);
const adapter = readFileSync(resolve(bundle, "abridge_browser.py"), "utf8");
const api = /^adapter_api\s*=\s*(\d+)$/m.exec(adapter)?.[1];
if (!api) throw new Error("Missing browser adapter API version");
writeFileSync(resolve(bundle, "adapter_api"), api + "\n");
cpSync("dist/browser", resolve(bundle, "extension"), { recursive: true });
cpSync("LICENSE", resolve(bundle, "LICENSE"));
writeFileSync(resolve(bundle, "version"), version + "\n");
const archive = resolve(output, `abridge-client-browser-${version}-linux.tar.gz`);
execFileSync("tar", ["-czf", archive, "-C", output, "abridge-client-browser"]);

const installer = "install-browser-client.sh";
const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
writeFileSync(`${archive}.sha256`, `${sha256}  ${basename(archive)}\n`);
const script = readFileSync(`apps/browser-client/${installer}`, "utf8")
  .replaceAll("@VERSION@", version)
  .replaceAll("@ARCHIVE_SHA256@", sha256);
writeFileSync(resolve(output, installer), script, { mode: 0o755 });
// writeFileSync 的 mode 不会更新已有文件；重复打包也须保留可执行权限。
chmodSync(resolve(output, installer), 0o755);
