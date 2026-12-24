//! Consent, recent delivery and current device observations have different
//! lifetimes. Construct copy without mutating the worker's authoritative state.
use chrono::{DateTime, Local};
use neko_core::model::*;

pub fn expired(now: u64, at: u64, limit: u64) -> bool {
    now.checked_sub(at).is_none_or(|age| age > limit)
}

fn local(at: u64) -> Option<DateTime<Local>> {
    DateTime::from_timestamp_millis(i64::try_from(at).ok()?).map(|v| v.with_timezone(&Local))
}

pub fn stamp(at: u64, now: u64) -> String {
    let Some(date) = local(at) else {
        return "时间未知".into();
    };
    let pattern = if local(now).is_some_and(|d| d.date_naive() == date.date_naive()) {
        "%H:%M:%S"
    } else {
        "%Y/%-m/%-d %H:%M:%S"
    };
    date.format(pattern).to_string()
}

pub fn period(seconds: u16) -> String {
    if seconds < 60 {
        format!("{seconds} 秒")
    } else {
        format!("{} 分钟", seconds / 60)
    }
}

pub fn legacy(prior: Previous) -> &'static str {
    match prior {
        Previous::Clear => "未发现已知旧版冲突",
        Previous::Running => "旧版或活动代理仍在运行",
        Previous::Configured => "检测到旧版启动项",
        Previous::Unknown => "无法确定旧版运行状态",
    }
}

pub fn reason(issue: Issue) -> &'static str {
    match issue {
        Issue::Offline => "暂时联系不上服务，请检查地址和网络。",
        Issue::Timeout => "等待服务回应超时，请稍后再试。",
        Issue::Unconfirmed => "没有收到有效确认，请检查地址和服务版本。",
        Issue::Denied => "验证未通过，请核对凭据和设备绑定。",
        Issue::Limited => "请求过于频繁，请等服务端允许后再试。",
        Issue::Invalid => "内容不符合要求，请检查后重试。",
        Issue::Storage => "无法保存。请检查目录权限、可用空间和配置版本，再退出并重开 Neko。",
        Issue::Secret => "无法读写密钥，请使用原 Windows 账户或移除配对。",
        Issue::Legacy => "本版本已停止分享。请检查旧版进程、活动代理和启动项。",
        Issue::Unavailable => "当前系统或运行方式不支持此操作。",
        Issue::Busy => "上一个操作尚未完成，请稍后再试。",
        Issue::Stale => "连接或授权已改变，请返回后重新核对。",
        Issue::Integrity => "完整性或发布者验证失败，已阻止安装。",
        Issue::Cancelled => "操作已取消。",
        Issue::SessionMonitor => {
            "无法确认 Windows 锁屏状态，已阻止配对和分享。请退出 Neko 后重新打开。"
        }
        Issue::Internal => "操作未完成，请重新打开 Neko 后再试。",
    }
}

pub fn title(value: Title) -> &'static str {
    match value {
        Title::Off => "标题关闭",
        Title::Shared => "应用和标题",
        Title::Excluded => "标题已排除",
        Title::Unavailable => "标题保护性跳过",
        Title::Retry => "重连跳过标题",
        Title::Locked => "锁定跳过标题",
    }
}
pub fn image(frame: Frame, outcome: ImageResult) -> &'static str {
    match frame {
        Frame::Off => "截图关闭",
        Frame::Excluded => "截图已排除",
        Frame::Unavailable => "截图保护性跳过",
        Frame::Retry => "重连跳过截图",
        Frame::Locked => "锁定跳过截图",
        Frame::Mosaic => match outcome {
            ImageResult::None => "仅保护图",
            ImageResult::Stored => "保护图已保存",
            ImageResult::Failed => "保护图处理异常",
            ImageResult::Unknown => "保护图结果未知",
        },
    }
}

pub fn delivery(entry: &Receipt) -> &'static str {
    match entry.outcome {
        Outcome::Pending => "等候确认",
        Outcome::Unknown => "结果未知",
        Outcome::Rejected => "服务拒绝",
        Outcome::Confirmed => match entry.image_result {
            ImageResult::Failed => "图像报错",
            ImageResult::Unknown => "图像结果未知",
            _ => "已确认",
        },
    }
}
pub fn uncertain(r: &Receipt) -> bool {
    matches!(r.outcome, Outcome::Unknown | Outcome::Rejected)
        || r.image_result == ImageResult::Failed
        || (r.image_result == ImageResult::Unknown && r.outcome != Outcome::Pending)
}

pub struct Head {
    pub headline: &'static str,
    pub line: String,
    pub ack: String,
    pub note: &'static str,
    pub warning: bool,
    pub attention: bool,
}

// server-import's device view requires an age strictly below five minutes.
// A receipt time never promises the server is still displaying us online.
pub fn confirmation_limit(interval: u16) -> u64 {
    (u64::from(interval) * 2000 + 8000).clamp(30_000, 299_999)
}

pub fn heading(s: &Snapshot, now: u64) -> Head {
    let live = s.stage.active();
    let late = live
        && !s.prior_ack
        && s.last_ack
            .is_some_and(|at| expired(now, at, confirmation_limit(s.prefs.interval)));
    let lost = matches!(s.stage, Stage::Waiting | Stage::Limited | Stage::Denied);
    let (mut headline, mut line) = match s.stage {
        Stage::Local => ("只在本机", "当前没有分享任何数据".into()),
        Stage::Ready => ("只在本机", "已配对，等你选择分享内容".into()),
        Stage::Paused => ("已暂停", "不会自动恢复分享".into()),
        Stage::Expired => ("时间到了", "分享已按时停止".into()),
        Stage::Denied => ("设备验证异常", "已停发，请核对绑定后重新配对".into()),
        Stage::Limited | Stage::Waiting => {
            let title = if s.stage == Stage::Limited {
                "服务限流"
            } else {
                match s.issue {
                    Some(Issue::Timeout) => "回应超时",
                    Some(Issue::Unconfirmed) => "未获确认",
                    _ => "连接中断",
                }
            };
            let note = match (s.until, s.next_at) {
                (Some(end), Some(next)) if end <= next => format!("{} 到时停止", stamp(end, now)),
                (_, Some(next)) => format!("{} 再试", stamp(next, now)),
                _ => "暂时无法发送".into(),
            };
            (title, note)
        }
        Stage::Confirmed | Stage::Sending | Stage::Queued => {
            let title = if late {
                "确认已过期"
            } else if s.prior_ack || (s.stage != Stage::Confirmed && s.last_ack.is_none()) {
                if s.stage == Stage::Queued || s.before_report {
                    "准备发送"
                } else {
                    "等待确认"
                }
            } else {
                "正在分享"
            };
            let until = s.until.map_or_else(
                || "直到暂停或退出".into(),
                |end| format!("至 {}", stamp(end, now)),
            );
            (title, format!("每 {} · {until}", period(s.prefs.interval)))
        }
    };
    let overdue = live && s.until.is_some_and(|end| now >= end);
    if overdue {
        headline = "已到停止时间";
        line = "停发尚未确认，请手动暂停".into();
    }
    if !live && s.previous != Previous::Clear {
        if matches!(s.stage, Stage::Local | Stage::Ready) {
            headline = "本版本未分享";
        }
        line = legacy(s.previous).into();
    }
    if s.storage_blocked && !live {
        headline = "设置读取受阻";
        line = if s.previous == Previous::Clear {
            "本版本已停用配对与分享"
        } else {
            "本版本未分享，请检查旧版"
        }
        .into();
    }
    if s.session_monitor_unavailable && !live {
        headline = "无法检测锁屏";
        line = "已阻止分享，请退出后重开 Neko".into();
    }
    let ack = s.last_ack.map_or_else(
        || "尚无服务器确认".into(),
        |at| {
            format!(
                "{} {}{}",
                if s.prior_ack {
                    "上轮确认"
                } else {
                    "上次确认"
                },
                stamp(at, now),
                if late { " · 已过期" } else { "" }
            )
        },
    );
    // Keep the previous confirmation steady while the same grant renews.
    let last = s.receipts.first().filter(|r| {
        !s.before_report
            || (s.stage == Stage::Sending && !s.prior_ack && r.outcome == Outcome::Confirmed)
    });
    let note = if s.before_report && lost {
        "本次未发状态"
    } else {
        last.map_or("", |r| match r.outcome {
            Outcome::Pending => "本次待确认",
            Outcome::Unknown if s.stage == Stage::Denied => "内容可能已送达",
            Outcome::Unknown if !live => "上次发送结果未知",
            Outcome::Unknown => "本次结果未知",
            Outcome::Rejected if !live => "上次发送被拒绝",
            Outcome::Rejected => "本次被拒绝",
            Outcome::Confirmed if r.screen != Frame::Off => image(r.screen, r.image_result),
            Outcome::Confirmed => "",
        })
    };
    Head {
        headline,
        line,
        ack,
        note,
        warning: s.storage_blocked || s.session_monitor_unavailable || overdue || lost || late,
        attention: overdue || late || last.is_some_and(uncertain),
    }
}

// A sample already in the future when the snapshot arrived stays invalid
// even if a later local redraw would make the timestamp plausible.
pub fn sample_time(s: &Snapshot, now: u64) -> u64 {
    if s.samples.last().is_some_and(|p| p.at > s.now) {
        s.now
    } else {
        now
    }
}

pub fn power(s: &Snapshot, now: u64) -> String {
    if let Some(last) = s
        .samples
        .last()
        .filter(|p| !expired(sample_time(s, now), p.at, 15_000))
    {
        let label = match last.ac {
            Some(true) => "已接电",
            Some(false) => "电池供电",
            None => "",
        };
        if let Some(percent) = last.battery.filter(|b| *b <= 100) {
            return if label.is_empty() {
                format!("{percent}%")
            } else {
                format!("{label}  ·  {percent}%")
            };
        }
        if !label.is_empty() {
            return label.to_owned();
        }
    }
    "电源未知".into()
}

const TREND_MS: u64 = 5 * 60_000;

pub struct Readings<'a> {
    pub points: &'a [Sample],
    pub state: &'static str,
    pub stale: bool,
    now: u64,
}

// Reject every earlier clock segment, even once its timestamps look current
// again. A stalled chart expires at the same deadline as the latest numbers.
pub fn readings(samples: &[Sample], now: u64) -> Readings<'_> {
    let stale = samples.last().is_some_and(|p| expired(now, p.at, 15_000));
    let mut start = samples.len();
    while !stale && start > 0 {
        let at = samples[start - 1].at;
        if samples.get(start).is_some_and(|next| at >= next.at) || now - at >= TREND_MS {
            break;
        }
        start -= 1;
    }
    let points = &samples[start..];
    let state = match points.len() {
        0 if stale => "读数过期",
        0 => "等待读数",
        1 => "首次采样",
        n if n < HISTORY => "记录中",
        _ => "近 5 分钟",
    };
    Readings {
        points,
        state,
        stale,
        now,
    }
}

pub struct Trend {
    pub paths: Vec<Vec<(f32, f32)>>,
    pub endpoint: Option<(f32, f32)>,
    pub summary: String,
}

impl Readings<'_> {
    pub fn trend(&self, cpu: bool) -> Trend {
        let mut paths: Vec<Vec<_>> = Vec::new();
        let mut prev = None;
        let (mut count, mut low, mut high) = (0, 100_f64, 0_f64);
        for p in self.points {
            let value = if cpu {
                p.cpu
            } else {
                p.used.zip(p.total).map(|(n, d)| 100. * n as f64 / d as f64)
            };
            let Some(n) = value.filter(|n| (0.0..=100.0).contains(n)) else {
                prev = None;
                continue;
            };
            if prev.is_none_or(|at| p.at - at >= SAMPLE_MS * 3 / 2) {
                paths.push(Vec::new());
            }
            let x = 1. - (self.now - p.at) as f32 / TREND_MS as f32;
            paths.last_mut().unwrap().push((x, n as f32 / 100.));
            prev = Some(p.at);
            count += 1;
            low = low.min(n);
            high = high.max(n);
        }
        let endpoint = prev.and_then(|_| paths.last()?.last().copied());
        let summary = if self.stale {
            "读数过期，等待重新采样".into()
        } else if count == 0 {
            "没有读数".into()
        } else {
            let missing = if endpoint.is_some() {
                ""
            } else {
                "本次暂无读数，"
            };
            format!(
                "{missing}近 5 分钟内 {count} 个读数，最低 {}%，最高 {}%",
                low.round(),
                high.round()
            )
        };
        Trend {
            paths,
            endpoint,
            summary,
        }
    }
}

#[cfg(test)]
mod trend_tests {
    use super::*;

    fn sample(at: u64, value: u64) -> Sample {
        Sample {
            at,
            cpu: Some(value as f64),
            used: Some(value),
            total: Some(100),
            ac: None,
            battery: None,
        }
    }

    #[test]
    fn stale_or_future_samples_retire_both_trends_until_a_new_reading() {
        let t = 900_000;
        let mut points: Vec<_> = (1..=60)
            .map(|i| sample(t - (60 - i) * SAMPLE_MS, i))
            .collect();
        let full = readings(&points, t);
        assert_eq!(full.state, "近 5 分钟");
        assert!(full.trend(true).summary.contains("60 个读数"));
        let late = readings(&points, t + 15_000);
        assert_eq!(late.points.len(), 57);
        assert_eq!(late.trend(true).endpoint, Some((0.95, 0.6)));
        for now in [t - 1, t + 15_001, t + 86_400_000] {
            let expired = readings(&points, now);
            assert_eq!(expired.state, "读数过期");
            for cpu in [true, false] {
                let plot = expired.trend(cpu);
                assert!(plot.paths.is_empty() && plot.endpoint.is_none());
                assert!(plot.summary.contains("过期") && !plot.summary.contains("近 5 分钟"));
            }
        }
        points.remove(0);
        let wake = t + 86_400_000;
        points.push(Sample {
            cpu: None,
            ..sample(wake, 37)
        });
        let fresh = readings(&points, wake);
        assert_eq!(fresh.state, "首次采样");
        assert_eq!(fresh.trend(true).summary, "没有读数");
        assert!(fresh.trend(false).summary.contains("1 个读数"));
    }

    #[test]
    fn a_rewind_discards_old_peaks_and_duplicate_endpoints() {
        let mut points = vec![
            sample(0, 90),
            sample(5000, 95),
            sample(10000, 99),
            Sample {
                cpu: None,
                ..sample(5000, 31)
            },
        ];
        let back = readings(&points, 5000);
        assert_eq!(back.points.len(), 1);
        assert_eq!(back.trend(true).endpoint, None);
        assert_eq!(back.trend(false).endpoint, Some((1., 0.31)));
        points.push(sample(10000, 35));
        let resumed = readings(&points, 10000);
        assert_eq!(resumed.state, "记录中");
        assert_eq!(
            resumed.trend(true).summary,
            "近 5 分钟内 1 个读数，最低 35%，最高 35%"
        );
        assert_eq!(
            resumed.trend(false).summary,
            "近 5 分钟内 2 个读数，最低 31%，最高 35%"
        );
        points.push(Sample {
            cpu: None,
            ..sample(10000, 48)
        });
        let duplicate = readings(&points, 10000).trend(true);
        assert!(duplicate.paths.is_empty() && duplicate.endpoint.is_none());
    }

    #[test]
    fn positive_gaps_and_missing_values_break_the_line() {
        let points = [
            sample(0, 25),
            sample(5000, 0),
            sample(12500, 34),
            Sample {
                cpu: None,
                ..sample(17500, 33)
            },
            sample(22500, 42),
            Sample {
                cpu: None,
                ..sample(27500, 55)
            },
        ];
        let chart = readings(&points, 27500).trend(true);
        assert_eq!(
            chart.paths.iter().map(Vec::len).collect::<Vec<_>>(),
            [2, 1, 1]
        );
        assert_eq!(chart.endpoint, None);
        assert_eq!(
            chart.summary,
            "本次暂无读数，近 5 分钟内 4 个读数，最低 0%，最高 42%"
        );
    }
}
