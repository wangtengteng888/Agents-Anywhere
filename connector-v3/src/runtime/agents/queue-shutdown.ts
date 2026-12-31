import { setTimeout as delay } from "node:timers/promises";

// Only a clean result permits handing off to a stock connector. A patched
// restart reads the durable journal and quarantines the affected thread.
export async function drainForShutdown(host:{beginQueueDrain():boolean},
    wait: (ms:number)=>Promise<void> = delay):Promise<"clean"|"unconfirmed"> {
  // Wall-clock adjustments must not prolong shutdown. The iteration bound
  // also applies if a host clock freezes. Never delete a receipt on expiry.
  const until=performance.now()+5000;
  for(let i=0;i<=20;i++){
    try {
      if(host.beginQueueDrain())return "clean";
    } catch {
      return "unconfirmed";
    }
    const remaining=until-performance.now();
    if(remaining<=0 || i===20) break;
    await wait(Math.min(250,remaining));
  }
  return "unconfirmed";
}
