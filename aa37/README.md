# AA37 Windows x64 社区构建

**[与官方 v3.0.1 的差异、修复和操作图解](GUIDE.zh-CN.md)** · [English guide](GUIDE.en.md) · [下载 Windows x64 安装包](https://github.com/wangtengteng888/Agents-Anywhere/releases/download/aa37-win-x64.1/AA37-Windows-x64-Setup.exe)

可以按需启动 Codex、反重力和 DSH NEXT，在原版 iPhone App 上先加载模型再发消息。若希望自行打开 NEXT，可在托盘选择「仅连接」。更改在下次启动 AA 时生效。

![在 Windows 托盘分别选择助手启动方式](images/startup.png)

本分支基于 [Agents Anywhere v3.0.1](https://github.com/anywhere-labs/Agents-Anywhere/tree/ad2a92726e3576d47e7ef4220f7e3b3c947d32c4)。AA37 维护者修改了 connector-v3 和 desktop-v3，增加 Windows 端按需启动、首次发消息前加载模型、历史提问和项目归属相关处理。原始许可证和版权声明见仓库根目录。本版本由个人维护，未获上游签名或背书。

## 部署

在 [AA37 Release](https://github.com/wangtengteng888/Agents-Anywhere/releases/tag/aa37-win-x64.1) 下载 `AA37-Windows-x64-Setup.exe`，参照[安装说明](INSTALL.zh-CN.txt)核对 SHA-256。普通安装仅需 EXE。请使用当前 Windows 用户运行，先退出其他 AA 版本。新电脑需要登录、配对和配置本地助手。保留原版移动客户端。

本版没有预设的项目重命名映射、设备配对或对话授权。部分显示修正依赖本机偏好。实验性指定对话接管在公开版本中拒绝启用。没有附带 frpc.exe，依赖它的端口预览不可用。通过官方更新升级可能覆盖本地修改。

## 从源码构建

使用 Windows x64、Node.js 24、npm、Python 3.12、.NET Framework 4.x 的 x64 C# 编译器和 NSIS 3.13。建议将源码放在较短的本地路径。使用完整 Git 检出，避免自动换行转换影响入口文件校验。

```powershell
git -c core.autocrlf=false -c core.longpaths=true clone --depth 1 --branch aa37-win-x64.1 https://github.com/wangtengteng888/Agents-Anywhere.git AA37
Set-Location AA37\aa37
$env:MAKENSIS = 'C:\Program Files (x86)\NSIS\Bin\makensis.exe'
python build.py C:\Downloads\AA37-runtime-inputs.zip
```

先在同一 Release 下载 `AA37-runtime-inputs.zip`。将示例里的压缩包和 NSIS 路径换成本机实际位置。脚本按照[校验值](runtime.sha256)检查压缩包，通过 npm 获取构建依赖，再编译两个 TypeScript 项目与 QueueOwner.cs，生成校验值、运行测试并打包。产物在 `aa37/release`。使用新的工作目录重建，不会自动清除已有 work 目录。

构建输入包保存 Electron、原版 Web 静态资源、桌面依赖、原生辅助程序及其许可文件。AA37 修改的桌面逻辑和连接器均从本分支源码编译。重建无需安装 AA36、官方版或个人 MCP 配置。此流程没有从零编译所有第三方依赖。时间戳、C# 编译器和 npm 间接依赖可能造成不同构建的哈希差异。

如需验证安装与卸载，可在没有同名安装目录和快捷方式的测试账户中，使用 PowerShell 7 在本目录执行 `./verify.ps1`。该脚本实际安装、核对程序和快捷方式、验证重复安装保护并卸载测试副本，不会打开客户端。
