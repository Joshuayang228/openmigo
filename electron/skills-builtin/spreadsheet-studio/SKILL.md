---
name: spreadsheet-studio
description: 免 Python 原生创建、整理与分析 Excel（.xlsx）表格。当用户需要制作进度表、预算表、数据汇总表或读取分析现有 Excel 时使用。
when_to_use: |
  当用户说"建一个 Excel"、"做个表格"、"整理这份 xlsx"、"分析这个表格数据"、"导出表格"时使用。
  不适用于：纯 Markdown 简单对比表且用户未要求生成 Excel 文件。
allowed_tools:
  - office_doc
  - file_read
  - web_search
version: "1.0"
---

# Excel 表格制作与分析流程

使用内置原生 `office_doc` 工具完成 `.xlsx` 读写，**无需依赖本机 Python 环境**。

## 1. 读表 / 分析场景
1. 调用 `office_doc(action="read", path="...")` 读取工作表结构与数据（大表可用 `sheet` 与 `max_rows` 分片读取）。
2. 先给出核心发现（总量、异常值、趋势或缺失项），再按用户要求整理或重做。

## 2. 建表 / 导出场景
1. **结构先行**：
   - 明确工作表名（不超过 31 字符）、清晰的表头列名与字段顺序；
   - 数值列保持纯数字类型（避免把「¥100」「80%」混成杂乱文本影响后续计算）；日期统一 `YYYY-MM-DD`。
   - 复杂数据拆分为「明细表 + 汇总表」多个 Sheet。
2. **原生生成**：
   - 调用 `office_doc(action="write_xlsx", path="...", sheets_json="...")` 写入工作区（自动带加粗表头与自适应列宽）。
3. **强制回读验收**：
   - 生成完成后，调用 `office_doc(action="read", path="...")` 回读一遍，确认无空表、错列或截断。
4. **工作区联动**：
   - 交付时简明列出文件路径、Sheet 数量与行数，提醒用户可直接在右侧工作区打开预览并对任意单元格选区批注。
