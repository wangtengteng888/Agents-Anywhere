import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// AA37 Windows candidate only. The stock 3.0.1 connector reports the same version.
// Never learn trusted hashes from the candidate on startup.
const ENTRY = "c3a71cecc1623559b4e04f61182b12a43dd186c8202ba0f3a7d2cc506aa10c57";
const BUNDLE = "80cc7f25865394a7f01fae3d3db191aa6432260cc9449cac52ae29a9831743b9";
const OWNER_HASH = "ffa5827a5459056a398c6d10e6934177a23f35ff4fd9a0bda60cc8a20a703538";
const BRIDGE_HASH = "20d6a6ceb331fa7efd2a85cf58dc0e297b5a4f359e029bbb11597b0d8fa221d3";
const pinKey = "windows-desktop-queue-v1";
const prefix = "codex-queue-v1:";
const sha = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");

export class QueueRecoveryBlocked extends Error {
  constructor(reason: string) {
    super("AA_QUEUE: " + reason + "。已暂停恢复，未清除回执或重发消息。");
  }
}

// One read snapshot for the binding and outstanding receipts. Completed
// receipts, per-client keys and the ":last" summary are not active markers.
export function recoveryThread(dir: string): string | undefined {
  if (process.platform !== "win32") return;
  const file = path.join(dir, "state.db");
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw Error();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare(`SELECT key,value_json FROM kv
        WHERE key=? OR (key GLOB 'codex-queue-v1:*' AND length(key)=?)`)
        .all(pinKey, prefix.length + 64);
      const pin = rows.find(r => r.key === pinKey);
      const pending = rows.filter(r => r.key !== pinKey && r.value_json !== "null");
      if (!pin && pending.length === 0) return;
      const thread: unknown = JSON.parse(String(pin?.value_json));
      if (typeof thread !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(thread)) throw Error();
      if (!pending.length) return;
      if (pending.length !== 1 || pending[0]?.key !== prefix + sha(JSON.stringify([thread]))) throw Error();
      // Malformed receipt content still fences this thread.
      return thread;
    } finally {
      db.close();
    }
  } catch {
    throw new QueueRecoveryBlocked("无法核实桌面队列与原对话的对应关系");
  }
}

// Optional one-launch selector. Never infer authorization from the existence of a file.
export function pairedLaunchDigest(argv: string[], packaged: boolean, channel: string) {
  const prefix="--aa28-paired=";
  const flags=argv.filter(arg=>arg.startsWith("--aa28-paired"));
  if (!flags.length) return undefined;
  const value=flags[0]?.slice(prefix.length);
  if (process.platform!=="win32" || !packaged || channel!=="release" ||
      flags.length!==1 || !flags[0]?.startsWith(prefix) || !value || !/^[a-f0-9]{64}$/.test(value))
    throw new QueueRecoveryBlocked("原配对启动参数不匹配");
  return value;
}

export function requireSafeAttachment(dir: string, paired?: string) {
  if (paired !== undefined) throw new QueueRecoveryBlocked("原配对验证不允许接管或替换外部连接器");
  if (recoveryThread(dir)) throw new QueueRecoveryBlocked("有待核实消息，无法验证外部连接器的只读保护");
}

function checkedFile(file: string, digest: string) {
  return lstatSync(file).isFile() && path.relative(file, realpathSync.native(file)) === "" &&
    sha(readFileSync(file)) === digest;
}

export function prepareQueueRecovery(dir: string, entry: string, exec: string, env: NodeJS.ProcessEnv, paired?: string) {
  for (const key of Object.keys(env)) {
    if (["AA_WINDOWS_RECOVERY_THREAD","AA_WINDOWS_PAIRED_SHA256","AA_PHONE_QUEUE"].includes(key.toUpperCase())) delete env[key];
  }
  const thread = recoveryThread(dir);
  if (paired===undefined && process.platform==="win32" && process.arch==="x64") {
    try {
      const root=process.env.USERPROFILE;
      const dist=path.join(path.dirname(entry),"dist");
      if (root && env.USERPROFILE===root && path.relative(dir,path.join(root,".agents-anywhere","connector-v3"))==="" &&
          (!env.CODEX_HOME || path.relative(env.CODEX_HOME,path.join(root,".codex"))==="") &&
          path.relative(exec,process.execPath)==="" && path.basename(entry)==="desktop-entry.mjs" &&
          checkedFile(entry,ENTRY) && checkedFile(path.join(dist,"src/cli-bundle.mjs"),BUNDLE) &&
          checkedFile(path.join(dist,"QueueOwner.exe"),OWNER_HASH) &&
          checkedFile(path.join(dist,"src/native/win32-x64/bridge-native.exe"),BRIDGE_HASH))
        env.AA_PHONE_QUEUE="1";
    } catch { /* Normal startup remains available without a verified queue host. */ }
  }
  if (!thread && paired===undefined) return;
  try {
    if (!path.isAbsolute(entry) || path.basename(entry) !== "desktop-entry.mjs" ||
        path.relative(exec, process.execPath) !== "" || !checkedFile(entry, ENTRY) ||
        !checkedFile(path.join(path.dirname(entry), "dist/src/cli-bundle.mjs"), BUNDLE)) throw Error();
  } catch {
    throw new QueueRecoveryBlocked("当前连接器未通过版本校验");
  }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "AA_WINDOWS_QUEUE_SHA256") delete env[key];
  }
  if (thread) {
    env.AA_WINDOWS_RECOVERY_THREAD = thread;
    return;
  }
  try {
    const dist=path.join(path.dirname(entry),"dist");
    if (process.platform!=="win32" || !paired || !/^[a-f0-9]{64}$/.test(paired) ||
        !checkedFile(path.join(dir,"desktop-paired.json"), paired) ||
        !checkedFile(path.join(dist,"QueueOwner.exe"),OWNER_HASH) ||
        !checkedFile(path.join(dist,"src/native/win32-x64/bridge-native.exe"),BRIDGE_HASH))
      throw Error();
    const profile=process.env.USERPROFILE;
    if (!profile || !path.isAbsolute(profile) || !env.USERPROFILE ||
        path.relative(profile,env.USERPROFILE)!=="" ||
        path.relative(dir,path.join(profile,".agents-anywhere","connector-v3"))!=="") throw Error();
    env.CODEX_HOME=path.join(profile,".codex");
    env.AA_WINDOWS_PAIRED_SHA256=paired;
  } catch { throw new QueueRecoveryBlocked("原配对参数或桌面依赖校验失败"); }
}
