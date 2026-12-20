use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronField {
    pub values: BTreeSet<u32>,
    pub wildcard: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    pub expression: String,
    pub minute: CronField,
    pub hour: CronField,
    pub day_of_month: CronField,
    pub month: CronField,
    pub day_of_week: CronField,
}

struct FieldLimit {
    name: &'static str,
    min: u32,
    max: u32,
    normalize_dow: bool,
}

const LIMITS: [FieldLimit; 5] = [
    FieldLimit { name: "分钟", min: 0, max: 59, normalize_dow: false },
    FieldLimit { name: "小时", min: 0, max: 23, normalize_dow: false },
    FieldLimit { name: "日期", min: 1, max: 31, normalize_dow: false },
    FieldLimit { name: "月份", min: 1, max: 12, normalize_dow: false },
    FieldLimit { name: "星期", min: 0, max: 7, normalize_dow: true },
];

fn parse_field(raw: &str, limit: &FieldLimit) -> Result<CronField, String> {
    let token = raw.trim();
    if token.is_empty() {
        return Err(format!("{}字段不能为空", limit.name));
    }
    let mut values = BTreeSet::new();
    for piece in token.split(',') {
        let part = piece.trim();
        if part.is_empty() {
            return Err(format!("{}字段包含空片段", limit.name));
        }
        let slash: Vec<&str> = part.split('/').collect();
        if slash.len() > 2 {
            return Err(format!("{}字段步长语法无效：{}", limit.name, part));
        }
        let range_raw = slash[0];
        let step: u32 = if let Some(step_raw) = slash.get(1) {
            let parsed = step_raw
                .parse::<u32>()
                .map_err(|_| format!("{}字段步长必须是正整数：{}", limit.name, part))?;
            if parsed < 1 {
                return Err(format!("{}字段步长必须 ≥ 1：{}", limit.name, part));
            }
            parsed
        } else {
            1
        };

        let (start, end) = if range_raw == "*" {
            (limit.min, if limit.normalize_dow { 6 } else { limit.max })
        } else if let Some((lo_s, hi_s)) = range_raw.split_once('-') {
            if hi_s.contains('-') {
                return Err(format!("{}字段区间语法无效：{}", limit.name, part));
            }
            let lo = lo_s
                .parse::<u32>()
                .map_err(|_| format!("{}字段区间语法无效：{}", limit.name, part))?;
            let hi = hi_s
                .parse::<u32>()
                .map_err(|_| format!("{}字段区间语法无效：{}", limit.name, part))?;
            if lo < limit.min || hi > limit.max || lo > hi {
                return Err(format!(
                    "{}字段范围越界（允许 {}-{}）：{}",
                    limit.name, limit.min, limit.max, part
                ));
            }
            (lo, hi)
        } else {
            let val = range_raw
                .parse::<u32>()
                .map_err(|_| format!("{}字段数值无效：{}", limit.name, part))?;
            if val < limit.min || val > limit.max {
                return Err(format!(
                    "{}字段值越界（允许 {}-{}）：{}",
                    limit.name, limit.min, limit.max, part
                ));
            }
            let norm_val = if limit.normalize_dow && val == 7 {
                0
            } else {
                val
            };
            let hi = if slash.len() == 2 {
                if limit.normalize_dow { 6 } else { limit.max }
            } else {
                norm_val
            };
            (norm_val, hi)
        };

        let mut cur = start;
        while cur <= end {
            let mapped = if limit.normalize_dow && cur == 7 { 0 } else { cur };
            values.insert(mapped);
            match cur.checked_add(step) {
                Some(n) => cur = n,
                None => break,
            }
        }
    }
    Ok(CronField {
        values,
        wildcard: token == "*",
    })
}

pub fn parse_cron(expr: &str) -> Result<CronSchedule, String> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.is_empty() {
        return Err("Cron 表达式不能为空".to_string());
    }
    if parts.len() != 5 {
        return Err("Cron 表达式必须包含 5 段（分 时 日 月 周），例如 */5 * * * *".to_string());
    }
    let f0 = parse_field(parts[0], &LIMITS[0])?;
    let f1 = parse_field(parts[1], &LIMITS[1])?;
    let f2 = parse_field(parts[2], &LIMITS[2])?;
    let f3 = parse_field(parts[3], &LIMITS[3])?;
    let f4 = parse_field(parts[4], &LIMITS[4])?;
    Ok(CronSchedule {
        expression: parts.join(" "),
        minute: f0,
        hour: f1,
        day_of_month: f2,
        month: f3,
        day_of_week: f4,
    })
}

impl CronSchedule {
    /// Matches standard Vixie cron semantics: when both DOM and DOW are restricted,
    /// either matching triggers execution.
    pub fn matches(&self, minute: u32, hour: u32, dom: u32, month: u32, dow: u32) -> bool {
        if !self.minute.values.contains(&minute)
            || !self.hour.values.contains(&hour)
            || !self.month.values.contains(&month)
        {
            return false;
        }
        let dow_norm = if dow == 7 { 0 } else { dow };
        if !self.day_of_month.wildcard && !self.day_of_week.wildcard {
            self.day_of_month.values.contains(&dom) || self.day_of_week.values.contains(&dow_norm)
        } else {
            self.day_of_month.values.contains(&dom) && self.day_of_week.values.contains(&dow_norm)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_dow_7_step_matches_sunday() {
        let spec = parse_cron("0 0 * * 7/2").expect("7/2 should parse");
        assert!(spec.matches(0, 0, 1, 1, 0), "Sunday (dow=0) should match 7/2");
        assert!(spec.matches(0, 0, 1, 1, 7), "Sunday (dow=7) should match 7/2");
        assert!(spec.matches(0, 0, 1, 1, 2), "Tuesday (dow=2) should match 7/2");
        assert!(!spec.matches(0, 0, 1, 1, 1), "Monday (dow=1) should not match 7/2");
    }
}
