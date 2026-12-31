import path from "node:path";
import {realpathSync} from "node:fs";

export function requirePairedLaunch(dir:string, digest:string, args:{
  rpc:boolean; shutdown:boolean; explicitDir:boolean; conflict:boolean;
  host?:string; port?:number; mcpPort?:number;
}) {
  const root=process.env.USERPROFILE;
  if(process.platform!=="win32" || !root || !path.isAbsolute(root) ||
      !args.rpc || !args.shutdown || !args.explicitDir || args.conflict ||
      args.host!=="127.0.0.1" || args.port!==0 || args.mcpPort!==0 ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      path.relative(path.join(root,".agents-anywhere","connector-v3"),dir)!=="" ||
      path.relative(realpathSync.native(dir),dir)!=="")
    throw Error("Invalid paired Windows queue options");
}

export function requirePairedTarget(p:{thread:string;origin:{kind:string};textMode?:string},
    previous:string|null, unresolved:boolean) {
  // A public build has no approved machine-specific target.
  throw Error("Paired desktop queue target unavailable");
}
