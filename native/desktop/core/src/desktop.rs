//! Shared desktop policies for both Rust hosts. No rendering or toolkit state.
use crate::model::{Previous, Snapshot, Stage};

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(all(target_os = "linux", feature = "linux-tray"))]
pub mod sni;
#[cfg(windows)]
pub mod windows;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Presentation {
    stage: Stage,
    title: bool,
    screen: bool,
    previous: Previous,
    session_monitor_unavailable: bool,
    stops_before_retry: bool,
}

impl Presentation {
    fn stops_before_retry(until: Option<u64>, next: Option<u64>) -> bool {
        matches!((until, next), (Some(end), Some(retry)) if end <= retry)
    }

    pub fn label(self) -> String {
        let legacy = self.previous != Previous::Clear;
        if self.session_monitor_unavailable {
            if legacy {
                return "无法监听锁屏，本版本已停发 · 请退出重开并检查旧版".into();
            }
            return "无法监听锁屏，本版本已停发 · 请退出重开".into();
        }
        let status = match self.stage {
            Stage::Waiting if self.stops_before_retry => "连接中断，到时停止",
            Stage::Limited if self.stops_before_retry => "服务限流，到时停止",
            Stage::Waiting => "连接中断，将重试",
            Stage::Limited => "服务限流，将重试",
            Stage::Denied => "设备验证异常，已停发",
            Stage::Paused => "分享已暂停",
            Stage::Expired => "分享已到期",
            Stage::Confirmed => "分享中",
            Stage::Queued | Stage::Sending => "正在确认",
            Stage::Local | Stage::Ready if legacy => {
                return "本版本未分享 · 请检查旧版".into();
            }
            Stage::Local | Stage::Ready => "只在本机",
        };
        if !self.stage.active() {
            return if legacy {
                format!("本版本{status} · 请检查旧版")
            } else {
                status.into()
            };
        }
        // Authorization is an upper bound. A retry or exclusion may omit
        // either field. Only the receipt describes the last actual upload.
        let scope = match (self.title, self.screen) {
            (false, false) => "仅设备状态",
            (true, false) => "允许标题，截图关闭",
            (false, true) => "允许保护图，标题关闭",
            (true, true) => "允许标题和保护图",
        };
        format!("{status} · {scope}")
    }
}

impl Presentation {
    pub fn active(self) -> bool {
        self.stage.active()
    }
}
impl From<&Snapshot> for Presentation {
    fn from(state: &Snapshot) -> Self {
        Self {
            stage: state.stage,
            title: state.scope.title,
            screen: state.scope.screen,
            previous: state.previous,
            session_monitor_unavailable: state.session_monitor_unavailable,
            stops_before_retry: Presentation::stops_before_retry(state.until, state.next_at),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tray_never_confuses_local_pending_denied_and_acknowledged() {
        let text = |stage, screen| {
            Presentation {
                stage,
                title: false,
                screen,
                previous: Previous::Clear,
                session_monitor_unavailable: false,
                stops_before_retry: false,
            }
            .label()
        };
        assert_eq!(text(Stage::Ready, true), "只在本机");
        assert_eq!(
            text(Stage::Sending, true),
            "正在确认 · 允许保护图，标题关闭"
        );
        assert_eq!(text(Stage::Confirmed, false), "分享中 · 仅设备状态");
        assert_eq!(text(Stage::Denied, true), "设备验证异常，已停发");
        assert_eq!(text(Stage::Paused, true), "分享已暂停");
        assert!(text(Stage::Waiting, true).contains("连接中断"));
        assert!(text(Stage::Limited, false).contains("限流"));
    }

    #[test]
    fn tray_cache_covers_four_grants_and_stopped_legacy_conflicts() {
        let mut state: Snapshot =
            serde_json::from_str(include_str!("../../../../tests/next/daily.json")).unwrap();
        for stage in [
            Stage::Queued,
            Stage::Sending,
            Stage::Confirmed,
            Stage::Waiting,
            Stage::Limited,
        ] {
            state.stage = stage;
            let mut previous = Vec::new();
            for (title, screen, grant) in [
                (false, false, "仅设备状态"),
                (true, false, "允许标题，截图关闭"),
                (false, true, "允许保护图，标题关闭"),
                (true, true, "允许标题和保护图"),
            ] {
                state.scope.title = title;
                state.scope.screen = screen;
                let item = Presentation::from(&state);
                assert!(item.active() && !previous.contains(&item));
                previous.push(item);
                let label = item.label();
                assert_eq!(label.split_once(" · ").unwrap().1, grant);
                assert!(!label.contains(&state.endpoint) && !label.contains("Notes.exe"));
            }
        }
        for prior in [Previous::Unknown, Previous::Configured, Previous::Running] {
            state.previous = prior;
            for stage in [Stage::Expired, Stage::Paused, Stage::Denied] {
                state.stage = stage;
                state.session_monitor_unavailable = false;
                let view = Presentation::from(&state);
                assert!(!view.active());
                let line = view.label();
                assert!(line.starts_with("本版本") && line.ends_with("请检查旧版"));
                assert!(!line.contains("允许"));
                state.session_monitor_unavailable = true;
                assert_eq!(
                    Presentation::from(&state).label(),
                    "无法监听锁屏，本版本已停发 · 请退出重开并检查旧版"
                );
            }
        }
    }

    #[test]
    fn tray_cache_distinguishes_legacy_writers_and_the_last_retry_window() {
        let base = Presentation {
            stage: Stage::Local,
            title: false,
            screen: false,
            previous: Previous::Clear,
            session_monitor_unavailable: false,
            stops_before_retry: false,
        };
        let unavailable = Presentation {
            session_monitor_unavailable: true,
            ..base
        };
        assert!(unavailable != base && !unavailable.active());
        assert_eq!(
            unavailable.label(),
            "无法监听锁屏，本版本已停发 · 请退出重开"
        );
        for stage in [Stage::Local, Stage::Ready] {
            for previous in [Previous::Unknown, Previous::Configured, Previous::Running] {
                let occupied = Presentation {
                    stage,
                    previous,
                    ..base
                };
                assert!(occupied != Presentation { stage, ..base });
                assert_eq!(occupied.label(), "本版本未分享 · 请检查旧版");
            }
        }
        for stage in [Stage::Waiting, Stage::Limited] {
            for (until, next, stops) in [
                (None, Some(3), false),
                (Some(4), None, false),
                (Some(3), Some(4), true),
                (Some(4), Some(4), true),
                (Some(5), Some(4), false),
            ] {
                let view = Presentation {
                    stage,
                    stops_before_retry: Presentation::stops_before_retry(until, next),
                    ..base
                };
                assert_eq!(view.label().contains("到时停止"), stops);
                assert_eq!(view.label().contains("将重试"), !stops);
                assert_eq!(view != Presentation { stage, ..base }, stops);
            }
        }
    }
}
