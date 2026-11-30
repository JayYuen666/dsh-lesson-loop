# 教训闭环

![总线枢纽：共享证据总线把上报、候选归并、人工评审、注入与度量串成一条回路，另有降级、衰减标记、复活与蒸馏四条维护路径。](images/capability-map.zh.svg)

![环形主循环：证据、归并、评审、生效、注入、度量依次推进；降级、衰减标记、复活、蒸馏从环上分出。](images/lesson-lifecycle.zh.svg)

![设置卡：闭环四个开关、晋升与衰减六个阈值、容量与流水两个上限、证据读取一个页大小，共十三个字段；卡外是 digestTimeoutMs、decayIntervalMs 与 maxInjectedRules 三个部署值。](images/settings-card.zh.svg)

![度量与评审：violation、suppressed、samples 三个计数器，复发率公式，降级四道门，不可判定规则，以及规则卡上的六个动作与 delete 的二次确认。](images/metrics-review.zh.svg)

![集成面：danger-guard、quality-gate、session-rescue 经可选 lessonLoop 服务上报；宿主 settings 必需，其余服务可选；shared 客户端行必须开启；一个 SQLite 库与五个 Remote 方法。](images/integration-surface.zh.svg)

问题与 PR：https://github.com/JayYuen666/dsh-lesson-loop/issues
