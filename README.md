# zero-base-motivation-explainer

面向完全没有前置直觉的零基础学习者，把高密度的教材、公式、定理与例题讲透的 Antigravity 全局复用 Skill。

## 触发词

在对话中提到 **「零基础速通讲解模式」**，或要求 **编写、改写零基础速通讲义、精解例题、把高密度教材/公式/定理讲透** 时自动启用。

## 5 条核心铁律

1. **动机链条先行**：每个新定理、新工具、新变形前，固定交代 **【目标 → 死胡同 → 破局动机】**，杜绝“显然可得 / 由定理知 / 直接构造”。
2. **先去符号，用极简具体数字开路**：先用小数字或最常见数值走通机制，再映射回通用字母公式。
3. **零跳步展开 + 每步标注动作意图**：逐行拆到基础代数/微积分级别，明确区分符号角色。
4. **生活类比与极简反例钉死直觉**：抽象定义配画面感类比，常见误区用 2 个数字的反例当场打碎。
5. **切分「懂一次就行」与「考场实操模板」**：标清哪些推导看懂一次即可，哪些是 2～4 步拿分流程、防坑红线与快速验算。

> **范围裁剪红线**：要求“砍掉不考内容 / 精简讲义”时，只删不考的知识点本身，**绝不允许以精简为名删减必考知识点的动机链条、具体数字热身或逐步推导**。

## 目录结构

```text
zero-base-motivation-explainer/
├── SKILL.md                               # Skill 主指令与 4 模块讲义模板
├── examples/
│   └── confidence-interval-example.md     # 金标准讲解示范（置信区间公式由来）
├── install.ps1                            # Windows 一键安装到全局 skills 目录
├── README.md
└── .gitignore
```

## 安装方法

### 方式一：Windows 一键安装（推荐）

在仓库根目录打开 PowerShell 运行：

```powershell
.\install.ps1
```

脚本会将 `SKILL.md` 与 `examples/` 复制到：

```text
$HOME\.gemini\config\skills\zero-base-motivation-explainer\
```

### 方式二：手动安装

将本仓库中的 `SKILL.md` 与 `examples/` 目录原样复制到：

```text
~/.gemini/config/skills/zero-base-motivation-explainer/
```

Antigravity 会在后续会话中自动发现并按需加载该 Skill。
