//! Declarative Inspector field widget metadata for all 61 built-in BP Studio nodes.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldWidget {
    SingleLine,
    Multiline,
    Boolean,
    FilePath,
    Select(&'static [(&'static str, &'static str)]),
}

pub fn field_widget_for(type_id: &str, key: &str, current_val: &serde_json::Value) -> FieldWidget {
    match (type_id, key) {
        ("data.add", "op") => FieldWidget::Select(&[
            ("+", "加 (+)"),
            ("-", "减 (-)"),
            ("*", "乘 (*)"),
            ("/", "除 (/)"),
            ("%", "取模 (%)"),
        ]),
        ("data.greater", "op") => FieldWidget::Select(&[
            (">", "大于 (>)"),
            (">=", "大于等于 (>=)"),
            ("<", "小于 (<)"),
            ("<=", "小于等于 (<=)"),
            ("==", "等于 (==)"),
            ("!=", "不等于 (!=)"),
        ]),
        ("data.convert", "targetType") => FieldWidget::Select(&[
            ("Text", "文本 (Text)"),
            ("Number", "数值 (Number)"),
            ("Boolean", "布尔 (Boolean)"),
            ("JSON", "JSON"),
        ]),
        ("text.regex", "mode") => FieldWidget::Select(&[
            ("match", "匹配提取 (match)"),
            ("replace", "正则替换 (replace)"),
            ("test", "布尔检测 (test)"),
        ]),
        ("net.http", "method") => FieldWidget::Select(&[
            ("GET", "GET"),
            ("POST", "POST"),
            ("PUT", "PUT"),
            ("PATCH", "PATCH"),
            ("DELETE", "DELETE"),
            ("HEAD", "HEAD"),
        ]),
        ("file.sync", "mode") => FieldWidget::Select(&[
            ("replace", "清空目标后完整同步 (replace)"),
            ("merge", "覆盖合并 (merge)"),
            ("missing-only", "仅补齐缺失文件 (missing-only)"),
        ]),
        ("file.hash-manifest", "algorithm") => {
            FieldWidget::Select(&[("md5", "MD5"), ("sha256", "SHA-256")])
        }
        ("system.git", "action") => FieldWidget::Select(&[
            ("status", "状态快照 (status)"),
            ("pull", "拉取更新 (pull --ff-only)"),
            ("diff", "对比基线提交 (diff)"),
        ]),
        ("trigger.git", "watchMode") => FieldWidget::Select(&[
            ("remote", "远端只读检测 (remote)"),
            ("remote-pull", "远端更新自动拉取 (remote-pull)"),
            ("local", "本地分支变化 (local)"),
        ]),
        ("trigger.cron", "mode") => FieldWidget::Select(&[
            ("interval", "固定间隔秒数 (interval)"),
            ("cron", "5 段 Cron 表达式 (cron)"),
        ]),
        ("code.script", "language") => FieldWidget::Select(&[
            ("javascript", "JavaScript（纯 Rust Boa 沙箱）"),
            ("python", "Python（受控子进程）"),
        ]),
        ("debug.log", "level") => FieldWidget::Select(&[
            ("info", "信息 (info)"),
            ("warn", "警告 (warn)"),
            ("error", "错误 (error)"),
        ]),
        ("ai.agent", "provider") => FieldWidget::Select(&[
            ("openai", "OpenAI / Codex"),
            ("deepseek", "DeepSeek"),
            ("gemini", "Google Gemini"),
            ("anthropic", "Anthropic Claude"),
            ("custom", "自定义 OpenAI 兼容"),
        ]),
        ("ai.agent", "outputFormat") => FieldWidget::Select(&[
            ("text", "自由文本 (text)"),
            ("json", "结构化 JSON (json)"),
            ("json_schema", "JSON Schema 强约束"),
        ]),
        ("flow.parallel", "mode") => FieldWidget::Select(&[
            ("all", "等待全部分支 (all)"),
            ("fail-fast", "遇错立即中断 (fail-fast)"),
        ]),
        _ => {
            if current_val.is_boolean()
                || matches!(
                    key,
                    "allowMissing"
                        | "recursive"
                        | "overwrite"
                        | "verifyCrc"
                        | "confirmBeforeRun"
                        | "pretty"
                        | "ignoreCase"
                        | "global"
                        | "failFast"
                        | "trackFileChanges"
                        | "condition"
                )
            {
                return FieldWidget::Boolean;
            }
            if matches!(key, "path" | "filename") && !matches!(type_id, "json.get") {
                return FieldWidget::FilePath;
            }
            if matches!(
                key,
                "code" | "template" | "prompt" | "text" | "body" | "note" | "headers" | "schema" | "systemPrompt"
            ) {
                return FieldWidget::Multiline;
            }
            FieldWidget::SingleLine
        }
    }
}

pub fn field_display_label(key: &str) -> &str {
    match key {
        "text" => "文本内容 (text)",
        "value" => "值 (value)",
        "op" => "运算符 (op)",
        "code" => "脚本代码 (code)",
        "language" => "脚本语言 (language)",
        "pythonBin" => "Python 解释器 (pythonBin)",
        "template" => "模板内容 (template)",
        "path" => "路径 (path)",
        "filename" => "文件路径 (filename)",
        "url" => "请求地址 (url)",
        "method" => "HTTP 方法 (method)",
        "headers" => "请求头 JSON (headers)",
        "body" => "请求体 (body)",
        "command" => "命令程序 (command)",
        "args" => "命令参数 (args)",
        "cwd" => "工作子目录 (cwd)",
        "confirmBeforeRun" => "执行前人工确认",
        "provider" => "模型供应商 (provider)",
        "model" => "模型名称 (model)",
        "prompt" => "提示词 (prompt)",
        "outputFormat" => "输出契约 (outputFormat)",
        "repairAttempts" => "自动修复次数",
        "timeoutMs" => "超时时间 (ms)",
        "level" => "日志级别 (level)",
        "label" => "前缀标签 (label)",
        "note" => "核查说明 (note)",
        "source" => "源目录 (source)",
        "target" => "目标目录 (target)",
        "mode" => "模式 (mode)",
        "dir" => "目录 (dir)",
        "fromExt" => "原扩展名 (fromExt)",
        "toExt" => "目标扩展名 (toExt)",
        "recursive" => "递归子目录",
        "overwrite" => "覆盖已存在文件",
        "algorithm" => "哈希算法 (algorithm)",
        "verifyCrc" => "校验条目 CRC32",
        "repoDir" => "Git 仓库目录",
        "action" => "Git 操作类型",
        "baseRef" => "对比基线提交",
        "allowMissing" => "文件不存在返回空对象",
        "pretty" => "格式化缩进",
        "separator" => "分隔符 (separator)",
        "pattern" => "正则表达式 (pattern)",
        "replacement" => "替换文本 (replacement)",
        "start" => "起始值 (start)",
        "end" => "结束值 (end)",
        "step" => "步长 (step)",
        "ms" => "等待毫秒 (ms)",
        "maxAttempts" => "最大重试次数",
        "delayMs" => "重试间隔 (ms)",
        "variableId" => "绑定变量 ID",
        "subgraphId" => "绑定子蓝图 ID",
        other => other,
    }
}
