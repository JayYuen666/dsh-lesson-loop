# Security Policy / 安全策略

## Supported versions / 受支持的版本

Only the latest published version on npm receives security fixes; the host support window (`engines.dsh`) rolls with it. / 只有 npm 上的最新发布版会收到安全修复；`engines.dsh` 声明的宿主支持窗口随它滚动。

## Reporting a vulnerability / 报告漏洞

Please report security issues privately through GitHub's private vulnerability reporting for this repository (<https://github.com/JayYuen666/dsh-lesson-loop/security/advisories/new>) — do **not** open a public issue with exploit details. / 安全问题请通过本仓库的 GitHub 私密漏洞上报提交（勿带利用细节开公开 issue）。

Include: the dsh host version, the profile shape, and a minimal reproduction. / 请附上：dsh 宿主版本、profile 形态，以及最小复现。

## Scope / 范围

- Session-content handling: lesson state, transcripts, and anything read from or written into the session's storage path.
- The settings card's write path and the Typert Remote namespace (`lessonLoopRules`): what a card write may change.
- Prompt content that reaches the model from lesson transcripts (injection through stored session text).

## What is out of scope / 不在范围内

- Host-side storage and compaction internals: the session store belongs to the host (`@deepseek-ai/dsh-storage` et al.); report storage-engine issues upstream.
- Behavior of a deployment that runs the plugin against a session store it does not own.

## Hardening notes / 加固说明

Transcript text is untrusted input: anything a lesson prompt embeds from a stored session is framed as data. A reproduction where stored text changes the plugin's own behavior (not the model's answer) is a high-priority report. / 会话正文按不可信输入处理；存储文本若能改变插件自身行为（而不只是模型的回答），属高优先级报告。
