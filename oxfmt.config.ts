import { definePackageOxfmtConfig } from "@jayyuen66/dsh-plugin-shared/config/oxfmt";

// 本包让 Markdown 与 jsonc 一并过 fmt:check，因此清空默认忽略表。
export default definePackageOxfmtConfig({ ignorePatterns: [] });
