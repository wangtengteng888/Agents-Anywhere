import { AapError, type Selection, type SelectionValue } from "@anywhere-labs/aap";
import { ownerView } from "./codex-sidebar.js";
import { isDependentEffortSelection, isModelSelection, isPermissionSelection } from "./selection-policy.js";
import type { CallerIdentity } from "../../common/caller.js";

const field = "aa_load_model_list_v1";
type Values = Record<string, SelectionValue>;
type Mode = "demand" | "attach" | "auto";

export function canLoadModels(agent: string, caller: CallerIdentity | undefined, mode: Mode): boolean {
  return mode !== "auto" && ownerView(caller) && ["codex", "antigravity", "dsh"].includes(agent);
}

// Both clients send identical initial and manual agent probes. Only a separate
// explicit pick requests live options. Never use an actual provider model id.
export function loadChoice(agent: string, mode: Mode, failed?: SelectionValue): Selection {
  // Change the action after an error so iOS drops the failed pick on refresh.
  const action = failed === "load-"+agent ? "retry-"+agent : "load-"+agent;
  const attach = mode === "attach";
  return {
    id: field, kind: "single", role: "model", placement: "primary", label: "加载模型",
    value: "idle", options: [
      { value:"idle", label:failed ? "模型未加载" : "按需选模型" },
      { value:action, label:failed ? (attach ? "重试连接并加载" : "重试加载模型") : (attach ? "连接并加载模型" : "启动并加载模型"),
        description:mode==="attach" ? "只连接已经运行的 DSH NEXT" : "只启动当前助手，不发送消息" },
    ],
  };
}

export function parseLoad(agent: string, input: Values | undefined, allowed: boolean) {
  if (!input || !Object.hasOwn(input,field)) return {load:false,values:input};
  const {[field]:action,...rest}=input;
  if (!allowed || (action !== "load-"+agent && action !== "retry-"+agent && action !== "idle"))
    throw new AapError("invalid_argument","请重新选择当前助手。");
  return {load:action !== "idle",action,values:Object.keys(rest).length ? rest : undefined};
}

// iOS prunes the action once real choices replace it. A subsequent model or
// effort pick still compares against the cold baseline. Never introduce new
// permission defaults into that diff. Keep the full warm baseline and any
// explicit non-model setting.
export function modelDraft(input: Values, choices: Selection[]): boolean {
  const keys = Object.keys(input);
  return keys.length > 0 && keys.every(id => {
    const sel = choices.find(s => s.id === id);
    return (!sel || !isPermissionSelection(sel)) &&
      (isModelSelection(sel,id) || isDependentEffortSelection(sel,id));
  });
}

export function modelOptions(list: Selection[]): Selection[] {
  return list.filter(s => s.id !== field && !isPermissionSelection(s) &&
    (isModelSelection(s,s.id) || isDependentEffortSelection(s,s.id)));
}

export function rejectLoadField(input: Values | undefined) {
  if (input && Object.hasOwn(input,field))
    throw new AapError("invalid_argument","请等待模型列表加载后再操作。");
}
