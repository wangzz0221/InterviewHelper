# 拾答 Shida

用于 Windows x64 的个人面试准备与模拟练习工具，支持岗位分析、面试包、知识库检索、分轨转写、实时问答、截图解题和记录回看。

## v1.2 更新

- 新增面试记录导出：支持导出 Agent 友好的 Markdown（含 YAML Frontmatter、双轨字幕与追问链）与结构化 JSON，支持详情页一键复制、单场导出与批量目录导出（自动脱敏已撤销资料与敏感字段，防覆盖写入）。
- 检索与索引性能优化：索引重建改为批量分页短事务与旧代向量自动回收；混合检索改为版本掩码与 FTS 显著词优先，高频中文问句并发响应稳定优于 50 ms；云端 Embedding 复用 HTTP 连接池。
- 索引增量复用与实时进度：默认按内容指纹复用未变化向量并精准估算外发量，支持强制全量重建（云端均保持两步预览确认）与建库实时进度查询/展示。
- 长会话前端渲染优化：双轨电平独立订阅、字幕气泡记忆化与 `Set` 选区查询、流式回答首字 0 ms 立即上屏且中间帧按动画帧合批、隐藏/折叠期间持续投影并恢复同步。
- 修复 Windows 安装包打包源一致性：编译前校验便携 ZIP 并解压到隔离临时目录作为 NSIS 输入。

## 安装 v1.2

在 [GitHub Releases](https://github.com/wangzz0221/InterviewHelper/releases/tag/v1.2) 下载安装程序，或完整解压便携版后运行 `Shida.exe`。v1.2 对应开发里程碑 M4.6。两个版本均内置运行环境，无需安装开发工具。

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

从 [工程约束](AGENTS.md)、[规格与验收记录](docs/specs/) 和 [安装包脚本](packaging/windows/) 开始。安装脚本直接校验并从便携 ZIP 解压到隔离目录打包，不依赖外部同名解压目录。发布产物不进入 Git 历史。
