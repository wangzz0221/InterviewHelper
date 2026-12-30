# 拾答 Shida

用于 Windows x64 的个人面试准备与模拟练习工具，支持岗位分析、面试包、知识库检索、分轨转写、实时问答、截图解题和记录回看。

## v1.1 更新

- 主窗口不占用任务栏。双击系统托盘中的拾答图标可恢复窗口。
- 在设置的「模型调用」中开启模型思考，可选低、高、最高。默认关闭，独立视觉服务可单独设置。仅适配支持切换的 DeepSeek 和 Qwen 型号，其他模型沿用服务商默认值。

## 安装 v1.1

在 [GitHub Releases](https://github.com/wangzz0221/InterviewHelper/releases/tag/v1.1) 下载安装程序，或完整解压便携版后运行 `Shida.exe`。v1.1 对应开发里程碑 M4.5.2。两个版本均内置运行环境，无需安装开发工具。

安装包未签名，运行前可在 PowerShell 用 `Get-FileHash 文件名 -Algorithm SHA256` 对照同名校验文件。切换版本前请先从托盘退出旧版。卸载保留本地用户数据。

首次使用请在设置中配置需要的模型服务。云端调用会向所选服务发送相应内容，请仅使用已获授权的资料、截图和音频。请勿提交密钥、本地数据库或个人面试记录。

## 本地开发

准备 Node.js、npm、Python 3.11 和 uv。在仓库根目录运行以下 PowerShell 命令。

```powershell
npm ci
$env:UV_NO_CACHE='1'
uv sync --project services/core
npm run build
npm run start:desktop
```

## 回归验证

测试必须隔离用户目录，在独立 PowerShell 会话中依次执行。

```powershell
$env:APPDATA = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
$env:LOCALAPPDATA = Join-Path $env:APPDATA 'local'
$env:UV_NO_CACHE = '1'
Push-Location services/core
uv run pytest -q
Pop-Location
npm run typecheck
npm run build
npm test
```

## 后续开发

从 [工程约束](AGENTS.md)、[规格与验收记录](docs/specs/) 和 [安装包脚本](packaging/windows/) 开始。安装脚本依赖已验收的便携 ZIP、对应解压目录及校验文件。发布产物不进入 Git 历史。
