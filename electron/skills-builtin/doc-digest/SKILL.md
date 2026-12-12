---
name: doc-digest
description: 精读长文档（PDF / Word / Markdown / 会议纪要），提炼核心结论、风险点与可执行行动项。当用户要求总结报告、整理会议纪要或提取待办时使用。
when_to_use: |
  当用户说"总结这份 PDF"、"帮我看下这个 Word"、"整理会议纪要"、"提炼这份文档的重点和待办"时使用。
  不适用于：几十字的短消息复述。
allowed_tools:
  - office_doc
  - file_read
  - file_write
  - reminder_manage
  - remember
version: "1.0"
---

# 长文档精读与行动项提炼流程

## 1. 完整读取来源
- 对 `.pdf` / `.docx` / `.xlsx` / `.pptx` 调用 `office_doc(action="read", path="...")`；
- 对 `.md` / `.txt` / 文本记录调用 `file_read`；
- 严格基于原文事实提炼，原文未提及的内容明确标注「原文未说明」，禁止脑补。

## 2. 结构化输出模板
1. **一句话结论（TL;DR）**：30 秒看懂这份材料的核心结论或决定。
2. **核心要点（3–6 条）**：每条尽量附原文页码 / 章节定位，方便用户回查。
3. **关键风险与待确认项**：指出分歧、缺失数据或前置依赖。
4. **行动项清单（Action Items）**：以表格列出 `事项 | 负责人 | 截止时间 | 验收标准`。

## 3. 闭环联动
- 若提炼出带明确截止时间的待办，主动询问用户是否调用 `reminder_manage` 设成桌面提醒；
- 若文档较长且用户需要归档，可按需用 `file_write` 输出精简纪要 Markdown。
