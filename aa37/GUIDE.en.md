# AA37 compared with upstream v3.0.1

**Windows x64 · Community build 3.0.1-aa37.1** · [Download the installer](https://github.com/wangtengteng888/Agents-Anywhere/releases/download/aa37-win-x64.1/AA37-Windows-x64-Setup.exe) · [Release and checksums](https://github.com/wangtengteng888/Agents-Anywhere/releases/tag/aa37-win-x64.1) · [简体中文](GUIDE.zh-CN.md)

## How can a phone continue a conversation while desktop Codex holds the write lock?

**We tested this on an iPhone and a Windows PC with AA28 and AA29.** Desktop Codex kept the conversation open and retained the write lock. AA placed plain text from the phone in the desktop Codex message queue. Desktop Codex processed each message in the same conversation. The phone never needed to unlock the conversation, take over or start a new one.

> **The public AA37 installer (3.0.1-aa37.1) does not enable this queue for phones.** Both tests temporarily authorized one encrypted pairing and one conversation. The public source retains the queue logic but omits the machine and conversation authorization. Pairing again or minimizing Codex will not enable it. If you need to take over a read-only conversation, release it in the original client first.

![In the AA28 and AA29 tests, the phone queued text for desktop Codex, which held the lock and synced replies back to the phone.](images/desktop-queue.png)

### What happened on each device?

1. **PC first.** Desktop Codex opened the conversation, replied and kept the write lock.
2. **Phone next.** The standard iPhone app showed “桌面排队 · 审批回电脑” (queue on desktop, approve on PC). We sent one text message. The queue indicator cleared when the reply arrived.
3. **Back to the PC.** We continued on the PC. The new reply appeared on the phone without reopening the conversation.
4. **Phone again.** We sent another message from the same screen. The reply arrived and the queue indicator cleared again.

A queued message may still be waiting for processing. Handle approvals on the PC. If delivery is uncertain, check the conversation before sending again.

[Queueing in read-only mode](../connector-v3/src/runtime/agents/codex-handoff-lab.ts#L336-L345) · [Public build restriction](../connector-v3/src/host/paired-queue.ts#L18-L22) · [Regression test](public-target.test.mjs)

## Features in the public build

Use Codex while Antigravity and DSH NEXT stay idle. On your iPhone, load the DeepSeek Harness model list before sending a message. These changes run on Windows. Keep the standard iOS app.

The comparison is with [upstream v3.0.1](https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.1). The startup options apply when the Windows desktop app manages the connector.

| Task | Upstream v3.0.1 | AA37 |
|---|---|---|
| Desktop Codex holds the write lock | The phone may only show history | The conversation may still be read-only. The phone queue tested in AA28 / AA29 is disabled |
| Open the workspace | Tries to start enabled, available agents | Codex, Antigravity and DSH NEXT start on demand by default. You can change each setting separately |
| Browse the sidebar or switch agents in a blank conversation | A live options request can start the agent | The sidebar can use cached entries. The blank composer can wait for you to request models |
| Connect to DeepSeek Harness | Connecting can start NEXT | Choose **Connect only** to start NEXT yourself |
| Choose a model before you send | The client asks the running agent for options | Load the selected agent’s models without opening an old conversation or sending a message |
| Start Codex after a Microsoft Store update | The saved path can point to a removed version | AA looks up the current Store package for this check or launch. It keeps your saved command |
| Find a conversation after a project rename | The sidebar can group it under the old folder | AA can show it under a verified new project. Files and execution directories stay in place |
| Reopen a conversation with an old Codex question | The old question can still cover the composer | A matching local preference can hide that nonblocking question. New questions, approvals and blocking requests remain visible |
| Preview a port | The Windows package includes the preview component | Features that require `frpc.exe` are unavailable. This build omits the executable |

## Choose when agents start

Right-click the AA icon in the Windows notification area. Select **Agent startup**, then **Codex**, **Antigravity** or **DSH NEXT**. Exit AA from the tray and reopen it. Changing the setting does not stop a running agent.

![Illustration of the Chinese tray menu with On demand, Automatic and Connect only for DSH NEXT.](images/startup.png)

- **On demand** is the default. Opening or restoring a live conversation, loading models, creating a conversation or restarting an agent can start it. The first use can take longer.
- **Automatic** starts the enabled agent when AA opens. Expect additional background processes.
- **Connect only** is available for DSH NEXT. Start NEXT yourself before you connect. AA will not start NEXT for you.

If your phone restores the previous conversation, the corresponding agent can start immediately. Return to the list or a blank conversation to check idle behavior. Use agent settings to disable an agent completely.

## Choose a model on your iPhone

1. Select your paired Windows device. Open a new conversation and choose DeepSeek Harness.
2. If you already see model names, select one. Otherwise choose **按需选模型** and then **启动并加载模型**. In **Connect only** mode, open NEXT first and select **连接并加载模型**.
3. When the choices load, reopen the model menu. Select a model and, if available, its reasoning effort. Check the selection before you send.

![Illustration of the model menu. Loading the available choices does not send a message.](images/models.png)

The extra menu is available for Codex, Antigravity and DeepSeek Harness on the local desktop and to iOS owners through an end-to-end encrypted remote or LAN connection. Shared access, collaborators, Android and web clients do not get this menu. The illustrations show the Chinese controls.

If **模型未加载** appears, check that the agent is available and signed in. Choose **重试加载模型**. In **Connect only** mode, check that NEXT is open and choose **重试连接并加载**.

The first load shows model and effort choices only. This prevents a default permission from being treated as your choice. To set permissions, reopen the new conversation screen after the agent starts. Choose permissions before the model if the agent supports both.

## Limits of the Codex fixes

- **Store path.** The saved executable must match the Store path format and be missing. AA needs one valid registered package. It leaves existing paths and custom commands alone and does not install Codex.
- **Project grouping.** The old directory must be absent. Codex must identify one valid new root and AA must recognize both projects. Hiding the old project entry also requires a confirmed local mapping. If both folders exist, the grouping stays unchanged.
- **Old questions.** Only matching nonblocking questions are hidden. AA does not answer them, delete history or approve requests. A fresh installation has no personal mappings, question list or bulk dismissal switch.
- **Recovery.** If AA cannot verify an outstanding receipt from an earlier queue test, it pauses recovery. It retains the record and does not resend the message. Check the original conversation first.

## Installation and checks

Download **AA37-Windows-x64-Setup.exe**. Compare its SHA-256 with the matching checksum on the release page. This is an unsigned, per-user installer. Exit other versions before installing. Versions may share local user data. On a new PC, install and sign in to your agents, sign in to AA and pair the device. An upstream update can replace the changes.

A fresh checkout passed 97 automated tests. Local checks covered installation, duplicate-install protection, 151 program files and removal. Model selection tests used simulated agents. Sign-in and pairing on a second physical PC remain unverified.

[Build instructions in Chinese](README.md) · [Startup menu](../desktop-v3/src/main/agent-startup.ts) · [Model loader](../connector-v3/src/runtime/agents/model-loader.ts) · [Store path](../connector-v3/src/runtime/agents/codex-store.ts) · [Sidebar](../connector-v3/src/runtime/agents/codex-sidebar.ts) · [Questions](../connector-v3/src/runtime/agents/local-question-view.ts)
