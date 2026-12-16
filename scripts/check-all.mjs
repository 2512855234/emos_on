import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function runNode(args, label) {
  console.log(`\n=== ${label} ===`);
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
}

const serverFiles = readdirSync(join(ROOT, "server"))
  .filter((f) => f.endsWith(".mjs"))
  .map((f) => join("server", f));
const scriptFiles = readdirSync(join(ROOT, "scripts"))
  .filter((f) => f.endsWith(".mjs"))
  .map((f) => join("scripts", f));

console.log("=== 语法检查 ===");
for (const file of [...serverFiles, ...scriptFiles]) {
  execFileSync(process.execPath, ["--check", file], { cwd: ROOT, stdio: "inherit" });
  console.log(`OK    ${file}`);
}

runNode(["scripts/check-rename.mjs"], "重命名与模板测试");
runNode(["scripts/check-identify.mjs"], "文件名识别测试");
runNode(["scripts/check-server.mjs"], "服务端路由/补全/回调测试");
console.log("\n全部检查通过");
