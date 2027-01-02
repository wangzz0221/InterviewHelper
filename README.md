# 拾答 Shida

用于 Windows x64 的个人面试准备与模拟练习工具，支持岗位分析、面试包、知识库检索、分轨转写、实时问答、截图解题和记录回看。

## v2.0 更新

- **面试包重构与多模态智能建包**：
  - 升级为「岗位与术语 / 资料与偏好 / 考点拆解与模拟练」三页签布局，配备顶部就绪概览条、资料分组检索与一键勾选个人履历。
  - 新增 JD 截图/粘贴文字 AI 一键提取：支持拖入、粘贴或上传最多 4 张截图，提取后直接对应填入当前草稿并支持单步撤销，自动清空释放图片内存。
  - 全新精简快速导入布局：紧凑上传按钮位于文本框下方左侧，右侧并列「AI 一键提取」；移除「高级：手动固定错词替换」界面入口（后端静默兼容历史数据）。
  - 新增领域术语表 `glossary`（L1 豆包 ASR 热词注入 + L2 回答/翻译 `<glossary>` 上下文 + L3 Prompt Cache 稳定前缀），聚焦易听错英文缩写与专业术语，自动过滤常见通用词和普通中文；支持考点高频术语一键回填。
- **工作区精简、全局自我介绍与自定义快捷键**：
  - 首页用「面试包」替代原「面试场景」列并移除冗余行内导出按钮；面试准备页精简为紧凑首屏布局，将回答偏好与预检结果整合到位。
  - 新增全局通用自我介绍（无时长限制），并在正式面试工作台内置可隐身阅读的「自我介绍」浮层。
  - 支持 9 项快捷键自定义与持久化（原子回滚），移除设置页重复的窗口外观选项。
- **Offer 导向回答规则与偏好升级**：
  - 支持在「回答偏好」中切换中英文作答、开关「先给 80–160 字口语化短答结论」，并支持自定义修改或恢复系统默认规则（安全防注入护栏始终固定生效）。
  - 默认回答规则重构为第一人称 Offer 导向，明确全面作答不冷场、强制包含底层技术细节 / Trade-off 与典型应用场景，同步优化岗位画像提取与考点拆解提示词。

## 安装 v2.0

在 [GitHub Releases](https://github.com/wangzz0221/InterviewHelper/releases/tag/v2.0) 下载安装程序，或完整解压便携版后运行 `Shida.exe`。v2.0 对应开发里程碑 M5。两个版本均内置运行环境，无需安装开发工具。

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
